import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hostPath = process.argv[2];
assert.ok(hostPath, "Native host executable path is required.");

function encodeNativeMessage(message) {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}

function withTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => {
        reject(new Error(`${label} timed out.`));
      }, 5_000);
    })
  ]);
}

function createMessageQueue() {
  const messages = [];
  const waiters = [];
  return {
    push(message) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter(message);
      } else {
        messages.push(message);
      }
    },
    next() {
      const message = messages.shift();
      if (message) {
        return Promise.resolve(message);
      }
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    }
  };
}

async function startHost(socketPath, stderrLabel) {
  const appMessages = createMessageQueue();
  let appSocket = null;
  const server = createServer((socket) => {
    appSocket = socket;
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      while (buffered.includes("\n")) {
        const newlineIndex = buffered.indexOf("\n");
        const line = buffered.slice(0, newlineIndex);
        buffered = buffered.slice(newlineIndex + 1);
        if (line) {
          appMessages.push(JSON.parse(line));
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  const child = spawn(hostPath, [], {
    env: {
      ...process.env,
      NOSTOS_SOCKET_PATH: socketPath
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const nativeMessages = createMessageQueue();
  let nativeBuffer = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    nativeBuffer = Buffer.concat([nativeBuffer, chunk]);
    while (nativeBuffer.length >= 4) {
      const length = nativeBuffer.readUInt32LE(0);
      if (nativeBuffer.length < length + 4) {
        break;
      }
      const message = JSON.parse(
        nativeBuffer.subarray(4, length + 4).toString("utf8")
      );
      nativeBuffer = nativeBuffer.subarray(length + 4);
      nativeMessages.push(message);
    }
  });

  return {
    child,
    appMessages,
    nativeMessages,
    sendToApp(message) {
      appSocket.write(`${JSON.stringify(message)}\n`);
    },
    sendToChrome(message) {
      child.stdin.write(encodeNativeMessage(message));
    },
    getStderr() {
      return stderr;
    },
    async close() {
      if (child.exitCode === null) {
        child.stdin.end();
        await withTimeout(
          new Promise((resolve) => child.once("exit", resolve)),
          `${stderrLabel} host exit`
        );
      }
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

const snapshotPath = join(
  tmpdir(),
  `nostos-native-host-test-${process.pid}.sock`
);
const legacyPath = join(
  tmpdir(),
  `nostos-native-host-legacy-${process.pid}.sock`
);
await rm(snapshotPath, { force: true });
await rm(legacyPath, { force: true });

try {
  const versioned = await startHost(snapshotPath, "versioned");
  try {
    assert.deepEqual(await withTimeout(versioned.nativeMessages.next(), "host-ready"), {
      type: "host-ready"
    });

    versioned.sendToChrome({
      type: "hello",
      role: "producer",
      protocol: { min: 1, max: 1 },
      client: {
        name: "nostos-extension",
        version: "4.6.0",
        instanceId: "extension-1"
      },
      source: {
        profileId: "profile-1",
        sourceId: "source-1",
        extensionVersion: "4.6.0"
      },
      publish: ["tabs-snapshot", "tab-preview", "tab-favicon"],
      commands: ["activate-tab"]
    });

    const producerHello = await withTimeout(
      versioned.appMessages.next(),
      "producer hello"
    );
    assert.equal(producerHello.type, "hello");
    assert.equal(producerHello.role, "producer");
    assert.equal(producerHello.protocol.min, 1);
    assert.equal(producerHello.protocol.max, 1);
    assert.equal(producerHello.source.sourceId, "source-1");
    assert.equal(producerHello.source.profileId, "profile-1");

    const helloResult = await withTimeout(
      versioned.nativeMessages.next(),
      "extension hello-result"
    );
    assert.equal(helloResult.type, "hello-result");
    assert.equal(helloResult.ok, true);
    assert.equal(helloResult.version, 1);

    versioned.sendToApp({
      type: "hello-result",
      ok: true,
      version: 1,
      hubVersion: "4.6.0",
      limits: { maxLineBytes: 8 * 1024 * 1024, maxInFlightCommands: 64 }
    });

    const snapshot = {
      type: "tabs-snapshot",
      sourceId: "source-1",
      profileId: "profile-1",
      revision: 1,
      generatedAt: 1,
      activeTabId: 7,
      tabs: []
    };
    versioned.sendToChrome(snapshot);
    assert.deepEqual(
      await withTimeout(versioned.appMessages.next(), "forwarded snapshot"),
      snapshot
    );

    const activation = {
      type: "activate-tab",
      requestId: "request-1",
      sourceId: "source-1",
      tabId: 8
    };
    versioned.sendToApp(activation);
    assert.deepEqual(
      await withTimeout(versioned.nativeMessages.next(), "activation request"),
      activation
    );

    const result = {
      type: "command-result",
      requestId: "request-1",
      command: "activate-tab",
      sourceId: "source-1",
      ok: true,
      result: {}
    };
    versioned.sendToChrome(result);
    assert.deepEqual(
      await withTimeout(versioned.appMessages.next(), "command result"),
      result
    );

    await versioned.close();
    assert.equal(versioned.child.exitCode, 0, versioned.getStderr());
  } finally {
    if (versioned.child.exitCode === null) {
      versioned.child.kill();
    }
  }

  const legacy = await startHost(legacyPath, "legacy");
  try {
    assert.deepEqual(await withTimeout(legacy.nativeMessages.next(), "host-ready"), {
      type: "host-ready"
    });

    const legacySnapshot = {
      type: "tabs-snapshot",
      generatedAt: 1,
      activeTabId: 7,
      tabs: []
    };
    legacy.sendToChrome(legacySnapshot);

    const producerHello = await withTimeout(
      legacy.appMessages.next(),
      "legacy producer hello"
    );
    assert.equal(producerHello.type, "hello");
    assert.equal(producerHello.role, "producer");
    assert.deepEqual(producerHello.protocol, { min: 0, max: 0 });
    assert.equal(typeof producerHello.source.sourceId, "string");
    assert.equal(producerHello.source.profileId, undefined);
    assert.deepEqual(
      await withTimeout(legacy.appMessages.next(), "legacy snapshot"),
      legacySnapshot
    );

    await legacy.close();
    assert.equal(legacy.child.exitCode, 0, legacy.getStderr());
  } finally {
    if (legacy.child.exitCode === null) {
      legacy.child.kill();
    }
  }

  console.log("Bundled native host integration test passed.");
} finally {
  await rm(snapshotPath, { force: true });
  await rm(legacyPath, { force: true });
}

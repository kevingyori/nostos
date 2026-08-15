import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hostPath = process.argv[2];
assert.ok(hostPath, "Native host executable path is required.");

const socketPath = join(
  tmpdir(),
  `nostos-native-host-test-${process.pid}.sock`
);
const snapshot = {
  type: "tabs-snapshot",
  generatedAt: 1,
  activeTabId: 7,
  tabs: []
};
const activation = {
  type: "activate-tab",
  tabId: 8
};

await rm(socketPath, { force: true });

let resolveForwardedSnapshot;
let rejectForwardedSnapshot;
const forwardedSnapshot = new Promise((resolve, reject) => {
  resolveForwardedSnapshot = resolve;
  rejectForwardedSnapshot = reject;
});

const server = createServer((socket) => {
  let buffered = "";
  socket.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    while (buffered.includes("\n")) {
      const newlineIndex = buffered.indexOf("\n");
      const line = buffered.slice(0, newlineIndex);
      buffered = buffered.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }
      resolveForwardedSnapshot(JSON.parse(line));
      socket.write(`${JSON.stringify(activation)}\n`);
    }
  });
  socket.on("error", rejectForwardedSnapshot);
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

let nativeBuffer = Buffer.alloc(0);
const nativeMessages = [];
const nativeWaiters = [];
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
    const waiter = nativeWaiters.shift();
    if (waiter) {
      waiter(message);
    } else {
      nativeMessages.push(message);
    }
  }
});

function nextNativeMessage() {
  const message = nativeMessages.shift();
  if (message) {
    return Promise.resolve(message);
  }
  return new Promise((resolve) => {
    nativeWaiters.push(resolve);
  });
}

function withTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => {
        reject(new Error(`${label} timed out. Native host stderr: ${stderr}`));
      }, 5_000);
    })
  ]);
}

function encodeNativeMessage(message) {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}

try {
  assert.deepEqual(
    await withTimeout(nextNativeMessage(), "host-ready message"),
    { type: "host-ready" }
  );

  child.stdin.write(encodeNativeMessage(snapshot));
  assert.deepEqual(
    await withTimeout(forwardedSnapshot, "forwarded snapshot"),
    snapshot
  );
  assert.deepEqual(
    await withTimeout(nextNativeMessage(), "activation request"),
    activation
  );

  child.stdin.end();
  const exitCode = await withTimeout(
    new Promise((resolve) => child.once("exit", resolve)),
    "native host exit"
  );
  assert.equal(exitCode, 0, stderr);
  console.log("Bundled native host integration test passed.");
} finally {
  if (child.exitCode === null) {
    child.kill();
  }
  await new Promise((resolve) => server.close(resolve));
  await rm(socketPath, { force: true });
}

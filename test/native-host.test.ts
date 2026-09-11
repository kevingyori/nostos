import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import test from "node:test";
import {
  encodeNativeMessage,
  JsonLineDecoder,
  NativeMessageDecoder
} from "../src/protocol.js";

interface Harness {
  host: ChildProcessWithoutNullStreams;
  socketPaths: string[];
  clients: Socket[];
  nextClientMessage: (index: number) => Promise<unknown>;
  nextNativeMessage: () => Promise<unknown>;
  sendNative: (message: unknown) => void;
  sendClient: (index: number, message: unknown) => void;
  close: () => Promise<void>;
}

async function startHarness(
  directory: string,
  socketCount: number
): Promise<Harness> {
  const socketPaths = Array.from({ length: socketCount }, (_, index) =>
    join(directory, `app-${index}.sock`)
  );
  const servers = socketPaths.map(() => createServer());
  await Promise.all(
    servers.map(
      (server, index) =>
        new Promise<void>((resolveListen) =>
          server.listen(socketPaths[index], resolveListen)
        )
    )
  );

  const host = spawn(
    process.execPath,
    [resolve("src", "native-host.ts")],
    {
      env: {
        ...process.env,
        NOSTOS_SOCKET_PATHS: socketPaths.join(delimiter)
      },
      stdio: ["pipe", "pipe", "pipe"]
    }
  );

  const clients = await Promise.all(
    servers.map(
      (server) =>
        new Promise<Socket>((resolveClient) => {
          server.once("connection", resolveClient);
        })
    )
  );
  const lineDecoders = clients.map(() => new JsonLineDecoder());
  const clientMessages = clients.map(() => [] as unknown[]);
  const clientWaiters = clients.map(
    () => [] as Array<(message: unknown) => void>
  );
  clients.forEach((client, index) => {
    client.on("data", (chunk) => {
      for (const message of lineDecoders[index]?.push(chunk) ?? []) {
        const waiter = clientWaiters[index]?.shift();
        if (waiter) {
          waiter(message);
        } else {
          clientMessages[index]?.push(message);
        }
      }
    });
  });

  const nextClientMessage = (index: number): Promise<unknown> => {
    const message = clientMessages[index]?.shift();
    if (message) {
      return Promise.resolve(message);
    }
    return new Promise((resolveMessage) => {
      clientWaiters[index]?.push(resolveMessage);
    });
  };

  const nativeDecoder = new NativeMessageDecoder();
  const nativeMessages: unknown[] = [];
  const nativeWaiters: Array<(message: unknown) => void> = [];
  host.stdout.on("data", (chunk: Buffer) => {
    for (const message of nativeDecoder.push(chunk)) {
      const waiter = nativeWaiters.shift();
      if (waiter) {
        waiter(message);
      } else {
        nativeMessages.push(message);
      }
    }
  });
  const nextNativeMessage = (): Promise<unknown> => {
    const message = nativeMessages.shift();
    if (message) {
      return Promise.resolve(message);
    }
    return new Promise((resolveMessage) => {
      nativeWaiters.push(resolveMessage);
    });
  };

  return {
    host,
    socketPaths,
    clients,
    nextClientMessage,
    nextNativeMessage,
    sendNative(message) {
      host.stdin.write(encodeNativeMessage(message));
    },
    sendClient(index, message) {
      clients[index]?.write(`${JSON.stringify(message)}\n`);
    },
    async close() {
      host.kill();
      for (const server of servers) {
        server.close();
      }
      await rm(directory, { recursive: true, force: true });
    }
  };
}

const SNAPSHOT = {
  type: "tabs-snapshot",
  sourceId: "source-1",
  profileId: "profile-1",
  revision: 1,
  generatedAt: 1,
  activeTabId: 2,
  groups: [
    { id: 4, windowId: 1, title: "Work", color: "blue", collapsed: false }
  ],
  tabs: [
    {
      id: 2,
      windowId: 1,
      index: 0,
      active: true,
      pinned: false,
      groupId: 4,
      muted: false,
      audible: true,
      discarded: false,
      title: "Current",
      url: "https://example.com",
      previewCapturedAt: 42,
      lastAccessed: 10
    }
  ]
};

test("native host negotiates the producer hello and routes results to the origin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nostos-test-"));
  const harness = await startHarness(directory, 2);
  try {
    assert.deepEqual(await harness.nextNativeMessage(), { type: "host-ready" });

    harness.sendNative({
      type: "hello",
      role: "producer",
      protocol: { min: 1, max: 1 },
      client: { name: "nostos-extension", version: "4.6.0", instanceId: "e1" },
      source: {
        profileId: "profile-1",
        sourceId: "source-1",
        extensionVersion: "4.6.0"
      },
      publish: ["tabs-snapshot", "tab-preview", "tab-favicon"],
      commands: [
        "activate-tab",
        "close-tabs",
        "create-group",
        "add-to-group",
        "move-tabs",
        "move-group",
        "ungroup-tabs",
        "update-group",
        "update-tabs"
      ]
    });

    assert.deepEqual(await harness.nextNativeMessage(), {
      type: "hello-result",
      ok: true,
      version: 1,
      hubVersion: "4.6.0",
      limits: { maxLineBytes: 8 * 1024 * 1024, maxInFlightCommands: 64 }
    });

    const producerHellos = await Promise.all([
      harness.nextClientMessage(0),
      harness.nextClientMessage(1)
    ]);
    for (const hello of producerHellos) {
      assert.equal(
        (hello as { type: string; role: string; source?: { sourceId: string } })
          .type,
        "hello"
      );
      assert.equal(
        (hello as { role: string }).role,
        "producer"
      );
      assert.equal(
        (hello as { source?: { sourceId: string } }).source?.sourceId,
        "source-1"
      );
      assert.ok(
        (
          hello as { commands?: string[] }
        ).commands?.includes("close-tabs"),
        "The producer hello must advertise every supported command."
      );
    }

    const relayedSnapshots = [0, 1].map((index) =>
      harness.nextClientMessage(index)
    );
    harness.sendNative(SNAPSHOT);
    assert.deepEqual(await Promise.all(relayedSnapshots), [
      SNAPSHOT,
      SNAPSHOT
    ]);

    const preview = {
      type: "tab-preview",
      tabId: 2,
      capturedAt: 42,
      dataUrl: "data:image/jpeg;base64,cHJldmlldw=="
    };
    const relayedPreviews = [0, 1].map((index) =>
      harness.nextClientMessage(index)
    );
    harness.sendNative(preview);
    assert.deepEqual(await Promise.all(relayedPreviews), [preview, preview]);

    harness.sendClient(0, {
      type: "activate-tab",
      requestId: "request-1",
      sourceId: "source-1",
      tabId: 2
    });
    assert.deepEqual(await harness.nextNativeMessage(), {
      type: "activate-tab",
      requestId: "request-1",
      sourceId: "source-1",
      tabId: 2
    });

    const routedResult = {
      type: "command-result",
      requestId: "request-1",
      command: "activate-tab",
      sourceId: "source-1",
      ok: true,
      result: {}
    };
    const originResult = harness.nextClientMessage(0);
    harness.sendNative(routedResult);
    assert.deepEqual(await originResult, routedResult);
    const otherConnection = await Promise.race([
      harness.nextClientMessage(1).then(() => "received"),
      new Promise((resolveTimeout) =>
        setTimeout(() => resolveTimeout("quiet"), 100)
      )
    ]);
    assert.equal(
      otherConnection,
      "quiet",
      "command results must go only to the origin connection"
    );

    // Any advertised phase 2 command is forwarded byte-for-byte, with its
    // command-specific fields intact.
    const closeCommand = {
      type: "close-tabs",
      requestId: "request-close",
      sourceId: "source-1",
      tabIds: [2, 5]
    };
    harness.sendClient(0, closeCommand);
    assert.deepEqual(await harness.nextNativeMessage(), closeCommand);

    const closeResult = {
      type: "command-result",
      requestId: "request-close",
      command: "close-tabs",
      sourceId: "source-1",
      ok: false,
      result: {
        tabs: [
          { tabId: 2, ok: true },
          {
            tabId: 5,
            ok: false,
            error: {
              code: "tab-not-found",
              message: "No tab with id 5.",
              retryable: false
            }
          }
        ]
      },
      error: {
        code: "partial-failure",
        message: "1 of 2 tabs failed.",
        retryable: false
      }
    };
    const closeOrigin = harness.nextClientMessage(0);
    harness.sendNative(closeResult);
    assert.deepEqual(await closeOrigin, closeResult);
  } finally {
    await harness.close();
  }
});

test("native host rejects commands for another source", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nostos-test-"));
  const harness = await startHarness(directory, 1);
  try {
    assert.deepEqual(await harness.nextNativeMessage(), { type: "host-ready" });
    harness.sendNative({
      type: "hello",
      role: "producer",
      protocol: { min: 1, max: 1 },
      client: { name: "nostos-extension", version: "4.6.0", instanceId: "e1" },
      source: { sourceId: "source-1" }
    });
    await harness.nextNativeMessage();
    await harness.nextClientMessage(0);

    harness.sendClient(0, {
      type: "activate-tab",
      requestId: "request-2",
      sourceId: "source-other",
      tabId: 2
    });
    assert.deepEqual(await harness.nextClientMessage(0), {
      type: "command-result",
      requestId: "request-2",
      command: "activate-tab",
      sourceId: "source-other",
      ok: false,
      error: {
        code: "source-disconnected",
        message: "Source source-other is not owned by this host.",
        retryable: true
      }
    });
  } finally {
    await harness.close();
  }
});

test("native host rejects incompatible producer protocol versions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nostos-test-"));
  const harness = await startHarness(directory, 1);
  try {
    assert.deepEqual(await harness.nextNativeMessage(), { type: "host-ready" });
    harness.sendNative({
      type: "hello",
      role: "producer",
      protocol: { min: 7, max: 9 },
      client: { name: "nostos-extension", version: "9.0.0", instanceId: "e1" },
      source: { sourceId: "source-9" }
    });
    const result = (await harness.nextNativeMessage()) as {
      type: string;
      ok: boolean;
      error?: { code: string };
    };
    assert.equal(result.type, "hello-result");
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "protocol-version-mismatch");
  } finally {
    await harness.close();
  }
});

test("native host exits after malformed Chrome input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nostos-test-"));
  const host = spawn(
    process.execPath,
    [resolve("src", "native-host.ts")],
    {
      env: {
        ...process.env,
        NOSTOS_SOCKET_PATH: join(directory, "missing.sock")
      },
      stdio: ["pipe", "pipe", "pipe"]
    }
  );

  const malformed = Buffer.alloc(5);
  malformed.writeUInt32LE(1, 0);
  malformed.write("{", 4);
  host.stdin.write(malformed);

  const exitCode = await new Promise<number | null>((resolveExit) => {
    host.once("exit", resolveExit);
  });
  await rm(directory, { recursive: true, force: true });
  assert.equal(exitCode, 1);
});

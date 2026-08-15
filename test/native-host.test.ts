import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  encodeNativeMessage,
  JsonLineDecoder,
  NativeMessageDecoder
} from "../src/protocol.js";

test("native host broadcasts snapshots and relays activation requests", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "nostos-test-"));
  const socketPaths = [
    join(directory, "cli.sock"),
    join(directory, "swift.sock")
  ];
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
    [resolve("dist", "src", "native-host.js")],
    {
      env: {
        ...process.env,
        NOSTOS_SOCKET_PATHS: socketPaths.join(delimiter)
      },
      stdio: ["pipe", "pipe", "pipe"]
    }
  );
  context.after(async () => {
    host.kill();
    for (const server of servers) {
      server.close();
    }
    await rm(directory, { recursive: true, force: true });
  });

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
  host.stdout.on("data", (chunk) => {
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
  assert.deepEqual(await nextNativeMessage(), { type: "host-ready" });
  const snapshot = {
    type: "tabs-snapshot",
    generatedAt: 1,
    activeTabId: 2,
    tabs: [
      {
        id: 2,
        windowId: 1,
        index: 0,
        active: true,
        pinned: false,
        title: "Current",
        url: "https://example.com",
        previewCapturedAt: 42,
        lastAccessed: 10
      }
    ]
  };

  const relayedSnapshots = clients.map((_, index) =>
    nextClientMessage(index)
  );
  host.stdin.write(encodeNativeMessage(snapshot));
  assert.deepEqual(await Promise.all(relayedSnapshots), [snapshot, snapshot]);

  const preview = {
    type: "tab-preview",
    tabId: 2,
    capturedAt: 42,
    dataUrl: "data:image/jpeg;base64,cHJldmlldw=="
  };
  const relayedPreviews = clients.map((_, index) =>
    nextClientMessage(index)
  );
  host.stdin.write(encodeNativeMessage(preview));
  assert.deepEqual(await Promise.all(relayedPreviews), [preview, preview]);

  const favicon = {
    type: "tab-favicon",
    tabId: 2,
    pageUrl: "https://example.com",
    dataUrl: "data:image/png;base64,iVBORw0KGgo="
  };
  const relayedFavicons = clients.map((_, index) =>
    nextClientMessage(index)
  );
  host.stdin.write(encodeNativeMessage(favicon));
  assert.deepEqual(await Promise.all(relayedFavicons), [favicon, favicon]);

  clients[1]?.write('{"type":"activate-tab","tabId":2}\n');
  assert.deepEqual(await nextNativeMessage(), {
    type: "activate-tab",
    tabId: 2
  });
});

test("native host exits after malformed Chrome input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nostos-test-"));
  const host = spawn(
    process.execPath,
    [resolve("dist", "src", "native-host.js")],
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

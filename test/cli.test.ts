import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  encodeJsonLine,
  JsonLineDecoder,
  type TabsSnapshot
} from "../src/protocol.js";

const cliPath = resolve("dist", "src", "cli.js");

const snapshot: TabsSnapshot = {
  type: "tabs-snapshot",
  generatedAt: 1,
  activeTabId: 5,
  tabs: [
    {
      id: 5,
      windowId: 1,
      index: 0,
      active: true,
      pinned: false,
      title: "Gmail",
      url: "https://mail.google.com/mail/u/0",
      lastAccessed: 20
    },
    {
      id: 9,
      windowId: 1,
      index: 1,
      active: false,
      pinned: false,
      title: "GitHub",
      url: "https://github.com/kevingyori/nostos",
      lastAccessed: 10
    }
  ]
};

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function startCli(
  args: string[],
  socketPath: string,
  env: Record<string, string> = {}
) {
  const child = spawn(process.execPath, [cliPath, ...args], {
    env: { ...process.env, NOSTOS_SOCKET_PATH: socketPath, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise<CliResult>((resolveDone) => {
    child.once("close", (code) => resolveDone({ code, stdout, stderr }));
  });
  return { child, done };
}

async function connectHost(socketPath: string): Promise<Socket> {
  const deadline = Date.now() + 3000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const socket = await new Promise<Socket>(
        (resolveConnect, rejectConnect) => {
          const candidate = createConnection(socketPath);
          candidate.once("connect", () => resolveConnect(candidate));
          candidate.once("error", (error) => {
            candidate.destroy();
            rejectConnect(error);
          });
        }
      );
      socket.on("error", () => socket.destroy());
      return socket;
    } catch (error) {
      lastError = error;
      await delay(20);
    }
  }
  throw new Error(`Fake host could not connect: ${String(lastError)}`);
}

function messageReader(socket: Socket): () => Promise<unknown> {
  const decoder = new JsonLineDecoder();
  const queued: unknown[] = [];
  const waiters: Array<(message: unknown) => void> = [];
  socket.on("data", (chunk: Buffer) => {
    for (const message of decoder.push(chunk)) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter(message);
      } else {
        queued.push(message);
      }
    }
  });
  return () => {
    const message = queued.shift();
    if (message !== undefined) {
      return Promise.resolve(message);
    }
    return new Promise<unknown>((resolveMessage) => {
      waiters.push(resolveMessage);
    });
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function tempSocket(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "nostos-cli-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "cli.sock");
}

test("list prints tabs by recency with the active tab marked", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["list"], socketPath);
  const host = await connectHost(socketPath);
  host.write(encodeJsonLine(snapshot));

  const result = await cli.done;
  host.destroy();
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.equal(
    result.stdout,
    "* 1  Gmail (mail.google.com)\n  2  GitHub (github.com)\n"
  );
});

test("list --json prints the whole snapshot", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["list", "--json"], socketPath);
  const host = await connectHost(socketPath);
  host.write(encodeJsonLine(snapshot));

  const result = await cli.done;
  host.destroy();
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), snapshot);
});

test("switch activates the tab at the given list number", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["switch", "2"], socketPath);
  const host = await connectHost(socketPath);
  const nextMessage = messageReader(host);
  host.write(encodeJsonLine(snapshot));

  assert.deepEqual(await nextMessage(), { type: "activate-tab", tabId: 9 });
  host.write(
    encodeJsonLine({ type: "activation-result", tabId: 9, ok: true })
  );

  const result = await cli.done;
  host.destroy();
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "Switched to GitHub (github.com)\n");
});

test("switch falls back to a tab id when the number is out of range", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["switch", "5"], socketPath);
  const host = await connectHost(socketPath);
  const nextMessage = messageReader(host);
  host.write(encodeJsonLine(snapshot));

  assert.deepEqual(await nextMessage(), { type: "activate-tab", tabId: 5 });
  host.write(
    encodeJsonLine({ type: "activation-result", tabId: 5, ok: true })
  );

  const result = await cli.done;
  host.destroy();
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "Switched to Gmail (mail.google.com)\n");
});

test("switch reports ambiguous text matches", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["switch", "g"], socketPath);
  const host = await connectHost(socketPath);
  host.write(encodeJsonLine(snapshot));

  const result = await cli.done;
  host.destroy();
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /"g" matches 2 tabs/);
  assert.match(result.stderr, /1  Gmail \(mail\.google\.com\)/);
  assert.match(result.stderr, /2  GitHub \(github\.com\)/);
});

test("switch reports a failed activation", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["switch", "1"], socketPath);
  const host = await connectHost(socketPath);
  const nextMessage = messageReader(host);
  host.write(encodeJsonLine(snapshot));

  assert.deepEqual(await nextMessage(), { type: "activate-tab", tabId: 5 });
  host.write(
    encodeJsonLine({
      type: "activation-result",
      tabId: 5,
      ok: false,
      error: "No tab with id 5."
    })
  );

  const result = await cli.done;
  host.destroy();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No tab with id 5\./);
});

test("a silent connection does not displace the host mid-switch", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["switch", "1"], socketPath);
  const host = await connectHost(socketPath);
  const nextMessage = messageReader(host);
  host.write(encodeJsonLine(snapshot));

  assert.deepEqual(await nextMessage(), { type: "activate-tab", tabId: 5 });

  const silent = await connectHost(socketPath);
  host.write(
    encodeJsonLine({ type: "activation-result", tabId: 5, ok: true })
  );

  const result = await cli.done;
  silent.destroy();
  host.destroy();
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "Switched to Gmail (mail.google.com)\n");
});

test("commands fail when Chrome is not connected", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["list"], socketPath, { NOSTOS_TIMEOUT_MS: "200" });

  const result = await cli.done;
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Chrome is not connected/);
});

test("help prints usage without a connection", async (context) => {
  const socketPath = await tempSocket(context);
  const cli = startCli(["--help"], socketPath, { NOSTOS_TIMEOUT_MS: "200" });

  const result = await cli.done;
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Usage:/);
  assert.match(result.stdout, /nostos switch <selector>/);
});

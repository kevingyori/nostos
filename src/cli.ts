import {
  createConnection,
  createServer,
  type Server,
  type Socket
} from "node:net";
import { unlink } from "node:fs/promises";
import {
  encodeJsonLine,
  isActivationResult,
  isTabsSnapshot,
  JsonLineDecoder,
  type ActivationResult,
  type TabSummary,
  type TabsSnapshot
} from "./protocol.js";
import { getSocketPath } from "./socket-path.js";

const DEFAULT_TIMEOUT_MS = 3000;
const SOCKET_RETRY_MS = 100;

const socketPath = getSocketPath();
const timeoutMs =
  positiveNumber(process.env.NOSTOS_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS;

const HELP = `Nostos tab switcher

Usage:
  nostos list [--json]
  nostos switch <selector> [--id]

Commands:
  list                 List open tabs, most recently used first
  switch <selector>    Activate a tab

Selectors:
  2                    Tab numbered 2 in "nostos list" output
  47                   A tab id when it is not a valid list number
  gmail                A tab whose title or URL contains "gmail"

Options:
  --json               Print the full snapshot as JSON (list only)
  --id                 Treat the selector as a tab id
  -h, --help           Show this help
`;

class CliError extends Error {}

type Command =
  | { name: "help" }
  | { name: "list"; json: boolean }
  | { name: "switch"; selector: string; forceId: boolean };

class Bridge {
  private readonly snapshotWaiters = new Set<() => void>();
  private readonly activationWaiters = new Map<
    number,
    (result: ActivationResult) => void
  >();
  private readonly connections = new Set<Socket>();
  private server: Server | null = null;
  private socket: Socket | null = null;
  private snapshot: TabsSnapshot | null = null;
  private error: Error | null = null;

  async connect(): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.server) {
      const server = createServer((socket) => this.accept(socket));
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(socketPath, resolve);
        });
        this.server = server;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
          throw error;
        }
        if (!(await socketIsActive())) {
          await unlinkIfExists(socketPath);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new CliError(
            "Another Nostos command is already running. Try again in a moment."
          );
        }
        await delay(SOCKET_RETRY_MS);
      }
    }
  }

  async waitForSnapshot(): Promise<TabsSnapshot> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.snapshot) {
        return this.snapshot;
      }
      if (this.error) {
        throw this.error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new CliError(
          "Chrome is not connected. Open Chrome with the Nostos extension, then try again."
        );
      }
      await this.waitForWake(remaining);
    }
  }

  async activate(tab: TabSummary): Promise<void> {
    const socket = this.socket;
    if (!socket?.writable) {
      throw new CliError(
        "Chrome disconnected before the tab could be activated."
      );
    }

    const pending = this.waitForActivation(tab.id);
    socket.write(encodeJsonLine({ type: "activate-tab", tabId: tab.id }));
    const result = await pending;
    if (!result.ok) {
      throw new CliError(
        `Chrome could not switch tabs: ${result.error ?? "unknown error"}`
      );
    }
  }

  async close(): Promise<void> {
    for (const connection of this.connections) {
      connection.destroy();
    }
    this.connections.clear();
    this.socket = null;
    const server = this.server;
    this.server = null;
    if (server) {
      try {
        await unlinkIfExists(socketPath);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  private accept(socket: Socket): void {
    this.connections.add(socket);
    const decoder = new JsonLineDecoder();
    socket.on("data", (chunk) => this.receive(socket, decoder, chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      this.connections.delete(socket);
      if (this.socket === socket) {
        this.socket = null;
      }
    });
  }

  private receive(
    socket: Socket,
    decoder: JsonLineDecoder,
    chunk: Buffer
  ): void {
    let messages: unknown[];
    try {
      messages = decoder.push(chunk);
    } catch (error) {
      this.error = new CliError(
        `The Nostos host sent invalid data: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      this.wakeSnapshotWaiters();
      socket.destroy();
      return;
    }

    for (const message of messages) {
      if (isTabsSnapshot(message)) {
        this.socket = socket;
        this.snapshot = message;
        this.wakeSnapshotWaiters();
      } else if (isActivationResult(message)) {
        const waiter = this.activationWaiters.get(message.tabId);
        if (waiter) {
          this.activationWaiters.delete(message.tabId);
          waiter(message);
        }
      }
    }
  }

  private waitForWake(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const waiter = (): void => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        this.snapshotWaiters.delete(waiter);
        resolve();
      }, ms);
      this.snapshotWaiters.add(waiter);
    });
  }

  private wakeSnapshotWaiters(): void {
    for (const waiter of this.snapshotWaiters) {
      waiter();
    }
    this.snapshotWaiters.clear();
  }

  private waitForActivation(tabId: number): Promise<ActivationResult> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.activationWaiters.delete(tabId);
        reject(
          new CliError(
            "Chrome did not answer the switch request. Is the extension still running?"
          )
        );
      }, timeoutMs);
      this.activationWaiters.set(tabId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }
}

function parseArgs(args: string[]): Command {
  if (args.length === 0) {
    return { name: "list", json: false };
  }

  const [first, ...rest] = args;
  if (first === "help" || first === "-h" || first === "--help") {
    return { name: "help" };
  }

  if (first === "list") {
    let json = false;
    for (const arg of rest) {
      if (arg === "--json") {
        json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { name: "help" };
      } else {
        throw new CliError(`Unknown option for "list": ${arg}`);
      }
    }
    return { name: "list", json };
  }

  if (first === "switch") {
    let forceId = false;
    const selectors: string[] = [];
    for (const arg of rest) {
      if (arg === "--id") {
        forceId = true;
      } else if (arg === "-h" || arg === "--help") {
        return { name: "help" };
      } else if (arg.startsWith("-")) {
        throw new CliError(`Unknown option for "switch": ${arg}`);
      } else {
        selectors.push(arg);
      }
    }
    if (selectors.length !== 1) {
      throw new CliError(
        '"switch" needs exactly one tab selector. Run "nostos --help" for usage.'
      );
    }
    return { name: "switch", selector: selectors[0]!, forceId };
  }

  throw new CliError(
    `Unknown command: ${first}. Run "nostos --help" for usage.`
  );
}

function resolveTab(
  snapshot: TabsSnapshot,
  selector: string,
  forceId: boolean
): TabSummary {
  const trimmed = selector.trim();
  if (trimmed.length === 0) {
    throw new CliError('"switch" needs a non-empty tab selector.');
  }

  const numeric = /^\d+$/.test(trimmed);
  if (forceId) {
    if (!numeric) {
      throw new CliError(`"${selector}" is not a tab id.`);
    }
    const id = Number(trimmed);
    const tab = snapshot.tabs.find((candidate) => candidate.id === id);
    if (!tab) {
      throw new CliError(`No open tab has id ${id}.`);
    }
    return tab;
  }

  if (numeric) {
    const number = Number(trimmed);
    const indexed = snapshot.tabs[number - 1];
    if (number >= 1 && indexed) {
      return indexed;
    }
    const byId = snapshot.tabs.find((candidate) => candidate.id === number);
    if (byId) {
      return byId;
    }
    throw new CliError(
      `There is no tab ${number}. Run "nostos list" to see the current tabs.`
    );
  }

  const needle = trimmed.toLowerCase();
  const matches = snapshot.tabs.filter((tab) =>
    `${tab.title}\n${tab.url}`.toLowerCase().includes(needle)
  );
  if (matches.length === 0) {
    throw new CliError(`No open tab matches "${selector}".`);
  }
  if (matches.length > 1) {
    const lines = matches.map((tab) => {
      const number = snapshot.tabs.indexOf(tab) + 1;
      return `  ${number}  ${tabTitle(tab)} (${displayHost(tab.url)})`;
    });
    throw new CliError(
      `"${selector}" matches ${matches.length} tabs:\n${lines.join("\n")}\n` +
        "Use a number from the list or narrow the text."
    );
  }
  return matches[0]!;
}

function printTabs(snapshot: TabsSnapshot): void {
  const width = String(snapshot.tabs.length).length;
  const lines = snapshot.tabs.map((tab, index) => {
    const marker = tab.id === snapshot.activeTabId ? "*" : " ";
    const number = String(index + 1).padStart(width);
    return `${marker} ${number}  ${tabTitle(tab)} (${displayHost(tab.url)})`;
  });
  if (lines.length > 0) {
    process.stdout.write(`${lines.join("\n")}\n`);
  }
}

function tabTitle(tab: TabSummary): string {
  const title = cleanText(tab.title).trim();
  return title.length > 0 ? title : "(untitled)";
}

function cleanText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

function displayHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname || parsed.protocol;
  } catch {
    return cleanText(url);
  }
}

async function runList(json: boolean): Promise<void> {
  const bridge = new Bridge();
  try {
    await bridge.connect();
    const snapshot = await bridge.waitForSnapshot();
    if (json) {
      process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    } else {
      printTabs(snapshot);
    }
  } finally {
    await bridge.close();
  }
}

async function runSwitch(selector: string, forceId: boolean): Promise<void> {
  const bridge = new Bridge();
  try {
    await bridge.connect();
    const snapshot = await bridge.waitForSnapshot();
    const tab = resolveTab(snapshot, selector, forceId);
    await bridge.activate(tab);
    process.stdout.write(
      `Switched to ${tabTitle(tab)} (${displayHost(tab.url)})\n`
    );
  } finally {
    await bridge.close();
  }
}

async function socketIsActive(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = createConnection(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
        resolve(false);
      } else {
        reject(error);
      }
    });
  });
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

function positiveNumber(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const command = parseArgs(process.argv.slice(2));
  if (command.name === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (command.name === "list") {
    return runList(command.json);
  }
  return runSwitch(command.selector, command.forceId);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `nostos: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
});

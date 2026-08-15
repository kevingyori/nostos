import { emitKeypressEvents } from "node:readline";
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
  type TabsSnapshot
} from "./protocol.js";
import {
  actionForKey,
  initialSelection,
  movedSelection
} from "./navigation.js";
import { getSocketPath } from "./socket-path.js";

const socketPath = getSocketPath();
const clients = new Set<Socket>();
const clientSnapshots = new Map<Socket, TabsSnapshot>();

let server: Server;
let sourceClient: Socket | null = null;
let snapshot: TabsSnapshot | null = null;
let selectedIndex = -1;
let status = "Waiting for Chrome...";
let shuttingDown = false;

function cleanText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

function displayUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.hostname || url.protocol;
  } catch {
    return value;
  }
}

function render(): void {
  const lines = [
    "Nostos tab switcher",
    "Up/k: previous  Down/j: next  Right/Space: switch  q: quit",
    ""
  ];

  if (!snapshot) {
    lines.push(status);
  } else if (snapshot.tabs.length === 0) {
    lines.push("Chrome reported no open tabs.");
  } else {
    lines.push(`${snapshot.tabs.length} tabs - ${status}`, "");
    snapshot.tabs.forEach((tab, index) => {
      const selection = index === selectedIndex ? ">" : " ";
      const active = tab.id === snapshot?.activeTabId ? "*" : " ";
      lines.push(
        `${selection}${active} ${cleanText(tab.title)} (${cleanText(
          displayUrl(tab.url)
        )})`
      );
    });
  }

  process.stdout.write(`\u001b[2J\u001b[H${lines.join("\n")}\n`);
}

function acceptSnapshot(client: Socket, nextSnapshot: TabsSnapshot): void {
  clientSnapshots.delete(client);
  clientSnapshots.set(client, nextSnapshot);
  if (sourceClient && sourceClient !== client) {
    return;
  }

  const activeTabChanged =
    snapshot?.activeTabId !== nextSnapshot.activeTabId;
  const selectedTabId = snapshot?.tabs[selectedIndex]?.id;

  sourceClient = client;
  snapshot = nextSnapshot;
  if (
    activeTabChanged ||
    selectedTabId === undefined ||
    !nextSnapshot.tabs.some((tab) => tab.id === selectedTabId)
  ) {
    selectedIndex = initialSelection(nextSnapshot);
  } else {
    selectedIndex = nextSnapshot.tabs.findIndex(
      (tab) => tab.id === selectedTabId
    );
  }
  status = "Connected to Chrome";
  render();
}

function acceptClient(client: Socket): void {
  clients.add(client);
  const decoder = new JsonLineDecoder();

  client.on("data", (chunk) => {
    try {
      for (const message of decoder.push(chunk)) {
        if (isTabsSnapshot(message)) {
          acceptSnapshot(client, message);
        } else if (
          isActivationResult(message) &&
          sourceClient === client
        ) {
          status = message.ok
            ? `Switched to tab ${message.tabId}`
            : `Switch failed: ${message.error ?? "unknown error"}`;
          render();
        }
      }
    } catch (error) {
      status = `Bridge sent invalid data: ${
        error instanceof Error ? error.message : String(error)
      }`;
      render();
      client.destroy();
    }
  });
  client.on("close", () => {
    clients.delete(client);
    clientSnapshots.delete(client);
    if (sourceClient === client) {
      sourceClient = null;
      const replacement = [...clientSnapshots.entries()].at(-1);
      if (replacement) {
        acceptSnapshot(...replacement);
      } else {
        snapshot = null;
        selectedIndex = -1;
        status = "Chrome disconnected; waiting to reconnect...";
        render();
      }
    }
  });
  client.on("error", (error) => {
    status = `Bridge connection failed: ${error.message}`;
    render();
  });
}

function activateSelection(): void {
  const tab = snapshot?.tabs[selectedIndex];
  if (!tab || !sourceClient?.writable) {
    status = "Chrome is not connected.";
    render();
    return;
  }

  sourceClient.write(encodeJsonLine({ type: "activate-tab", tabId: tab.id }));
  status = `Switching to ${cleanText(tab.title)}...`;
  render();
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

async function prepareSocket(): Promise<void> {
  if (await socketIsActive()) {
    throw new Error("Another Nostos CLI is already running.");
  }

  try {
    await unlink(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
  for (const client of clients) {
    client.destroy();
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    await unlink(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(error);
      exitCode = 1;
    }
  }

  process.stdout.write("\u001b[2J\u001b[H");
  process.exit(exitCode);
}

async function main(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("The Nostos CLI must run in an interactive terminal.");
  }

  await prepareSocket();
  server = createServer(acceptClient);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("keypress", (text, key) => {
    const action = actionForKey(key?.name, text, key?.ctrl ?? false);
    if (action === "quit") {
      void shutdown();
    } else if (action === "previous" && snapshot) {
      selectedIndex = movedSelection(
        selectedIndex,
        -1,
        snapshot.tabs.length
      );
      render();
    } else if (action === "next" && snapshot) {
      selectedIndex = movedSelection(
        selectedIndex,
        1,
        snapshot.tabs.length
      );
      render();
    } else if (action === "activate") {
      activateSelection();
    }
  });

  process.on("SIGTERM", () => {
    void shutdown();
  });
  render();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

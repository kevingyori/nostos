import { createConnection, type Socket } from "node:net";
import {
  encodeJsonLine,
  encodeNativeMessage,
  isActivateTab,
  isTabFavicon,
  isTabPreview,
  isTabsSnapshot,
  JsonLineDecoder,
  NativeMessageDecoder
} from "./protocol.js";
import { getConsumerSocketPaths } from "./socket-path.js";

const RECONNECT_DELAY_MS = 250;
const nativeDecoder = new NativeMessageDecoder();

interface ConsumerConnection {
  socket: Socket | null;
  reconnectTimer: NodeJS.Timeout | null;
}

const consumers = new Map<string, ConsumerConnection>(
  getConsumerSocketPaths().map((socketPath) => [
    socketPath,
    { socket: null, reconnectTimer: null }
  ])
);
let latestSnapshot: unknown = null;
const latestPreviews = new Map<number, unknown>();
const latestFavicons = new Map<number, unknown>();

function exitWithError(message: string, error: unknown): never {
  console.error(message, error);
  for (const consumer of consumers.values()) {
    if (consumer.reconnectTimer) {
      clearTimeout(consumer.reconnectTimer);
    }
    consumer.socket?.destroy();
  }
  process.exit(1);
}

function scheduleConnection(socketPath: string): void {
  const consumer = consumers.get(socketPath);
  if (!consumer || consumer.socket || consumer.reconnectTimer) {
    return;
  }

  consumer.reconnectTimer = setTimeout(() => {
    consumer.reconnectTimer = null;
    connectToConsumer(socketPath);
  }, RECONNECT_DELAY_MS);
}

function connectToConsumer(socketPath: string): void {
  const consumer = consumers.get(socketPath);
  if (!consumer || consumer.socket) {
    return;
  }

  const socket = createConnection(socketPath);
  consumer.socket = socket;
  const lineDecoder = new JsonLineDecoder();

  socket.on("connect", () => {
    if (latestSnapshot) {
      socket.write(encodeJsonLine(latestSnapshot));
    }
    for (const preview of latestPreviews.values()) {
      socket.write(encodeJsonLine(preview));
    }
    for (const favicon of latestFavicons.values()) {
      socket.write(encodeJsonLine(favicon));
    }
  });
  socket.on("data", (chunk) => {
    try {
      for (const message of lineDecoder.push(chunk)) {
        if (isActivateTab(message)) {
          process.stdout.write(encodeNativeMessage(message));
        }
      }
    } catch (error) {
      console.error(
        `Nostos native host received an invalid consumer message from ${socketPath}.`,
        error
      );
      socket.destroy();
    }
  });
  socket.on("error", () => {
    socket.destroy();
  });
  socket.on("close", () => {
    if (consumer.socket === socket) {
      consumer.socket = null;
      scheduleConnection(socketPath);
    }
  });
}

process.stdin.on("data", (chunk: Buffer) => {
  try {
    for (const message of nativeDecoder.push(chunk)) {
      if (isTabsSnapshot(message)) {
        latestSnapshot = message;
        const currentPreviewIds = new Set(
          message.tabs
            .filter((tab) => tab.previewCapturedAt !== undefined)
            .map((tab) => tab.id)
        );
        for (const tabId of latestPreviews.keys()) {
          if (!currentPreviewIds.has(tabId)) {
            latestPreviews.delete(tabId);
          }
        }
        const currentTabs = new Map(
          message.tabs.map((tab) => [tab.id, tab.url])
        );
        for (const [tabId, favicon] of latestFavicons) {
          if (
            !isTabFavicon(favicon)
            || currentTabs.get(tabId) !== favicon.pageUrl
          ) {
            latestFavicons.delete(tabId);
          }
        }
      } else if (isTabPreview(message)) {
        latestPreviews.set(message.tabId, message);
      } else if (isTabFavicon(message)) {
        latestFavicons.set(message.tabId, message);
      }
      const encodedMessage = encodeJsonLine(message);
      for (const consumer of consumers.values()) {
        if (consumer.socket?.writable) {
          consumer.socket.write(encodedMessage);
        }
      }
    }
  } catch (error) {
    exitWithError(
      "Nostos native host received an invalid Chrome message.",
      error
    );
  }
});

process.stdin.on("end", () => {
  for (const consumer of consumers.values()) {
    consumer.socket?.destroy();
  }
  process.exit(0);
});

process.stdout.on("error", (error) => {
  exitWithError("Nostos native host could not reply to Chrome.", error);
});

process.stdout.write(encodeNativeMessage({ type: "host-ready" }));
for (const socketPath of consumers.keys()) {
  connectToConsumer(socketPath);
}

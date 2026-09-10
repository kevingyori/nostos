import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import {
  BoundedLineQueue,
  CLIENT_PROTOCOL,
  encodeJsonLine,
  encodeNativeMessage,
  isActivateTab,
  isActivationResult,
  isCommandResult,
  isHello,
  isHelloResult,
  isTabFavicon,
  isTabPreview,
  isTabsSnapshot,
  JsonLineDecoder,
  NativeMessageDecoder,
  negotiateVersion,
  NOSTOS_VERSION,
  PROTOCOL_LIMITS,
  protocolError,
  type Hello,
  type ProtocolError,
  type TabFavicon,
  type TabPreview,
  type TabsSnapshot
} from "./protocol.js";
import { getConsumerSocketPaths } from "./socket-path.js";

const RECONNECT_DELAY_MS = 250;
const APP_HELLO_TIMEOUT_MS = 500;
const HOST_CLIENT_NAME = "nostos-native-host";
const HOST_INSTANCE_ID = randomUUID();

interface Producer {
  sourceId: string;
  profileId?: string;
  extensionVersion?: string;
  version: number;
  legacy: boolean;
}

interface AppConnection {
  socket: Socket | null;
  reconnectTimer: NodeJS.Timeout | null;
  decoder: JsonLineDecoder | null;
  queue: BoundedLineQueue | null;
  draining: boolean;
  helloState: "unknown" | "versioned" | "legacy";
  version: number | null;
  producerHelloSent: boolean;
  helloTimeout: NodeJS.Timeout | null;
  pending: Set<string>;
}

const nativeDecoder = new NativeMessageDecoder();
const consumers = new Map<string, AppConnection>(
  getConsumerSocketPaths().map((socketPath) => [
    socketPath,
    {
      socket: null,
      reconnectTimer: null,
      decoder: null,
      queue: null,
      draining: false,
      helloState: "unknown",
      version: null,
      producerHelloSent: false,
      helloTimeout: null,
      pending: new Set<string>()
    }
  ])
);

let producer: Producer | null = null;
let latestSnapshot: TabsSnapshot | null = null;
const latestPreviews = new Map<number, TabPreview>();
const latestFavicons = new Map<number, TabFavicon>();
const pendingCommands = new Map<string, AppConnection>();

function exitWithError(message: string, error: unknown): never {
  console.error(message, error);
  for (const connection of consumers.values()) {
    if (connection.reconnectTimer) {
      clearTimeout(connection.reconnectTimer);
    }
    if (connection.helloTimeout) {
      clearTimeout(connection.helloTimeout);
    }
    connection.socket?.destroy();
  }
  process.exit(1);
}

function scheduleConnection(socketPath: string): void {
  const connection = consumers.get(socketPath);
  if (!connection || connection.socket || connection.reconnectTimer) {
    return;
  }

  connection.reconnectTimer = setTimeout(() => {
    connection.reconnectTimer = null;
    connectToConsumer(socketPath);
  }, RECONNECT_DELAY_MS);
}

function connectToConsumer(socketPath: string): void {
  const connection = consumers.get(socketPath);
  if (!connection || connection.socket) {
    return;
  }

  const socket = createConnection(socketPath);
  connection.socket = socket;
  connection.decoder = new JsonLineDecoder();
  connection.queue = new BoundedLineQueue();
  connection.draining = false;
  connection.helloState = "unknown";
  connection.version = null;
  connection.producerHelloSent = false;
  connection.pending.clear();

  socket.on("drain", () => {
    connection.draining = false;
    flushConnection(connection);
  });
  socket.on("data", (chunk) => {
    try {
      for (const message of connection.decoder?.push(chunk) ?? []) {
        handleAppMessage(connection, socketPath, message);
      }
    } catch (error) {
      console.error(
        `Nostos native host received an invalid app message from ${socketPath}.`,
        error
      );
      socket.destroy();
    }
  });
  socket.on("error", () => {
    socket.destroy();
  });
  socket.on("close", () => {
    if (connection.socket !== socket) {
      return;
    }
    connection.socket = null;
    connection.queue?.clear();
    connection.queue = null;
    connection.decoder = null;
    connection.draining = false;
    if (connection.helloTimeout) {
      clearTimeout(connection.helloTimeout);
      connection.helloTimeout = null;
    }
    for (const requestId of connection.pending) {
      pendingCommands.delete(requestId);
    }
    connection.pending.clear();
    scheduleConnection(socketPath);
  });

  if (producer) {
    sendProducerHello(connection);
    replayState(connection);
  }
}

function sendLine(
  connection: AppConnection,
  line: string,
  options: { priority?: "urgent" | "normal"; coalesceKey?: string } = {}
): void {
  const queue = connection.queue;
  if (!queue || !connection.socket?.writable) {
    return;
  }
  const result = queue.enqueue(line, options);
  if (result === "overflow") {
    console.error(
      "Nostos native host disconnected a slow app connection that exceeded its queue."
    );
    connection.socket.destroy();
    return;
  }
  flushConnection(connection);
}

function flushConnection(connection: AppConnection): void {
  const queue = connection.queue;
  const socket = connection.socket;
  if (!queue || !socket || connection.draining) {
    return;
  }
  while (true) {
    const line = queue.shift();
    if (line === undefined) {
      return;
    }
    if (!socket.write(line)) {
      connection.draining = true;
      return;
    }
  }
}

function producerSource(): {
  sourceId: string;
  profileId?: string;
  extensionVersion?: string;
} {
  const source: {
    sourceId: string;
    profileId?: string;
    extensionVersion?: string;
  } = { sourceId: producer?.sourceId ?? randomUUID() };
  if (producer?.profileId !== undefined) {
    source.profileId = producer.profileId;
  }
  if (producer?.extensionVersion !== undefined) {
    source.extensionVersion = producer.extensionVersion;
  }
  return source;
}

function sendProducerHello(connection: AppConnection): void {
  if (
    connection.producerHelloSent ||
    !connection.socket ||
    !producer
  ) {
    return;
  }
  connection.producerHelloSent = true;

  const hello: Hello = {
    type: "hello",
    role: "producer",
    protocol: producer.legacy ? { min: 0, max: 0 } : CLIENT_PROTOCOL,
    client: {
      name: HOST_CLIENT_NAME,
      version: NOSTOS_VERSION,
      instanceId: HOST_INSTANCE_ID
    },
    source: producerSource(),
    publish: ["tabs-snapshot", "tab-preview", "tab-favicon"],
    commands: ["activate-tab"]
  };
  sendLine(connection, encodeJsonLine(hello), { priority: "urgent" });

  connection.helloTimeout = setTimeout(() => {
    connection.helloTimeout = null;
    if (connection.helloState === "unknown") {
      // An app that does not answer hello is speaking version 0.
      connection.helloState = "legacy";
    }
  }, APP_HELLO_TIMEOUT_MS);
  connection.helloTimeout.unref();
}

function replayState(connection: AppConnection): void {
  if (latestSnapshot) {
    sendLine(connection, encodeJsonLine(latestSnapshot), {
      priority: "normal",
      coalesceKey: "snapshot"
    });
  }
  for (const preview of latestPreviews.values()) {
    sendLine(connection, encodeJsonLine(preview), {
      priority: "normal",
      coalesceKey: `preview:${preview.tabId}`
    });
  }
  for (const favicon of latestFavicons.values()) {
    sendLine(connection, encodeJsonLine(favicon), {
      priority: "normal",
      coalesceKey: `favicon:${favicon.tabId}`
    });
  }
}

function replyCommandError(
  connection: AppConnection,
  requestId: string | undefined,
  tabId: number,
  sourceId: string,
  command: string,
  error: ProtocolError
): void {
  if (requestId === undefined) {
    sendLine(
      connection,
      encodeJsonLine({
        type: "activation-result",
        tabId,
        ok: false,
        error: error.message
      }),
      { priority: "urgent" }
    );
    return;
  }
  sendLine(
    connection,
    encodeJsonLine({
      type: "command-result",
      requestId,
      command,
      sourceId,
      ok: false,
      error
    }),
    { priority: "urgent" }
  );
}

function handleAppMessage(
  connection: AppConnection,
  socketPath: string,
  message: unknown
): void {
  if (isHelloResult(message)) {
    if (connection.helloTimeout) {
      clearTimeout(connection.helloTimeout);
      connection.helloTimeout = null;
    }
    if (message.ok) {
      connection.helloState = "versioned";
      connection.version = message.version ?? null;
    } else {
      connection.helloState = "legacy";
      connection.version = null;
    }
    return;
  }

  if (isActivateTab(message)) {
    if (!producer) {
      replyCommandError(
        connection,
        message.requestId,
        message.tabId,
        message.sourceId ?? "",
        "activate-tab",
        protocolError(
          "source-disconnected",
          "Chrome is not connected.",
          true
        )
      );
      return;
    }
    if (
      message.sourceId !== undefined &&
      message.sourceId !== producer.sourceId
    ) {
      replyCommandError(
        connection,
        message.requestId,
        message.tabId,
        message.sourceId,
        "activate-tab",
        protocolError(
          "source-disconnected",
          `Source ${message.sourceId} is not owned by this host.`,
          true
        )
      );
      return;
    }
    if (
      message.requestId !== undefined &&
      connection.pending.size >= PROTOCOL_LIMITS.maxInFlightCommands
    ) {
      replyCommandError(
        connection,
        message.requestId,
        message.tabId,
        producer.sourceId,
        "activate-tab",
        protocolError(
          "too-many-commands",
          "Too many commands are already in flight.",
          true
        )
      );
      return;
    }
    if (message.requestId !== undefined) {
      connection.pending.add(message.requestId);
      pendingCommands.set(message.requestId, connection);
    }
    process.stdout.write(encodeNativeMessage(message));
    return;
  }

  console.error(
    `Nostos native host ignored an unsupported app message from ${socketPath}.`
  );
}

function handleChromeMessage(message: unknown): void {
  if (isHello(message)) {
    if (message.role !== "producer") {
      console.error("Nostos native host ignored a non-producer hello.");
      return;
    }
    producer = {
      sourceId: message.source?.sourceId ?? randomUUID(),
      version: 1,
      legacy: false,
      ...(message.source?.profileId === undefined
        ? {}
        : { profileId: message.source.profileId }),
      ...(message.source?.extensionVersion === undefined
        ? {}
        : { extensionVersion: message.source.extensionVersion })
    };
    const version = negotiateVersion(message.protocol, CLIENT_PROTOCOL);
    if (version === null) {
      process.stdout.write(
        encodeNativeMessage({
          type: "hello-result",
          ok: false,
          error: protocolError(
            "protocol-version-mismatch",
            `The host supports protocol ${CLIENT_PROTOCOL.min}-${CLIENT_PROTOCOL.max}; the extension offered ${message.protocol.min}-${message.protocol.max}.`
          )
        })
      );
      return;
    }
    producer.version = version;
    process.stdout.write(
      encodeNativeMessage({
        type: "hello-result",
        ok: true,
        version,
        hubVersion: NOSTOS_VERSION,
        limits: PROTOCOL_LIMITS
      })
    );
    announceProducer();
    return;
  }

  if (
    isTabsSnapshot(message) ||
    isTabPreview(message) ||
    isTabFavicon(message)
  ) {
    if (!producer) {
      producer = {
        sourceId: randomUUID(),
        version: 0,
        legacy: true
      };
      announceProducer();
    }

    let relay: unknown = message;
    if (isTabsSnapshot(message)) {
      latestSnapshot = message;
      forgetStaleImages(message);
      relay = message;
    } else if (isTabPreview(message)) {
      latestPreviews.set(message.tabId, message);
    } else {
      latestFavicons.set(message.tabId, message);
    }
    broadcast(relay);
    return;
  }

  if (isCommandResult(message)) {
    const connection = pendingCommands.get(message.requestId);
    if (!connection) {
      return;
    }
    pendingCommands.delete(message.requestId);
    connection.pending.delete(message.requestId);
    sendLine(connection, encodeJsonLine(message), { priority: "urgent" });
    return;
  }

  if (isActivationResult(message)) {
    for (const connection of consumers.values()) {
      sendLine(connection, encodeJsonLine(message), { priority: "urgent" });
    }
    return;
  }
}

function announceProducer(): void {
  for (const connection of consumers.values()) {
    if (connection.socket) {
      sendProducerHello(connection);
      replayState(connection);
    }
  }
}

function broadcast(message: unknown): void {
  if (isTabsSnapshot(message)) {
    for (const connection of consumers.values()) {
      sendLine(connection, encodeJsonLine(message), {
        priority: "normal",
        coalesceKey: "snapshot"
      });
    }
    return;
  }

  if (isTabPreview(message)) {
    for (const connection of consumers.values()) {
      sendLine(connection, encodeJsonLine(message), {
        priority: "normal",
        coalesceKey: `preview:${message.tabId}`
      });
    }
    return;
  }

  if (isTabFavicon(message)) {
    for (const connection of consumers.values()) {
      sendLine(connection, encodeJsonLine(message), {
        priority: "normal",
        coalesceKey: `favicon:${message.tabId}`
      });
    }
    return;
  }

  for (const connection of consumers.values()) {
    sendLine(connection, encodeJsonLine(message), { priority: "normal" });
  }
}

function forgetStaleImages(snapshot: TabsSnapshot): void {
  const previewIds = new Set(
    snapshot.tabs
      .filter((tab) => tab.previewCapturedAt !== undefined)
      .map((tab) => tab.id)
  );
  for (const tabId of latestPreviews.keys()) {
    if (!previewIds.has(tabId)) {
      latestPreviews.delete(tabId);
    }
  }
  const currentTabs = new Map(snapshot.tabs.map((tab) => [tab.id, tab.url]));
  for (const [tabId, favicon] of latestFavicons) {
    if (currentTabs.get(tabId) !== favicon.pageUrl) {
      latestFavicons.delete(tabId);
    }
  }
}

process.stdin.on("data", (chunk: Buffer) => {
  try {
    for (const message of nativeDecoder.push(chunk)) {
      handleChromeMessage(message);
    }
  } catch (error) {
    exitWithError(
      "Nostos native host received an invalid Chrome message.",
      error
    );
  }
});

process.stdin.on("end", () => {
  for (const connection of consumers.values()) {
    connection.socket?.destroy();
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

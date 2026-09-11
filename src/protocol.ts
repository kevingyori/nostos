export const NATIVE_HOST_NAME = "com.nostos.switcher";
export const MAX_HOST_TO_CHROME_MESSAGE_BYTES = 1024 * 1024;
export const MAX_CHROME_TO_HOST_MESSAGE_BYTES = 64 * 1024 * 1024;
export const MAX_JSON_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_CONNECTION_QUEUE_BYTES = 16 * 1024 * 1024;
export const MAX_IN_FLIGHT_COMMANDS = 64;

// Version 1 is the hello protocol. The range exists for future evolution;
// there is no version 0 translation.
export const PROTOCOL_VERSION = 1;
export const PROTOCOL_RANGE = { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION };
export const NOSTOS_VERSION = "4.6.0";

export type MessagePriority = "urgent" | "normal";

export interface ProtocolRange {
  min: number;
  max: number;
}

export interface ProtocolLimits {
  maxLineBytes: number;
  maxInFlightCommands: number;
}

export interface ProtocolError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface SourceInfo {
  sourceId: string;
  profileId?: string;
  extensionVersion?: string;
}

export interface ClientInfo {
  name: string;
  version: string;
  instanceId: string;
}

export interface Hello {
  type: "hello";
  role: "cli" | "producer";
  protocol: ProtocolRange;
  client: ClientInfo;
  source?: SourceInfo;
  receive?: string[];
  publish?: string[];
  commands?: string[];
}

export interface HelloResult {
  type: "hello-result";
  ok: boolean;
  version?: number;
  hubVersion?: string;
  limits?: ProtocolLimits;
  error?: ProtocolError;
}

export interface TabSummary {
  id: number;
  windowId: number;
  index: number;
  active: boolean;
  pinned: boolean;
  groupId?: number | null;
  muted?: boolean;
  audible?: boolean;
  discarded?: boolean;
  title: string;
  url: string;
  favIconUrl?: string;
  previewCapturedAt?: number;
  lastAccessed: number;
}

export interface TabGroup {
  id: number;
  windowId: number;
  title: string;
  color: string;
  collapsed: boolean;
}

export interface TabsSnapshot {
  type: "tabs-snapshot";
  sourceId: string;
  profileId: string;
  revision: number;
  generatedAt: number;
  activeTabId: number | null;
  groups?: TabGroup[];
  tabs: TabSummary[];
}

export interface ActivateTab {
  type: "activate-tab";
  requestId: string;
  sourceId: string;
  tabId: number;
}

export const SUPPORTED_COMMANDS = [
  "activate-tab",
  "close-tabs",
  "create-group",
  "add-to-group",
  "move-tabs",
  "move-group",
  "ungroup-tabs",
  "update-group",
  "update-tabs"
] as const;

export type CommandType = (typeof SUPPORTED_COMMANDS)[number];

/// The routing envelope every phase 2 command shares. Command-specific
/// fields are opaque to the host and forwarded unchanged.
export interface CommandMessage {
  type: CommandType;
  requestId: string;
  sourceId: string;
}

export interface CommandResult {
  type: "command-result";
  requestId: string;
  command: string;
  sourceId: string;
  ok: boolean;
  result?: unknown;
  error?: ProtocolError;
}

export interface TabPreview {
  type: "tab-preview";
  tabId: number;
  capturedAt: number;
  dataUrl: string;
}

export interface TabFavicon {
  type: "tab-favicon";
  tabId: number;
  pageUrl: string;
  dataUrl: string;
}

export type ExtensionMessage =
  | Hello
  | TabsSnapshot
  | CommandResult
  | TabPreview
  | TabFavicon;

export type AppMessage =
  | HelloResult
  | ActivateTab
  | TabsSnapshot
  | TabPreview
  | TabFavicon;

export const PROTOCOL_LIMITS: ProtocolLimits = {
  maxLineBytes: MAX_JSON_LINE_BYTES,
  maxInFlightCommands: MAX_IN_FLIGHT_COMMANDS
};

export function protocolError(
  code: string,
  message: string,
  retryable = false
): ProtocolError {
  return { code, message, retryable };
}

export function negotiateVersion(
  remote: ProtocolRange,
  local: ProtocolRange = PROTOCOL_RANGE
): number | null {
  const version = Math.min(remote.max, local.max);
  if (version < Math.max(remote.min, local.min)) {
    return null;
  }
  return version;
}

export class NativeMessageDecoder {
  private buffered = Buffer.alloc(0);

  constructor(
    private readonly maxMessageBytes = MAX_CHROME_TO_HOST_MESSAGE_BYTES
  ) {}

  push(chunk: Buffer): unknown[] {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    const messages: unknown[] = [];

    while (this.buffered.length >= 4) {
      const messageLength = this.buffered.readUInt32LE(0);
      if (messageLength > this.maxMessageBytes) {
        throw new Error(
          `Native message is ${messageLength} bytes; maximum is ${this.maxMessageBytes}.`
        );
      }
      if (this.buffered.length < messageLength + 4) {
        break;
      }

      const payload = this.buffered.subarray(4, messageLength + 4);
      messages.push(JSON.parse(payload.toString("utf8")));
      this.buffered = this.buffered.subarray(messageLength + 4);
    }

    return messages;
  }
}

export class JsonLineDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  constructor(private readonly maxLineBytes = MAX_JSON_LINE_BYTES) {}

  push(chunk: Buffer): unknown[] {
    this.buffered =
      this.buffered.length === 0
        ? chunk
        : Buffer.concat([this.buffered, chunk]);
    const messages: unknown[] = [];

    while (true) {
      const newlineIndex = this.buffered.indexOf(0x0a);
      if (newlineIndex === -1) {
        if (this.buffered.length > this.maxLineBytes) {
          throw new Error(
            `JSON line is ${this.buffered.length} bytes without a newline; maximum is ${this.maxLineBytes}.`
          );
        }
        return messages;
      }
      if (newlineIndex > this.maxLineBytes) {
        throw new Error(
          `JSON line is ${newlineIndex} bytes; maximum is ${this.maxLineBytes}.`
        );
      }

      // A newline byte can never appear inside a UTF-8 multibyte sequence,
      // so every complete line decodes cleanly even when chunks split
      // characters apart.
      const line = this.buffered.subarray(0, newlineIndex);
      this.buffered = this.buffered.subarray(newlineIndex + 1);
      if (line.length > 0) {
        const text = line.toString("utf8");
        if (text.trim().length > 0) {
          messages.push(JSON.parse(text));
        }
      }
    }
  }
}

interface QueueItem {
  line: string;
  bytes: number;
  coalesceKey?: string;
  stale: boolean;
}

/**
 * A bounded FIFO with two priority classes and optional coalescing.
 * Urgent lines (commands, results, handshakes) are dequeued before normal
 * lines (snapshots, images). An enqueue with a coalesceKey replaces the
 * queued line for that key, so replaceable state never queues up behind
 * itself.
 */
export class BoundedLineQueue {
  private urgent: QueueItem[] = [];
  private normal: QueueItem[] = [];
  private keyed = new Map<string, QueueItem>();
  private queuedBytes = 0;

  constructor(private readonly maxBytes = MAX_CONNECTION_QUEUE_BYTES) {}

  get bytes(): number {
    return this.queuedBytes;
  }

  get length(): number {
    return this.urgent.length + this.normal.length;
  }

  enqueue(
    line: string,
    options: { priority?: MessagePriority; coalesceKey?: string } = {}
  ): "queued" | "replaced" | "overflow" {
    const bytes = Buffer.byteLength(line);
    const coalesceKey = options.coalesceKey;
    let replaced = false;
    if (coalesceKey !== undefined) {
      const existing = this.keyed.get(coalesceKey);
      if (existing) {
        existing.stale = true;
        this.queuedBytes -= existing.bytes;
        replaced = true;
      }
    }
    if (this.queuedBytes + bytes > this.maxBytes) {
      return "overflow";
    }

    const item: QueueItem = {
      line,
      bytes,
      stale: false,
      ...(coalesceKey === undefined ? {} : { coalesceKey })
    };
    if (options.priority === "urgent") {
      this.urgent.push(item);
    } else {
      this.normal.push(item);
    }
    this.queuedBytes += bytes;
    if (coalesceKey !== undefined) {
      this.keyed.set(coalesceKey, item);
    }
    return replaced ? "replaced" : "queued";
  }

  shift(): string | undefined {
    const item = this.shiftItem(this.urgent) ?? this.shiftItem(this.normal);
    if (!item) {
      return undefined;
    }
    this.queuedBytes -= item.bytes;
    if (item.coalesceKey !== undefined) {
      this.keyed.delete(item.coalesceKey);
    }
    return item.line;
  }

  clear(): void {
    this.urgent = [];
    this.normal = [];
    this.keyed.clear();
    this.queuedBytes = 0;
  }

  private shiftItem(items: QueueItem[]): QueueItem | undefined {
    while (items.length > 0) {
      const item = items.shift();
      if (item !== undefined && !item.stale) {
        return item;
      }
    }
    return undefined;
  }
}

export function encodeNativeMessage(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  if (payload.length > MAX_HOST_TO_CHROME_MESSAGE_BYTES) {
    throw new Error(
      `Native message is ${payload.length} bytes; maximum is ${MAX_HOST_TO_CHROME_MESSAGE_BYTES}.`
    );
  }

  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

export function encodeJsonLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

export function isHello(message: unknown): message is Hello {
  if (
    !isRecord(message) ||
    message.type !== "hello" ||
    (message.role !== "cli" && message.role !== "producer")
  ) {
    return false;
  }
  if (!isProtocolRange(message.protocol) || !isClientInfo(message.client)) {
    return false;
  }
  if (message.role === "producer" && !isSourceInfo(message.source)) {
    return false;
  }
  if (message.source !== undefined && !isSourceInfo(message.source)) {
    return false;
  }
  return (
    (message.receive === undefined || isStringArray(message.receive)) &&
    (message.publish === undefined || isStringArray(message.publish)) &&
    (message.commands === undefined || isStringArray(message.commands))
  );
}

export function isHelloResult(message: unknown): message is HelloResult {
  if (
    !isRecord(message) ||
    message.type !== "hello-result" ||
    typeof message.ok !== "boolean"
  ) {
    return false;
  }
  if (!message.ok) {
    return isProtocolError(message.error);
  }
  return (
    Number.isInteger(message.version) &&
    typeof message.hubVersion === "string" &&
    isProtocolLimits(message.limits)
  );
}

export function isTabsSnapshot(message: unknown): message is TabsSnapshot {
  if (!isRecord(message) || message.type !== "tabs-snapshot") {
    return false;
  }

  return (
    typeof message.sourceId === "string" &&
    typeof message.profileId === "string" &&
    Number.isInteger(message.revision) &&
    typeof message.generatedAt === "number" &&
    (message.activeTabId === null ||
      Number.isInteger(message.activeTabId)) &&
    (message.groups === undefined ||
      (Array.isArray(message.groups) &&
        message.groups.every(isTabGroup))) &&
    Array.isArray(message.tabs) &&
    message.tabs.every(isTabSummary)
  );
}

export function isCommand(message: unknown): message is CommandMessage {
  return (
    isRecord(message) &&
    typeof message.type === "string" &&
    (SUPPORTED_COMMANDS as readonly string[]).includes(message.type) &&
    typeof message.requestId === "string" &&
    typeof message.sourceId === "string"
  );
}

export function isCommandResult(message: unknown): message is CommandResult {
  if (
    !isRecord(message) ||
    message.type !== "command-result" ||
    typeof message.requestId !== "string" ||
    typeof message.command !== "string" ||
    typeof message.sourceId !== "string" ||
    typeof message.ok !== "boolean"
  ) {
    return false;
  }
  return message.ok || isProtocolError(message.error);
}

export function isTabPreview(message: unknown): message is TabPreview {
  return (
    isRecord(message) &&
    message.type === "tab-preview" &&
    Number.isInteger(message.tabId) &&
    typeof message.capturedAt === "number" &&
    typeof message.dataUrl === "string"
  );
}

export function isTabFavicon(message: unknown): message is TabFavicon {
  return (
    isRecord(message) &&
    message.type === "tab-favicon" &&
    Number.isInteger(message.tabId) &&
    typeof message.pageUrl === "string" &&
    typeof message.dataUrl === "string"
  );
}

function isProtocolRange(value: unknown): value is ProtocolRange {
  return (
    isRecord(value) &&
    Number.isInteger(value.min) &&
    Number.isInteger(value.max) &&
    (value.min as number) >= 0 &&
    (value.max as number) >= (value.min as number)
  );
}

function isProtocolLimits(value: unknown): value is ProtocolLimits {
  return (
    isRecord(value) &&
    Number.isInteger(value.maxLineBytes) &&
    Number.isInteger(value.maxInFlightCommands)
  );
}

export function isProtocolError(value: unknown): value is ProtocolError {
  return (
    isRecord(value) &&
    typeof value.code === "string" &&
    typeof value.message === "string" &&
    typeof value.retryable === "boolean"
  );
}

function isClientInfo(value: unknown): value is ClientInfo {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.version === "string" &&
    typeof value.instanceId === "string"
  );
}

function isSourceInfo(value: unknown): value is SourceInfo {
  return (
    isRecord(value) &&
    typeof value.sourceId === "string" &&
    (value.profileId === undefined || typeof value.profileId === "string") &&
    (value.extensionVersion === undefined ||
      typeof value.extensionVersion === "string")
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isTabSummary(tab: unknown): tab is TabSummary {
  return (
    isRecord(tab) &&
    Number.isInteger(tab.id) &&
    Number.isInteger(tab.windowId) &&
    Number.isInteger(tab.index) &&
    typeof tab.active === "boolean" &&
    typeof tab.pinned === "boolean" &&
    (tab.groupId === undefined ||
      tab.groupId === null ||
      Number.isInteger(tab.groupId)) &&
    (tab.muted === undefined || typeof tab.muted === "boolean") &&
    (tab.audible === undefined || typeof tab.audible === "boolean") &&
    (tab.discarded === undefined || typeof tab.discarded === "boolean") &&
    typeof tab.title === "string" &&
    typeof tab.url === "string" &&
    (tab.favIconUrl === undefined || typeof tab.favIconUrl === "string") &&
    (
      tab.previewCapturedAt === undefined
      || typeof tab.previewCapturedAt === "number"
    ) &&
    typeof tab.lastAccessed === "number"
  );
}

export function isTabGroup(group: unknown): group is TabGroup {
  return (
    isRecord(group) &&
    Number.isInteger(group.id) &&
    Number.isInteger(group.windowId) &&
    typeof group.title === "string" &&
    typeof group.color === "string" &&
    typeof group.collapsed === "boolean"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export const NATIVE_HOST_NAME = "com.nostos.switcher";
export const MAX_HOST_TO_CHROME_MESSAGE_BYTES = 1024 * 1024;
export const MAX_CHROME_TO_HOST_MESSAGE_BYTES = 0xffffffff;
export const MAX_JSON_LINE_BYTES = 8 * 1024 * 1024;

export interface TabSummary {
  id: number;
  windowId: number;
  index: number;
  active: boolean;
  pinned: boolean;
  title: string;
  url: string;
  favIconUrl?: string;
  previewCapturedAt?: number;
  lastAccessed: number;
}

export interface TabsSnapshot {
  type: "tabs-snapshot";
  generatedAt: number;
  activeTabId: number | null;
  tabs: TabSummary[];
}

export interface ActivationResult {
  type: "activation-result";
  tabId: number;
  ok: boolean;
  error?: string;
}

export interface ActivateTab {
  type: "activate-tab";
  tabId: number;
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
  | TabsSnapshot
  | ActivationResult
  | TabPreview
  | TabFavicon;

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

export function isTabsSnapshot(message: unknown): message is TabsSnapshot {
  if (!isRecord(message) || message.type !== "tabs-snapshot") {
    return false;
  }

  return (
    typeof message.generatedAt === "number" &&
    (message.activeTabId === null ||
      Number.isInteger(message.activeTabId)) &&
    Array.isArray(message.tabs) &&
    message.tabs.every(isTabSummary)
  );
}

export function isActivationResult(
  message: unknown
): message is ActivationResult {
  return (
    isRecord(message) &&
    message.type === "activation-result" &&
    Number.isInteger(message.tabId) &&
    typeof message.ok === "boolean" &&
    (message.error === undefined || typeof message.error === "string")
  );
}

export function isActivateTab(message: unknown): message is ActivateTab {
  return (
    isRecord(message) &&
    message.type === "activate-tab" &&
    Number.isInteger(message.tabId)
  );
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

function isTabSummary(tab: unknown): tab is TabSummary {
  return (
    isRecord(tab) &&
    Number.isInteger(tab.id) &&
    Number.isInteger(tab.windowId) &&
    Number.isInteger(tab.index) &&
    typeof tab.active === "boolean" &&
    typeof tab.pinned === "boolean" &&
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const NATIVE_HOST_NAME = "com.nostos.switcher";
const EXTENSION_VERSION = chrome.runtime.getManifest?.().version ?? "4.6.0";
const PROTOCOL_VERSION = 1;
const MAX_IN_FLIGHT_COMMANDS = 64;
const SNAPSHOT_DELAY_MS = 35;
const CAPTURE_DELAY_MS = 750;
const CAPTURE_MIN_INTERVAL_MS = 550;
const PREVIEW_MAX_AGE_MS = 30_000;
const PREVIEW_TAB_LIMIT = 20;
const PREVIEW_QUALITY = 45;
const FAVICON_SIZE = 32;
const MAX_FAVICON_BYTES = 128 * 1024;
const MAX_FAVICON_CACHE_ENTRIES = 100;
const FAVICON_RETRY_COOLDOWN_MS = 60_000;
const MAX_RECONNECT_DELAY_MS = 60_000;

let nativePort = null;
let snapshotTimer = null;
let snapshotInFlight = false;
let snapshotRequested = false;
let hasSentSnapshot = false;
let snapshotTabIds = new Set();
let reconnectTimer = null;
let reconnectDelayMs = 1_000;
const previewCache = new Map();
const faviconCache = new Map();
const faviconRequests = new Map();
const faviconFailures = new Map();
const faviconQueue = [];
let faviconProcessing = false;
let captureTimer = null;
let pendingCapture = null;
let lastCaptureStartedAt = 0;
let sourceId = null;
let revision = 0;
let profileId = null;
let profileIdPromise = null;
let connectionReady = null;
let negotiatedProtocolVersion = null;
const commandQueue = [];
let commandProcessing = false;
let pendingCommandCount = 0;

function ensureProfileId() {
  if (profileIdPromise) {
    return profileIdPromise;
  }

  profileIdPromise = (async () => {
    const storage = chrome.storage?.local;
    if (storage) {
      try {
        const stored = await storage.get("profileId");
        if (typeof stored?.profileId === "string" && stored.profileId) {
          profileId = stored.profileId;
          return profileId;
        }
      } catch (error) {
        console.warn("Nostos could not read its stored profile id.", error);
      }
    }

    profileId = crypto.randomUUID();
    if (storage) {
      try {
        await storage.set({ profileId });
      } catch (error) {
        console.warn("Nostos could not store its profile id.", error);
      }
    }
    return profileId;
  })();

  return profileIdPromise;
}

function sendProducerHello(port) {
  port.postMessage({
    type: "hello",
    role: "producer",
    protocol: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION },
    client: {
      name: "nostos-extension",
      version: EXTENSION_VERSION,
      instanceId: sourceId
    },
    source: {
      profileId,
      sourceId,
      extensionVersion: EXTENSION_VERSION
    },
    publish: ["tabs-snapshot", "tab-preview", "tab-favicon"],
    commands: ["activate-tab"]
  });
}

async function startNativeConnection(port) {
  const id = await ensureProfileId();
  if (nativePort !== port) {
    return;
  }

  profileId = id;
  try {
    sendProducerHello(port);
  } catch (error) {
    console.error("Nostos could not send its producer hello.", error);
  }
}

function orderedTabs(tabs, activeTabId) {
  return tabs
    .filter((tab) => Number.isInteger(tab.id))
    .sort((left, right) => {
      if (left.id === activeTabId) {
        return -1;
      }
      if (right.id === activeTabId) {
        return 1;
      }

      const accessDifference =
        (right.lastAccessed ?? 0) - (left.lastAccessed ?? 0);
      if (accessDifference !== 0) {
        return accessDifference;
      }

      return left.id - right.id;
    });
}

function affectsSnapshotWindow(tabId) {
  return !hasSentSnapshot || snapshotTabIds.has(tabId);
}

function serializeTab(tab, preview) {
  let favIconUrl = tab.favIconUrl || "";
  if (favIconUrl.startsWith("data:") && favIconUrl.length > 2048) {
    favIconUrl = "";
  }

  const serialized = {
    id: tab.id,
    windowId: tab.windowId,
    index: tab.index,
    active: tab.active,
    pinned: tab.pinned,
    groupId:
      Number.isInteger(tab.groupId) && tab.groupId !== -1 ? tab.groupId : null,
    muted: tab.mutedInfo?.muted === true,
    audible: tab.audible === true,
    discarded: tab.discarded === true,
    title: tab.title || "Untitled tab",
    url: tab.url || "",
    favIconUrl,
    lastAccessed: tab.lastAccessed ?? 0
  };

  if (preview) {
    serialized.previewCapturedAt = preview.capturedAt;
  }
  return serialized;
}

function serializeGroup(group) {
  return {
    id: group.id,
    windowId: group.windowId,
    title: group.title || "",
    color: group.color || "grey",
    collapsed: group.collapsed === true
  };
}

async function queryTabGroups() {
  if (!chrome.tabGroups?.query) {
    return [];
  }

  try {
    return await chrome.tabGroups.query({});
  } catch (error) {
    console.warn("Nostos could not read tab groups.", error);
    return [];
  }
}

async function sendSnapshot() {
  const port = nativePort;
  if (!port) {
    return;
  }

  snapshotInFlight = true;
  try {
    const [tabs, activeTabs, groups] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabs.query({ active: true, lastFocusedWindow: true }),
      queryTabGroups()
    ]);
    if (nativePort !== port) {
      return;
    }
    const activeTabId = activeTabs[0]?.id ?? null;
    const ordered = orderedTabs(tabs, activeTabId);
    const snapshotTabs = ordered;
    const previewTabs = snapshotTabs.slice(0, PREVIEW_TAB_LIMIT);
    const previewTabIds = new Set(previewTabs.map((tab) => tab.id));
    for (const tabId of previewCache.keys()) {
      if (!previewTabIds.has(tabId)) {
        previewCache.delete(tabId);
      }
    }
    port.postMessage({
      type: "tabs-snapshot",
      sourceId,
      profileId,
      revision: revision + 1,
      generatedAt: Date.now(),
      activeTabId,
      groups: groups.map(serializeGroup),
      tabs: snapshotTabs.map((tab, index) =>
        serializeTab(
          tab,
          index < PREVIEW_TAB_LIMIT ? previewCache.get(tab.id) : null
        )
      )
    });
    revision += 1;
    snapshotTabIds = new Set(snapshotTabs.map((tab) => tab.id));
    hasSentSnapshot = true;
    for (const tab of previewTabs) {
      queueTabFavicon(tab);
    }
  } catch (error) {
    console.error("Nostos could not send the tab snapshot.", error);
  } finally {
    snapshotInFlight = false;
    if (snapshotRequested) {
      scheduleSnapshot();
    }
  }
}

function scheduleSnapshot() {
  if (!nativePort || !connectionReady) {
    return;
  }

  snapshotRequested = true;
  if (snapshotTimer !== null || snapshotInFlight) {
    return;
  }

  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    snapshotRequested = false;
    void sendSnapshot();
  }, SNAPSHOT_DELAY_MS);
}

function sendTabPreview(port, tabId, preview) {
  try {
    port?.postMessage({
      type: "tab-preview",
      tabId,
      dataUrl: preview.dataUrl,
      capturedAt: preview.capturedAt
    });
  } catch (error) {
    console.error(`Nostos could not send preview for tab ${tabId}.`, error);
  }
}

function sendTabFavicon(port, tabId, favicon) {
  try {
    port?.postMessage({
      type: "tab-favicon",
      tabId,
      pageUrl: favicon.pageUrl,
      dataUrl: favicon.dataUrl
    });
  } catch (error) {
    console.error(`Nostos could not send favicon for tab ${tabId}.`, error);
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 32 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, offset + chunkSize)
    );
  }
  return btoa(binary);
}

async function processFaviconQueue() {
  if (faviconProcessing) {
    return;
  }
  faviconProcessing = true;
  try {
    while (faviconQueue.length > 0) {
      const tab = faviconQueue.shift();
      await ensureTabFavicon(tab);
    }
  } finally {
    faviconProcessing = false;
  }
}

function queueTabFavicon(tab) {
  if (!Number.isInteger(tab.id) || !tab.url) {
    return;
  }
  const cached = faviconCache.get(tab.id);
  if (
    cached?.pageUrl === tab.url
    || faviconRequests.get(tab.id) === tab.url
    || faviconFailureIsCoolingDown(tab.id, tab.url)
  ) {
    return;
  }
  if (!faviconQueue.some((item) => item.id === tab.id)) {
    faviconQueue.push(tab);
  }
  void processFaviconQueue();
}

function faviconFailureIsCoolingDown(tabId, pageUrl) {
  const failure = faviconFailures.get(tabId);
  return failure?.pageUrl === pageUrl && failure.retryAt > Date.now();
}

function rememberFaviconFailure(tab) {
  faviconFailures.set(tab.id, {
    pageUrl: tab.url,
    retryAt: Date.now() + FAVICON_RETRY_COOLDOWN_MS
  });
  if (faviconFailures.size > MAX_FAVICON_CACHE_ENTRIES) {
    const oldestKey = faviconFailures.keys().next().value;
    if (oldestKey !== undefined) {
      faviconFailures.delete(oldestKey);
    }
  }
}

async function ensureTabFavicon(tab) {
  if (!Number.isInteger(tab.id) || !tab.url) {
    return;
  }
  const cached = faviconCache.get(tab.id);
  if (
    cached?.pageUrl === tab.url
    || faviconRequests.get(tab.id) === tab.url
    || faviconFailureIsCoolingDown(tab.id, tab.url)
  ) {
    return;
  }

  faviconRequests.set(tab.id, tab.url);
  try {
    const faviconUrl = new URL(chrome.runtime.getURL("/_favicon/"));
    faviconUrl.searchParams.set("pageUrl", tab.url);
    faviconUrl.searchParams.set("size", String(FAVICON_SIZE));
    const response = await fetch(faviconUrl);
    if (!response.ok) {
      throw new Error(`favicon request failed with ${response.status}`);
    }

    const blob = await response.blob();
    if (blob.size === 0 || blob.size > MAX_FAVICON_BYTES) {
      throw new Error(`favicon size ${blob.size} is outside the allowed range`);
    }
    const currentTab = await chrome.tabs.get(tab.id).catch(() => null);
    if (!currentTab || currentTab.url !== tab.url) {
      return;
    }

    const contentType = blob.type || "image/png";
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const favicon = {
      pageUrl: tab.url,
      dataUrl: `data:${contentType};base64,${bytesToBase64(bytes)}`
    };
    faviconCache.set(tab.id, favicon);
    faviconFailures.delete(tab.id);
    if (faviconCache.size > MAX_FAVICON_CACHE_ENTRIES) {
      const oldestKey = faviconCache.keys().next().value;
      if (oldestKey !== undefined) {
        faviconCache.delete(oldestKey);
      }
    }
    sendTabFavicon(nativePort, tab.id, favicon);
  } catch (error) {
    rememberFaviconFailure(tab);
    console.warn(`Nostos could not load favicon for tab ${tab.id}.`, error);
  } finally {
    if (faviconRequests.get(tab.id) === tab.url) {
      faviconRequests.delete(tab.id);
    }
  }
}

function hasFreshPreview(tabId) {
  const preview = previewCache.get(tabId);
  return preview !== undefined
    && Date.now() - preview.capturedAt < PREVIEW_MAX_AGE_MS;
}

async function captureTabPreview(tabId, windowId) {
  if (hasFreshPreview(tabId)) {
    return;
  }

  lastCaptureStartedAt = Date.now();
  try {
    const tabBeforeCapture = await chrome.tabs.get(tabId);
    if (!tabBeforeCapture.active || tabBeforeCapture.windowId !== windowId) {
      return;
    }

    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
      format: "jpeg",
      quality: PREVIEW_QUALITY
    });
    const tabAfterCapture = await chrome.tabs.get(tabId);
    if (
      !tabAfterCapture.active
      || tabAfterCapture.windowId !== windowId
      || tabAfterCapture.url !== tabBeforeCapture.url
    ) {
      return;
    }

    const preview = {
      dataUrl,
      capturedAt: Date.now()
    };
    previewCache.set(tabId, preview);
    sendTabPreview(nativePort, tabId, preview);
    scheduleSnapshot();
  } catch (error) {
    console.warn(`Nostos could not capture tab ${tabId}.`, error);
  }
}

function scheduleTabCapture(tabId, windowId) {
  if (hasFreshPreview(tabId)) {
    return;
  }

  pendingCapture = { tabId, windowId };
  if (captureTimer !== null) {
    clearTimeout(captureTimer);
  }

  const quotaDelay = Math.max(
    0,
    lastCaptureStartedAt + CAPTURE_MIN_INTERVAL_MS - Date.now()
  );
  captureTimer = setTimeout(() => {
    captureTimer = null;
    const capture = pendingCapture;
    pendingCapture = null;
    if (capture) {
      void captureTabPreview(capture.tabId, capture.windowId);
    }
  }, Math.max(CAPTURE_DELAY_MS, quotaDelay));
}

async function scheduleCurrentTabCapture() {
  const [activeTab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true
  });
  if (Number.isInteger(activeTab?.id)) {
    scheduleTabCapture(activeTab.id, activeTab.windowId);
  }
}

function warnMissingRequestId(command) {
  console.warn(
    "Nostos ignored a command without a requestId; version 1 commands always carry one.",
    command
  );
}

function replyCommandResult(port, command, ok, error) {
  if (typeof command.requestId !== "string" || command.requestId === "") {
    warnMissingRequestId(command);
    return;
  }

  try {
    const response = {
      type: "command-result",
      requestId: command.requestId,
      command: "activate-tab",
      sourceId,
      ok
    };
    if (ok) {
      response.result = {};
    } else {
      response.error = error;
    }
    port.postMessage(response);
  } catch (postError) {
    console.error("Nostos could not send a command result.", postError);
  }
}

async function activateTab(port, command) {
  const tabId = command.tabId;
  try {
    const tab = await chrome.tabs.get(tabId);
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tabId, { active: true });
    replyCommandResult(port, command, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Nostos could not activate tab ${tabId}.`, error);
    replyCommandResult(port, command, false, {
      code: /no tab with id/i.test(message) ? "tab-not-found" : "command-failed",
      message,
      retryable: false
    });
  }
}

async function processCommandQueue() {
  if (commandProcessing) {
    return;
  }
  commandProcessing = true;
  try {
    while (commandQueue.length > 0) {
      const entry = commandQueue.shift();
      try {
        await activateTab(entry.port, entry.command);
      } finally {
        pendingCommandCount -= 1;
      }
    }
  } finally {
    commandProcessing = false;
  }
}

function queueActivateTab(port, command) {
  if (pendingCommandCount >= MAX_IN_FLIGHT_COMMANDS) {
    replyCommandResult(port, command, false, {
      code: "too-many-commands",
      message: "Too many commands are already in flight.",
      retryable: true
    });
    return;
  }

  pendingCommandCount += 1;
  commandQueue.push({ port, command });
  void processCommandQueue();
}

function handleNativeMessage(port, message) {
  if (message?.type === "hello-result") {
    if (message.ok) {
      negotiatedProtocolVersion = Number.isInteger(message.version)
        ? message.version
        : null;
      return;
    }

    negotiatedProtocolVersion = null;
    console.error(
      "Nostos protocol negotiation failed; the native host will close the connection.",
      message.error
    );
    return;
  }

  if (message?.type === "host-ready") {
    const ready = connectionReady;
    void ready?.then(() => {
      if (nativePort !== port) {
        return;
      }

      reconnectDelayMs = 1_000;
      scheduleSnapshot();
      for (const [tabId, preview] of previewCache) {
        sendTabPreview(port, tabId, preview);
      }
      for (const [tabId, favicon] of faviconCache) {
        sendTabFavicon(port, tabId, favicon);
      }
      void scheduleCurrentTabCapture();
    });
    return;
  }

  if (message?.type !== "activate-tab" || !Number.isInteger(message.tabId)) {
    return;
  }

  if (typeof message.requestId !== "string" || message.requestId === "") {
    warnMissingRequestId(message);
    return;
  }

  queueActivateTab(port, message);
}

function scheduleReconnect() {
  if (reconnectTimer !== null) {
    return;
  }

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNativeHost();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
}

function connectNativeHost() {
  if (nativePort) {
    return;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (error) {
    console.error("Nostos could not start its native host.", error);
    scheduleReconnect();
    return;
  }

  nativePort = port;
  sourceId = crypto.randomUUID();
  revision = 0;
  connectionReady = startNativeConnection(port);
  port.onMessage.addListener((message) => {
    handleNativeMessage(port, message);
  });
  port.onDisconnect.addListener(() => {
    if (nativePort !== port) {
      return;
    }

    nativePort = null;
    connectionReady = null;
    const error = chrome.runtime.lastError;
    if (error) {
      console.error("Nostos native host disconnected.", error.message);
    }
    scheduleReconnect();
  });
  void connectionReady.then(() => {
    if (nativePort === port) {
      scheduleSnapshot();
    }
  });
}

const tabEvents = [
  chrome.tabs.onAttached,
  chrome.tabs.onCreated,
  chrome.tabs.onDetached,
  chrome.tabs.onMoved
];

for (const event of tabEvents) {
  event.addListener(scheduleSnapshot);
}

const tabGroupEvents = [
  chrome.tabGroups?.onCreated,
  chrome.tabGroups?.onMoved,
  chrome.tabGroups?.onRemoved,
  chrome.tabGroups?.onUpdated
];

for (const event of tabGroupEvents) {
  event?.addListener(scheduleSnapshot);
}

chrome.windows.onCreated.addListener(scheduleSnapshot);
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  scheduleSnapshot();
  scheduleTabCapture(tabId, windowId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  if (pendingCapture?.tabId === tabId && captureTimer !== null) {
    clearTimeout(captureTimer);
    captureTimer = null;
    pendingCapture = null;
  }
  previewCache.delete(tabId);
  faviconCache.delete(tabId);
  faviconFailures.delete(tabId);
  scheduleSnapshot();
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  previewCache.delete(removedTabId);
  faviconCache.delete(removedTabId);
  faviconFailures.delete(removedTabId);
  scheduleSnapshot();
  void chrome.tabs.get(addedTabId).then((tab) => {
    if (tab.active) {
      scheduleTabCapture(addedTabId, tab.windowId);
    }
  }).catch((error) => {
    console.warn(`Nostos could not inspect replacement tab ${addedTabId}.`, error);
  });
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const isRelevant =
    changeInfo.url !== undefined
    || changeInfo.title !== undefined
    || changeInfo.pinned !== undefined
    || changeInfo.groupId !== undefined
    || changeInfo.mutedInfo !== undefined
    || changeInfo.audible !== undefined
    || changeInfo.discarded !== undefined
    || changeInfo.favIconUrl !== undefined
    || changeInfo.status === "complete";

  if (!isRelevant) {
    return;
  }

  if (changeInfo.url !== undefined) {
    previewCache.delete(tabId);
    faviconCache.delete(tabId);
    faviconFailures.delete(tabId);
  }
  if (affectsSnapshotWindow(tabId)) {
    scheduleSnapshot();
  }
  if (tab.active && changeInfo.status === "complete") {
    scheduleTabCapture(tabId, tab.windowId);
  }
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  scheduleSnapshot();
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    void scheduleCurrentTabCapture();
  }
});
chrome.windows.onRemoved.addListener(scheduleSnapshot);
chrome.runtime.onInstalled.addListener(connectNativeHost);
chrome.runtime.onStartup.addListener(connectNativeHost);

connectNativeHost();

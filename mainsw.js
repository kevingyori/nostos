const NATIVE_HOST_NAME = "com.nostos.switcher";
const SNAPSHOT_DELAY_MS = 35;
const CAPTURE_DELAY_MS = 750;
const CAPTURE_MIN_INTERVAL_MS = 550;
const PREVIEW_MAX_AGE_MS = 30_000;
const PREVIEW_TAB_LIMIT = 20;
// The menu-bar app can be configured to show at most 20 tabs, so sending
// more than that is invisible work.
const MAX_SNAPSHOT_TABS = 20;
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

async function sendSnapshot() {
  const port = nativePort;
  if (!port) {
    return;
  }

  snapshotInFlight = true;
  try {
    const [tabs, activeTabs] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabs.query({ active: true, lastFocusedWindow: true })
    ]);
    if (nativePort !== port) {
      return;
    }
    const activeTabId = activeTabs[0]?.id ?? null;
    const ordered = orderedTabs(tabs, activeTabId);
    const snapshotTabs = ordered.slice(0, MAX_SNAPSHOT_TABS);
    const previewTabs = snapshotTabs.slice(0, PREVIEW_TAB_LIMIT);
    const previewTabIds = new Set(previewTabs.map((tab) => tab.id));
    for (const tabId of previewCache.keys()) {
      if (!previewTabIds.has(tabId)) {
        previewCache.delete(tabId);
      }
    }
    port.postMessage({
      type: "tabs-snapshot",
      generatedAt: Date.now(),
      activeTabId,
      tabs: snapshotTabs.map((tab, index) =>
        serializeTab(
          tab,
          index < PREVIEW_TAB_LIMIT ? previewCache.get(tab.id) : null
        )
      )
    });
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
  if (!nativePort) {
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

async function activateTab(port, tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tabId, { active: true });
    port.postMessage({ type: "activation-result", tabId, ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Nostos could not activate tab ${tabId}.`, error);
    port.postMessage({
      type: "activation-result",
      tabId,
      ok: false,
      error: message
    });
  }
}

function handleNativeMessage(port, message) {
  if (message?.type === "host-ready") {
    reconnectDelayMs = 1_000;
    scheduleSnapshot();
    for (const [tabId, preview] of previewCache) {
      sendTabPreview(port, tabId, preview);
    }
    for (const [tabId, favicon] of faviconCache) {
      sendTabFavicon(port, tabId, favicon);
    }
    void scheduleCurrentTabCapture();
    return;
  }

  if (message?.type !== "activate-tab" || !Number.isInteger(message.tabId)) {
    return;
  }

  void activateTab(port, message.tabId);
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
  port.onMessage.addListener((message) => {
    handleNativeMessage(port, message);
  });
  port.onDisconnect.addListener(() => {
    if (nativePort !== port) {
      return;
    }

    nativePort = null;
    const error = chrome.runtime.lastError;
    if (error) {
      console.error("Nostos native host disconnected.", error.message);
    }
    scheduleReconnect();
  });
  scheduleSnapshot();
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

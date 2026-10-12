const NATIVE_HOST_NAME = "com.nostos.switcher";
const EXTENSION_VERSION = chrome.runtime.getManifest?.().version ?? "4.8.0";
const PROTOCOL_VERSION = 1;
const MAX_IN_FLIGHT_COMMANDS = 64;
const SNAPSHOT_DELAY_MS = 35;
// Refreshes that answer a successful command feed the CLI's read-your-writes
// wait, so they must not sit behind the passive coalescing delay.
const COMMAND_SNAPSHOT_DELAY_MS = 1;
const CAPTURE_DELAY_MS = 750;
const CAPTURE_EARLY_DELAY_MS = 200;
const CAPTURE_MIN_INTERVAL_MS = 550;
const PREVIEW_MAX_AGE_MS = 30_000;
const PREVIEW_TAB_LIMIT = 20;
const PREVIEW_QUALITY = 45;
const FAVICON_SIZE = 32;
const FAVICON_CONCURRENCY = 4;
const FAVICON_FETCH_TIMEOUT_MS = 10_000;
const MAX_FAVICON_BYTES = 128 * 1024;
const MAX_FAVICON_CACHE_ENTRIES = 100;
const FAVICON_RETRY_COOLDOWN_MS = 60_000;
const MAX_RECONNECT_DELAY_MS = 60_000;

const COMMANDS = [
  "activate-tab",
  "close-tabs",
  "create-group",
  "add-to-group",
  "move-tabs",
  "move-group",
  "ungroup-tabs",
  "update-group",
  "update-tabs"
];

const GROUP_COLORS = new Set([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange"
]);

let nativePort = null;
let snapshotTimer = null;
let snapshotInFlight = false;
let snapshotRequested = false;
let snapshotUrgent = false;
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
    commands: COMMANDS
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

  const startedAt = performance.now();
  snapshotInFlight = true;
  try {
    const queryStartedAt = performance.now();
    const [tabs, activeTabs, groups] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabs.query({ active: true, lastFocusedWindow: true }),
      queryTabGroups()
    ]);
    const queryMs = Math.round(performance.now() - queryStartedAt);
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
      ),
      // Diagnostics: how long the snapshot itself took to build, so a slow
      // refresh can be told apart from slow Chrome queries or transport.
      timings: {
        query: queryMs,
        serialize: Math.round(performance.now() - queryStartedAt) - queryMs,
        total: Math.round(performance.now() - startedAt)
      }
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

function scheduleSnapshot(options = {}) {
  const urgent = options.urgent === true;
  if (!nativePort || !connectionReady) {
    return;
  }

  snapshotRequested = true;
  snapshotUrgent = snapshotUrgent || urgent;
  if (snapshotInFlight) {
    return;
  }
  if (snapshotTimer !== null) {
    // A pending passive timer is enough unless an urgent request is waiting.
    if (!snapshotUrgent) {
      return;
    }
    clearTimeout(snapshotTimer);
  }

  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    snapshotRequested = false;
    snapshotUrgent = false;
    void sendSnapshot();
  }, snapshotUrgent ? COMMAND_SNAPSHOT_DELAY_MS : SNAPSHOT_DELAY_MS);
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
      const batch = faviconQueue.splice(0, FAVICON_CONCURRENCY);
      await Promise.all(batch.map((tab) => ensureTabFavicon(tab)));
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
    const response = await fetch(faviconUrl, {
      signal: AbortSignal.timeout(FAVICON_FETCH_TIMEOUT_MS)
    });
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
    && preview.provisional !== true
    && Date.now() - preview.capturedAt < PREVIEW_MAX_AGE_MS;
}

/// Captures the visible tab in two phases: an early frame shortly after the
/// tab becomes active, so briefly visited tabs still get a preview, and a
/// settle frame once the tab has been active for `CAPTURE_DELAY_MS`, so an
/// early frame taken while the page was loading is replaced. A capture made
/// while the tab is loading stays provisional, which lets a later capture
/// replace it no matter how recently it was taken.
async function captureTabPreview(tabId, windowId, phase, requestedAt) {
  if (hasFreshPreview(tabId)) {
    return;
  }

  try {
    const tabBeforeCapture = await chrome.tabs.get(tabId);
    if (!tabBeforeCapture.active || tabBeforeCapture.windowId !== windowId) {
      return;
    }

    lastCaptureStartedAt = Date.now();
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
      capturedAt: Date.now(),
      provisional:
        tabBeforeCapture.status === "loading"
        || tabAfterCapture.status === "loading"
    };
    previewCache.set(tabId, preview);
    sendTabPreview(nativePort, tabId, preview);
    scheduleSnapshot();
    if (phase === "early") {
      scheduleTabCapture(
        tabId,
        windowId,
        "settle",
        Math.max(0, requestedAt + CAPTURE_DELAY_MS - Date.now())
      );
    }
  } catch (error) {
    console.warn(`Nostos could not capture tab ${tabId}.`, error);
  }
}

function scheduleTabCapture(
  tabId,
  windowId,
  phase = "early",
  delayMs = CAPTURE_EARLY_DELAY_MS
) {
  if (hasFreshPreview(tabId)) {
    return;
  }
  if (
    phase === "early"
    && pendingCapture?.tabId === tabId
    && pendingCapture.phase === "settle"
  ) {
    return;
  }

  pendingCapture = {
    tabId,
    windowId,
    phase,
    requestedAt: Date.now()
  };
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
      void captureTabPreview(
        capture.tabId,
        capture.windowId,
        capture.phase,
        capture.requestedAt
      );
    }
  }, Math.max(delayMs, quotaDelay));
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

function replyCommandResult(port, command, ok, result, error) {
  if (typeof command.requestId !== "string" || command.requestId === "") {
    warnMissingRequestId(command);
    return;
  }

  try {
    const response = {
      type: "command-result",
      requestId: command.requestId,
      command: command.type,
      sourceId,
      ok
    };
    if (ok) {
      response.result = result ?? {};
    } else {
      response.error = error ?? commandFailure("The command failed.");
      if (result !== undefined) {
        response.result = result;
      }
    }
    port.postMessage(response);
  } catch (postError) {
    console.error("Nostos could not send a command result.", postError);
  }
}

function commandFailure(message) {
  return { code: "command-failed", message, retryable: false };
}

function invalidMessage(message) {
  return { code: "invalid-message", message, retryable: false };
}

function preconditionFailed(message) {
  return { code: "precondition-failed", message, retryable: false };
}

function staleWindow(message) {
  return { code: "stale-window", message, retryable: false };
}

function chromeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/no tab with id/i.test(message)) {
    return { code: "tab-not-found", message, retryable: false };
  }
  if (/no group with id/i.test(message)) {
    return { code: "group-not-found", message, retryable: false };
  }
  return commandFailure(message);
}

function validateTabIds(command) {
  const tabIds = command.tabIds;
  if (
    !Array.isArray(tabIds)
    || tabIds.length === 0
    || !tabIds.every(Number.isInteger)
  ) {
    return invalidMessage("\"tabIds\" must be a non-empty array of tab ids.");
  }
  if (new Set(tabIds).size !== tabIds.length) {
    return invalidMessage("\"tabIds\" must not repeat a tab id.");
  }
  return null;
}

function normalizeGroupId(groupId) {
  return Number.isInteger(groupId) && groupId !== -1 ? groupId : null;
}

function observedTab(tab) {
  return {
    windowId: tab.windowId,
    index: tab.index,
    groupId: normalizeGroupId(tab.groupId),
    pinned: tab.pinned === true
  };
}

/// Rolls per-tab items into one command outcome. `result` carries every item,
/// in request order; the top-level error is the shared failure or
/// `partial-failure` when only some items failed.
function itemsOutcome(items, result = {}) {
  const failed = items.filter((item) => !item.ok);
  const value = { ...result, tabs: items };
  if (failed.length === 0) {
    return { ok: true, result: value };
  }
  const error = failed.length === items.length
    ? failed[0].error
    : {
        code: "partial-failure",
        message: `${failed.length} of ${items.length} tabs failed.`,
        retryable: false
      };
  return { ok: false, result: value, error };
}

async function executeActivateTab(command) {
  if (!Number.isInteger(command.tabId)) {
    return {
      ok: false,
      error: invalidMessage("\"tabId\" must be a tab id.")
    };
  }
  if (
    command.windowId !== undefined
    && !Number.isInteger(command.windowId)
  ) {
    return {
      ok: false,
      error: invalidMessage("\"windowId\" must be a window id.")
    };
  }
  if (
    command.focusWindow !== undefined
    && typeof command.focusWindow !== "boolean"
  ) {
    return {
      ok: false,
      error: invalidMessage("\"focusWindow\" must be a boolean.")
    };
  }
  const focusWindow = command.focusWindow !== false;

  const startedAt = performance.now();
  try {
    let windowId = command.windowId;
    let discarded;
    let getMs;
    if (windowId === undefined) {
      const getStartedAt = performance.now();
      const tab = await chrome.tabs.get(command.tabId);
      getMs = Math.round(performance.now() - getStartedAt);
      windowId = tab.windowId;
      discarded = tab.discarded === true;
    }

    // Scripts drive the CLI without raising Chrome; focusWindow defaults to
    // true so the switcher popup still brings the selected window forward.
    let focusMs;
    if (focusWindow) {
      const focusStartedAt = performance.now();
      await chrome.windows.update(windowId, { focused: true });
      focusMs = Math.round(performance.now() - focusStartedAt);
    }

    const activateStartedAt = performance.now();
    await chrome.tabs.update(command.tabId, { active: true });
    const activateMs = Math.round(performance.now() - activateStartedAt);

    const timings = {};
    if (focusMs !== undefined) {
      timings.focus = focusMs;
    }
    timings.activate = activateMs;
    timings.total = Math.round(performance.now() - startedAt);
    const result = {
      tabId: command.tabId,
      windowId,
      timings
    };
    if (getMs !== undefined) {
      result.timings.get = getMs;
    }
    if (discarded !== undefined) {
      result.discarded = discarded;
    }
    return { ok: true, result };
  } catch (error) {
    console.error(`Nostos could not activate tab ${command.tabId}.`, error);
    return { ok: false, error: chromeError(error) };
  }
}

async function executeCloseTabs(command) {
  const validation = validateTabIds(command);
  if (validation) {
    return { ok: false, error: validation };
  }

  const items = [];
  for (const tabId of command.tabIds) {
    try {
      await chrome.tabs.remove(tabId);
      items.push({ tabId, ok: true });
    } catch (error) {
      items.push({ tabId, ok: false, error: chromeError(error) });
    }
  }
  return itemsOutcome(items);
}

async function executeUngroupTabs(command) {
  const validation = validateTabIds(command);
  if (validation) {
    return { ok: false, error: validation };
  }

  const fetched = await Promise.allSettled(
    command.tabIds.map((tabId) => chrome.tabs.get(tabId))
  );
  const items = new Array(command.tabIds.length);
  const joined = [];
  for (let index = 0; index < command.tabIds.length; index += 1) {
    const tabId = command.tabIds[index];
    const result = fetched[index];
    if (result.status === "rejected") {
      items[index] = { tabId, ok: false, error: chromeError(result.reason) };
    } else if (normalizeGroupId(result.value.groupId) === null) {
      items[index] = { tabId, ok: true, changed: false, groupId: null };
    } else {
      joined.push({ index, tabId });
    }
  }

  for (const { index, tabId } of joined) {
    try {
      await chrome.tabs.ungroup(tabId);
    } catch (error) {
      items[index] = { tabId, ok: false, error: chromeError(error) };
    }
  }

  const pending = joined.filter(({ index }) => items[index] === undefined);
  const verified = await Promise.allSettled(
    pending.map(({ tabId }) => chrome.tabs.get(tabId))
  );
  for (let index = 0; index < pending.length; index += 1) {
    const { index: itemIndex, tabId } = pending[index];
    const result = verified[index];
    if (result.status === "rejected") {
      items[itemIndex] = {
        tabId,
        ok: false,
        error: chromeError(result.reason)
      };
      continue;
    }
    if (normalizeGroupId(result.value.groupId) !== null) {
      items[itemIndex] = {
        tabId,
        ok: false,
        error: commandFailure(`Tab ${tabId} did not leave its group.`)
      };
      continue;
    }
    items[itemIndex] = { tabId, ok: true, changed: true, groupId: null };
  }
  return itemsOutcome(items);
}

async function executeUpdateTabs(command) {
  const validation = validateTabIds(command);
  if (validation) {
    return { ok: false, error: validation };
  }

  const changes = command.changes;
  if (
    changes === null
    || typeof changes !== "object"
    || (changes.pinned === undefined && changes.muted === undefined)
  ) {
    return {
      ok: false,
      error: invalidMessage(
        "\"changes\" must request \"pinned\" or \"muted\"."
      )
    };
  }
  if (changes.pinned !== undefined && typeof changes.pinned !== "boolean") {
    return {
      ok: false,
      error: invalidMessage("\"changes.pinned\" must be a boolean.")
    };
  }
  if (changes.muted !== undefined && typeof changes.muted !== "boolean") {
    return {
      ok: false,
      error: invalidMessage("\"changes.muted\" must be a boolean.")
    };
  }

  const items = [];
  for (const tabId of command.tabIds) {
    try {
      let tab = await chrome.tabs.get(tabId);
      let changed = false;
      if (changes.pinned !== undefined && tab.pinned !== changes.pinned) {
        if (changes.pinned && normalizeGroupId(tab.groupId) !== null) {
          items.push({
            tabId,
            ok: false,
            error: preconditionFailed(
              `Tab ${tabId} is in a group; ungroup it before pinning.`
            )
          });
          continue;
        }
        tab = await chrome.tabs.update(tabId, { pinned: changes.pinned });
        changed = true;
      }
      if (
        changes.muted !== undefined
        && (tab.mutedInfo?.muted === true) !== changes.muted
      ) {
        tab = await chrome.tabs.update(tabId, { muted: changes.muted });
        changed = true;
      }

      const pinnedMatches =
        changes.pinned === undefined || tab.pinned === changes.pinned;
      const mutedMatches =
        changes.muted === undefined
        || (tab.mutedInfo?.muted === true) === changes.muted;
      if (pinnedMatches && mutedMatches) {
        items.push({ tabId, ok: true, changed });
      } else {
        items.push({
          tabId,
          ok: false,
          error: commandFailure(`Tab ${tabId} did not reach the requested state.`)
        });
      }
    } catch (error) {
      items.push({ tabId, ok: false, error: chromeError(error) });
    }
  }
  return itemsOutcome(items);
}

async function executeCreateGroup(command) {
  const validation = validateTabIds(command);
  if (validation) {
    return { ok: false, error: validation };
  }
  if (typeof command.title !== "string") {
    return {
      ok: false,
      error: invalidMessage("\"title\" must be a string.")
    };
  }
  if (command.color !== undefined && !GROUP_COLORS.has(command.color)) {
    return {
      ok: false,
      error: invalidMessage(`Unknown group color \"${command.color}\".`)
    };
  }
  if (
    command.windowPolicy !== undefined
    && command.windowPolicy !== "per-window"
  ) {
    return {
      ok: false,
      error: invalidMessage(
        "The only supported \"windowPolicy\" is \"per-window\"."
      )
    };
  }

  const fetched = await Promise.allSettled(
    command.tabIds.map((tabId) => chrome.tabs.get(tabId))
  );
  const tabsByWindow = new Map();
  for (let index = 0; index < command.tabIds.length; index += 1) {
    const tabId = command.tabIds[index];
    const result = fetched[index];
    if (result.status === "rejected") {
      return { ok: false, error: chromeError(result.reason) };
    }
    const tab = result.value;
    if (tab.pinned) {
      return {
        ok: false,
        error: preconditionFailed(
          `Tab ${tabId} is pinned; unpin it before grouping.`
        )
      };
    }
    if (!tabsByWindow.has(tab.windowId)) {
      tabsByWindow.set(tab.windowId, []);
    }
    tabsByWindow.get(tab.windowId).push(tabId);
  }

  const groups = [];
  for (const [windowId, tabIds] of tabsByWindow) {
    try {
      const groupId = await chrome.tabs.group({
        tabIds,
        createProperties: { windowId }
      });
      const groupChanges = { title: command.title };
      if (command.color !== undefined) {
        groupChanges.color = command.color;
      }
      await chrome.tabGroups.update(groupId, groupChanges);
      groups.push({ groupId, windowId, tabIds, ok: true });
    } catch (error) {
      groups.push({ windowId, tabIds, ok: false, error: chromeError(error) });
    }
  }

  const failed = groups.filter((group) => !group.ok);
  if (failed.length === 0) {
    return { ok: true, result: { groups } };
  }
  const error = failed.length === groups.length
    ? failed[0].error
    : {
        code: "partial-failure",
        message: `${failed.length} of ${groups.length} windows failed.`,
        retryable: false
      };
  return { ok: false, result: { groups }, error };
}

async function executeAddToGroup(command) {
  if (!Number.isInteger(command.groupId)) {
    return {
      ok: false,
      error: invalidMessage("\"groupId\" must be a group id.")
    };
  }
  if (!Number.isInteger(command.expectedWindowId)) {
    return {
      ok: false,
      error: invalidMessage("\"expectedWindowId\" must be a window id.")
    };
  }
  const validation = validateTabIds(command);
  if (validation) {
    return { ok: false, error: validation };
  }

  let group;
  try {
    group = await chrome.tabGroups.get(command.groupId);
  } catch (error) {
    return { ok: false, error: chromeError(error) };
  }
  if (group.windowId !== command.expectedWindowId) {
    return {
      ok: false,
      error: staleWindow(
        `Group ${command.groupId} is in window ${group.windowId}, not ${command.expectedWindowId}.`
      )
    };
  }

  const fetched = await Promise.allSettled(
    command.tabIds.map((tabId) => chrome.tabs.get(tabId))
  );
  const itemsById = new Map();
  const joinIds = [];
  for (let index = 0; index < command.tabIds.length; index += 1) {
    const tabId = command.tabIds[index];
    const result = fetched[index];
    if (result.status === "rejected") {
      itemsById.set(tabId, {
        tabId,
        ok: false,
        error: chromeError(result.reason)
      });
      continue;
    }
    const tab = result.value;
    if (tab.windowId !== command.expectedWindowId) {
      itemsById.set(tabId, {
        tabId,
        ok: false,
        error: staleWindow(
          `Tab ${tabId} is in window ${tab.windowId}, not ${command.expectedWindowId}.`
        )
      });
      continue;
    }
    if (tab.pinned) {
      itemsById.set(tabId, {
        tabId,
        ok: false,
        error: preconditionFailed(
          `Tab ${tabId} is pinned; unpin it before grouping.`
        )
      });
      continue;
    }
    if (tab.groupId === command.groupId) {
      itemsById.set(tabId, {
        tabId,
        ok: true,
        changed: false,
        groupId: command.groupId
      });
      continue;
    }
    joinIds.push(tabId);
  }

  if (joinIds.length > 0) {
    try {
      await chrome.tabs.group({ tabIds: joinIds, groupId: command.groupId });
    } catch (error) {
      const failure = chromeError(error);
      for (const tabId of joinIds) {
        itemsById.set(tabId, { tabId, ok: false, error: failure });
      }
    }
  }

  const unverified = command.tabIds.filter((tabId) => !itemsById.has(tabId));
  const verified = await Promise.allSettled(
    unverified.map((tabId) => chrome.tabs.get(tabId))
  );
  for (let index = 0; index < unverified.length; index += 1) {
    const tabId = unverified[index];
    const result = verified[index];
    if (result.status === "rejected") {
      itemsById.set(tabId, {
        tabId,
        ok: false,
        error: chromeError(result.reason)
      });
      continue;
    }
    const tab = result.value;
    if (tab.groupId === command.groupId) {
      itemsById.set(tabId, {
        tabId,
        ok: true,
        changed: true,
        groupId: command.groupId
      });
    } else {
      itemsById.set(tabId, {
        tabId,
        ok: false,
        error: commandFailure(
          `Tab ${tabId} did not join group ${command.groupId}.`
        )
      });
    }
  }

  const items = command.tabIds.map((tabId) => itemsById.get(tabId));
  return itemsOutcome(items, { groupId: command.groupId });
}

async function executeUpdateGroup(command) {
  if (!Number.isInteger(command.groupId)) {
    return {
      ok: false,
      error: invalidMessage("\"groupId\" must be a group id.")
    };
  }
  if (!Number.isInteger(command.expectedWindowId)) {
    return {
      ok: false,
      error: invalidMessage("\"expectedWindowId\" must be a window id.")
    };
  }

  const changes = command.changes;
  if (changes === null || typeof changes !== "object") {
    return {
      ok: false,
      error: invalidMessage("\"changes\" must be an object.")
    };
  }
  const update = {};
  if (changes.title !== undefined) {
    if (typeof changes.title !== "string") {
      return {
        ok: false,
        error: invalidMessage("\"changes.title\" must be a string.")
      };
    }
    update.title = changes.title;
  }
  if (changes.color !== undefined) {
    if (!GROUP_COLORS.has(changes.color)) {
      return {
        ok: false,
        error: invalidMessage(`Unknown group color \"${changes.color}\".`)
      };
    }
    update.color = changes.color;
  }
  if (changes.collapsed !== undefined) {
    if (typeof changes.collapsed !== "boolean") {
      return {
        ok: false,
        error: invalidMessage("\"changes.collapsed\" must be a boolean.")
      };
    }
    update.collapsed = changes.collapsed;
  }
  if (Object.keys(update).length === 0) {
    return {
      ok: false,
      error: invalidMessage(
        "\"changes\" must request \"title\", \"color\", or \"collapsed\"."
      )
    };
  }

  let group;
  try {
    group = await chrome.tabGroups.get(command.groupId);
  } catch (error) {
    return { ok: false, error: chromeError(error) };
  }
  if (group.windowId !== command.expectedWindowId) {
    return {
      ok: false,
      error: staleWindow(
        `Group ${command.groupId} is in window ${group.windowId}, not ${command.expectedWindowId}.`
      )
    };
  }

  try {
    await chrome.tabGroups.update(command.groupId, update);
    return { ok: true, result: {} };
  } catch (error) {
    return { ok: false, error: chromeError(error) };
  }
}

async function executeMoveTabs(command) {
  const validation = validateTabIds(command);
  if (validation) {
    return { ok: false, error: validation };
  }
  const destination = command.destination ?? {};
  if (destination === null || typeof destination !== "object") {
    return {
      ok: false,
      error: invalidMessage("\"destination\" must be an object.")
    };
  }
  if (
    destination.windowId !== undefined
    && !Number.isInteger(destination.windowId)
  ) {
    return {
      ok: false,
      error: invalidMessage("\"destination.windowId\" must be a window id.")
    };
  }
  if (
    destination.index !== undefined
    && (!Number.isInteger(destination.index) || destination.index < -1)
  ) {
    return {
      ok: false,
      error: invalidMessage(
        "\"destination.index\" must be -1 or greater."
      )
    };
  }

  const fetched = await Promise.allSettled(
    command.tabIds.map((tabId) => chrome.tabs.get(tabId))
  );
  const itemsById = new Map();
  const tabs = [];
  for (let position = 0; position < command.tabIds.length; position += 1) {
    const tabId = command.tabIds[position];
    const result = fetched[position];
    if (result.status === "rejected") {
      itemsById.set(tabId, {
        tabId,
        ok: false,
        error: chromeError(result.reason)
      });
      continue;
    }
    tabs.push(result.value);
    itemsById.set(tabId, { tabId, ok: true });
  }
  if (tabs.length === 0) {
    return itemsOutcome(command.tabIds.map((tabId) => itemsById.get(tabId)));
  }

  const windowId = destination.windowId ?? tabs[0].windowId;
  const index = destination.index ?? -1;

  let destinationTabs;
  try {
    const results = await Promise.all([
      chrome.windows.get(windowId),
      chrome.tabs.query({ windowId })
    ]);
    destinationTabs = results[1];
  } catch (error) {
    return {
      ok: false,
      error: staleWindow(`Window ${windowId} is not open.`)
    };
  }

  const pinnedStates = new Set(tabs.map((tab) => tab.pinned === true));
  if (pinnedStates.size > 1) {
    return {
      ok: false,
      error: preconditionFailed(
        "A move batch cannot mix pinned and unpinned tabs."
      )
    };
  }

  const targetIds = new Set(tabs.map((tab) => tab.id));
  const membersByGroup = new Map();
  for (const candidate of destinationTabs) {
    if (normalizeGroupId(candidate.groupId) === null) {
      continue;
    }
    if (!membersByGroup.has(candidate.groupId)) {
      membersByGroup.set(candidate.groupId, []);
    }
    membersByGroup.get(candidate.groupId).push(candidate);
  }
  for (const tab of tabs) {
    if (normalizeGroupId(tab.groupId) === null) {
      continue;
    }
    if (tab.windowId !== windowId) {
      itemsById.set(tab.id, {
        tabId: tab.id,
        ok: false,
        error: preconditionFailed(
          `Tab ${tab.id} is in a group; ungroup it before moving it across windows.`
        )
      });
      continue;
    }
    const members = membersByGroup.get(tab.groupId) ?? [];
    if (!members.every((member) => targetIds.has(member.id))) {
      itemsById.set(tab.id, {
        tabId: tab.id,
        ok: false,
        error: preconditionFailed(
          `Moving tab ${tab.id} alone would leave its group; move the whole group.`
        )
      });
    }
  }

  const ungrouped = tabs.filter(
    (tab) =>
      normalizeGroupId(tab.groupId) === null
      && itemsById.get(tab.id).ok
  );
  if (ungrouped.length > 0 && index !== -1) {
    const stationary = destinationTabs
      .filter((tab) => !targetIds.has(tab.id))
      .sort((left, right) => left.index - right.index);
    const movedBefore = destinationTabs.filter(
      (tab) => targetIds.has(tab.id) && tab.index < index
    ).length;
    const insertion = Math.max(
      0,
      Math.min(stationary.length, index - movedBefore)
    );
    const before = stationary[insertion - 1];
    const after = stationary[insertion];
    if (
      before !== undefined
      && after !== undefined
      && before.groupId !== -1
      && before.groupId === after.groupId
    ) {
      for (const tab of ungrouped) {
        itemsById.set(tab.id, {
          tabId: tab.id,
          ok: false,
          error: preconditionFailed(
            `Moving ungrouped tab ${tab.id} to index ${index} would join group ${before.groupId}; target the group's edge instead.`
          )
        });
      }
    }
  }

  const moveIds = command.tabIds.filter((tabId) => itemsById.get(tabId).ok);
  if (moveIds.length > 0) {
    try {
      await chrome.tabs.move(moveIds, { windowId, index });
    } catch (error) {
      const failure = chromeError(error);
      for (const tabId of moveIds) {
        itemsById.set(tabId, { tabId, ok: false, error: failure });
      }
    }
  }

  const verified = await Promise.allSettled(
    moveIds.map((tabId) => chrome.tabs.get(tabId))
  );
  for (let position = 0; position < moveIds.length; position += 1) {
    const tabId = moveIds[position];
    if (!itemsById.get(tabId).ok) {
      continue;
    }
    const result = verified[position];
    if (result.status === "rejected") {
      itemsById.set(tabId, {
        tabId,
        ok: false,
        error: chromeError(result.reason)
      });
      continue;
    }
    itemsById.set(tabId, {
      tabId,
      ok: true,
      observed: observedTab(result.value)
    });
  }

  return itemsOutcome(command.tabIds.map((tabId) => itemsById.get(tabId)));
}

async function executeMoveGroup(command) {
  if (!Number.isInteger(command.groupId)) {
    return {
      ok: false,
      error: invalidMessage("\"groupId\" must be a group id.")
    };
  }
  if (!Number.isInteger(command.expectedWindowId)) {
    return {
      ok: false,
      error: invalidMessage("\"expectedWindowId\" must be a window id.")
    };
  }
  if (!Number.isInteger(command.index) || command.index < -1) {
    return {
      ok: false,
      error: invalidMessage("\"index\" must be -1 or greater.")
    };
  }

  let group;
  try {
    group = await chrome.tabGroups.get(command.groupId);
  } catch (error) {
    return { ok: false, error: chromeError(error) };
  }
  if (group.windowId !== command.expectedWindowId) {
    return {
      ok: false,
      error: staleWindow(
        `Group ${command.groupId} is in window ${group.windowId}, not ${command.expectedWindowId}.`
      )
    };
  }

  const before = await groupStripIndex(
    command.groupId,
    command.expectedWindowId
  );
  try {
    await chrome.tabGroups.move(command.groupId, { index: command.index });
  } catch (error) {
    return { ok: false, error: chromeError(error) };
  }

  const after = await groupStripIndex(
    command.groupId,
    command.expectedWindowId
  );
  if (after === null) {
    return {
      ok: false,
      error: commandFailure(
        `Group ${command.groupId} disappeared during the move.`
      )
    };
  }
  return {
    ok: true,
    result: {
      groupId: command.groupId,
      windowId: command.expectedWindowId,
      index: after,
      changed: before !== after
    }
  };
}

/// The group's position in the tab strip, which is where its first tab sits.
async function groupStripIndex(groupId, windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const members = tabs.filter((tab) => tab.groupId === groupId);
  if (members.length === 0) {
    return null;
  }
  return Math.min(...members.map((tab) => tab.index));
}

const commandHandlers = {
  "activate-tab": executeActivateTab,
  "close-tabs": executeCloseTabs,
  "create-group": executeCreateGroup,
  "add-to-group": executeAddToGroup,
  "move-tabs": executeMoveTabs,
  "move-group": executeMoveGroup,
  "ungroup-tabs": executeUngroupTabs,
  "update-group": executeUpdateGroup,
  "update-tabs": executeUpdateTabs
};

async function processCommandQueue() {
  if (commandProcessing) {
    return;
  }
  commandProcessing = true;
  try {
    while (commandQueue.length > 0) {
      const entry = commandQueue.shift();
      try {
        const handler = commandHandlers[entry.command.type];
        const outcome = await handler(entry.command);
        replyCommandResult(
          entry.port,
          entry.command,
          outcome.ok,
          outcome.result,
          outcome.error
        );
        if (outcome.ok && entry.command.type !== "activate-tab") {
          scheduleSnapshot({ urgent: true });
        }
      } catch (error) {
        console.error(
          `Nostos could not run command ${entry.command.type}.`,
          error
        );
        replyCommandResult(
          entry.port,
          entry.command,
          false,
          undefined,
          commandFailure(
            error instanceof Error ? error.message : String(error)
          )
        );
      } finally {
        pendingCommandCount -= 1;
      }
    }
  } finally {
    commandProcessing = false;
  }
}

function queueCommand(port, command) {
  if (pendingCommandCount >= MAX_IN_FLIGHT_COMMANDS) {
    replyCommandResult(port, command, false, undefined, {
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

  if (typeof message?.type !== "string" || !commandHandlers[message.type]) {
    return;
  }

  if (typeof message.requestId !== "string" || message.requestId === "") {
    warnMissingRequestId(message);
    return;
  }

  queueCommand(port, message);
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

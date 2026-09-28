import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

function event() {
  const listeners = [];
  return {
    addListener(listener) {
      listeners.push(listener);
    },
    emit(...args) {
      for (const listener of listeners) {
        listener(...args);
      }
    }
  };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the service worker.");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createStorage() {
  const values = new Map();
  return {
    values,
    async get(key) {
      return values.has(key) ? { [key]: values.get(key) } : {};
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) {
        values.set(key, value);
      }
    }
  };
}

function snapshots(sent) {
  return sent.filter((message) => message.type === "tabs-snapshot");
}

function commandResults(sent) {
  return sent.filter((message) => message.type === "command-result");
}

test("service worker sends hello, MRU snapshots with identity, and command results", async () => {
  const previewDataUrl =
    `data:image/jpeg;base64,${"A".repeat(200_000)}`;
  const sent = [];
  const portMessage = event();
  const portDisconnect = event();
  const onActivated = event();
  const onRemoved = event();
  const onGroupUpdated = event();
  const captures = [];
  const faviconRequests = [];
  const storage = createStorage();
  const tabs = [
    {
      id: 10,
      windowId: 1,
      index: 0,
      active: false,
      pinned: false,
      groupId: -1,
      mutedInfo: { muted: false },
      audible: false,
      discarded: false,
      title: "Old",
      url: "https://old.example",
      lastAccessed: 10
    },
    {
      id: 20,
      windowId: 2,
      index: 0,
      active: true,
      pinned: false,
      groupId: -1,
      audible: true,
      discarded: false,
      title: "Current",
      url: "https://current.example",
      lastAccessed: 30
    },
    {
      id: 30,
      windowId: 1,
      index: 1,
      active: false,
      pinned: true,
      groupId: 1,
      mutedInfo: { muted: true },
      audible: false,
      discarded: false,
      title: "Previous",
      url: "chrome://extensions",
      lastAccessed: 20
    }
  ];
  const groups = [
    { id: 1, windowId: 1, title: "Work", color: "blue", collapsed: false }
  ];
  const updatedWindows = [];
  const updatedTabs = [];
  let activeTabQueries = 0;
  let maximumConcurrentTabQueries = 0;

  globalThis.chrome = {
    runtime: {
      getURL(path) {
        return `chrome-extension://test${path}`;
      },
      connectNative(name) {
        assert.equal(name, "com.nostos.switcher");
        return {
          postMessage(message) {
            sent.push(message);
          },
          onMessage: portMessage,
          onDisconnect: portDisconnect
        };
      },
      onInstalled: event(),
      onStartup: event(),
      lastError: undefined
    },
    storage: {
      local: storage
    },
    tabs: {
      query(query) {
        activeTabQueries += 1;
        maximumConcurrentTabQueries = Math.max(
          maximumConcurrentTabQueries,
          activeTabQueries
        );
        return new Promise((resolve) => {
          setTimeout(() => {
            activeTabQueries -= 1;
            resolve(
              query.active && query.lastFocusedWindow ? [tabs[1]] : tabs
            );
          }, 50);
        });
      },
      get(tabId) {
        const tab = tabs.find((candidate) => candidate.id === tabId);
        return tab
          ? Promise.resolve(tab)
          : Promise.reject(new Error(`No tab with id: ${tabId}.`));
      },
      update(tabId, update) {
        updatedTabs.push([tabId, update]);
        return Promise.resolve();
      },
      captureVisibleTab(windowId, options) {
        captures.push([windowId, options]);
        return Promise.resolve(previewDataUrl);
      },
      onActivated,
      onAttached: event(),
      onCreated: event(),
      onDetached: event(),
      onMoved: event(),
      onRemoved,
      onReplaced: event(),
      onUpdated: event()
    },
    tabGroups: {
      query() {
        return Promise.resolve(groups);
      },
      onCreated: event(),
      onMoved: event(),
      onRemoved: event(),
      onUpdated: onGroupUpdated
    },
    windows: {
      update(windowId, update) {
        updatedWindows.push([windowId, update]);
        if (windowId === 2) {
          return Promise.reject(new Error("Failed to focus window 2."));
        }
        return Promise.resolve();
      },
      onCreated: event(),
      onFocusChanged: event(),
      onRemoved: event()
    }
  };
  globalThis.fetch = async (url) => {
    faviconRequests.push(String(url));
    return new Response(new Uint8Array([137, 80, 78, 71]), {
      headers: { "content-type": "image/png" }
    });
  };

  await import(`../mainsw.js?test=${Date.now()}`);
  await waitFor(() => sent.length > 0);

  const hello = sent[0];
  assert.equal(hello.type, "hello");
  assert.equal(hello.role, "producer");
  assert.deepEqual(hello.protocol, { min: 1, max: 1 });
  assert.equal(hello.client.name, "nostos-extension");
  assert.equal(hello.client.version, "4.7.0");
  assert.equal(hello.client.instanceId, hello.source.sourceId);
  assert.equal(hello.source.extensionVersion, "4.7.0");
  assert.equal(typeof hello.source.profileId, "string");
  assert.equal(storage.values.get("profileId"), hello.source.profileId);
  assert.deepEqual(hello.publish, [
    "tabs-snapshot",
    "tab-preview",
    "tab-favicon"
  ]);
  assert.deepEqual(hello.commands, [
    "activate-tab",
    "close-tabs",
    "create-group",
    "add-to-group",
    "move-tabs",
    "move-group",
    "ungroup-tabs",
    "update-group",
    "update-tabs"
  ]);

  // A protocol-version mismatch must be logged clearly.
  const protocolErrors = [];
  const realConsoleError = console.error;
  console.error = (...args) => {
    protocolErrors.push(args);
  };
  try {
    portMessage.emit({
      type: "hello-result",
      ok: false,
      error: {
        code: "protocol-version-mismatch",
        message: "Nostos supports protocol 1; the client offered 2-2.",
        retryable: false
      }
    });
  } finally {
    console.error = realConsoleError;
  }
  assert.ok(
    protocolErrors.some((args) =>
      String(args[0]).includes("protocol negotiation failed")
    ),
    "A version mismatch must be logged clearly."
  );

  portMessage.emit({ type: "host-ready" });
  await waitFor(() => snapshots(sent).length > 0);

  const firstSnapshot = snapshots(sent)[0];
  assert.equal(firstSnapshot.sourceId, hello.source.sourceId);
  assert.equal(firstSnapshot.profileId, hello.source.profileId);
  assert.equal(firstSnapshot.revision, 1);
  assert.deepEqual(
    firstSnapshot.tabs.map((tab) => tab.id),
    [20, 30, 10]
  );
  assert.equal(firstSnapshot.tabs.length, 3);
  assert.deepEqual(firstSnapshot.groups, [
    { id: 1, windowId: 1, title: "Work", color: "blue", collapsed: false }
  ]);
  const tabsById = new Map(firstSnapshot.tabs.map((tab) => [tab.id, tab]));
  assert.equal(
    tabsById.get(10).groupId,
    null,
    "Chrome's -1 group id must become null."
  );
  assert.equal(tabsById.get(20).groupId, null);
  assert.equal(tabsById.get(20).muted, false);
  assert.equal(tabsById.get(20).audible, true);
  assert.equal(tabsById.get(20).discarded, false);
  assert.equal(tabsById.get(30).groupId, 1);
  assert.equal(tabsById.get(30).muted, true);
  assert.equal(tabsById.get(30).audible, false);

  // Group changes must refresh the snapshot with the new group state.
  const snapshotsBeforeGroupChange = snapshots(sent).length;
  groups[0].title = "Work Updated";
  onGroupUpdated.emit({ id: 1, windowId: 1, title: "Work Updated" });
  await waitFor(() => snapshots(sent).length > snapshotsBeforeGroupChange);
  assert.equal(
    snapshots(sent).at(-1).groups[0].title,
    "Work Updated",
    "Tab group updates must be republished."
  );

  await waitFor(
    () =>
      typeof snapshots(sent).at(-1)?.tabs[0]?.previewCapturedAt === "number"
  );
  assert.deepEqual(captures, [
    [2, { format: "jpeg", quality: 45 }]
  ]);
  assert.equal(
    sent.find((message) => message.type === "tab-preview").dataUrl,
    previewDataUrl
  );

  // Revisiting a tab whose preview is fresh must not capture again.
  onActivated.emit({ tabId: 20, windowId: 2 });
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(
    captures.length,
    1,
    "A fresh preview must suppress the capture on the next activation."
  );

  // Once the preview is stale, the next activation must capture again.
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    onActivated.emit({ tabId: 20, windowId: 2 });
    await new Promise((resolve) => setTimeout(resolve, 800));
  } finally {
    Date.now = realNow;
  }
  assert.equal(
    captures.length,
    2,
    "A stale preview must be refreshed on the next activation."
  );
  const faviconMessages = sent.filter(
    (message) => message.type === "tab-favicon"
  );
  assert.equal(faviconMessages.length, 3);
  assert.equal(faviconRequests.length, 3);
  assert.ok(
    faviconMessages.every((message) =>
      message.dataUrl.startsWith("data:image/png;base64,")
    )
  );

  const snapshotsBeforeBurst = snapshots(sent);
  assert.deepEqual(
    snapshotsBeforeBurst.map((message) => message.revision),
    snapshotsBeforeBurst.map((_, index) => index + 1),
    "Revisions must increment by one per snapshot."
  );
  assert.ok(
    snapshotsBeforeBurst.every(
      (message) =>
        message.profileId === firstSnapshot.profileId
        && message.sourceId === firstSnapshot.sourceId
    ),
    "Snapshots from one source must keep the same identity."
  );

  sent.length = 0;
  for (let index = 0; index < 8; index += 1) {
    onActivated.emit({ tabId: 20, windowId: 2 });
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  const rapidSnapshotBytes = sent
    .filter((message) => message.type === "tabs-snapshot")
    .reduce(
      (total, message) =>
        total + Buffer.byteLength(JSON.stringify(message)),
      0
    );
  assert.ok(
    rapidSnapshotBytes < 100_000,
    `Rapid switching resent ${rapidSnapshotBytes} snapshot bytes`
  );
  assert.equal(
    maximumConcurrentTabQueries,
    3,
    "Snapshot refreshes must not overlap beyond the current-tab lookup"
  );
  assert.equal(
    captures.length,
    2,
    "Rapid switching must defer capture until the active tab is idle"
  );
  onRemoved.emit(20);

  // Version 1 commands carry a requestId and get a correlated command-result.
  portMessage.emit({ type: "activate-tab", tabId: 30, requestId: "req-30" });
  await waitFor(() => commandResults(sent).length > 0);
  assert.deepEqual(updatedWindows, [[1, { focused: true }]]);
  assert.deepEqual(updatedTabs, [[30, { active: true }]]);
  const activationResult = commandResults(sent).at(-1);
  assert.equal(activationResult.type, "command-result");
  assert.equal(activationResult.requestId, "req-30");
  assert.equal(activationResult.command, "activate-tab");
  assert.equal(activationResult.sourceId, firstSnapshot.sourceId);
  assert.equal(activationResult.ok, true);
  assert.deepEqual(
    {
      tabId: activationResult.result.tabId,
      windowId: activationResult.result.windowId,
      discarded: activationResult.result.discarded
    },
    { tabId: 30, windowId: 1, discarded: false }
  );
  for (const phase of ["get", "focus", "activate", "total"]) {
    assert.equal(
      typeof activationResult.result.timings[phase],
      "number",
      `missing ${phase} timing`
    );
  }

  // Missing tabs produce structured tab-not-found errors.
  portMessage.emit({
    type: "activate-tab",
    tabId: 999,
    requestId: "req-missing"
  });
  await waitFor(() =>
    commandResults(sent).some((message) => message.requestId === "req-missing")
  );
  assert.deepEqual(commandResults(sent).at(-1), {
    type: "command-result",
    requestId: "req-missing",
    command: "activate-tab",
    sourceId: firstSnapshot.sourceId,
    ok: false,
    error: {
      code: "tab-not-found",
      message: "No tab with id: 999.",
      retryable: false
    }
  });

  // Any other activation failure produces command-failed with the Chrome
  // message.
  portMessage.emit({
    type: "activate-tab",
    tabId: 20,
    requestId: "req-window-failure"
  });
  await waitFor(() =>
    commandResults(sent).some(
      (message) => message.requestId === "req-window-failure"
    )
  );
  assert.deepEqual(commandResults(sent).at(-1), {
    type: "command-result",
    requestId: "req-window-failure",
    command: "activate-tab",
    sourceId: firstSnapshot.sourceId,
    ok: false,
    error: {
      code: "command-failed",
      message: "Failed to focus window 2.",
      retryable: false
    }
  });
  assert.deepEqual(updatedTabs, [[30, { active: true }]]);

  // Commands without a requestId are ignored with a clear warning: there is
  // no legacy activation-result fallback.
  const resultsBefore = commandResults(sent).length;
  const warnings = [];
  const realConsoleWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args);
  };
  try {
    portMessage.emit({ type: "activate-tab", tabId: 30 });
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    console.warn = realConsoleWarn;
  }
  assert.ok(
    warnings.some((args) => String(args[0]).includes("requestId")),
    "A command without a requestId must log a clear warning."
  );
  assert.equal(
    commandResults(sent).length,
    resultsBefore,
    "A command without a requestId must not produce a command-result."
  );
  assert.deepEqual(
    updatedTabs,
    [[30, { active: true }]],
    "A command without a requestId must be ignored, not executed."
  );
  assert.ok(
    sent.every((message) => message.type !== "activation-result"),
    "The legacy activation-result reply must never be sent."
  );
});

test("activate-tab commands run FIFO and reject more than 64 in flight", async () => {
  const sent = [];
  const portMessage = event();
  const portDisconnect = event();
  const storage = createStorage();
  const pendingUpdates = [];
  const updatedWindows = [];
  const tab = {
    id: 7,
    windowId: 3,
    index: 0,
    active: true,
    pinned: false,
    title: "Only",
    url: "https://only.example",
    lastAccessed: 1
  };

  globalThis.chrome = {
    runtime: {
      getURL(path) {
        return `chrome-extension://test${path}`;
      },
      connectNative() {
        return {
          postMessage(message) {
            sent.push(message);
          },
          onMessage: portMessage,
          onDisconnect: portDisconnect
        };
      },
      onInstalled: event(),
      onStartup: event(),
      lastError: undefined
    },
    storage: {
      local: storage
    },
    tabs: {
      query() {
        return Promise.resolve([]);
      },
      get(tabId) {
        return tabId === tab.id
          ? Promise.resolve(tab)
          : Promise.reject(new Error(`No tab with id: ${tabId}.`));
      },
      update() {
        return new Promise((resolve) => {
          pendingUpdates.push(resolve);
        });
      },
      captureVisibleTab() {
        return new Promise(() => {});
      },
      onActivated: event(),
      onAttached: event(),
      onCreated: event(),
      onDetached: event(),
      onMoved: event(),
      onRemoved: event(),
      onReplaced: event(),
      onUpdated: event()
    },
    windows: {
      update(windowId, update) {
        updatedWindows.push([windowId, update]);
        return Promise.resolve();
      },
      onCreated: event(),
      onFocusChanged: event(),
      onRemoved: event()
    }
  };

  await import(`../mainsw.js?fifo=${Date.now()}`);
  await waitFor(() => sent.some((message) => message.type === "hello"));

  for (let index = 0; index < 64; index += 1) {
    portMessage.emit({
      type: "activate-tab",
      tabId: tab.id,
      requestId: `req-${index}`
    });
  }
  portMessage.emit({
    type: "activate-tab",
    tabId: tab.id,
    requestId: "req-overflow"
  });

  await waitFor(() =>
    commandResults(sent).some(
      (message) => message.requestId === "req-overflow"
    )
  );
  const overflow = commandResults(sent).find(
    (message) => message.requestId === "req-overflow"
  );
  assert.equal(overflow.ok, false);
  assert.deepEqual(overflow.error, {
    code: "too-many-commands",
    message: "Too many commands are already in flight.",
    retryable: true
  });
  await waitFor(() => pendingUpdates.length > 0);
  assert.equal(
    pendingUpdates.length,
    1,
    "Commands must execute one at a time."
  );
  assert.equal(updatedWindows.length, 1);

  while (commandResults(sent).filter((message) => message.ok).length < 64) {
    const resolve = pendingUpdates.shift();
    if (resolve) {
      resolve();
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 5));
  }

  assert.deepEqual(
    commandResults(sent)
      .filter((message) => message.ok)
      .map((message) => message.requestId),
    Array.from({ length: 64 }, (_, index) => `req-${index}`),
    "Results must correlate with FIFO command submission order."
  );
  assert.equal(
    commandResults(sent).length,
    65,
    "The overflow command must be rejected without being queued."
  );
});

test("activate-tab with windowId skips the tab lookup", async () => {
  const sent = [];
  const portMessage = event();
  const portDisconnect = event();
  const updatedWindows = [];
  const updatedTabs = [];
  let tabGetCalls = 0;

  globalThis.chrome = {
    runtime: {
      getURL(path) {
        return `chrome-extension://test${path}`;
      },
      connectNative() {
        return {
          postMessage(message) {
            sent.push(message);
          },
          onMessage: portMessage,
          onDisconnect: portDisconnect
        };
      },
      onInstalled: event(),
      onStartup: event(),
      lastError: undefined
    },
    storage: {
      local: createStorage()
    },
    tabs: {
      query() {
        return Promise.resolve([]);
      },
      get(tabId) {
        tabGetCalls += 1;
        return Promise.reject(new Error(`No tab with id: ${tabId}.`));
      },
      update(tabId, changes) {
        updatedTabs.push([tabId, changes]);
        return Promise.resolve({ id: tabId, windowId: 4 });
      },
      captureVisibleTab() {
        return new Promise(() => {});
      },
      onActivated: event(),
      onAttached: event(),
      onCreated: event(),
      onDetached: event(),
      onMoved: event(),
      onRemoved: event(),
      onReplaced: event(),
      onUpdated: event()
    },
    tabGroups: {
      query() {
        return Promise.resolve([]);
      },
      onCreated: event(),
      onMoved: event(),
      onRemoved: event(),
      onUpdated: event()
    },
    windows: {
      update(windowId, changes) {
        updatedWindows.push([windowId, changes]);
        return Promise.resolve({ id: windowId });
      },
      onCreated: event(),
      onFocusChanged: event(),
      onRemoved: event()
    }
  };
  globalThis.fetch = async () =>
    new Response(new Uint8Array([137, 80, 78, 71]), {
      headers: { "content-type": "image/png" }
    });

  await import(`../mainsw.js?window-id=${Date.now()}`);
  await waitFor(() => sent.some((message) => message.type === "hello"));

  portMessage.emit({
    type: "activate-tab",
    tabId: 30,
    windowId: 4,
    requestId: "req-fast"
  });
  await waitFor(() =>
    sent.some(
      (message) =>
        message.type === "command-result"
        && message.requestId === "req-fast"
    )
  );
  const fast = sent.find((message) => message.requestId === "req-fast");
  assert.equal(fast.ok, true);
  assert.deepEqual(updatedWindows, [[4, { focused: true }]]);
  assert.deepEqual(updatedTabs, [[30, { active: true }]]);
  assert.equal(tabGetCalls, 0, "windowId must skip the tabs.get round trip");
  assert.deepEqual(
    { tabId: fast.result.tabId, windowId: fast.result.windowId },
    { tabId: 30, windowId: 4 }
  );
  assert.equal("discarded" in fast.result, false);
  assert.equal("get" in fast.result.timings, false);
  for (const phase of ["focus", "activate", "total"]) {
    assert.equal(typeof fast.result.timings[phase], "number");
  }

  portMessage.emit({
    type: "activate-tab",
    tabId: 30,
    windowId: "4",
    requestId: "req-bad"
  });
  await waitFor(() =>
    sent.some(
      (message) =>
        message.type === "command-result"
        && message.requestId === "req-bad"
    )
  );
  const bad = sent.find((message) => message.requestId === "req-bad");
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "invalid-message");
  assert.deepEqual(updatedWindows, [[4, { focused: true }]]);
});

function createPreviewHarness(initialStatus) {
  const sent = [];
  const portMessage = event();
  const portDisconnect = event();
  const onUpdated = event();
  const captures = [];
  const tab = {
    id: 1,
    windowId: 1,
    index: 0,
    active: true,
    pinned: false,
    groupId: -1,
    mutedInfo: { muted: false },
    audible: false,
    discarded: false,
    status: initialStatus,
    title: "Current",
    url: "https://current.example",
    lastAccessed: 30
  };

  globalThis.chrome = {
    runtime: {
      getURL(path) {
        return `chrome-extension://test${path}`;
      },
      connectNative() {
        return {
          postMessage(message) {
            sent.push(message);
          },
          onMessage: portMessage,
          onDisconnect: portDisconnect
        };
      },
      onInstalled: event(),
      onStartup: event(),
      lastError: undefined
    },
    storage: {
      local: createStorage()
    },
    tabs: {
      query(query) {
        return Promise.resolve(
          query.active && query.lastFocusedWindow ? [tab] : [tab]
        );
      },
      get(tabId) {
        return tabId === tab.id
          ? Promise.resolve(tab)
          : Promise.reject(new Error(`No tab with id: ${tabId}.`));
      },
      captureVisibleTab(windowId, options) {
        captures.push([windowId, options]);
        return Promise.resolve("data:image/jpeg;base64,AAAA");
      },
      onActivated: event(),
      onAttached: event(),
      onCreated: event(),
      onDetached: event(),
      onMoved: event(),
      onRemoved: event(),
      onReplaced: event(),
      onUpdated
    },
    tabGroups: {
      query() {
        return Promise.resolve([]);
      },
      onCreated: event(),
      onMoved: event(),
      onRemoved: event(),
      onUpdated: event()
    },
    windows: {
      update() {
        return Promise.resolve({});
      },
      onCreated: event(),
      onFocusChanged: event(),
      onRemoved: event()
    }
  };
  globalThis.fetch = async () =>
    new Response(new Uint8Array([137, 80, 78, 71]), {
      headers: { "content-type": "image/png" }
    });

  return { sent, portMessage, onUpdated, captures, tab };
}

test("previews are captured soon after activation", async () => {
  const harness = createPreviewHarness("complete");

  await import(`../mainsw.js?preview-early=${Date.now()}`);
  harness.portMessage.emit({ type: "host-ready" });
  await waitFor(() => harness.captures.length === 1, 600);
  assert.deepEqual(harness.captures[0], [1, { format: "jpeg", quality: 45 }]);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(
    harness.captures.length,
    1,
    "A preview of a settled page must not be recaptured."
  );
});

test("a preview captured while loading is replaced once the page settles", async () => {
  const harness = createPreviewHarness("loading");

  await import(`../mainsw.js?preview-loading=${Date.now()}`);
  harness.portMessage.emit({ type: "host-ready" });
  await waitFor(() => harness.captures.length === 1, 600);
  await waitFor(() => harness.captures.length === 2, 1_500);
  harness.tab.status = "complete";
  harness.onUpdated.emit(1, { status: "complete" }, harness.tab);
  await waitFor(() => harness.captures.length === 3, 2_000);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(
    harness.captures.length,
    3,
    "Once the page has settled, the preview must not be captured again."
  );
});

test("the extension version fallback matches the manifest", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../manifest.json", import.meta.url), "utf8")
  );
  const source = await readFile(new URL("../mainsw.js", import.meta.url), "utf8");
  const match = source.match(
    /const EXTENSION_VERSION = chrome\.runtime\.getManifest\?\.\(\)\.version \?\? "([^"]+)"/
  );
  assert.ok(match, "mainsw.js must declare an EXTENSION_VERSION fallback");
  assert.equal(
    match[1],
    manifest.version,
    "Bump manifest.json and the mainsw.js fallback together so nostos status reports the loaded build."
  );
});

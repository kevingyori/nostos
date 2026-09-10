import assert from "node:assert/strict";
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

test("service worker sends every tab in MRU order and activates requests", async () => {
  const previewDataUrl =
    `data:image/jpeg;base64,${"A".repeat(200_000)}`;
  const sent = [];
  const portMessage = event();
  const portDisconnect = event();
  const onActivated = event();
  const onRemoved = event();
  const captures = [];
  const faviconRequests = [];
  const tabs = [
    {
      id: 10,
      windowId: 1,
      index: 0,
      active: false,
      pinned: false,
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
      title: "Previous",
      url: "chrome://extensions",
      lastAccessed: 20
    }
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
        return Promise.resolve(tabs.find((tab) => tab.id === tabId));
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
  globalThis.fetch = async (url) => {
    faviconRequests.push(String(url));
    return new Response(new Uint8Array([137, 80, 78, 71]), {
      headers: { "content-type": "image/png" }
    });
  };

  await import(`../mainsw.js?test=${Date.now()}`);
  portMessage.emit({ type: "host-ready" });
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(sent[0].type, "tabs-snapshot");
  assert.deepEqual(
    sent[0].tabs.map((tab) => tab.id),
    [20, 30, 10]
  );
  assert.equal(sent[0].tabs.length, 3);

  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.deepEqual(captures, [
    [2, { format: "jpeg", quality: 45 }]
  ]);
  assert.equal(
    sent.find((message) => message.type === "tab-preview").dataUrl,
    previewDataUrl
  );
  assert.equal(
    typeof sent.at(-1).tabs[0].previewCapturedAt,
    "number"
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

  portMessage.emit({ type: "activate-tab", tabId: 30 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(updatedWindows, [[1, { focused: true }]]);
  assert.deepEqual(updatedTabs, [[30, { active: true }]]);
  assert.deepEqual(
    sent.filter((message) => message.type === "activation-result").at(-1),
    {
      type: "activation-result",
      tabId: 30,
      ok: true
    }
  );
});

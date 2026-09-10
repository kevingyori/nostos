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

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the service worker.");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createHarness({ tabs, fetchImpl }) {
  const sent = [];
  const portMessage = event();
  const portDisconnect = event();
  const onUpdated = event();
  const onActivated = event();
  const onFocusChanged = event();
  const stats = {
    queries: 0,
    faviconRequests: 0,
    captures: 0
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
    tabs: {
      query(query) {
        stats.queries += 1;
        return Promise.resolve(
          query.active && query.lastFocusedWindow
            ? [tabs.find((tab) => tab.active)]
            : tabs
        );
      },
      get(tabId) {
        return Promise.resolve(tabs.find((tab) => tab.id === tabId));
      },
      update() {
        return Promise.resolve();
      },
      captureVisibleTab() {
        stats.captures += 1;
        return new Promise(() => {});
      },
      onActivated,
      onAttached: event(),
      onCreated: event(),
      onDetached: event(),
      onMoved: event(),
      onRemoved: event(),
      onReplaced: event(),
      onUpdated
    },
    windows: {
      update() {
        return Promise.resolve();
      },
      onCreated: event(),
      onFocusChanged,
      onRemoved: event()
    }
  };

  globalThis.fetch = async () => {
    stats.faviconRequests += 1;
    return fetchImpl();
  };

  return { sent, portMessage, onUpdated, onActivated, onFocusChanged, stats };
}

function snapshots(sent) {
  return sent.filter((message) => message.type === "tabs-snapshot");
}

function exampleTabs(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    windowId: 1,
    index,
    active: index === 0,
    pinned: false,
    title: `Tab ${index + 1}`,
    url: `https://tab${index + 1}.example`,
    lastAccessed: 10_000 - index * 10
  }));
}

test("snapshots include every tab, not just the preview window", async () => {
  const tabs = exampleTabs(60);
  const harness = createHarness({
    tabs,
    fetchImpl: () =>
      new Response(new Uint8Array([137, 80, 78, 71]), {
        headers: { "content-type": "image/png" }
      })
  });

  await import(`../mainsw.js?steady-state=${Date.now()}`);
  harness.portMessage.emit({ type: "host-ready" });
  await waitFor(() => snapshots(harness.sent).length > 0);

  const initial = snapshots(harness.sent).at(-1);
  assert.equal(
    initial.tabs.length,
    60,
    "Snapshots must include every open tab."
  );

  // Updates to tabs beyond the 20-tab preview window must still refresh the
  // snapshot so consumers like the CLI see current state.
  const initialSnapshots = snapshots(harness.sent).length;
  tabs[20].title = "Tab 21 (1)";
  harness.onUpdated.emit(21, { title: "Tab 21 (1)" }, tabs[20]);
  await waitFor(() => snapshots(harness.sent).length > initialSnapshots);
  const latest = snapshots(harness.sent).at(-1);
  assert.equal(
    latest.tabs.length,
    60,
    "Refreshed snapshots must keep every tab."
  );
  assert.equal(
    latest.tabs[20].title,
    "Tab 21 (1)",
    "Updates outside the preview window must be delivered."
  );

  // Tab 2 is inside the preview window and must still deliver updates.
  tabs[1].title = "Tab 2 (1)";
  harness.onUpdated.emit(2, { title: "Tab 2 (1)" }, tabs[1]);
  await waitFor(
    () => snapshots(harness.sent).length > initialSnapshots + 1
  );
  const newest = snapshots(harness.sent).at(-1);
  assert.equal(newest.tabs[1].title, "Tab 2 (1)");
});

test("failed favicons are not retried on every snapshot", async () => {
  const tabs = exampleTabs(25);
  const harness = createHarness({
    tabs,
    fetchImpl: () => new Response("", { status: 404 })
  });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));

  try {
    await import(`../mainsw.js?favicon-cooldown=${Date.now()}`);
    harness.portMessage.emit({ type: "host-ready" });
    await waitFor(() => harness.stats.faviconRequests >= 20);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const initialSnapshots = snapshots(harness.sent).length;
    harness.onFocusChanged.emit(1);
    await waitFor(() => snapshots(harness.sent).length > initialSnapshots);
    harness.onFocusChanged.emit(1);
    await waitFor(
      () => snapshots(harness.sent).length > initialSnapshots + 1
    );
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(
      harness.stats.faviconRequests,
      20,
      "Cooling-down favicons must not be retried on every snapshot."
    );
    assert.equal(
      warnings.length,
      20,
      "Each failing favicon must warn once per cooldown."
    );
  } finally {
    console.warn = originalWarn;
  }
});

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

function createHarness({ windows = [1], tabs = [], groups = [] } = {}) {
  const sent = [];
  const portMessage = event();
  const portDisconnect = event();
  const state = {
    tabs: tabs.map((tab) => ({
      groupId: -1,
      mutedInfo: { muted: false },
      audible: false,
      discarded: false,
      pinned: false,
      active: false,
      title: `Tab ${tab.id}`,
      url: `https://tab${tab.id}.example`,
      lastAccessed: 100,
      ...tab
    })),
    groups: groups.map((group) => ({ ...group })),
    nextGroupId:
      groups.reduce((largest, group) => Math.max(largest, group.id), 0) + 1,
    focusedWindows: [],
    activatedTabs: []
  };

  function reindex(windowId) {
    state.tabs
      .filter((tab) => tab.windowId === windowId)
      .sort((left, right) => left.index - right.index)
      .forEach((tab, index) => {
        tab.index = index;
      });
  }

  function tabById(id) {
    return state.tabs.find((tab) => tab.id === id);
  }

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
        if (query?.windowId !== undefined) {
          return Promise.resolve(
            state.tabs.filter((tab) => tab.windowId === query.windowId)
          );
        }
        if (query?.active) {
          return Promise.resolve(state.tabs.filter((tab) => tab.active));
        }
        return Promise.resolve([...state.tabs]);
      },
      get(id) {
        const tab = tabById(id);
        return tab
          ? Promise.resolve(tab)
          : Promise.reject(new Error(`No tab with id: ${id}.`));
      },
      update(id, changes) {
        const tab = tabById(id);
        if (!tab) {
          return Promise.reject(new Error(`No tab with id: ${id}.`));
        }
        if (changes.pinned !== undefined) {
          tab.pinned = changes.pinned;
        }
        if (changes.muted !== undefined) {
          tab.mutedInfo = { ...(tab.mutedInfo ?? {}), muted: changes.muted };
        }
        if (changes.active !== undefined) {
          tab.active = changes.active;
          if (changes.active) {
            state.activatedTabs.push(id);
          }
        }
        return Promise.resolve(tab);
      },
      remove(ids) {
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) {
          const index = state.tabs.findIndex((tab) => tab.id === id);
          if (index === -1) {
            return Promise.reject(new Error(`No tab with id: ${id}.`));
          }
          const [removed] = state.tabs.splice(index, 1);
          reindex(removed.windowId);
        }
        return Promise.resolve();
      },
      move(ids, { windowId, index }) {
        const list = Array.isArray(ids) ? ids : [ids];
        const missing = list.find((id) => !tabById(id));
        if (missing !== undefined) {
          return Promise.reject(new Error(`No tab with id: ${missing}.`));
        }
        const moving = list.map((id) => tabById(id));
        for (const tab of moving) {
          state.tabs.splice(state.tabs.indexOf(tab), 1);
          tab.windowId = windowId;
        }
        const destination = state.tabs
          .filter((tab) => tab.windowId === windowId)
          .sort((left, right) => left.index - right.index);
        const insertion =
          index === -1 || index > destination.length
            ? destination.length
            : index;
        destination.splice(insertion, 0, ...moving);
        destination.forEach((tab, position) => {
          tab.index = position;
        });
        const destinationIds = new Set(destination.map((tab) => tab.id));
        state.tabs = [
          ...state.tabs.filter((tab) => !destinationIds.has(tab.id)),
          ...destination
        ];
        for (const other of new Set(state.tabs.map((tab) => tab.windowId))) {
          if (other !== windowId) {
            reindex(other);
          }
        }
        return Promise.resolve(moving.map((tab) => ({ ...tab })));
      },
      group({ tabIds, groupId, createProperties }) {
        const list = Array.isArray(tabIds) ? tabIds : [tabIds];
        const missing = list.find((id) => !tabById(id));
        if (missing !== undefined) {
          return Promise.reject(new Error(`No tab with id: ${missing}.`));
        }
        let group =
          groupId === undefined
            ? undefined
            : state.groups.find((candidate) => candidate.id === groupId);
        if (groupId !== undefined && !group) {
          return Promise.reject(new Error(`No group with id: ${groupId}.`));
        }
        if (!group) {
          const windowId =
            createProperties?.windowId ?? tabById(list[0]).windowId;
          group = {
            id: state.nextGroupId,
            windowId,
            title: "",
            color: "grey",
            collapsed: false
          };
          state.nextGroupId += 1;
          state.groups.push(group);
        }
        for (const id of list) {
          tabById(id).groupId = group.id;
        }
        return Promise.resolve(group.id);
      },
      ungroup(ids) {
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) {
          const tab = tabById(id);
          if (!tab) {
            return Promise.reject(new Error(`No tab with id: ${id}.`));
          }
          tab.groupId = -1;
        }
        state.groups = state.groups.filter((group) =>
          state.tabs.some((tab) => tab.groupId === group.id)
        );
        return Promise.resolve();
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
      get(id) {
        const group = state.groups.find((candidate) => candidate.id === id);
        return group
          ? Promise.resolve(group)
          : Promise.reject(new Error(`No group with id: ${id}.`));
      },
      query() {
        return Promise.resolve([...state.groups]);
      },
      update(id, changes) {
        const group = state.groups.find((candidate) => candidate.id === id);
        if (!group) {
          return Promise.reject(new Error(`No group with id: ${id}.`));
        }
        Object.assign(group, changes);
        return Promise.resolve(group);
      },
      move(id, { index }) {
        const group = state.groups.find((candidate) => candidate.id === id);
        if (!group) {
          return Promise.reject(new Error(`No group with id: ${id}.`));
        }
        const members = state.tabs
          .filter((tab) => tab.groupId === id)
          .sort((left, right) => left.index - right.index);
        const windowId = group.windowId;
        for (const tab of members) {
          state.tabs.splice(state.tabs.indexOf(tab), 1);
        }
        const destination = state.tabs
          .filter((tab) => tab.windowId === windowId)
          .sort((left, right) => left.index - right.index);
        const insertion =
          index === -1 || index > destination.length
            ? destination.length
            : index;
        destination.splice(insertion, 0, ...members);
        destination.forEach((tab, position) => {
          tab.index = position;
        });
        const destinationIds = new Set(destination.map((tab) => tab.id));
        state.tabs = [
          ...state.tabs.filter((tab) => !destinationIds.has(tab.id)),
          ...destination
        ];
        reindex(windowId);
        return Promise.resolve({ ...group, index: insertion });
      },
      onCreated: event(),
      onMoved: event(),
      onRemoved: event(),
      onUpdated: event()
    },
    windows: {
      get(id) {
        return windows.includes(id)
          ? Promise.resolve({ id })
          : Promise.reject(new Error(`No window with id: ${id}.`));
      },
      update(id, changes) {
        if (changes?.focused === true) {
          state.focusedWindows.push(id);
        }
        return Promise.resolve({});
      },
      onCreated: event(),
      onFocusChanged: event(),
      onRemoved: event()
    }
  };

  return { sent, state, portMessage, portDisconnect };
}

let harnessCounter = 0;

async function sendCommand(harness, message) {
  harness.portMessage.emit(message);
  await waitFor(() =>
    harness.sent.some(
      (sent) =>
        sent.type === "command-result" && sent.requestId === message.requestId
    )
  );
  return harness.sent.find(
    (sent) =>
      sent.type === "command-result" && sent.requestId === message.requestId
  );
}

async function loadExtension(harness) {
  harnessCounter += 1;
  await import(`../mainsw.js?commands=${harnessCounter}`);
  await waitFor(() =>
    harness.sent.some((message) => message.type === "hello")
  );
  const hello = harness.sent.find((message) => message.type === "hello");
  return hello.source.sourceId;
}

test("close-tabs reports per-tab outcomes and tab-not-found", async () => {
  const harness = createHarness({
    windows: [1, 2],
    tabs: [
      { id: 1, windowId: 1, index: 0, active: true },
      { id: 2, windowId: 1, index: 1 },
      { id: 3, windowId: 2, index: 0 }
    ]
  });
  const sourceId = await loadExtension(harness);

  const partial = await sendCommand(harness, {
    type: "close-tabs",
    requestId: "req-close-1",
    sourceId,
    tabIds: [1, 999]
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.command, "close-tabs");
  assert.equal(partial.sourceId, sourceId);
  assert.equal(partial.error.code, "partial-failure");
  assert.deepEqual(partial.result.tabs, [
    { tabId: 1, ok: true },
    {
      tabId: 999,
      ok: false,
      error: {
        code: "tab-not-found",
        message: "No tab with id: 999.",
        retryable: false
      }
    }
  ]);
  assert.deepEqual(
    harness.state.tabs.map((tab) => tab.id),
    [2, 3]
  );

  const missing = await sendCommand(harness, {
    type: "close-tabs",
    requestId: "req-close-2",
    sourceId,
    tabIds: [999]
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "tab-not-found");
  assert.deepEqual(missing.result.tabs, [
    {
      tabId: 999,
      ok: false,
      error: {
        code: "tab-not-found",
        message: "No tab with id: 999.",
        retryable: false
      }
    }
  ]);

  const duplicate = await sendCommand(harness, {
    type: "close-tabs",
    requestId: "req-close-3",
    sourceId,
    tabIds: [2, 2]
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, "invalid-message");
});

test("move-tabs reports observed state and rejects unsafe batches", async () => {
  const harness = createHarness({
    windows: [1, 2],
    tabs: [
      { id: 1, windowId: 1, index: 0, active: true },
      { id: 2, windowId: 1, index: 1 },
      { id: 3, windowId: 1, index: 2 },
      { id: 4, windowId: 2, index: 0 }
    ]
  });
  const sourceId = await loadExtension(harness);

  const moved = await sendCommand(harness, {
    type: "move-tabs",
    requestId: "req-move-1",
    sourceId,
    tabIds: [3],
    destination: { index: 0 }
  });
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.result.tabs, [
    {
      tabId: 3,
      ok: true,
      observed: { windowId: 1, index: 0, groupId: null, pinned: false }
    }
  ]);
  assert.deepEqual(
    [...harness.state.tabs]
      .sort(
        (left, right) =>
          left.windowId - right.windowId || left.index - right.index
      )
      .map((tab) => tab.id),
    [3, 1, 2, 4]
  );

  harness.state.tabs.find((tab) => tab.id === 1).pinned = true;
  const mixed = await sendCommand(harness, {
    type: "move-tabs",
    requestId: "req-move-2",
    sourceId,
    tabIds: [1, 2],
    destination: { index: 0 }
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.error.code, "precondition-failed");
});

test("move-tabs refuses grouped tabs leaving a window or their group", async () => {
  const harness = createHarness({
    windows: [1, 2],
    tabs: [
      { id: 1, windowId: 1, index: 0 },
      { id: 2, windowId: 1, index: 1 },
      { id: 3, windowId: 2, index: 0 }
    ],
    groups: [{ id: 7, windowId: 1, title: "Work", color: "blue" }]
  });
  harness.state.tabs.find((tab) => tab.id === 1).groupId = 7;
  harness.state.tabs.find((tab) => tab.id === 2).groupId = 7;
  const sourceId = await loadExtension(harness);

  const crossing = await sendCommand(harness, {
    type: "move-tabs",
    requestId: "req-move-cross",
    sourceId,
    tabIds: [1],
    destination: { windowId: 2, index: 0 }
  });
  assert.equal(crossing.ok, false);
  assert.equal(crossing.error.code, "precondition-failed");
  assert.equal(crossing.result.tabs[0].error.code, "precondition-failed");

  const subset = await sendCommand(harness, {
    type: "move-tabs",
    requestId: "req-move-subset",
    sourceId,
    tabIds: [1],
    destination: { index: 1 }
  });
  assert.equal(subset.ok, false);
  assert.equal(subset.result.tabs[0].error.code, "precondition-failed");
  assert.match(subset.result.tabs[0].error.message, /leave its group/);
});

test("move-tabs refuses an ungrouped tab targeting a group interior", async () => {
  const harness = createHarness({
    windows: [1],
    tabs: [
      { id: 1, windowId: 1, index: 0 },
      { id: 2, windowId: 1, index: 3 },
      { id: 3, windowId: 1, index: 1 },
      { id: 4, windowId: 1, index: 2 }
    ],
    groups: [{ id: 8, windowId: 1, title: "Work", color: "red" }]
  });
  harness.state.tabs.find((tab) => tab.id === 3).groupId = 8;
  harness.state.tabs.find((tab) => tab.id === 4).groupId = 8;
  const sourceId = await loadExtension(harness);

  const interior = await sendCommand(harness, {
    type: "move-tabs",
    requestId: "req-move-interior",
    sourceId,
    tabIds: [2],
    destination: { index: 2 }
  });
  assert.equal(interior.ok, false);
  assert.equal(interior.result.tabs[0].error.code, "precondition-failed");
  assert.match(interior.result.tabs[0].error.message, /join group 8/);
});

test("create-group makes one group per window and rejects pinned tabs", async () => {
  const harness = createHarness({
    windows: [1, 2],
    tabs: [
      { id: 1, windowId: 1, index: 0 },
      { id: 2, windowId: 1, index: 1 },
      { id: 3, windowId: 2, index: 0 }
    ]
  });
  const sourceId = await loadExtension(harness);

  const created = await sendCommand(harness, {
    type: "create-group",
    requestId: "req-group-1",
    sourceId,
    tabIds: [1, 2, 3],
    title: "Work",
    color: "blue",
    windowPolicy: "per-window"
  });
  assert.equal(created.ok, true);
  assert.equal(created.result.groups.length, 2);
  const first = created.result.groups.find((group) => group.windowId === 1);
  const second = created.result.groups.find((group) => group.windowId === 2);
  assert.equal(first.ok, true);
  assert.deepEqual(first.tabIds, [1, 2]);
  assert.equal(second.ok, true);
  assert.deepEqual(second.tabIds, [3]);
  assert.notEqual(first.groupId, second.groupId);
  assert.deepEqual(
    harness.state.groups.map((group) => ({
      id: group.id,
      windowId: group.windowId,
      title: group.title,
      color: group.color
    })),
    [
      { id: first.groupId, windowId: 1, title: "Work", color: "blue" },
      { id: second.groupId, windowId: 2, title: "Work", color: "blue" }
    ]
  );

  harness.state.tabs.find((tab) => tab.id === 1).pinned = true;
  const pinned = await sendCommand(harness, {
    type: "create-group",
    requestId: "req-group-2",
    sourceId,
    tabIds: [1],
    title: "Pinned",
    windowPolicy: "per-window"
  });
  assert.equal(pinned.ok, false);
  assert.equal(pinned.error.code, "precondition-failed");

  const badColor = await sendCommand(harness, {
    type: "create-group",
    requestId: "req-group-3",
    sourceId,
    tabIds: [2],
    title: "Bad",
    color: "chartreuse",
    windowPolicy: "per-window"
  });
  assert.equal(badColor.ok, false);
  assert.equal(badColor.error.code, "invalid-message");

  const badPolicy = await sendCommand(harness, {
    type: "create-group",
    requestId: "req-group-4",
    sourceId,
    tabIds: [2],
    title: "Bad",
    windowPolicy: "per-tab"
  });
  assert.equal(badPolicy.ok, false);
  assert.equal(badPolicy.error.code, "invalid-message");
});

test("add-to-group and update-group enforce window preconditions", async () => {
  const harness = createHarness({
    windows: [1, 2],
    tabs: [
      { id: 1, windowId: 1, index: 0, groupId: 9, pinned: false },
      { id: 2, windowId: 1, index: 1 },
      { id: 3, windowId: 1, index: 2, pinned: true },
      { id: 4, windowId: 2, index: 0 }
    ],
    groups: [{ id: 9, windowId: 1, title: "Work", color: "blue" }]
  });
  const sourceId = await loadExtension(harness);

  const already = await sendCommand(harness, {
    type: "add-to-group",
    requestId: "req-add-1",
    sourceId,
    groupId: 9,
    expectedWindowId: 1,
    tabIds: [1]
  });
  assert.equal(already.ok, true);
  assert.deepEqual(already.result.tabs, [
    { tabId: 1, ok: true, changed: false, groupId: 9 }
  ]);

  const partial = await sendCommand(harness, {
    type: "add-to-group",
    requestId: "req-add-2",
    sourceId,
    groupId: 9,
    expectedWindowId: 1,
    tabIds: [2, 3, 4]
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.result.groupId, 9);
  assert.equal(partial.result.tabs[0].ok, true);
  assert.equal(partial.result.tabs[0].changed, true);
  assert.equal(partial.result.tabs[1].error.code, "precondition-failed");
  assert.equal(partial.result.tabs[2].error.code, "stale-window");
  assert.equal(harness.state.tabs.find((tab) => tab.id === 2).groupId, 9);

  const stale = await sendCommand(harness, {
    type: "add-to-group",
    requestId: "req-add-3",
    sourceId,
    groupId: 9,
    expectedWindowId: 2,
    tabIds: [2]
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "stale-window");

  const updated = await sendCommand(harness, {
    type: "update-group",
    requestId: "req-update-1",
    sourceId,
    groupId: 9,
    expectedWindowId: 1,
    changes: { title: "Deep Work", color: "red", collapsed: true }
  });
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.result, {});
  const group = harness.state.groups.find((candidate) => candidate.id === 9);
  assert.equal(group.title, "Deep Work");
  assert.equal(group.color, "red");
  assert.equal(group.collapsed, true);

  const staleUpdate = await sendCommand(harness, {
    type: "update-group",
    requestId: "req-update-2",
    sourceId,
    groupId: 9,
    expectedWindowId: 2,
    changes: { collapsed: false }
  });
  assert.equal(staleUpdate.ok, false);
  assert.equal(staleUpdate.error.code, "stale-window");

  const missing = await sendCommand(harness, {
    type: "update-group",
    requestId: "req-update-3",
    sourceId,
    groupId: 99,
    expectedWindowId: 1,
    changes: { collapsed: false }
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "group-not-found");
});

test("ungroup-tabs and update-tabs report changed per tab", async () => {
  const harness = createHarness({
    windows: [1],
    tabs: [
      { id: 1, windowId: 1, index: 0, groupId: 5 },
      { id: 2, windowId: 1, index: 1 },
      { id: 3, windowId: 1, index: 2, mutedInfo: { muted: true } },
      { id: 4, windowId: 1, index: 3, groupId: 6 }
    ],
    groups: [
      { id: 5, windowId: 1, title: "Work", color: "blue" },
      { id: 6, windowId: 1, title: "Later", color: "red" }
    ]
  });
  const sourceId = await loadExtension(harness);

  const ungrouped = await sendCommand(harness, {
    type: "ungroup-tabs",
    requestId: "req-ungroup-1",
    sourceId,
    tabIds: [1, 2]
  });
  assert.equal(ungrouped.ok, true);
  assert.deepEqual(ungrouped.result.tabs, [
    { tabId: 1, ok: true, changed: true, groupId: null },
    { tabId: 2, ok: true, changed: false, groupId: null }
  ]);

  const pinned = await sendCommand(harness, {
    type: "update-tabs",
    requestId: "req-tabs-1",
    sourceId,
    tabIds: [2],
    changes: { pinned: true }
  });
  assert.equal(pinned.ok, true);
  assert.deepEqual(pinned.result.tabs, [{ tabId: 2, ok: true, changed: true }]);

  const pinnedAgain = await sendCommand(harness, {
    type: "update-tabs",
    requestId: "req-tabs-2",
    sourceId,
    tabIds: [2],
    changes: { pinned: true }
  });
  assert.equal(pinnedAgain.ok, true);
  assert.deepEqual(pinnedAgain.result.tabs, [
    { tabId: 2, ok: true, changed: false }
  ]);

  const muted = await sendCommand(harness, {
    type: "update-tabs",
    requestId: "req-tabs-3",
    sourceId,
    tabIds: [3],
    changes: { muted: false }
  });
  assert.equal(muted.ok, true);
  assert.deepEqual(muted.result.tabs, [{ tabId: 3, ok: true, changed: true }]);

  const mutedAgain = await sendCommand(harness, {
    type: "update-tabs",
    requestId: "req-tabs-4",
    sourceId,
    tabIds: [3],
    changes: { muted: false }
  });
  assert.equal(mutedAgain.ok, true);
  assert.deepEqual(mutedAgain.result.tabs, [
    { tabId: 3, ok: true, changed: false }
  ]);

  const groupedPin = await sendCommand(harness, {
    type: "update-tabs",
    requestId: "req-tabs-5",
    sourceId,
    tabIds: [4],
    changes: { pinned: true }
  });
  assert.equal(groupedPin.ok, false);
  assert.equal(groupedPin.result.tabs[0].error.code, "precondition-failed");

  const emptyChanges = await sendCommand(harness, {
    type: "update-tabs",
    requestId: "req-tabs-6",
    sourceId,
    tabIds: [1],
    changes: {}
  });
  assert.equal(emptyChanges.ok, false);
  assert.equal(emptyChanges.error.code, "invalid-message");
});

test("stale windows, missing groups, and missing tabs have clear codes", async () => {
  const harness = createHarness({
    windows: [1],
    tabs: [{ id: 1, windowId: 1, index: 0 }],
    groups: []
  });
  const sourceId = await loadExtension(harness);

  const stale = await sendCommand(harness, {
    type: "move-tabs",
    requestId: "req-stale-window",
    sourceId,
    tabIds: [1],
    destination: { windowId: 2, index: 0 }
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "stale-window");

  const missingGroup = await sendCommand(harness, {
    type: "add-to-group",
    requestId: "req-missing-group",
    sourceId,
    groupId: 77,
    expectedWindowId: 1,
    tabIds: [1]
  });
  assert.equal(missingGroup.ok, false);
  assert.equal(missingGroup.error.code, "group-not-found");

  const missingTabs = await sendCommand(harness, {
    type: "update-tabs",
    requestId: "req-missing-tabs",
    sourceId,
    tabIds: [1, 999],
    changes: { muted: true }
  });
  assert.equal(missingTabs.ok, false);
  assert.equal(missingTabs.error.code, "partial-failure");
  assert.equal(missingTabs.result.tabs[0].ok, true);
  assert.equal(missingTabs.result.tabs[0].changed, true);
  assert.equal(missingTabs.result.tabs[1].ok, false);
  assert.equal(missingTabs.result.tabs[1].error.code, "tab-not-found");
});

test("move-group moves a whole group and reports its position", async () => {
  const harness = createHarness({
    windows: [1, 2],
    tabs: [
      { id: 1, windowId: 1, index: 0 },
      { id: 2, windowId: 1, index: 1, groupId: 5 },
      { id: 3, windowId: 1, index: 2, groupId: 5 },
      { id: 4, windowId: 1, index: 3 }
    ],
    groups: [{ id: 5, windowId: 1, title: "Work", color: "blue" }]
  });
  const sourceId = await loadExtension(harness);

  const moved = await sendCommand(harness, {
    type: "move-group",
    requestId: "req-move-group-1",
    sourceId,
    groupId: 5,
    expectedWindowId: 1,
    index: 0
  });
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.result, {
    groupId: 5,
    windowId: 1,
    index: 0,
    changed: true
  });
  assert.deepEqual(
    [...harness.state.tabs]
      .filter((tab) => tab.windowId === 1)
      .sort((left, right) => left.index - right.index)
      .map((tab) => tab.id),
    [2, 3, 1, 4]
  );

  const appended = await sendCommand(harness, {
    type: "move-group",
    requestId: "req-move-group-2",
    sourceId,
    groupId: 5,
    expectedWindowId: 1,
    index: -1
  });
  assert.equal(appended.ok, true);
  assert.equal(appended.result.index, 2);
  assert.equal(appended.result.changed, true);
  assert.deepEqual(
    [...harness.state.tabs]
      .filter((tab) => tab.windowId === 1)
      .sort((left, right) => left.index - right.index)
      .map((tab) => tab.id),
    [1, 4, 2, 3]
  );

  const stale = await sendCommand(harness, {
    type: "move-group",
    requestId: "req-move-group-3",
    sourceId,
    groupId: 5,
    expectedWindowId: 2,
    index: 0
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "stale-window");

  const missing = await sendCommand(harness, {
    type: "move-group",
    requestId: "req-move-group-4",
    sourceId,
    groupId: 77,
    expectedWindowId: 1,
    index: 0
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "group-not-found");

  const badIndex = await sendCommand(harness, {
    type: "move-group",
    requestId: "req-move-group-5",
    sourceId,
    groupId: 5,
    expectedWindowId: 1,
    index: -5
  });
  assert.equal(badIndex.ok, false);
  assert.equal(badIndex.error.code, "invalid-message");
});

test("successful commands bypass the passive snapshot delay", async () => {
  const harness = createHarness({
    windows: [1],
    tabs: [{ id: 1, windowId: 1, index: 0, active: true }]
  });
  const sourceId = await loadExtension(harness);
  await waitFor(() =>
    harness.sent.some((message) => message.type === "tabs-snapshot")
  );
  const before = harness.sent.filter(
    (message) => message.type === "tabs-snapshot"
  ).length;

  // Record the timers the service worker schedules while the command runs,
  // but drive the test itself with the real timers so only the extension's
  // delays show up.
  const realSetTimeout = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (callback, delay, ...args) => {
    delays.push(delay);
    return realSetTimeout(callback, delay, ...args);
  };
  const waitWithRealTimers = async (predicate) => {
    const deadline = Date.now() + 2_000;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for the refreshed snapshot.");
      }
      await new Promise((resolve) => realSetTimeout(resolve, 5));
    }
  };
  try {
    harness.portMessage.emit({
      type: "update-tabs",
      requestId: "req-refresh-1",
      sourceId,
      tabIds: [1],
      changes: { pinned: true }
    });
    await waitWithRealTimers(() =>
      harness.sent.some(
        (message) =>
          message.type === "command-result" &&
          message.requestId === "req-refresh-1"
      )
    );
    await waitWithRealTimers(
      () =>
        harness.sent.filter((message) => message.type === "tabs-snapshot").length >
        before
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }

  assert.ok(
    delays.some((delay) => delay < 35),
    `expected the refresh before the 35ms passive delay, saw timers ${delays.join(", ")}`
  );
});

test("activate-tab honors focusWindow", async () => {
  const harness = createHarness({
    windows: [1],
    tabs: [
      { id: 7, windowId: 1, index: 0, active: false },
      { id: 8, windowId: 1, index: 1, active: false }
    ]
  });
  const sourceId = await loadExtension(harness);

  const focused = await sendCommand(harness, {
    type: "activate-tab",
    requestId: "req-focus",
    sourceId,
    tabId: 7,
    windowId: 1
  });
  assert.equal(focused.ok, true);
  assert.deepEqual(harness.state.focusedWindows, [1]);
  assert.equal(typeof focused.result.timings.focus, "number");

  const background = await sendCommand(harness, {
    type: "activate-tab",
    requestId: "req-background",
    sourceId,
    tabId: 8,
    windowId: 1,
    focusWindow: false
  });
  assert.equal(background.ok, true);
  assert.deepEqual(
    harness.state.focusedWindows,
    [1],
    "focusWindow false must not ask Chrome to raise the window"
  );
  assert.deepEqual(harness.state.activatedTabs, [7, 8]);
  assert.equal("focus" in background.result.timings, false);

  const invalid = await sendCommand(harness, {
    type: "activate-tab",
    requestId: "req-bad-focus",
    sourceId,
    tabId: 7,
    windowId: 1,
    focusWindow: "yes"
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "invalid-message");
});

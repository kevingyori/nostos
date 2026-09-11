import assert from "node:assert/strict";
import test from "node:test";
import {
  BoundedLineQueue,
  encodeNativeMessage,
  isCommand,
  isTabGroup,
  isTabsSnapshot,
  JsonLineDecoder,
  NativeMessageDecoder,
  negotiateVersion,
  SUPPORTED_COMMANDS
} from "../src/protocol.js";

test("native message decoder handles split and consecutive messages", () => {
  const first = encodeNativeMessage({ type: "first", value: 1 });
  const second = encodeNativeMessage({ type: "second", value: 2 });
  const decoder = new NativeMessageDecoder();

  assert.deepEqual(decoder.push(first.subarray(0, 3)), []);
  assert.deepEqual(
    decoder.push(Buffer.concat([first.subarray(3), second])),
    [
      { type: "first", value: 1 },
      { type: "second", value: 2 }
    ]
  );
});

test("json line decoder reassembles messages split across chunks", () => {
  const text = '{"type":"tabs-snapshot","title":"日本語 🚀"}\n';
  const bytes = Buffer.from(text, "utf8");
  const japaneseStart = bytes.indexOf(Buffer.from("日", "utf8"));
  const rocketStart = bytes.indexOf(Buffer.from("🚀", "utf8"));

  const decoder = new JsonLineDecoder();
  assert.deepEqual(decoder.push(bytes.subarray(0, japaneseStart + 1)), []);
  assert.deepEqual(
    decoder.push(bytes.subarray(japaneseStart + 1, rocketStart + 2)),
    []
  );
  assert.deepEqual(decoder.push(bytes.subarray(rocketStart + 2)), [
    { type: "tabs-snapshot", title: "日本語 🚀" }
  ]);
});

test("json line decoder accepts CRLF and skips blank lines", () => {
  const decoder = new JsonLineDecoder();
  assert.deepEqual(
    decoder.push(
      Buffer.from('\r\n{"type":"first"}\r\n\r\n{"type":"second"}\n')
    ),
    [{ type: "first" }, { type: "second" }]
  );
});

test("json line decoder rejects oversized lines", () => {
  const oversized = new JsonLineDecoder(64);
  assert.throws(
    () => oversized.push(Buffer.from(`{"title":"${"x".repeat(100)}"}\n`)),
    /maximum is 64/
  );

  const incomplete = new JsonLineDecoder(64);
  assert.throws(
    () => incomplete.push(Buffer.from("x".repeat(65))),
    /without a newline/
  );
});

test("negotiateVersion picks the highest common version", () => {
  assert.equal(negotiateVersion({ min: 1, max: 1 }), 1);
  assert.equal(negotiateVersion({ min: 0, max: 2 }, { min: 1, max: 1 }), 1);
  assert.equal(negotiateVersion({ min: 2, max: 3 }), null);
  assert.equal(negotiateVersion({ min: 0, max: 0 }, { min: 1, max: 1 }), null);
});

test("bounded line queue prioritizes urgent lines and coalesces keys", () => {
  const queue = new BoundedLineQueue(64);
  assert.equal(
    queue.enqueue("snapshot-1\n", { coalesceKey: "snapshot" }),
    "queued"
  );
  assert.equal(
    queue.enqueue("snapshot-2\n", { coalesceKey: "snapshot" }),
    "replaced"
  );
  assert.equal(queue.enqueue("command\n", { priority: "urgent" }), "queued");
  assert.equal(queue.shift(), "command\n");
  assert.equal(queue.shift(), "snapshot-2\n");
  assert.equal(queue.shift(), undefined);
});

test("bounded line queue refuses overflow", () => {
  const queue = new BoundedLineQueue(8);
  assert.equal(queue.enqueue("12345678"), "queued");
  assert.equal(queue.enqueue("x"), "overflow");
});

test("command envelopes validate every supported command", () => {
  for (const type of SUPPORTED_COMMANDS) {
    assert.equal(
      isCommand({ type, requestId: "01J", sourceId: "source-1" }),
      true,
      type
    );
  }

  assert.equal(
    isCommand({
      type: "launch-missiles",
      requestId: "01J",
      sourceId: "source-1"
    }),
    false,
    "Unsupported command types must not pass the host."
  );
  assert.equal(isCommand({ type: "close-tabs", sourceId: "source-1" }), false);
  assert.equal(isCommand({ type: "close-tabs", requestId: "01J" }), false);
  assert.equal(isCommand("close-tabs"), false);
});

test("snapshot validation covers the phase 1 additions", () => {
  const group = {
    id: 4,
    windowId: 1,
    title: "Work",
    color: "blue",
    collapsed: false
  };
  assert.equal(isTabGroup(group), true);
  assert.equal(isTabGroup({ ...group, collapsed: "yes" }), false);
  assert.equal(isTabGroup({ ...group, color: 4 }), false);

  const snapshot = {
    type: "tabs-snapshot",
    sourceId: "source-1",
    profileId: "profile-1",
    revision: 1,
    generatedAt: 1,
    activeTabId: 2,
    groups: [group],
    tabs: [
      {
        id: 2,
        windowId: 1,
        index: 0,
        active: true,
        pinned: false,
        groupId: null,
        muted: false,
        audible: true,
        discarded: false,
        title: "Tab",
        url: "https://tab.example",
        lastAccessed: 1
      }
    ]
  };
  assert.equal(isTabsSnapshot(snapshot), true);
  assert.equal(
    isTabsSnapshot({ ...snapshot, groups: [{ ...group, id: "4" }] }),
    false
  );
  assert.equal(
    isTabsSnapshot({ ...snapshot, tabs: [{ ...snapshot.tabs[0], groupId: "4" }] }),
    false
  );
  assert.equal(
    isTabsSnapshot({ ...snapshot, tabs: [{ ...snapshot.tabs[0], muted: "no" }] }),
    false
  );

  // A phase 0 snapshot without the optional additions still validates.
  const legacy = {
    ...snapshot,
    groups: undefined,
    tabs: [
      {
        id: 2,
        windowId: 1,
        index: 0,
        active: true,
        pinned: false,
        title: "Tab",
        url: "https://tab.example",
        lastAccessed: 1
      }
    ]
  };
  assert.equal(isTabsSnapshot(legacy), true);
});

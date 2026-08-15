import assert from "node:assert/strict";
import test from "node:test";
import {
  actionForKey,
  initialSelection,
  movedSelection
} from "../src/navigation.js";
import type { TabsSnapshot } from "../src/protocol.js";

test("arrow keys and j/k/space map to tab navigation", () => {
  assert.equal(actionForKey("up", undefined, false), "previous");
  assert.equal(actionForKey("k", "k", false), "previous");
  assert.equal(actionForKey("down", undefined, false), "next");
  assert.equal(actionForKey("j", "j", false), "next");
  assert.equal(actionForKey("right", undefined, false), "activate");
  assert.equal(actionForKey("space", " ", false), "activate");
  assert.equal(actionForKey(undefined, " ", false), "activate");
});

test("selection starts on the previous MRU tab and wraps", () => {
  const snapshot: TabsSnapshot = {
    type: "tabs-snapshot",
    generatedAt: 1,
    activeTabId: 3,
    tabs: [
      {
        id: 3,
        windowId: 1,
        index: 2,
        active: true,
        pinned: false,
        title: "Current",
        url: "https://current.example",
        lastAccessed: 30
      },
      {
        id: 2,
        windowId: 1,
        index: 1,
        active: false,
        pinned: false,
        title: "Previous",
        url: "https://previous.example",
        lastAccessed: 20
      }
    ]
  };

  assert.equal(initialSelection(snapshot), 1);
  assert.equal(movedSelection(0, -1, 2), 1);
  assert.equal(movedSelection(1, 1, 2), 0);
});

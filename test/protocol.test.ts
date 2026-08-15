import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeNativeMessage,
  NativeMessageDecoder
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

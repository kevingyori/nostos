import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeNativeMessage,
  JsonLineDecoder,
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

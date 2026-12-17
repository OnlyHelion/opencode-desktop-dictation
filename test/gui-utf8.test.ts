// Seam 1: the UTF-8 codec the hint pipeline needs. The sandbox declares no
// TextEncoder/TextDecoder (opencode.d.ts globals are task/console/timers/
// AbortSignal/AbortController/module/exports/require only), and the sherpa
// tokens file is UTF-8 that may carry non-ASCII tokens for the 25 European
// languages. Expected bytes are the Unicode chart's own encodings - an
// independent source of truth.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface Utf8 {
  encode(text: string): Uint8Array;
  decode(bytes: Uint8Array): string;
}

const utf8 = loadGuiModule<Utf8>("utf8.js");

test("encode matches the Unicode chart's byte sequences", () => {
  const vectors: [string, number[]][] = [
    ["hello", [0x68, 0x65, 0x6c, 0x6c, 0x6f]],
    ["", []],
    ["é", [0xc3, 0xa9]], // U+00E9 LATIN SMALL LETTER E WITH ACUTE
    ["€", [0xe2, 0x82, 0xac]], // U+20AC EURO SIGN
    ["😀", [0xf0, 0x9f, 0x98, 0x80]], // U+1F600 GRINNING FACE (surrogate pair)
    ["日本語", [0xe6, 0x97, 0xa5, 0xe6, 0x9c, 0xac, 0xe8, 0xaa, 0x9e]],
  ];
  for (const [text, expected] of vectors) {
    assert.deepEqual([...utf8.encode(text)], expected, `encode(${JSON.stringify(text)})`);
  }
});

test("decode matches the Unicode chart's byte sequences", () => {
  const vectors: [number[], string][] = [
    [[0x68, 0x69], "hi"],
    [[], ""],
    [[0xc3, 0xa9], "é"],
    [[0xe2, 0x82, 0xac], "€"],
    [[0xf0, 0x9f, 0x98, 0x80], "\u{1f600}"],
    [[0xe6, 0x97, 0xa5], "日"],
  ];
  for (const [bytes, expected] of vectors) {
    assert.equal(utf8.decode(new Uint8Array(bytes)), expected, `decode(${bytes})`);
  }
});

test("encode/decode round-trip a mixed script string", () => {
  const text = "dictation café résumé 日本語 €😀 — ok";
  assert.equal(utf8.decode(utf8.encode(text)), text);
});

test("decode rejects a truncated or invalid sequence", () => {
  assert.throws(() => utf8.decode(new Uint8Array([0xe2, 0x82])), "truncated 3-byte sequence");
  assert.throws(() => utf8.decode(new Uint8Array([0xf0, 0x9f])), "truncated 4-byte sequence");
  assert.throws(() => utf8.decode(new Uint8Array([0x41, 0x80])), "stray continuation byte");
  assert.throws(() => utf8.decode(new Uint8Array([0xc3])), "truncated 2-byte sequence");
});

test("encode rejects a lone surrogate", () => {
  // An unpaired surrogate has no UTF-8 encoding; silently writing the CESU
  // replacement would corrupt the engine's vocab file.
  assert.throws(() => utf8.encode("\uD800"));
  assert.throws(() => utf8.encode("a\uDC00b"));
});

test("encode/decode survive tokens-file scale", () => {
  // tokens.txt is ~94 KB of mostly-ASCII lines with non-ASCII pieces; the
  // vocab build round-trips it through the codec on every first utterance.
  // The linear build must hold at that size (the string-building decode it
  // replaced was quadratic in the host VM's string model).
  const lines = Array.from({ length: 30_000 }, (_, i) => `piece${i % 997}é▁${i}`);
  const text = lines.join("\n");
  assert.equal(utf8.decode(utf8.encode(text)), text);
});

// Seam 1: the transport encoding that carries the recorded buffer across the
// Contracts boundary and into the engine's file writer. The Psychoscript
// sandbox declares no btoa/atob and Process stdin is text-only, so the gui
// halves hand-roll base64. Expected values are the RFC 4648 test vectors -
// an independent source of truth, not a recomputation of the implementation.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface Base64 {
  encode(bytes: Uint8Array): string;
  decode(text: string): Uint8Array;
}

const base64 = loadGuiModule<Base64>("base64.js");

// Deterministic byte patterns: every residue length mod 3, plus a large buffer.
function patternBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 7919) % 256;
  return bytes;
}

test("encode matches the RFC 4648 vectors", () => {
  const vectors: [string, string][] = [
    ["", ""],
    ["f", "Zg=="],
    ["fo", "Zm8="],
    ["foo", "Zm9v"],
    ["foob", "Zm9vYg=="],
    ["fooba", "Zm9vYmE="],
    ["foobar", "Zm9vYmFy"],
  ];
  for (const [text, expected] of vectors) {
    const bytes = new Uint8Array([...text].map((ch) => ch.charCodeAt(0)));
    assert.equal(base64.encode(bytes), expected, `encode(${JSON.stringify(text)})`);
  }
});

test("decode matches the RFC 4648 vectors", () => {
  const vectors: [string, string][] = [
    ["", ""],
    ["Zg==", "f"],
    ["Zm8=", "fo"],
    ["Zm9v", "foo"],
    ["Zm9vYg==", "foob"],
    ["Zm9vYmE=", "fooba"],
    ["Zm9vYmFy", "foobar"],
  ];
  for (const [text, expected] of vectors) {
    const decoded = base64.decode(text);
    assert.equal(String.fromCharCode(...decoded), expected, `decode(${JSON.stringify(text)})`);
  }
});

test("encode/decode round-trip every buffer length residue", () => {
  for (let length = 0; length <= 300; length++) {
    const bytes = patternBytes(length);
    const round = base64.decode(base64.encode(bytes));
    assert.deepEqual([...round], [...bytes], `round-trip at length ${length}`);
  }
});

test("a large buffer survives the round-trip", () => {
  // A 30 s utterance at 16 kHz mono 16-bit is ~960 KB; 100 KB covers the
  // multi-chunk path without slowing the suite.
  const bytes = patternBytes(100_000);
  assert.deepEqual([...base64.decode(base64.encode(bytes))], [...bytes]);
});

test("decode skips whitespace the shell tools may add", () => {
  // The encoder never emits whitespace, but a reader-side tool (base64 on
  // macOS) may wrap lines; the decoded bytes must not depend on that.
  assert.deepEqual([...base64.decode("Zm9v\nYmFy")], [...base64.decode("Zm9vYmFy")]);
  assert.deepEqual([...base64.decode(" Zm9v YmFy ")], [...base64.decode("Zm9vYmFy")]);
});

test("decode rejects input outside the alphabet or with a bad length", () => {
  assert.throws(() => base64.decode("Zm9vYmFy!"));
  assert.throws(() => base64.decode("!!!!"));
  assert.throws(() => base64.decode("Zg"), "length 2 is not a valid base64 length");
});

test("decode rejects characters above ASCII", () => {
  // The table covers ASCII only; a char code >= 128 has no entry. The old
  // string-building decode read undefined here and silently stored zero -
  // the contract ("rejects anything else") is enforced since the linear
  // rebuild.
  assert.throws(() => base64.decode("Zm9vé"));
  assert.throws(() => base64.decode("Zm9v éw=="));
});

test("decode/encode survive five-minute-cap scale", () => {
  // 9.6 MB of WAV rides as ~12.8 MB of base64 at the cap. The two-pass
  // linear decode must hold together at that size (the string-building
  // decode it replaced was quadratic in the host VM's string model).
  const bytes = patternBytes(1_300_000);
  const text = base64.encode(bytes);
  assert.equal(text.length, Math.ceil(bytes.length / 3) * 4);
  assert.deepEqual([...base64.decode(text)], [...bytes]);
});

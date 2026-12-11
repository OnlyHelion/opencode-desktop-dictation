import assert from "node:assert/strict";
import test from "node:test";

import { encodeUtterance, parseUtteranceReply } from "../src/live-server.ts";

// Unit tests for the main-half live-server module's pure exports: the
// utterance-frame encoding and the reply-text parsing. The spawn/WebSocket/
// slot glue is glue (repo precedent: e2e probes + the Desktop hand-check
// cover it, not CI).

test("encodeUtterance writes [u32 rate][u32 payload BYTE count][f32 samples]", () => {
  // 3 f32 samples = 12 payload bytes, the shape the window sends over Ipc.
  const samples = Float32Array.from([1, -0.5, 0.25]);
  const frame = encodeUtterance(16000, new Uint8Array(samples.buffer));
  assert.equal(frame.length, 8 + 12);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  assert.equal(view.getUint32(0, true), 16000);
  // THE CORRECTION: the second u32 is the payload's BYTE count (numSamples*4),
  // not the sample count. Sending 3 here makes the server wait for 4x the
  // payload (hang) or misread the frame. Verified against the official python
  // example (samples.size * 4) and the spike, which the server accepts.
  assert.equal(view.getUint32(4, true), 12);
  // The payload follows the header unchanged.
  assert.equal(view.getFloat32(8, true), 1);
  assert.equal(view.getFloat32(12, true), -0.5);
  assert.equal(view.getFloat32(16, true), 0.25);
});

test("encodeUtterance handles an empty payload", () => {
  const frame = encodeUtterance(16000, new Uint8Array(0));
  assert.equal(frame.length, 8);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  assert.equal(view.getUint32(0, true), 16000);
  assert.equal(view.getUint32(4, true), 0);
});

test("parseUtteranceReply reads the transcript from the server's JSON reply", () => {
  // The exact shape the resident server replies with one of per utterance -
  // the same JSON as the CLI, captured from the spike on 2026-12-10: only
  // "text" becomes the live draft; the other fields are ignored.
  const reply =
    '{"lang": "", "lang_probs": [], "emotion": "", "event": "", "text": "Looks to be fine for me.", "timestamps": [0.00, 0.24, 0.48], "durations": [0.24, 0.24, 0.24], "tokens": [" Looks", " to", " be"], "ys_log_probs": [-0.007, -0.001, -0.0004], "words": []}';
  assert.equal(parseUtteranceReply(reply), "Looks to be fine for me.");
});

test("an empty reply text is a valid result: silence decodes to nothing", () => {
  // Verified against the real engine: silence decodes to empty text. The
  // window keeps the last good draft on an empty result; parsing must not
  // treat it as an error.
  const reply =
    '{"lang": "", "text": "", "timestamps": [], "durations": [], "tokens": [], "ys_log_probs": [], "words": []}';
  assert.equal(parseUtteranceReply(reply), "");
});

test("parseUtteranceReply trims surrounding whitespace off the transcript", () => {
  assert.equal(parseUtteranceReply('{"text": "  hello  "}'), "hello");
});

test("parseUtteranceReply rejects malformed replies readably", () => {
  // The window toasts these verbatim (at most once per session), so they
  // must be readable, never a bare JSON error.
  assert.throws(() => parseUtteranceReply("not json"), /invalid JSON/);
  assert.throws(() => parseUtteranceReply(""), /invalid JSON/);
  assert.throws(() => parseUtteranceReply('{"nope": 1}'), /no text field/);
  assert.throws(() => parseUtteranceReply('{"text": 42}'), /not a string/);
});

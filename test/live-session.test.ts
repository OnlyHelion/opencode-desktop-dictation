import assert from "node:assert/strict";
import test from "node:test";

import {
  appendBlock,
  assembleDraft,
  collectSamples,
  createLiveSession,
  downsample,
  extendDraft,
  hasNewSpeech,
  markDecoded,
  planDraftWrite,
  tickDecision,
  toUtteranceBytes,
  userEdited,
} from "../src/live-session.ts";

// Unit tests for the window-half live-session module's pure exports. The tap
// glue, the tick timer and the composer writes are glue (repo precedent: e2e
// probes + the Desktop hand-check cover them); these tests drive the promised
// external behavior only.
test("downsample converts a mic-rate block to 16 kHz by linear interpolation", () => {
  // A constant signal survives any rate change unchanged.
  const constant = new Float32Array(48000).fill(0.5);
  assert.equal(downsample(constant, 48000).length, 16000);
  assert.ok(downsample(constant, 48000).every((sample) => sample === 0.5));

  // Worked example: 6 samples at 48 kHz, ratio 3 -> 2 output samples taken at
  // positions 0 and 3; the interpolation weight is 0 at both, so they are the
  // exact source samples.
  const ramp = Float32Array.from([0, 3, 6, 9, 12, 15]);
  assert.deepEqual(Array.from(downsample(ramp, 48000)), [0, 9]);

  // At the target rate the block passes through unchanged.
  assert.deepEqual(Array.from(downsample(ramp, 16000)), [0, 3, 6, 9, 12, 15]);

  // Empty in, empty out.
  assert.equal(downsample(new Float32Array(0), 48000).length, 0);
});

test("appendBlock downsamples on arrival and accounts the growing buffer", () => {
  const session = createLiveSession();
  assert.equal(session.sampleCount, 0);

  // A 48 kHz tap block is downsampled to 16 kHz on arrival: floor(3000/3).
  appendBlock(session, new Float32Array(3000).fill(0.25), 48000);
  assert.equal(session.sampleCount, 1000);

  // A 16 kHz block passes through; the buffer keeps its own copy (the tap's
  // event buffer is reused by the browser, so the callback must copy out).
  const block = Float32Array.from([1, 2, 3]);
  appendBlock(session, block, 16000);
  block[0] = 99; // mutating the caller's array must not touch the buffer
  assert.equal(session.sampleCount, 1003);

  // collectSamples returns the whole recording so far, in arrival order.
  assert.deepEqual(Array.from(collectSamples(session)), [
    ...new Float32Array(1000).fill(0.25),
    1,
    2,
    3,
  ]);
});

test("hasNewSpeech RMS-gates the tail after the watermark against SOUND_LEVEL", () => {
  const session = createLiveSession();

  // An empty buffer has no new speech.
  assert.equal(hasNewSpeech(session), false);

  // Loud audio past the watermark counts as new speech.
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.equal(hasNewSpeech(session), true);

  // Once decoded catches up, that same audio is no longer "new".
  markDecoded(session);
  assert.equal(hasNewSpeech(session), false);

  // A quiet tail below SOUND_LEVEL is silence: no new speech.
  appendBlock(session, new Float32Array(1600).fill(0.001), 16000);
  assert.equal(hasNewSpeech(session), false);

  // Loud audio after the watermark is new speech again.
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.equal(hasNewSpeech(session), true);
});

test("tickDecision skips while busy or silent, sends when there is new speech", () => {
  const session = createLiveSession();

  // Nothing appended yet: silent (nothing new to decode).
  assert.equal(tickDecision(session), "silent");

  // Loud audio after the watermark: send the whole buffer.
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.equal(tickDecision(session), "send");

  // While a decode is in flight the tick skips entirely, even with new audio.
  session.busy = true;
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.equal(tickDecision(session), "busy");

  // Once the decode lands and the watermark covers the audio, silent again.
  session.busy = false;
  markDecoded(session);
  assert.equal(tickDecision(session), "silent");
});

test("assembleDraft renders baseline + draft so existing text is never lost", () => {
  // The draft sits after the baseline (the composer text at session start).
  assert.equal(assembleDraft("TODO: ", "fix the bug"), "TODO: fix the bug");
  // An empty baseline just shows the draft.
  assert.equal(assembleDraft("", "hello"), "hello");
  // An empty draft (nothing decoded yet) is the baseline alone.
  assert.equal(assembleDraft("existing text", ""), "existing text");
  // Concatenation is direct: the baseline is preserved exactly as captured.
  assert.equal(assembleDraft("ab", "cd"), "abcd");
});

// Growth-only rendering (issue #17): the live draft is never rewritten
// mid-session. A fresh whole-buffer decode extends the rendered draft only when
// it starts with what is already rendered; a decode that revises earlier words
// is a revision the tick skips (the final pass repairs it).
test("extendDraft grows the rendered draft when the fresh decode extends it", () => {
  // Pure growth at the end: only the new suffix is rendered.
  assert.deepEqual(extendDraft("hello", "hello world"), { kind: "extend", suffix: " world" });
  // The first decode (nothing rendered yet) extends with the whole text.
  assert.deepEqual(extendDraft("", "hello"), { kind: "extend", suffix: "hello" });
  // An unchanged decode adds nothing (empty suffix the tick skips).
  assert.deepEqual(extendDraft("hello", "hello"), { kind: "extend", suffix: "" });
  // A whole new word run after a space grows by the full suffix.
  assert.deepEqual(extendDraft("I want to", "I want to eat pizza"), {
    kind: "extend",
    suffix: " eat pizza",
  });
});

test("extendDraft flags a revision when the fresh decode rewrites earlier words", () => {
  // The engine rephrased an earlier word: not pure growth, so a revision.
  assert.deepEqual(extendDraft("hello world", "hello there"), { kind: "revision" });
  // A dropped trailing word shrinks the text: also a revision (never shrink).
  assert.deepEqual(extendDraft("hello world", "hello"), { kind: "revision" });
  // A changed first word is a revision even when the tail matches.
  assert.deepEqual(extendDraft("cat sat", "the cat sat"), { kind: "revision" });
});

// The per-tick composer write decision (issue #17). The composer text the tick
// observes decides: if it no longer holds baseline + rendered the user took over
// (yield, edits win); otherwise the growth-only suffix is appended, or nothing
// happens on a revision / empty suffix.
test("planDraftWrite appends the growth suffix when the composer is untouched", () => {
  // Baseline "base", rendered "hello", composer still "basehello": pure growth.
  assert.deepEqual(planDraftWrite("hello", "hello world", "basehello", "base"), {
    kind: "append",
    suffix: " world",
  });
  // First write: nothing rendered yet, the composer holds the bare baseline.
  assert.deepEqual(planDraftWrite("", "hello", "base", "base"), {
    kind: "append",
    suffix: "hello",
  });
  // An empty baseline behaves the same.
  assert.deepEqual(planDraftWrite("", "hi", "", ""), { kind: "append", suffix: "hi" });
});

test("planDraftWrite yields when the user edited the composer (edits win)", () => {
  // The user typed after the last write: the composer diverged from baseline +
  // rendered, so dictation must stop writing even though the decode grew.
  assert.deepEqual(planDraftWrite("hello", "hello world", "basehello USER", "base"), {
    kind: "yield",
  });
  // The user cleared the composer.
  assert.deepEqual(planDraftWrite("hello", "hello world", "", "base"), { kind: "yield" });
  // A revision fresh decode does not rescue a diverged composer: yield wins.
  assert.deepEqual(planDraftWrite("hello world", "hello there", "baseEDIT", "base"), {
    kind: "yield",
  });
});

test("planDraftWrite skips on a revision or an empty suffix", () => {
  // The decode revised earlier words and the composer is untouched: skip.
  assert.deepEqual(planDraftWrite("hello world", "hello there", "basehello world", "base"), {
    kind: "none",
  });
  // The decode added nothing new (empty suffix): skip, no write.
  assert.deepEqual(planDraftWrite("hello", "hello", "basehello", "base"), { kind: "none" });
});

// "Edits win" (issue #17): the composer no longer holds exactly baseline +
// rendered draft, so the user edited it mid-session. finish() and discard() use
// this to keep the user's text instead of replacing or restoring over it.
test("userEdited detects when the composer diverges from the dictated text", () => {
  // Untouched: the composer still holds baseline + rendered.
  assert.equal(userEdited("base", "hello", "basehello"), false);
  // Nothing rendered yet and the composer holds the bare baseline.
  assert.equal(userEdited("base", "", "base"), false);
  // The user typed after the draft.
  assert.equal(userEdited("base", "hello", "basehello USER"), true);
  // The user cleared the composer.
  assert.equal(userEdited("base", "hello", ""), true);
  // The user deleted part of the baseline.
  assert.equal(userEdited("base", "", "bas"), true);
});

test("toUtteranceBytes exposes the samples as f32 little-endian bytes", () => {
  // The window never sees the websocket protocol: it hands the main half the
  // raw f32 LE samples plus the rate, and the main half encodes the frame.
  const bytes = toUtteranceBytes(Float32Array.from([1, -0.5, 0.25]));
  assert.equal(bytes.length, 12); // 3 samples * 4 bytes
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getFloat32(0, true), 1);
  assert.equal(view.getFloat32(4, true), -0.5);
  assert.equal(view.getFloat32(8, true), 0.25);
});

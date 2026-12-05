import assert from "node:assert/strict";
import test from "node:test";

import { HOP_MS, WINDOW_MS, dedupeChunk, resample } from "../src/chunks.ts";

test("decimates a ramp by an integer factor", () => {
  const ramp = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(resample(ramp, 2, 1), Float32Array.from([0, 2, 4, 6]));
  assert.deepEqual(resample(ramp, 3, 1), Float32Array.from([0, 3]));
});

test("interpolates between samples when the rate changes by a fraction", () => {
  // 48 kHz to 16 kHz: every third input sample lands exactly on an output sample.
  const ramp = Float32Array.from([0, 1, 2, 3, 4, 5]);
  assert.deepEqual(resample(ramp, 3, 1), Float32Array.from([0, 3]));
  // Upsampling halves the step: positions 0, 0.5, 1, 1.5 interpolate in between;
  // the last position clamps to the final input sample.
  assert.deepEqual(resample(Float32Array.from([0, 2]), 1, 2), Float32Array.from([0, 1, 2, 2]));
});

test("keeps the input unchanged at the same rate and handles empty input", () => {
  const ramp = Float32Array.from([0.1, -0.2, 0.3]);
  assert.deepEqual(resample(ramp, 48000, 48000), ramp);
  assert.deepEqual(resample(new Float32Array(0), 48000, 16000), new Float32Array(0));
});

test("window is wider than the hop so chunks overlap", () => {
  assert.ok(WINDOW_MS > HOP_MS);
});

test("drops the exact overlap between the draft tail and the chunk head", () => {
  assert.equal(dedupeChunk("hello world", "hello world"), "");
  assert.equal(dedupeChunk("fix the build now", "build now it compiles"), "it compiles");
});

test("drops a partial overlap", () => {
  assert.equal(dedupeChunk("hello beautiful world", "world peace"), "peace");
});

test("keeps the whole chunk when there is no overlap", () => {
  assert.equal(dedupeChunk("one two", "three four"), "three four");
});

test("handles an empty draft or an empty chunk", () => {
  assert.equal(dedupeChunk("", "hello world"), "hello world");
  assert.equal(dedupeChunk("   ", "hello world"), "hello world");
  assert.equal(dedupeChunk("hello world", ""), "");
});

test("matches words across case and punctuation differences", () => {
  assert.equal(dedupeChunk("Hello World.", "world peace"), "peace");
  // Punctuation-only "words" never glue two chunks together.
  assert.equal(dedupeChunk("hello ...", "... world"), "... world");
});

test("collapses a run of 3+ repeated phrases at the end of a chunk", () => {
  assert.equal(dedupeChunk("", "one more try one more try one more try"), "one more try");
  assert.equal(dedupeChunk("", "the the the"), "the");
  assert.equal(
    dedupeChunk("", "alpha beta gamma alpha beta gamma alpha beta gamma"),
    "alpha beta gamma",
  );
});

test("keeps a repeated phrase that occurs only twice", () => {
  // A real double repetition must not be eaten: only 3+ runs collapse.
  assert.equal(dedupeChunk("", "one more try, one more try"), "one more try, one more try");
  // Repetition away from the end is kept too.
  assert.equal(dedupeChunk("", "ha ha ha happy"), "ha ha ha happy");
});

test("collapses repeats before deduping the overlap", () => {
  assert.equal(dedupeChunk("one more try", "one more try one more try one more try"), "");
  assert.equal(dedupeChunk("say it again", "again again again"), "");
});

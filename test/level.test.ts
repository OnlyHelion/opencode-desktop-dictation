import assert from "node:assert/strict";
import test from "node:test";

import { INPUT_GAIN, levelSpeech } from "../src/level.ts";
import { SAMPLE_RATE } from "../src/wav.ts";

const tone = (seconds: number, peak: number) =>
  Float32Array.from(
    { length: Math.round(seconds * SAMPLE_RATE) },
    (_, i) => peak * Math.sin((2 * Math.PI * 200 * i) / SAMPLE_RATE),
  );
const peakOf = (samples: Float32Array) =>
  samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);
const join = (...parts: Float32Array[]) => Float32Array.from(parts.flatMap((part) => [...part]));
const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-3, `${actual} is not close to ${expected}`);

test("levelSpeech gives a quiet recording the full gain", () => {
  near(peakOf(levelSpeech(tone(1, 0.01))), 0.01 * INPUT_GAIN);
});

test("levelSpeech never clips, whatever the level or the jump between levels", () => {
  for (const peak of [0.1, 0.3, 0.8, 1, 1.2]) {
    const out = levelSpeech(join(tone(0.333, 0.005), tone(0.0137, peak), tone(0.5, 0.005)));
    assert.ok(peakOf(out) <= 0.9001, `peak ${peak} -> ${peakOf(out)}`);
  }
});

test("levelSpeech keeps the waveform of steady loud speech intact", () => {
  const input = tone(1, 0.8);
  const out = levelSpeech(input);
  const gain = peakOf(out) / peakOf(input);
  out.forEach((sample, i) => near(sample, input[i] * gain));
});

test("levelSpeech still lifts a quiet tail after a loud passage (#16)", () => {
  const out = levelSpeech(join(tone(1, 0.8), tone(1, 0.01)));
  near(peakOf(out.subarray(1.3 * SAMPLE_RATE)), 0.01 * INPUT_GAIN);
});

test("levelSpeech handles empty and silent recordings", () => {
  assert.equal(levelSpeech(new Float32Array(0)).length, 0);
  assert.deepEqual(levelSpeech(new Float32Array(500)), new Float32Array(500));
});

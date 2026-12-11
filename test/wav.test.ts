import assert from "node:assert/strict";
import test from "node:test";

import { MAX_SECONDS, SAMPLE_RATE, assertWav, encodeWav, trimTrailingSilence } from "../src/wav.ts";

test("encodes 16 kHz mono 16-bit PCM and clamps samples", () => {
  const wav = encodeWav(new Float32Array([0, 1, -1, 2]));
  const view = new DataView(wav.buffer);
  const text = (offset: number) => new TextDecoder().decode(wav.slice(offset, offset + 4));

  assert.equal(wav.length, 44 + 8);
  assert.equal(text(0), "RIFF");
  assert.equal(text(8), "WAVE");
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(40, true), 8);
  assert.deepEqual(
    [0, 1, 2, 3].map((i) => view.getInt16(44 + i * 2, true)),
    [0, 32767, -32768, 32767],
  );
});

test("accepts only encoded WAVs within the length limit", () => {
  assertWav(encodeWav(new Float32Array(SAMPLE_RATE)));
  assert.throws(() => assertWav(new Uint8Array(100)), /Invalid WAV/);
  assert.throws(() => assertWav(encodeWav(new Float32Array(4), 44100)), /Invalid WAV/);
  const truncated = encodeWav(new Float32Array(4)).subarray(0, 48);
  assert.throws(() => assertWav(truncated), /Invalid WAV/);
  const long = encodeWav(new Float32Array((MAX_SECONDS + 60) * SAMPLE_RATE));
  assert.throws(() => assertWav(long), /Recording too long/);
});

test("trims trailing silence and keeps a pad past the last sound", () => {
  // 0.5 s loud + 4 s silence at 16 kHz.
  const samples = new Float32Array(4.5 * SAMPLE_RATE);
  samples.fill(0.5, 0, 0.5 * SAMPLE_RATE);
  const trimmed = trimTrailingSilence(encodeWav(samples), 0.01, 4800);
  assert.ok(trimmed);
  assert.equal(trimmed.totalSamples, 4.5 * SAMPLE_RATE);
  assert.equal(trimmed.keptSamples, 0.5 * SAMPLE_RATE + 4800);
  assertWav(trimmed.wav);
  // The pad region holds the original (silent) samples, not invented audio.
  const view = new DataView(trimmed.wav.buffer);
  assert.equal(view.getInt16(44 + 0.5 * SAMPLE_RATE * 2, true), 0);
});

test("trim treats sub-threshold samples as silence and a loud tail as kept", () => {
  const quiet = new Float32Array(SAMPLE_RATE);
  quiet.fill(0.005); // below the 0.01 gate
  assert.equal(trimTrailingSilence(encodeWav(quiet), 0.01, 100), undefined);
  const loud = new Float32Array(SAMPLE_RATE);
  loud.fill(0.02);
  const trimmed = trimTrailingSilence(encodeWav(loud), 0.01, 100);
  assert.ok(trimmed);
  assert.equal(trimmed.keptSamples, trimmed.totalSamples);
});

test("trim reports no sound for a silent recording", () => {
  const silent = new Float32Array(SAMPLE_RATE);
  assert.equal(trimTrailingSilence(encodeWav(silent), 0.01, 100), undefined);
  assert.equal(trimTrailingSilence(encodeWav(new Float32Array(0)), 0.01, 100), undefined);
});

test("trim's pad never eats a soft word ending: sub-threshold decay inside the pad is kept", () => {
  // 0.5 s loud word + 0.1 s sub-threshold decay (a real word ending, below
  // the 0.01 gate) + 2 s silence. The cut lands past the last loud sample,
  // so the 300 ms pad must cover the decay - the word ending is never eaten.
  const loudSamples = 0.5 * SAMPLE_RATE;
  const decaySamples = 0.1 * SAMPLE_RATE;
  const samples = new Float32Array(loudSamples + decaySamples + 2 * SAMPLE_RATE);
  samples.fill(0.5, 0, loudSamples);
  samples.fill(0.005, loudSamples, loudSamples + decaySamples);
  const trimmed = trimTrailingSilence(encodeWav(samples), 0.01, 4800);
  assert.ok(trimmed);
  // Loud word + the whole pad: the decay sits fully inside the kept region.
  assert.equal(trimmed.keptSamples, loudSamples + 4800);
  // The decay holds its ORIGINAL samples (the word ending), not silence and
  // not invented audio: encodeWav writes 0.005 as int16 163.
  const view = new DataView(trimmed.wav.buffer);
  assert.equal(view.getInt16(44 + loudSamples * 2, true), 163);
  // Nothing is invented past the pad: the output ends exactly at the cut.
  assert.equal(trimmed.wav.length, 44 + (loudSamples + 4800) * 2);
});

test("trim cuts only the trailing silence: a mid-recording gap before a loud tail is kept", () => {
  // 0.5 s loud + 1 s silence + 0.5 s loud: the last loud sample is at the
  // very end, so nothing is cut - the mid gap is not trailing silence.
  const samples = new Float32Array(2 * SAMPLE_RATE);
  samples.fill(0.5, 0, 0.5 * SAMPLE_RATE);
  samples.fill(0.5, 1.5 * SAMPLE_RATE);
  const trimmed = trimTrailingSilence(encodeWav(samples), 0.01, 100);
  assert.ok(trimmed);
  assert.equal(trimmed.keptSamples, trimmed.totalSamples);
});

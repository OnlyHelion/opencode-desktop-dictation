// Seam 1: the WAV module the gui halves port. The host's Audio service hands
// back RIFF/WAVE bytes of its own making (which may carry chunks the old
// canonical 44-byte writer never did), so decodeWav walks the chunk list
// instead of trusting fixed offsets; the encoder still writes the canonical
// header, because the engine only ever sees OUR encoding. Expected values are
// the RIFF spec's own layout - the test builds its WAVs with a local builder,
// not with the module's encoder.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface Wav {
  SAMPLE_RATE: number;
  MAX_SECONDS: number;
  decodeWav(bytes: Uint8Array): { samples: Float32Array; sampleRate: number };
  encodeWav(samples: Float32Array, sampleRate?: number): Uint8Array;
  trimSamples(
    samples: Float32Array,
    threshold: number,
    padSamples: number,
  ): Float32Array | undefined;
}

const wav = loadGuiModule<Wav>("wav.js");

// Builds a RIFF/WAVE file per the spec: fmt (PCM 16-bit) + data, with an
// optional LIST chunk first - the shape a host recorder may produce.
function buildRiff(
  samples: ArrayLike<number>,
  opts: { list?: boolean; rate?: number; channels?: number; depth?: number; format?: number } = {},
): Uint8Array {
  const rate = opts.rate ?? 16000;
  const channels = opts.channels ?? 1;
  const depth = opts.depth ?? 16;
  const format = opts.format ?? 1;
  const list = opts.list ? new TextEncoder().encode("LISTINFO") : undefined;
  const dataBytes = samples.length * (depth / 8);
  const body = (list ? list.length + 8 : 0) + 8 + 16 + 8 + dataBytes; // LIST? + fmt + data
  // 12 = "RIFF" + the size field + "WAVE"; body is everything after the size field.
  const out = new Uint8Array(12 + body);
  const view = new DataView(out.buffer);
  let cursor = 0;
  const ascii = (text: string) => {
    for (let i = 0; i < text.length; i++) out[cursor++] = text.charCodeAt(i);
  };
  const u32 = (value: number) => {
    view.setUint32(cursor, value, true);
    cursor += 4;
  };
  const u16 = (value: number) => {
    view.setUint16(cursor, value, true);
    cursor += 2;
  };
  ascii("RIFF");
  u32(body);
  ascii("WAVE");
  if (list) {
    ascii("LIST");
    u32(list.length);
    out.set(list, cursor);
    cursor += list.length;
  }
  ascii("fmt ");
  u32(16);
  u16(format);
  u16(channels);
  u32(rate);
  u32(rate * channels * (depth / 8));
  u16(channels * (depth / 8));
  u16(depth);
  ascii("data");
  u32(dataBytes);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(cursor, Math.round(samples[i]), true);
    cursor += 2;
  }
  return out;
}

test("decodeWav reads PCM samples back at full resolution", () => {
  const decoded = wav.decodeWav(buildRiff([0, 16384, -16384, 32767, -32768]));
  assert.equal(decoded.sampleRate, 16000);
  assert.equal(decoded.samples.length, 5);
  const expected = [0, 0.5, -0.5, 32767 / 32768, -1];
  for (let i = 0; i < expected.length; i++) {
    assert.ok(
      Math.abs(decoded.samples[i] - expected[i]) <= 1 / 32768,
      `sample ${i}: ${decoded.samples[i]} vs ${expected[i]}`,
    );
  }
});

test("decodeWav walks the chunk list: a LIST chunk before fmt still decodes", () => {
  // The host-provided RIFF adaptation: fixed-offset parsing would miss fmt.
  const plain = wav.decodeWav(buildRiff([100, -200]));
  const listed = wav.decodeWav(buildRiff([100, -200], { list: true }));
  assert.deepEqual([...listed.samples], [...plain.samples]);
});

test("decodeWav rejects anything that is not 16 kHz mono 16-bit PCM", () => {
  const good = buildRiff([1, 2, 3]);
  assert.throws(() => wav.decodeWav(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])));
  const notWave = good.slice();
  notWave[8] = "X".charCodeAt(0);
  assert.throws(() => wav.decodeWav(notWave));
  assert.throws(() => wav.decodeWav(buildRiff([1], { channels: 2 })), "stereo");
  assert.throws(() => wav.decodeWav(buildRiff([1], { depth: 8 })), "8-bit");
  assert.throws(() => wav.decodeWav(buildRiff([1], { rate: 44100 })), "44.1 kHz");
  assert.throws(() => wav.decodeWav(buildRiff([1], { format: 3 })), "IEEE float");
  // Truncated: header promises more data than the buffer holds.
  assert.throws(() => wav.decodeWav(good.subarray(0, good.length - 4)));
});

test("decodeWav accepts an empty data chunk", () => {
  const decoded = wav.decodeWav(buildRiff([]));
  assert.equal(decoded.samples.length, 0);
  assert.equal(decoded.sampleRate, 16000);
});

test("encodeWav writes the canonical 44-byte header and clamps samples", () => {
  const encoded = wav.encodeWav(new Float32Array([0, 1, -1, 2]));
  const view = new DataView(encoded.buffer);
  const text = (offset: number) => String.fromCharCode(...encoded.slice(offset, offset + 4));
  assert.equal(encoded.length, 44 + 8);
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

test("trimSamples keeps a pad past the last sound and cuts trailing silence", () => {
  // 0.5 s loud + 4 s silence at 16 kHz.
  const samples = new Float32Array(4.5 * 16000);
  samples.fill(0.5, 0, 0.5 * 16000);
  const kept = wav.trimSamples(samples, 0.01, 4800);
  assert.ok(kept);
  assert.equal(kept.length, 0.5 * 16000 + 4800);
  // The pad region holds the original (silent) samples, not invented audio.
  assert.equal(kept[0.5 * 16000], 0);
});

test("trimSamples treats sub-threshold samples as silence and a loud tail as kept", () => {
  const quiet = new Float32Array(16000);
  quiet.fill(0.005); // below the 0.01 gate
  assert.equal(wav.trimSamples(quiet, 0.01, 100), undefined);
  const loud = new Float32Array(16000);
  loud.fill(0.02);
  const kept = wav.trimSamples(loud, 0.01, 100);
  assert.ok(kept);
  assert.equal(kept.length, loud.length);
});

test("trimSamples reports no sound for a silent or empty recording", () => {
  assert.equal(wav.trimSamples(new Float32Array(16000), 0.01, 100), undefined);
  assert.equal(wav.trimSamples(new Float32Array(0), 0.01, 100), undefined);
});

test("trimSamples' pad never eats a soft word ending", () => {
  // 0.5 s loud word + 0.1 s sub-threshold decay (a real word ending) + 2 s
  // silence: the cut lands past the last loud sample, so the pad covers the
  // decay and the word ending is never eaten - and keeps its ORIGINAL values.
  const loudSamples = 0.5 * 16000;
  const decaySamples = 0.1 * 16000;
  const samples = new Float32Array(loudSamples + decaySamples + 2 * 16000);
  samples.fill(0.5, 0, loudSamples);
  samples.fill(0.005, loudSamples, loudSamples + decaySamples);
  const kept = wav.trimSamples(samples, 0.01, 4800);
  assert.ok(kept);
  assert.equal(kept.length, loudSamples + 4800);
  assert.ok(Math.abs(kept[loudSamples] - 0.005) < 1e-6, "the decay keeps its samples");
});

test("trimSamples cuts only the trailing silence: a mid-recording gap is kept", () => {
  // 0.5 s loud + 1 s silence + 0.5 s loud: the last loud sample is at the
  // very end, so nothing is cut - the mid gap is not trailing silence.
  const samples = new Float32Array(2 * 16000);
  samples.fill(0.5, 0, 0.5 * 16000);
  samples.fill(0.5, 1.5 * 16000);
  const kept = wav.trimSamples(samples, 0.01, 100);
  assert.ok(kept);
  assert.equal(kept.length, samples.length);
});

// Seam 1: the preprocessing pipeline the gui halves run on the captured
// buffer before the engine sees it: decode the host's RIFF, level it (quiet
// passages lifted, no clipping), trim trailing silence, re-encode as the
// canonical WAV the one-shot CLI consumes. undefined means "no speech" - the
// window half toasts and no engine spawns. Cases port the old final-pass
// guards (too-short recordings, the #16 quiet tail) to the new pipeline.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface Preprocess {
  MIN_DECODABLE_SAMPLES: number;
  prepareUtterance(hostWav: Uint8Array): { wav: Uint8Array } | undefined;
}

interface Wav {
  SAMPLE_RATE: number;
  MAX_SECONDS: number;
  decodeWav(bytes: Uint8Array): { samples: Float32Array; sampleRate: number };
  encodeWav(samples: Float32Array, sampleRate?: number): Uint8Array;
}

const preprocess = loadGuiModule<Preprocess>("preprocess.js");
const wav = loadGuiModule<Wav>("wav.js");
const SAMPLE_RATE = 16000;

// A RIFF/WAVE file with a LIST chunk first: the host-provided shape.
function hostRiff(samples: Float32Array): Uint8Array {
  const dataBytes = samples.length * 2;
  const listBytes = 12; // "LIST" + size + "INFO"
  const body = listBytes + 8 + 16 + 8 + dataBytes;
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
  ascii("LIST");
  u32(4);
  ascii("INFO");
  ascii("fmt ");
  u32(16);
  u16(1);
  u16(1);
  u32(SAMPLE_RATE);
  u32(SAMPLE_RATE * 2);
  u16(2);
  u16(16);
  ascii("data");
  u32(dataBytes);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(cursor, Math.round(samples[i] * 32768), true);
    cursor += 2;
  }
  return out;
}

const tone = (seconds: number, peak: number, offset = 0) =>
  Float32Array.from(
    { length: Math.round(seconds * SAMPLE_RATE) },
    (_, i) => offset + peak * Math.sin((2 * Math.PI * 220 * i) / SAMPLE_RATE),
  );
const join = (...parts: Float32Array[]) => Float32Array.from(parts.flatMap((part) => [...part]));
const peakOf = (samples: Float32Array) =>
  samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);

test("a speech-like recording comes back as a canonical, trimmed WAV", () => {
  const speech = join(tone(0.5, 0.4), new Float32Array(2 * SAMPLE_RATE));
  const prepared = preprocess.prepareUtterance(hostRiff(speech));
  assert.ok(prepared, "speech must be prepared, not discarded");
  // Canonical output: 44-byte header, and the trailing silence is cut to the
  // 600 ms pad (9600 samples) past the last loud sample.
  const decoded = wav.decodeWav(prepared.wav);
  const view = new DataView(prepared.wav.buffer);
  assert.equal(String.fromCharCode(...prepared.wav.slice(0, 4)), "RIFF");
  assert.equal(view.getUint32(24, true), SAMPLE_RATE);
  assert.equal(decoded.samples.length, 0.5 * SAMPLE_RATE + 9600);
});

test("the quiet tail after a loud passage survives levelling and trim (#16)", () => {
  // Without levelling first, a 0.01-peak tail sits at the trim threshold and
  // the trim would cut the word ending; level-then-trim keeps it.
  const speech = join(tone(1, 0.8), tone(1, 0.01));
  const prepared = preprocess.prepareUtterance(hostRiff(speech));
  assert.ok(prepared, "the quiet tail must not read as no-speech");
  const decoded = wav.decodeWav(prepared.wav);
  // The tail is kept (both seconds plus pad) and lifted above the threshold.
  assert.ok(decoded.samples.length > 1.9 * SAMPLE_RATE);
  const tail = decoded.samples.subarray(1.2 * SAMPLE_RATE);
  assert.ok(peakOf(tail) > 0.01, `tail peak ${peakOf(tail)} must clear the sound gate`);
});

test("levelling runs before trimming: uniform sub-threshold audio is lifted into range", () => {
  // 0.005 everywhere is below the 0.01 trim gate raw; x8 levelling lifts it
  // to 0.04, so the recording transcribes instead of reading as no-speech.
  const quiet = new Float32Array(SAMPLE_RATE);
  quiet.fill(0.005);
  const prepared = preprocess.prepareUtterance(hostRiff(quiet));
  assert.ok(prepared, "levelling must run before the trim gate");
});

test("a silent recording is no-speech: undefined, nothing to decode", () => {
  assert.equal(preprocess.prepareUtterance(hostRiff(new Float32Array(SAMPLE_RATE))), undefined);
});

test("a recording too short for the engine is no-speech, not a crash", () => {
  // The engine's frontend conv aborts below MIN_DECODABLE_SAMPLES samples.
  assert.equal(
    preprocess.prepareUtterance(hostRiff(new Float32Array(preprocess.MIN_DECODABLE_SAMPLES - 1))),
    undefined,
  );
  const loud = new Float32Array(preprocess.MIN_DECODABLE_SAMPLES);
  loud.fill(0.5);
  assert.ok(
    preprocess.prepareUtterance(hostRiff(loud)),
    "exactly the minimum decodable length must prepare",
  );
});

test("garbage from the host throws a readable error instead of decoding", () => {
  assert.throws(() => preprocess.prepareUtterance(new Uint8Array([9, 9, 9, 9, 9, 9])));
});

test("a recording past the 5-minute cap throws instead of growing without bound", () => {
  const long = new Float32Array((wav.MAX_SECONDS + 30) * SAMPLE_RATE);
  long.fill(0.5);
  assert.throws(() => preprocess.prepareUtterance(hostRiff(long)), /too long/i);
});

// Regenerates test/fixtures/ci-tone-3s.wav, the CI full-decode fixture
// (ticket #38): 3 s of a two-tone signal at moderate amplitude, written by
// the production encoder (encodeWav: 16 kHz mono 16-bit PCM). Deterministic -
// the same bytes on every run. Deliberately synthetic: never commit a real
// human recording (licensing). The engine decodes any waveform of at least
// MIN_DECODABLE_SAMPLES; 48000 samples is far past the boundary, and the tone
// is not digital silence, so the decode probe gets a real result to parse.
// Run: node scripts/make-ci-fixture.ts
import fs from "node:fs";
import path from "node:path";

import { encodeWav, SAMPLE_RATE } from "../src/wav.ts";

const SECONDS = 3;
// Peak amplitude of the mix; moderate, well clear of clipping and of silence.
const AMPLITUDE = 0.25;
// A musical fifth (A3 + E4): tonal, speech-like enough to be a non-trivial
// input, and pure sines keep the bytes reproducible.
const TONES_HZ = [220, 330];

const samples = new Float32Array(SECONDS * SAMPLE_RATE);
for (let i = 0; i < samples.length; i++) {
  const t = i / SAMPLE_RATE;
  let value = 0;
  for (const hz of TONES_HZ) value += Math.sin(2 * Math.PI * hz * t);
  samples[i] = (AMPLITUDE * value) / TONES_HZ.length;
}

const file = path.join(import.meta.dirname, "..", "test", "fixtures", "ci-tone-3s.wav");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, encodeWav(samples));
console.log(`wrote ${file}: ${fs.statSync(file).size} bytes, ${SECONDS} s at ${SAMPLE_RATE} Hz`);

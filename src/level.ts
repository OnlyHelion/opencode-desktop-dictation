import { SAMPLE_RATE } from "./wav.ts";

// RMS above this counts as sound: the composer pill's heard indicator uses it
// (silence with noise suppression stays well below). The live-draft gate and
// the final-pass trim read the same threshold, so it lives here, next to the
// level it gates. (It lived in the retired AudioWorklet recorder module until
// the Psychoscript rewrite; the gui halves carry their own copy in gui/level.js.)
export const SOUND_LEVEL = 0.01;

// The most a quiet passage is raised. Parakeet drops trailing words at peaks
// <= 0.010, inconsistently by context (issue #16); x8 lifts them above the
// model's floor and above SOUND_LEVEL.
export const INPUT_GAIN = 8;

// No levelled sample exceeds this, so the 16-bit WAV never clips.
const PEAK_CEILING = 0.9;
const BLOCK = SAMPLE_RATE / 100; // 10 ms
// Gain ramps over +-SMOOTH blocks (100 ms): slow enough not to distort a word,
// quick enough that a soft word after a loud one still gets its lift.
const SMOOTH = 10;

// Levels a finished 16 kHz recording: quiet passages get the full INPUT_GAIN,
// louder ones only as much as fits under PEAK_CEILING. A fixed x8 clipped
// normal and loud speech, which cost words on the real engine; one gain for the
// whole buffer would leave a quiet tail after a loud passage too soft (#16).
//
// This is a lookahead limiter: each block takes the lowest gain any block
// within SMOOTH + 1 needs, then those gains are averaged over +-SMOOTH blocks
// and interpolated per sample. Every value averaged for a sample already
// respects that sample's own block, so the result can never overshoot.
export function levelSpeech(samples: Float32Array): Float32Array {
  const blocks = Math.ceil(samples.length / BLOCK);
  const allowed = new Float64Array(blocks);
  for (let b = 0; b < blocks; b++) {
    let peak = 0;
    const end = Math.min((b + 1) * BLOCK, samples.length);
    for (let i = b * BLOCK; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]));
    allowed[b] = Math.min(INPUT_GAIN, PEAK_CEILING / peak);
  }
  const clampBlock = (b: number) => Math.max(0, Math.min(blocks - 1, b));
  const held = allowed.map((_, b) => {
    let low = INPUT_GAIN;
    for (let k = -SMOOTH - 1; k <= SMOOTH + 1; k++) low = Math.min(low, allowed[clampBlock(b + k)]);
    return low;
  });
  const gains = held.map((_, b) => {
    let sum = 0;
    for (let k = -SMOOTH; k <= SMOOTH; k++) sum += held[clampBlock(b + k)];
    return sum / (2 * SMOOTH + 1);
  });
  return samples.map((sample, i) => {
    const position = (i + 0.5) / BLOCK - 0.5;
    const left = Math.floor(position);
    const from = gains[clampBlock(left)];
    const to = gains[clampBlock(left + 1)];
    return sample * (from + (to - from) * (position - left));
  });
}

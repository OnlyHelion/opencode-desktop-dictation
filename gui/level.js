// The quiet-boost levelling for the gui pipeline, ported from src/level.ts
// (issue #16's lookahead limiter: quiet passages get the full INPUT_GAIN,
// louder ones only as much as fits under the peak ceiling, gains smoothed
// over +-100 ms so a word is never distorted and a soft word after a loud
// one still gets its lift).
//
// SOUND_LEVEL lives here too: it was the recorder module's constant (the old
// AudioWorklet graph is retired - the host Audio service captures now), and
// both halves need it: the window half's heard-gate for the level meter, the
// app half's trailing-silence trim threshold.
//
// The two per-sample passes are slice primitives (blockPeaksInto,
// levelRangeInto) so the app half can level a 4.8 M-sample recording in
// chunks with yields between (the host aborts synchronous stretches over
// 250 ms; gui/chunked.js drives the chunks). levelSpeech is the whole-input
// composition the seam-1 tests pin.
//
// Pure module, seam-1 tested in test/gui-level.test.ts.

const { SAMPLE_RATE } = require("./wav.js");

// The most a quiet passage is raised. Parakeet drops trailing words at peaks
// <= 0.010, inconsistently by context (issue #16); x8 lifts them above the
// model's floor and above SOUND_LEVEL.
const INPUT_GAIN = 8;

// The "heard" gate: the same threshold the trim uses, so the meter's
// waveform/dash state and the trim's keep/cut decision agree on silence.
const SOUND_LEVEL = 0.01;

// No levelled sample exceeds this, so the 16-bit WAV never clips.
const PEAK_CEILING = 0.9;
const BLOCK = SAMPLE_RATE / 100; // 10 ms
// Gain ramps over +-SMOOTH blocks (100 ms): slow enough not to distort a word,
// quick enough that a soft word after a loud one still gets its lift.
const SMOOTH = 10;

/**
 * The peak gain per block for every block the sample range [fromSample,
 * toSample) touches: quiet blocks get the full INPUT_GAIN, louder ones only
 * as much as fits under PEAK_CEILING. Blocks are computed over their FULL
 * extent (a chunk edge re-computes its boundary blocks identically), so
 * chunked and whole runs agree.
 * @param {Float32Array} samples
 * @param {number} fromSample inclusive
 * @param {number} toSample exclusive
 * @param {Float64Array} allowed destination, block-indexed
 */
function blockPeaksInto(samples, fromSample, toSample, allowed) {
  const first = Math.floor(fromSample / BLOCK);
  const last = Math.ceil(toSample / BLOCK);
  for (let b = first; b < last; b++) {
    let peak = 0;
    const end = Math.min((b + 1) * BLOCK, samples.length);
    for (let i = b * BLOCK; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]));
    allowed[b] = Math.min(INPUT_GAIN, PEAK_CEILING / peak);
  }
}

/**
 * The smoothed per-block gains: each block holds the quietest allowed gain
 * within +-SMOOTH blocks (a soft word after a loud one still gets its lift),
 * then averages those held gains over +-SMOOTH blocks (the ramp). Block-scale
 * work (~22 comparisons per block), cheap enough to run whole.
 * @param {Float64Array} allowed
 * @returns {Float64Array}
 */
function smoothGains(allowed) {
  const blocks = allowed.length;
  const clampBlock = (b) => Math.max(0, Math.min(blocks - 1, b));
  const held = allowed.map((_, b) => {
    let low = INPUT_GAIN;
    for (let k = -SMOOTH - 1; k <= SMOOTH + 1; k++) low = Math.min(low, allowed[clampBlock(b + k)]);
    return low;
  });
  return held.map((_, b) => {
    let sum = 0;
    for (let k = -SMOOTH; k <= SMOOTH; k++) sum += held[clampBlock(b + k)];
    return sum / (2 * SMOOTH + 1);
  });
}

/**
 * Applies the smoothed gains to the samples [from, to) into `target`
 * (sample-index-aligned): each sample interpolates between its block's gain
 * and the next block's. Slice-local, so the app half can level in chunks.
 * @param {Float32Array} samples
 * @param {number} from inclusive
 * @param {number} to exclusive
 * @param {Float64Array} gains
 * @param {Float32Array} target
 */
function levelRangeInto(samples, from, to, gains, target) {
  const blocks = gains.length;
  const clampBlock = (b) => Math.max(0, Math.min(blocks - 1, b));
  for (let i = from; i < to; i++) {
    const position = (i + 0.5) / BLOCK - 0.5;
    const left = Math.floor(position);
    const fromGain = gains[clampBlock(left)];
    const toGain = gains[clampBlock(left + 1)];
    target[i] = samples[i] * (fromGain + (toGain - fromGain) * (position - left));
  }
}

/**
 * Levels a finished 16 kHz recording: quiet passages get the full INPUT_GAIN,
 * louder ones only as much as fits under PEAK_CEILING. The whole-input
 * composition of the three primitives above.
 * @param {Float32Array} samples
 * @returns {Float32Array}
 */
function levelSpeech(samples) {
  const blocks = Math.ceil(samples.length / BLOCK);
  const allowed = new Float64Array(blocks);
  blockPeaksInto(samples, 0, samples.length, allowed);
  const gains = smoothGains(allowed);
  // Allocated via slice() so the result carries the INPUT's constructor: the
  // old .map() did the same through species, and the seam-1 test compares
  // against test-realm arrays (cross-realm prototypes are not deepEqual).
  const levelled = samples.slice();
  levelRangeInto(samples, 0, samples.length, gains, levelled);
  return levelled;
}

module.exports = {
  INPUT_GAIN,
  SOUND_LEVEL,
  BLOCK,
  blockPeaksInto,
  smoothGains,
  levelRangeInto,
  levelSpeech,
};

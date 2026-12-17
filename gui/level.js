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
 * Levels a finished 16 kHz recording: quiet passages get the full INPUT_GAIN,
 * louder ones only as much as fits under PEAK_CEILING.
 * @param {Float32Array} samples
 * @returns {Float32Array}
 */
function levelSpeech(samples) {
  const blocks = Math.ceil(samples.length / BLOCK);
  const allowed = new Float64Array(blocks);
  for (let b = 0; b < blocks; b++) {
    let peak = 0;
    const end = Math.min((b + 1) * BLOCK, samples.length);
    for (let i = b * BLOCK; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]));
    allowed[b] = Math.min(INPUT_GAIN, PEAK_CEILING / peak);
  }
  const clampBlock = (b) => Math.max(0, Math.min(blocks - 1, b));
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

module.exports = { INPUT_GAIN, SOUND_LEVEL, levelSpeech };

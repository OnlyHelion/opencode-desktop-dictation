// The preprocessing pipeline the app half runs on the captured buffer before
// the engine sees it: decode the host's RIFF, level it, trim trailing
// silence, re-encode as the canonical WAV the one-shot CLI consumes.
//
// Order matters (it is the old pipeline's order, ported): the recorder of the
// Electron era levelled every chunk while recording, so the final pass's trim
// gate saw LEVELLED audio - a quiet tail lifted x8 above SOUND_LEVEL survived
// the trim (issue #16). Trimming raw audio first would cut those word endings.
//
// undefined means "no speech": nothing above the sound gate, or too short for
// the engine to decode. The window half turns that into the "No speech
// detected" notice and no engine spawns.
//
// prepareUtterance is the reference composition; the production app half runs
// the same stages chunked with yields between (gui/chunked.js prepareAsync -
// the host aborts synchronous stretches over 250 ms, and a 5-minute recording
// is 4.8 M samples per pass). test/gui-chunked.test.ts pins the two equal.
//
// Pure module, seam-1 tested in test/gui-preprocess.test.ts.

const wav = require("./wav.js");
const { levelSpeech, SOUND_LEVEL } = require("./level.js");

// The engine's frontend conv needs at least one feature frame. Measured
// against sherpa-onnx v2.0.4 + the Parakeet v3 int8 bundle (ticket #5 probe):
// a WAV of <=79 samples gives it an empty input and onnxruntime aborts the
// whole process, while >=80 samples decode cleanly. 80 samples is 5 ms - far
// below any real word - so a recording this short is a near-zero-length tap.
const MIN_DECODABLE_SAMPLES = 80;

// 600 ms of pad past the last loud sample: measured that a 300 ms pad cuts a
// trailing word whose every sample peaks at or below SOUND_LEVEL, and 600 ms
// recovers that marginal band (the old live-server's SILENCE_PAD_MS). Exported
// so gui/chunked.js runs the same trim in chunks.
const PAD_SAMPLES = Math.round((600 * wav.SAMPLE_RATE) / 1000);

/**
 * Prepares a host capture for the engine.
 * @param {Uint8Array} hostWav RIFF/WAVE bytes from Audio.StartCaptureAsync
 * @returns {{ wav: Uint8Array } | undefined} the canonical WAV to decode, or
 *   undefined when there is no speech to transcribe
 */
function prepareUtterance(hostWav) {
  const { samples } = wav.decodeWav(hostWav);
  if (samples.length > wav.MAX_SECONDS * wav.SAMPLE_RATE) {
    throw new Error(`Recording too long (max ${wav.MAX_SECONDS / 60} min)`);
  }
  if (samples.length < MIN_DECODABLE_SAMPLES) return undefined;
  const trimmed = wav.trimSamples(levelSpeech(samples), SOUND_LEVEL, PAD_SAMPLES);
  if (trimmed === undefined || trimmed.length < MIN_DECODABLE_SAMPLES) return undefined;
  return { wav: wav.encodeWav(trimmed) };
}

module.exports = { MIN_DECODABLE_SAMPLES, PAD_SAMPLES, prepareUtterance };

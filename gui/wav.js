// The WAV module for the gui halves, ported from src/wav.ts for the new
// pipeline. Two adaptations for the host Audio service:
//
// - decodeWav walks the RIFF chunk list instead of trusting the canonical
//   44-byte offsets. The host writes the RIFF header itself, and its file may
//   carry chunks (LIST/INFO and friends) the old encoder never wrote; the
//   old assertWav's fixed offsets would reject it. The engine, by contrast,
//   only ever sees OUR encoding, so encodeWav keeps the canonical header.
// - The trim is sample-level (trimSamples): the pipeline levels the decoded
//   samples before trimming, so the trim gate sees levelled audio (the #16
//   quiet-tail fix) and there is no reason to round-trip through bytes.
//
// Pure module, seam-1 tested in test/gui-wav.test.ts.

// The engine's input rate; the capture request pins it and decodeWav checks it.
const SAMPLE_RATE = 16000;
// Recording cap: 5 min, under the engine's ~400 s decodable ceiling (Parakeet
// crashes past it - onnxruntime self_attn shape error), with margin for meter
// overshoot; decode time and memory also grow with length.
const MAX_SECONDS = 300;

/**
 * Decodes a host-recorded RIFF/WAVE file (16 kHz mono 16-bit PCM) into
 * samples. Walks the chunk list, so extra chunks do not desynchronize the
 * fmt/data lookup. Throws a readable error on anything else.
 * @param {Uint8Array} bytes
 * @returns {{ samples: Float32Array, sampleRate: number }}
 */
function decodeWav(bytes) {
  if (bytes.length < 12) throw new Error("Invalid WAV");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset) =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  if (ascii(0) !== "RIFF" || ascii(8) !== "WAVE") throw new Error("Invalid WAV");
  let format = -1;
  let channels = -1;
  let bitDepth = -1;
  let fileRate = -1;
  let dataOffset = -1;
  let dataSize = 0;
  for (let i = 12; i + 8 <= bytes.length;) {
    const id = ascii(i);
    const size = view.getUint32(i + 4, true);
    if (id === "fmt ") {
      if (size < 16) throw new Error("Invalid WAV: fmt chunk");
      format = view.getUint16(i + 8, true);
      channels = view.getUint16(i + 10, true);
      fileRate = view.getUint32(i + 12, true);
      bitDepth = view.getUint16(i + 22, true);
    } else if (id === "data") {
      dataOffset = i + 8;
      dataSize = size;
    }
    i += 8 + size + (size % 2);
  }
  if (format < 0) throw new Error("Invalid WAV: no fmt chunk");
  if (format !== 1) throw new Error("WAV is not PCM");
  if (channels !== 1) throw new Error("WAV is not mono");
  if (bitDepth !== 16) throw new Error("WAV is not 16-bit");
  if (fileRate !== SAMPLE_RATE)
    throw new Error(`WAV sample rate ${fileRate} is not ${SAMPLE_RATE}`);
  if (dataOffset < 0) throw new Error("Invalid WAV: no data chunk");
  const available = bytes.length - dataOffset;
  if (dataSize > available) throw new Error("Invalid WAV: truncated data");
  const sampleCount = Math.floor(Math.min(dataSize, available) / 2);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
  }
  return { samples, sampleRate: fileRate };
}

/**
 * Encodes samples as the canonical 44-byte-header 16-bit PCM mono WAV the
 * engine consumes. Port of the old encoder: samples clamp to [-1, 1], negative
 * full-scale writes -32768, positive full-scale writes 32767.
 * @param {Float32Array} samples
 * @param {number} [sampleRate]
 * @returns {Uint8Array}
 */
function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => {
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  });
  return bytes;
}

/**
 * Trims trailing silence: cuts everything after the last sample above
 * `threshold` (normalized amplitude), keeping `padSamples` samples past it so
 * a soft word ending is never cut. Returns undefined when no sample is above
 * the threshold: there is nothing to transcribe (the caller shows the "No
 * speech detected" notice). Port of trimTrailingSilence at sample level.
 * @param {Float32Array} samples
 * @param {number} threshold
 * @param {number} padSamples
 * @returns {Float32Array | undefined}
 */
function trimSamples(samples, threshold, padSamples) {
  let lastLoud = -1;
  for (let i = samples.length - 1; i >= 0; i--) {
    if (Math.abs(samples[i]) > threshold) {
      lastLoud = i + 1;
      break;
    }
  }
  if (lastLoud < 0) return undefined;
  const end = Math.min(lastLoud + padSamples, samples.length);
  return samples.slice(0, end);
}

module.exports = { SAMPLE_RATE, MAX_SECONDS, decodeWav, encodeWav, trimSamples };

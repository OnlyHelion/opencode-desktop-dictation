export const SAMPLE_RATE = 16000;
// Recording cap: 5 min, under the engine's ~400 s decodable ceiling (Parakeet
// crashes past it - onnxruntime self_attn shape error), with margin for meter
// overshoot; decode time and memory also grow with length.
export const MAX_SECONDS = 300;
export const HEADER_BYTES = 44;
// Slack for decoder padding past the recording limit.
const MAX_BYTES = HEADER_BYTES + (MAX_SECONDS + 10) * SAMPLE_RATE * 2;

// Accepts only what encodeWav writes, so the engine never parses anything else.
export function assertWav(bytes: Uint8Array) {
  if (bytes.length > MAX_BYTES) throw new Error(`Recording too long (max ${MAX_SECONDS / 60} min)`);
  if (bytes.length < HEADER_BYTES) throw new Error("Invalid WAV");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const valid =
    ascii(0) === "RIFF" &&
    ascii(8) === "WAVE" &&
    ascii(12) === "fmt " &&
    ascii(36) === "data" &&
    view.getUint16(20, true) === 1 &&
    view.getUint16(22, true) === 1 &&
    view.getUint32(24, true) === SAMPLE_RATE &&
    view.getUint16(34, true) === 16 &&
    view.getUint32(40, true) === bytes.length - HEADER_BYTES;
  if (!valid) throw new Error("Invalid WAV");
}

export interface TrimResult {
  wav: Uint8Array;
  keptSamples: number;
  totalSamples: number;
}

// Trims trailing silence: cuts everything after the last sample above
// `threshold` (normalized 0-1 amplitude), keeping `padSamples` samples of
// audio past it so a soft word ending is never cut. Parakeet decodes silence
// cleanly, so this is not a hallucination guard (the reason the whisper-era
// trim was dropped): it keeps the final decode proportional to real speech,
// since decode time scales with audio length. Returns undefined when the WAV
// holds no sample above the threshold: there is nothing to transcribe (the
// caller shows the "No speech detected" toast). The input must have passed
// assertWav; the result is a fresh buffer that also passes assertWav.
export function trimTrailingSilence(
  wav: Uint8Array,
  threshold: number,
  padSamples: number,
): TrimResult | undefined {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
  // Scan chunks so an inserted chunk cannot desynchronize the data lookup,
  // even though encodeWav writes one canonical 44-byte header.
  let dataChunk = -1;
  let dataOffset = -1;
  let dataSize = 0;
  for (let i = 12; i + 8 <= wav.length;) {
    const id = ascii(i);
    const size = view.getUint32(i + 4, true);
    if (id === "data") {
      dataChunk = i;
      dataOffset = i + 8;
      dataSize = size;
    }
    i += 8 + size + (size % 2);
  }
  if (dataChunk < 0) return undefined;
  const limit = Math.min(dataOffset + dataSize, wav.length);
  const totalSamples = Math.floor((limit - dataOffset) / 2);
  let lastLoud = -1;
  for (let p = limit - 2; p >= dataOffset; p -= 2) {
    if (Math.abs(view.getInt16(p, true)) / 32768 > threshold) {
      lastLoud = p + 2;
      break;
    }
  }
  if (lastLoud < 0) return undefined;
  const end = Math.min(lastLoud + padSamples * 2, limit);
  const out = new Uint8Array(dataOffset + (end - dataOffset));
  out.set(wav.subarray(0, dataOffset));
  out.set(wav.subarray(dataOffset, end), dataOffset);
  const outView = new DataView(out.buffer);
  outView.setUint32(4, out.length - 8, true);
  outView.setUint32(dataChunk + 4, end - dataOffset, true);
  return { wav: out, keptSamples: Math.floor((end - dataOffset) / 2), totalSamples };
}

// 16-bit PCM mono WAV, the input the dictation engine expects.
export function encodeWav(samples: Float32Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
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

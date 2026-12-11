// Pure helpers for the live draft: no DOM, no process, node-testable.
// One dictation session's growing buffer: the mic tap feeds blocks, each
// downsampled to 16 kHz on arrival; every ~2 s tick re-decodes the whole
// recording so far and replaces the live draft wholesale (spec #7).

import { SOUND_LEVEL } from "./recorder.ts";
import { SAMPLE_RATE } from "./wav.ts";

// How often the whole buffer is re-decoded while dictating (~2 s cadence, spec
// #7). The window's tick timer uses this; the pure decisions below are
// cadence-agnostic.
export const LIVE_TICK_MS = 2000;

// One dictation session's growing buffer: the 16 kHz tap blocks appended so
// far, plus the accounting the tick decisions need.
export interface LiveSessionState {
  // 16 kHz tap blocks in arrival order.
  blocks: Float32Array[];
  // Total 16 kHz samples in the buffer.
  sampleCount: number;
  // Watermark: samples covered by the last sent decode. The new-speech gate
  // only looks at the tail after it.
  decoded: number;
  // True while a whole-buffer decode is in flight.
  busy: boolean;
}

export function createLiveSession(): LiveSessionState {
  return { blocks: [], sampleCount: 0, decoded: 0, busy: false };
}

// Feed one tap block: downsample from the mic rate to 16 kHz on arrival and
// append to the growing buffer, so the buffer never holds mic-rate audio.
// Called from the tap callback, so it stays cheap: a copy or the
// interpolation, then the counters.
export function appendBlock(state: LiveSessionState, block: Float32Array, micRate: number): void {
  const next = micRate === SAMPLE_RATE ? new Float32Array(block) : downsample(block, micRate);
  if (next.length === 0) return;
  state.blocks.push(next);
  state.sampleCount += next.length;
}

// The whole recording so far, concatenated in arrival order: what every tick
// re-decodes. A dedicated copy, so the caller can hand its bytes straight to
// the Ipc call (see toUtteranceBytes).
export function collectSamples(state: LiveSessionState): Float32Array {
  const out = new Float32Array(state.sampleCount);
  let offset = 0;
  for (const block of state.blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}

// Advance the watermark to the current end of the buffer: everything appended
// so far is now considered decoded. The tick calls this right before it sends,
// so the next tick's new-speech gate only looks at audio that arrived after.
export function markDecoded(state: LiveSessionState): void {
  state.decoded = state.sampleCount;
}

// True when audio arrived after the watermark that is loud enough to be
// speech. The gate RMS-gates the tail (samples after `decoded`) against
// SOUND_LEVEL - the same threshold the composer pill's heard indicator uses -
// so a mid-sentence pause produces no churn and silence decodes nothing.
export function hasNewSpeech(state: LiveSessionState): boolean {
  let sumSquares = 0;
  let count = 0;
  let start = 0;
  for (const block of state.blocks) {
    const end = start + block.length;
    // Overlap of this block with the tail after the watermark.
    const from = Math.max(start, state.decoded);
    for (let i = from - start; i < block.length; i++) {
      const sample = block[i];
      sumSquares += sample * sample;
    }
    count += Math.max(0, end - Math.max(from, start));
    start = end;
  }
  if (count === 0) return false;
  return Math.sqrt(sumSquares / count) > SOUND_LEVEL;
}

// What one tick should do. "busy": the previous decode is still running, skip
// entirely. "silent": no new speech since the watermark, skip - a pause keeps
// the draft steady. "send": re-decode the whole buffer so far.
export type TickDecision = "busy" | "silent" | "send";

export function tickDecision(state: LiveSessionState): TickDecision {
  if (state.busy) return "busy";
  if (!hasNewSpeech(state)) return "silent";
  return "send";
}

// The samples as f32 little-endian bytes: the payload the main half encodes
// into a websocket utterance frame. The window never sees the protocol - it
// hands over the raw samples plus the rate. A view, not a copy: collectSamples
// already produced a dedicated array.
export function toUtteranceBytes(samples: Float32Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

// The live draft renders in-composer: the baseline (composer text captured at
// session start) plus the draft, concatenated directly. The draft sits after
// the existing text, so it is never lost (spec #7, in-composer rendering).
export function assembleDraft(baseline: string, draft: string): string {
  return baseline + draft;
}

// Downsample one tap block from the mic rate (44.1 or 48 kHz on most
// machines) to 16 kHz. Linear interpolation is inaudibly different from a
// proper resampler for speech, and keeps this dependency-free (the same
// approach the whisper-era chunks module used). The growing buffer holds
// 16 kHz f32 samples (4 bytes each): ~19 MB at the 5-minute cap, versus
// ~53-58 MB at the mic rate.
export function downsample(input: Float32Array, fromRate: number): Float32Array {
  const output = new Float32Array(Math.max(0, Math.floor((input.length * SAMPLE_RATE) / fromRate)));
  const ratio = fromRate / SAMPLE_RATE;
  for (let i = 0; i < output.length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const next = Math.min(index + 1, input.length - 1);
    output[i] = input[index] + (input[next] - input[index]) * (position - index);
  }
  return output;
}

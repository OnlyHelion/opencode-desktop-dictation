"use strict";
// Pure helpers for the probe47 host-capability probe. No host dependencies: every
// function here is testable with node --test and seeds the implementation tickets
// (wav header parse -> preprocessing seam; pattern/verify -> transport seam).
//
// All byte inputs are Uint8Array; all reads are little-endian (RIFF and PCM16 LE).

/**
 * Parse a RIFF/WAVE buffer into its fmt and data chunk facts.
 * @param {Uint8Array} bytes
 * @returns {{ ok: boolean, error?: string, riffFormat?: string, audioFormat?: number,
 *   channels?: number, sampleRate?: number, bitDepth?: number, byteRate?: number,
 *   blockAlign?: number, dataSize?: number, dataOffset?: number, headerSize?: number,
 *   totalLength?: number }}
 */
function parseWavHeader(bytes) {
  const fail = (error) => ({ ok: false, error });
  if (!bytes || bytes.length < 12) return fail("too short for a RIFF header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset) =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  if (tag(0) !== "RIFF") return fail("not a RIFF container");
  const riffFormat = tag(8);
  if (riffFormat !== "WAVE") return fail(`not a WAVE container (got ${riffFormat})`);

  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const payload = offset + 8;
    if (payload + size > bytes.length)
      return fail(`chunk ${id} claims ${size} bytes but only ${bytes.length - payload} remain`);
    if (id === "fmt ") {
      if (size < 16) return fail(`fmt chunk too small (${size})`);
      fmt = {
        audioFormat: view.getUint16(payload, true),
        channels: view.getUint16(payload + 2, true),
        sampleRate: view.getUint32(payload + 4, true),
        byteRate: view.getUint32(payload + 8, true),
        blockAlign: view.getUint16(payload + 12, true),
        bitDepth: view.getUint16(payload + 14, true),
      };
    } else if (id === "data") {
      data = { offset: payload, size };
    }
    offset = payload + size + (size % 2); // chunks are word-aligned
  }
  if (!fmt) return fail("no fmt chunk");
  if (!data) return fail("no data chunk");
  return {
    ok: true,
    riffFormat,
    ...fmt,
    dataSize: data.size,
    dataOffset: data.offset,
    headerSize: data.offset,
    totalLength: bytes.length,
  };
}

/**
 * Deterministic byte pattern for echo round-trips: same (length, seed) always
 * yields the same bytes. LCG so it runs anywhere without crypto dependencies.
 * @param {number} length
 * @param {number} seed
 * @returns {Uint8Array}
 */
function makePattern(length, seed) {
  const out = new Uint8Array(length);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out[i] = (state >>> 16) & 0xff;
  }
  return out;
}

/**
 * Additive checksum over bytes, for logging frames without dumping them.
 * @param {Uint8Array} bytes
 * @returns {number}
 */
function bytesChecksum(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) >>> 0;
  return sum;
}

/**
 * Compare a sent frame against its echo.
 * @param {Uint8Array} sent
 * @param {Uint8Array} received
 * @returns {{ equal: boolean, sentLen: number, recvLen: number, firstMismatch: number }}
 */
function verifyEcho(sent, received) {
  const recvLen = received ? received.length : 0;
  const equal = sent.length === recvLen;
  let firstMismatch = -1;
  if (equal) {
    for (let i = 0; i < sent.length; i++) {
      if (sent[i] !== received[i]) {
        firstMismatch = i;
        break;
      }
    }
    if (firstMismatch >= 0) return { equal: false, sentLen: sent.length, recvLen, firstMismatch };
    return { equal: true, sentLen: sent.length, recvLen, firstMismatch: -1 };
  }
  return { equal: false, sentLen: sent.length, recvLen, firstMismatch: -1 };
}

/**
 * Stats over raw little-endian 16-bit PCM samples (no header).
 * @param {Uint8Array} pcm16
 * @param {number} sampleRate
 * @param {number} channels
 * @returns {{ sampleCount: number, peak: number, rms: number, durationSec: number }}
 */
function analyzePcm16(pcm16, sampleRate, channels) {
  const count = Math.floor(pcm16.length / 2);
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < count; i++) {
    const sample = view.getInt16(i * 2, true);
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
    sumSquares += sample * sample;
  }
  const frames = channels > 0 ? Math.floor(count / channels) : count;
  return {
    sampleCount: count,
    peak,
    rms: count > 0 ? Math.sqrt(sumSquares / count) : 0,
    durationSec: sampleRate > 0 ? frames / sampleRate : 0,
  };
}

module.exports = { parseWavHeader, makePattern, bytesChecksum, verifyEcho, analyzePcm16 };

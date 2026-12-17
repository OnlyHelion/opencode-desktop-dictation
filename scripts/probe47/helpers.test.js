"use strict";
// Tests for the pure helpers shared by the probe halves. Run: node --test (in this folder).
// These helpers seed the implementation tickets: the wav header parse becomes the
// preprocessing seam, the frame pattern/verify pair becomes the transport seam.
const test = require("node:test");
const assert = require("node:assert");
const {
  parseWavHeader,
  makePattern,
  bytesChecksum,
  verifyEcho,
  analyzePcm16,
} = require("./helpers");

// Build a minimal valid RIFF/WAVE buffer: fmt (16-byte PCM) + data.
function buildWav({
  audioFormat = 1,
  channels = 1,
  sampleRate = 16000,
  bitDepth = 16,
  dataSize = 4,
  withList = false,
} = {}) {
  const blockAlign = (channels * bitDepth) / 8;
  const byteRate = sampleRate * blockAlign;
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(audioFormat, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(byteRate, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(bitDepth, 14);
  const parts = [Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")];
  if (withList) {
    const list = Buffer.from("LIST");
    const listSize = Buffer.alloc(4);
    listSize.writeUInt32LE(4, 0);
    const listType = Buffer.from("INFO");
    parts.push(list, listSize, listType, Buffer.alloc(0));
  }
  const fmtId = Buffer.from("fmt ");
  const fmtSize = Buffer.alloc(4);
  fmtSize.writeUInt32LE(16, 0);
  parts.push(fmtId, fmtSize, fmt);
  const dataId = Buffer.from("data");
  const dataSizeBuf = Buffer.alloc(4);
  dataSizeBuf.writeUInt32LE(dataSize, 0);
  parts.push(dataId, dataSizeBuf, Buffer.alloc(dataSize, 0x2a));
  return Uint8Array.from(Buffer.concat(parts));
}

test("parseWavHeader reads fmt and data chunks of a plain PCM wav", () => {
  const wav = buildWav({ sampleRate: 16000, channels: 1, bitDepth: 16, dataSize: 32004 });
  const h = parseWavHeader(wav);
  assert.equal(h.ok, true);
  assert.equal(h.riffFormat, "WAVE");
  assert.equal(h.audioFormat, 1);
  assert.equal(h.channels, 1);
  assert.equal(h.sampleRate, 16000);
  assert.equal(h.bitDepth, 16);
  assert.equal(h.dataSize, 32004);
  // 12 (RIFF header) + 8 (fmt chunk header) + 16 (fmt) + 8 (data chunk header)
  assert.equal(h.dataOffset, 44);
  assert.equal(h.headerSize, 44);
  assert.equal(h.totalLength, 44 + 32004);
});

test("parseWavHeader skips a LIST chunk before fmt", () => {
  const wav = buildWav({
    sampleRate: 44100,
    channels: 2,
    bitDepth: 16,
    dataSize: 8,
    withList: true,
  });
  const h = parseWavHeader(wav);
  assert.equal(h.ok, true);
  assert.equal(h.sampleRate, 44100);
  assert.equal(h.channels, 2);
  assert.equal(h.dataSize, 8);
  assert.equal(h.dataOffset, 44 + 12); // LIST (type + empty payload) adds 8 + 4
});

test("parseWavHeader rejects non-RIFF and truncated buffers", () => {
  assert.equal(parseWavHeader(Uint8Array.from(Buffer.from("not a wave at all!!!"))).ok, false);
  assert.equal(parseWavHeader(new Uint8Array(0)).ok, false);
  const short = buildWav({ dataSize: 4 }).slice(0, 30);
  assert.equal(parseWavHeader(short).ok, false);
});

test("parseWavHeader reports a missing data chunk", () => {
  const noData = Uint8Array.from(
    Buffer.concat([
      Buffer.from("RIFF"),
      (() => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(12 + 24, 0);
        return b;
      })(),
      Buffer.from("WAVE"),
      Buffer.from("fmt "),
      (() => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(16, 0);
        return b;
      })(),
      Buffer.alloc(16),
    ]),
  );
  const h = parseWavHeader(noData);
  assert.equal(h.ok, false);
  assert.match(h.error, /data/i);
});

test("makePattern is deterministic per seed and differs across seeds", () => {
  const a = makePattern(100, 1);
  const b = makePattern(100, 1);
  const c = makePattern(100, 2);
  assert.equal(a.length, 100);
  assert.deepEqual(Array.from(a), Array.from(b));
  assert.notDeepEqual(Array.from(a), Array.from(c));
  assert.equal(makePattern(0, 1).length, 0);
});

test("bytesChecksum is stable and sensitive", () => {
  const p = makePattern(64, 7);
  assert.equal(bytesChecksum(p), bytesChecksum(p));
  const q = Uint8Array.from(p);
  q[10] ^= 0xff;
  assert.notEqual(bytesChecksum(q), bytesChecksum(p));
  assert.equal(bytesChecksum(new Uint8Array(0)), 0);
});

test("verifyEcho reports equality, first mismatch, and length differences", () => {
  const sent = makePattern(300, 3);
  assert.deepEqual(verifyEcho(sent, Uint8Array.from(sent)), {
    equal: true,
    sentLen: 300,
    recvLen: 300,
    firstMismatch: -1,
  });
  const flipped = Uint8Array.from(sent);
  flipped[150] ^= 0x01;
  const bad = verifyEcho(sent, flipped);
  assert.equal(bad.equal, false);
  assert.equal(bad.firstMismatch, 150);
  const shortEcho = verifyEcho(sent, sent.slice(0, 299));
  assert.equal(shortEcho.equal, false);
  assert.equal(shortEcho.recvLen, 299);
});

test("analyzePcm16 computes peak, rms and duration over known samples", () => {
  // i16 LE samples: 0, 16384, -16384, 8192 -> 4 samples, mono, 16000 Hz
  const buf = Buffer.alloc(8);
  buf.writeInt16LE(0, 0);
  buf.writeInt16LE(16384, 2);
  buf.writeInt16LE(-16384, 4);
  buf.writeInt16LE(8192, 6);
  const stats = analyzePcm16(Uint8Array.from(buf), 16000, 1);
  assert.equal(stats.sampleCount, 4);
  assert.equal(stats.peak, 16384);
  assert.equal(stats.durationSec, 4 / 16000);
  const expectedRms = Math.sqrt((0 + 16384 ** 2 + 16384 ** 2 + 8192 ** 2) / 4);
  assert.ok(Math.abs(stats.rms - expectedRms) < 1e-6, `rms ${stats.rms} != ${expectedRms}`);
});

test("analyzePcm16 handles stereo frame counts", () => {
  const buf = Buffer.alloc(16); // 16 bytes = 8 scalar i16 samples = 4 stereo frames
  const stats = analyzePcm16(Uint8Array.from(buf), 16000, 2);
  assert.equal(stats.sampleCount, 8); // scalar samples
  assert.equal(stats.durationSec, 4 / 16000); // 4 frames at 16 kHz
});

test("analyzePcm16 of silence is zero", () => {
  const stats = analyzePcm16(new Uint8Array(3200), 16000, 1);
  assert.equal(stats.peak, 0);
  assert.equal(stats.rms, 0);
  assert.equal(stats.durationSec, 0.1);
});

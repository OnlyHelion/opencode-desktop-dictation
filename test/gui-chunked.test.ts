// The chunking glue (gui/chunked.js): the async wrappers that drive the pure
// pipeline passes in bounded slices with an await between them, because the
// host aborts any synchronous stretch over 250 ms ("The program ran longer
// than 250 ms without awaiting." - the undocumented guard that killed the
// tracer bullet's first stop path). Two things are pinned here:
//
// - chunked === whole: the chunked pipeline is byte-identical to the pure
//   reference composition (preprocess.prepareUtterance) on vectors that
//   straddle the chunk boundaries, including the 30 s vector whose sample
//   chunks land mid-levelling-block.
// - the yield behaviour: cap-scale inputs yield between chunks, small
//   recordings cost no yields at all, and the fallback yield works when the
//   sandbox declares no timers (the vm context here has none, so every
//   default-yield call exercises it).
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface WavModule {
  SAMPLE_RATE: number;
  MAX_SECONDS: number;
}

interface Chunked {
  encodeBase64(bytes: Uint8Array, yieldToHost?: () => Promise<void>): Promise<string>;
  decodeBase64(text: string, yieldToHost?: () => Promise<void>): Promise<Uint8Array>;
  prepareAsync(
    hostWav: Uint8Array,
    yieldToHost?: () => Promise<void>,
  ): Promise<{ wav: Uint8Array } | undefined>;
}

const chunked = loadGuiModule<Chunked>("chunked.js");
const wav = loadGuiModule<WavModule>("wav.js");
const preprocess = loadGuiModule<{
  prepareUtterance(hostWav: Uint8Array): { wav: Uint8Array } | undefined;
}>("preprocess.js");
const base64 = loadGuiModule<{
  encode(bytes: Uint8Array): string;
  decode(text: string): Uint8Array;
}>("base64.js");

// The host-shaped RIFF the Audio service writes (LIST chunk and all), built
// the same way the seam-2 tests build theirs.
function hostRiff(samples: ArrayLike<number>): Uint8Array {
  const dataBytes = samples.length * 2;
  const body = 12 + 8 + 16 + 8 + dataBytes;
  const out = new Uint8Array(12 + body);
  const view = new DataView(out.buffer);
  let cursor = 0;
  const ascii = (text: string) => {
    for (let i = 0; i < text.length; i++) out[cursor++] = text.charCodeAt(i);
  };
  const u32 = (value: number) => {
    view.setUint32(cursor, value, true);
    cursor += 4;
  };
  const u16 = (value: number) => {
    view.setUint16(cursor, value, true);
    cursor += 2;
  };
  ascii("RIFF");
  u32(body);
  ascii("WAVE");
  ascii("LIST");
  u32(4);
  ascii("INFO");
  ascii("fmt ");
  u32(16);
  u16(1);
  u16(1);
  u32(16000);
  u32(32000);
  u16(2);
  u16(16);
  ascii("data");
  u32(dataBytes);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(cursor, Math.round(samples[i] * 32768), true);
    cursor += 2;
  }
  return out;
}

function constant(length: number, value: number): Float32Array {
  const samples = new Float32Array(length);
  samples.fill(value);
  return samples;
}

// The yield stub: counts the awaits, resolves immediately.
function countingYield() {
  let count = 0;
  return { count: () => count, yieldToHost: async () => void count++ };
}

test("the chunked pipeline matches the reference on a one-second utterance", async () => {
  const riff = hostRiff(constant(wav.SAMPLE_RATE, 0.5));
  const yields = countingYield();
  const chunkedOut = await chunked.prepareAsync(riff, yields.yieldToHost);
  const reference = preprocess.prepareUtterance(riff);
  assert.ok(chunkedOut && reference, "both paths must prepare a one-second utterance");
  assert.deepEqual([...chunkedOut.wav], [...reference.wav]);
  // One second fits every chunk: the pass costs no yields at all.
  assert.equal(yields.count(), 0);
});

test("the chunked pipeline matches the reference across chunk boundaries", async () => {
  // 30 s = 480 k samples: two sample chunks per pass, and the second chunk's
  // start (262144) is NOT a levelling-block multiple (160) - the block-edge
  // re-computation has to agree with the whole run exactly.
  const riff = hostRiff(constant(30 * wav.SAMPLE_RATE, 0.5));
  const yields = countingYield();
  const chunkedOut = await chunked.prepareAsync(riff, yields.yieldToHost);
  const reference = preprocess.prepareUtterance(riff);
  assert.ok(chunkedOut && reference, "both paths must prepare a 30 s utterance");
  assert.deepEqual([...chunkedOut.wav], [...reference.wav]);
  assert.ok(yields.count() >= 2, `the passes must yield between chunks (saw ${yields.count()})`);
});

test("the chunked trim matches the reference over a long silent tail", async () => {
  // 25 s: sound for the first 50 k samples, then silence - the backwards
  // scan has to walk past a whole silent chunk before it finds the last loud
  // sample, and the pad past it must land exactly where the reference's does.
  const samples = constant(25 * wav.SAMPLE_RATE, 0);
  samples.fill(0.5, 0, 50_000);
  const riff = hostRiff(samples);
  const yields = countingYield();
  const chunkedOut = await chunked.prepareAsync(riff, yields.yieldToHost);
  const reference = preprocess.prepareUtterance(riff);
  assert.ok(chunkedOut && reference, "both paths must trim and prepare");
  assert.deepEqual([...chunkedOut.wav], [...reference.wav]);
  assert.ok(
    yields.count() >= 1,
    `the trim scan must yield between silent chunks (${yields.count()})`,
  );
});

test("no-speech and too-short recordings are undefined in both paths", async () => {
  const silent = hostRiff(constant(wav.SAMPLE_RATE, 0));
  assert.equal(await chunked.prepareAsync(silent), undefined);
  assert.equal(preprocess.prepareUtterance(silent), undefined);
  const short = hostRiff(constant(40, 0.5));
  assert.equal(await chunked.prepareAsync(short), undefined);
  assert.equal(preprocess.prepareUtterance(short), undefined);
});

test("past the 5-minute cap the chunked path throws like the reference", async () => {
  // The reference's throw is pinned in test/gui-preprocess.test.ts; here the
  // chunked path must throw the same readable error (its check runs before
  // any allocation, so the oversized vector is never decoded).
  const long = hostRiff(constant((wav.MAX_SECONDS + 30) * wav.SAMPLE_RATE, 0.5));
  await assert.rejects(() => chunked.prepareAsync(long), /too long/i);
});

test("the default yield works when the sandbox declares no timers", async () => {
  // This vm context has no setTimeout, so every default-yield call runs the
  // microtask fallback: the pipeline must still complete.
  const riff = hostRiff(constant(wav.SAMPLE_RATE, 0.5));
  const chunkedOut = await chunked.prepareAsync(riff);
  assert.ok(chunkedOut, "the fallback yield must not stall the pipeline");
  assert.deepEqual([...chunkedOut.wav], [...(preprocess.prepareUtterance(riff)?.wav ?? [])]);
});

test("chunked base64 matches the pure codec at cap scale", async () => {
  // ~1.3 MB of bytes rides as ~1.7 MB of base64: both directions in slices.
  const bytes = new Uint8Array(1_300_000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7919) % 256;
  const encodeYields = countingYield();
  const text = await chunked.encodeBase64(bytes, encodeYields.yieldToHost);
  assert.equal(text, base64.encode(bytes), "the chunked encode must equal the pure one");
  assert.ok(
    encodeYields.count() >= 2,
    `the encode must yield between chunks (${encodeYields.count()})`,
  );
  const decodeYields = countingYield();
  const round = await chunked.decodeBase64(text, decodeYields.yieldToHost);
  assert.deepEqual([...round], [...bytes], "the chunked decode must round-trip the whole buffer");
  assert.ok(
    decodeYields.count() >= 2,
    `the decode must yield between chunks (${decodeYields.count()})`,
  );
});

test("small base64 costs no yields", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const encodeYields = countingYield();
  const text = await chunked.encodeBase64(bytes, encodeYields.yieldToHost);
  assert.equal(text, base64.encode(bytes));
  const decodeYields = countingYield();
  const round = await chunked.decodeBase64(text, decodeYields.yieldToHost);
  assert.deepEqual([...round], [...bytes]);
  assert.equal(encodeYields.count(), 0);
  assert.equal(decodeYields.count(), 0);
});

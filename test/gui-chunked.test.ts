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
  BASE64_CHUNK: number;
  UTF8_CHUNK: number;
  LINE_CHUNK: number;
  hostYield(): Promise<void>;
  hasMacrotaskYield(): boolean;
  encodeBase64(bytes: Uint8Array, yieldToHost?: () => Promise<void>): Promise<string>;
  decodeBase64(text: string, yieldToHost?: () => Promise<void>): Promise<Uint8Array>;
  decodeUtf8(bytes: Uint8Array, yieldToHost?: () => Promise<void>): Promise<string>;
  encodeUtf8(text: string, yieldToHost?: () => Promise<void>): Promise<Uint8Array>;
  bpeVocabAsync(
    tokens: string,
    yieldToHost?: () => Promise<void>,
    stats?: { lines?: number; ranked?: number; joined?: number },
  ): Promise<string>;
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
const utf8 = loadGuiModule<{ encode(t: string): Uint8Array; decode(b: Uint8Array): string }>(
  "utf8.js",
);
const hints = loadGuiModule<{ bpeVocab(tokens: string): string }>("hints.js");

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
  // 30 s = 480 k samples: 30 sample chunks per pass (16384 each), and a
  // chunk's start (16384) is NOT a levelling-block multiple (160; 16384 %
  // 160 = 64) - the block-edge re-computation has to agree with the whole
  // run exactly.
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

test("the chunked utf8 decode matches the pure codec across slice boundaries", async () => {
  // Multi-byte sequences straddling the 32 KB slices: every slice ends at a
  // sequence start, so the chunked decode IS the whole decode - same text,
  // same strictness. The vector mixes 1-, 2-, 3- and 4-byte sequences and
  // is sized to land slice ends inside them.
  const unit = "caf\u00e9 \u2581b \u4e16\u754c \ud83d\ude00 ";
  const text = unit.repeat(4000);
  const bytes = utf8.encode(text);
  assert.ok(bytes.length > chunked.UTF8_CHUNK, "the vector must straddle a slice boundary");
  const yields = countingYield();
  const decoded = await chunked.decodeUtf8(bytes, yields.yieldToHost);
  assert.equal(decoded, text, "the chunked decode must equal the pure one");
  assert.equal(decoded, utf8.decode(bytes), "and the pure whole decode");
  assert.ok(yields.count() >= 1, `the decode must yield between chunks (saw ${yields.count()})`);
  // A truncated sequence throws in both paths - the slice walk cannot hide
  // it behind a boundary.
  const truncated = bytes.subarray(0, bytes.length - 2);
  await assert.rejects(() => chunked.decodeUtf8(truncated), /UTF-8|truncated/i);
  // Below one slice: no yields at all.
  const smallYields = countingYield();
  const small = await chunked.decodeUtf8(utf8.encode("caf\u00e9 \u2581b"), smallYields.yieldToHost);
  assert.equal(small, "caf\u00e9 \u2581b");
  assert.equal(smallYields.count(), 0);
});

test("the chunked utf8 encode matches the pure codec across slice boundaries", async () => {
  // The same vector shape as the decode test (1-, 2-, 3- and 4-byte
  // sequences, sized to straddle slices), plus the case that matters most:
  // a surrogate pair split EXACTLY at the slice boundary - the end walks
  // over low surrogates so the pair is never split.
  const unit = "caf\u00e9 \u2581b \u4e16\u754c \ud83d\ude00 ";
  const text = unit.repeat(4000);
  const yields = countingYield();
  const encoded = await chunked.encodeUtf8(text, yields.yieldToHost);
  assert.deepEqual(
    [...encoded],
    [...utf8.encode(text)],
    "the chunked encode must equal the pure one",
  );
  assert.ok(yields.count() >= 1, `the encode must yield between chunks (saw ${yields.count()})`);
  const splitPair = "x".repeat(chunked.UTF8_CHUNK - 1) + "\ud83d\ude00rest";
  const splitOut = await chunked.encodeUtf8(splitPair);
  assert.deepEqual(
    [...splitOut],
    [...utf8.encode(splitPair)],
    "a pair split at the boundary must ride whole into one slice",
  );
  // A lone surrogate throws in whichever slice holds it - strictness kept.
  await assert.rejects(() => chunked.encodeUtf8("ok \ud800 tail"), /surrogate/i);
  // Below one slice: no yields at all.
  const smallYields = countingYield();
  const small = await chunked.encodeUtf8("caf\u00e9 \ud83d\ude00", smallYields.yieldToHost);
  assert.deepEqual([...small], [...utf8.encode("caf\u00e9 \ud83d\ude00")]);
  assert.equal(smallYields.count(), 0);
});

test("the chunked vocab build matches the pure composition", async () => {
  // The rank stage's vectors: CRLF delimiters, a trailing newline, empty
  // lines, a lone trailing CR (kept - no delimiter followed it), and a
  // 10 k-line vocab large enough to slice the text AND the rank passes.
  const vectors = [
    "",
    "a\nb\n",
    "a\r\nb",
    "\r",
    "a\n\nb\n",
    "<unk> 0\n\u2581b 1\n",
    Array.from({ length: 10_000 }, (_, i) => `word${i} ${i}`).join("\n"),
  ];
  for (const tokens of vectors) {
    const yields = countingYield();
    const stats: { lines?: number; ranked?: number; joined?: number } = {};
    const built = await chunked.bpeVocabAsync(tokens, yields.yieldToHost, stats);
    assert.equal(
      built,
      hints.bpeVocab(tokens),
      `vocab mismatch for ${JSON.stringify(tokens.slice(0, 40))}...`,
    );
    assert.equal(stats.lines, stats.ranked, "the rank pass ranks every filtered line");
  }
  // The big vocab yields between slices; the small ones cost none.
  const bigYields = countingYield();
  await chunked.bpeVocabAsync(
    Array.from({ length: 10_000 }, (_, i) => `word${i} ${i}`).join("\n"),
    bigYields.yieldToHost,
  );
  assert.ok(
    bigYields.count() >= 1,
    `the big vocab must yield between slices (saw ${bigYields.count()})`,
  );
  const smallYields = countingYield();
  await chunked.bpeVocabAsync("a\nb\n", smallYields.yieldToHost);
  assert.equal(smallYields.count(), 0);
});

// ---------------------------------------------------------------------------
// The yield ladder (gui/chunked.js's hostYield): setTimeout first (proven in
// production), task.wait() second (the sanctioned frame-clock yield), a bare
// microtask last. Each rung is loaded as its OWN chunked instance with the
// sandbox globals it probes - the vm context is the faithful stand-in for
// what the host declares.
// ---------------------------------------------------------------------------

test("hostYield takes the setTimeout rung when the sandbox has a timer", async () => {
  let timerCalls = 0;
  let taskCalls = 0;
  const settled = loadGuiModule<{ hostYield(): Promise<void> }>("chunked.js", {
    setTimeout: (cb: () => void, ms?: number) => {
      assert.equal(ms, 0, "the timer rung must schedule setTimeout(0)");
      timerCalls++;
      cb();
      return 0;
    },
    task: {
      wait: () => {
        taskCalls++;
        return Promise.resolve();
      },
    },
  });
  await settled.hostYield();
  assert.equal(timerCalls, 1, "the timer rung wins whenever it exists");
  assert.equal(taskCalls, 0, "task.wait is the rung WITHOUT a timer, not a companion");
});

test("hostYield falls to task.wait when there is no timer but the frame clock", async () => {
  let taskCalls = 0;
  const settled = loadGuiModule<{ hostYield(): Promise<void> }>("chunked.js", {
    task: {
      wait: () => {
        taskCalls++;
        return Promise.resolve();
      },
    },
  });
  await settled.hostYield();
  assert.equal(taskCalls, 1, "task.wait is the rung when no timer exists");
});

test("hostYield degrades to the microtask rung when the sandbox has neither", async () => {
  // The context of the top-level chunked instance has no globals at all:
  // the last-resort rung. The yield must resolve (never break the pipeline
  // it protects) - the pipeline-level proof is the "no timers" test above.
  await chunked.hostYield();
});

test("hasMacrotaskYield reports which rungs the sandbox declares", () => {
  const withTimer = loadGuiModule<{ hasMacrotaskYield(): boolean }>("chunked.js", {
    setTimeout: () => 0,
  });
  assert.equal(withTimer.hasMacrotaskYield(), true, "setTimeout is a macrotask rung");
  const withTask = loadGuiModule<{ hasMacrotaskYield(): boolean }>("chunked.js", {
    task: { wait: () => Promise.resolve() },
  });
  assert.equal(withTask.hasMacrotaskYield(), true, "task.wait is a macrotask rung");
  // The bare instance (this vm context): neither - the microtask rung only.
  assert.equal(chunked.hasMacrotaskYield(), false);
});

test("the worst per-slice synchronous cost stays far under the 250 ms guard", () => {
  // Measured 2026-12-17 (node 26, this machine, real hint assets, 200
  // iterations): the WORST slice of any stage is levelRangeInto over one
  // 16384-sample chunk at 5.35 ms; utf8 decode 2.6 ms, blockPeaksInto
  // 2.3 ms, encodePcmInto 2.1 ms, base64 scan/encode ~2 ms. A single slice
  // would need a >45x-slower-than-node VM to reach the 250 ms guard.
  // This pin is deliberately LOOSE (10x the measured worst): it cannot fail
  // on a slower dev machine or a CI box, and it catches the pathological
  // regression that would push a slice toward the guard.
  const level = loadGuiModule<{
    BLOCK: number;
    levelRangeInto(
      samples: Float32Array,
      from: number,
      to: number,
      gains: Float64Array,
      target: Float32Array,
    ): void;
  }>("level.js");
  const count = 16384; // SAMPLE_CHUNK: the per-slice size of every per-sample pass
  const samples = constant(count, 0.5);
  const gains = new Float64Array(Math.ceil(count / level.BLOCK));
  const target = new Float32Array(count);
  // Warm up (JIT), then measure the slice the same way the pipeline drives it.
  for (let i = 0; i < 50; i++) level.levelRangeInto(samples, 0, count, gains, target);
  const started = performance.now();
  for (let i = 0; i < 200; i++) level.levelRangeInto(samples, 0, count, gains, target);
  const perSliceMs = (performance.now() - started) / 200;
  assert.ok(
    perSliceMs < 60,
    `the worst per-slice cost regressed toward the guard (${perSliceMs.toFixed(2)} ms/slice)`,
  );
});

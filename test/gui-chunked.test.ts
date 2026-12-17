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

interface Budget {
  spent: number;
  limitMs: number;
  now(): number;
}

interface VocabStats {
  lines?: number;
  ranked?: number;
  joined?: number;
  chunks?: number;
  yields?: number;
  onProgress?: (stage: string, done: number, total: number) => void;
}

interface Chunked {
  BASE64_CHUNK: number;
  SAMPLE_CHUNK: number;
  TEXT_CHUNK: number;
  UTF8_CHUNK: number;
  LINE_CHUNK: number;
  PROGRESS_LINES_MAX: number;
  budgetSentinel: { budgetExceeded: true };
  hostYield(): Promise<void>;
  hasMacrotaskYield(): boolean;
  encodeBase64(
    bytes: Uint8Array,
    yieldToHost?: () => Promise<void>,
    stats?: { chunks?: number; yields?: number },
    budget?: Budget,
  ): Promise<string>;
  decodeBase64(
    text: string,
    yieldToHost?: () => Promise<void>,
    budget?: Budget,
  ): Promise<Uint8Array>;
  decodeUtf8(
    bytes: Uint8Array,
    yieldToHost?: () => Promise<void>,
    budget?: Budget,
  ): Promise<string>;
  encodeUtf8(text: string, yieldToHost?: () => Promise<void>, budget?: Budget): Promise<Uint8Array>;
  bpeVocabAsync(
    tokens: string,
    yieldToHost?: () => Promise<void>,
    stats?: VocabStats,
    budget?: Budget,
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
  scanInto(text: string, from: number, to: number, values: Int8Array, count: number): number;
}>("base64.js");
const utf8 = loadGuiModule<{ encode(t: string): Uint8Array; decode(b: Uint8Array): string }>(
  "utf8.js",
);
const hints = loadGuiModule<{
  bpeVocab(tokens: string): string;
  bpeRankLine(line: string, id: number): string;
}>("hints.js");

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
  // Round 7: SAMPLE_CHUNK is sized by measured per-slice cost (3072 samples),
  // below one second of audio - a short utterance now costs BOUNDED yields
  // (deterministically 20 at 16 kHz: five passes minus the trim's early exit)
  // instead of none. The trade is deliberate: the 45x-slower numeric estimate
  // put the old 16384-sample slice at ~230 ms against a 250 ms guard.
  assert.ok(
    yields.count() >= 1 && yields.count() <= 40,
    `the yields must stay bounded (saw ${yields.count()})`,
  );
});

test("the chunked pipeline matches the reference across chunk boundaries", async () => {
  // 30 s = 480 k samples: 157 sample chunks per pass (3072 each), and a
  // chunk's start (3072) is NOT a levelling-block multiple (160; 3072 %
  // 160 = 32) - the block-edge re-computation has to agree with the whole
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

test("every stage's per-slice synchronous cost stays under the 1 ms rule", () => {
  // Round 7 sizes EVERY slice by measured node cost: the worst per-slice
  // synchronous cost of any stage stays under ~1 ms, so even a 250x-slower-
  // than-node VM stays under the 250 ms guard per slice. The measured table
  // (node 26, real assets, 2026-12-17) is in gui/chunked.js's header; the
  // before-resize worst was levelRangeInto at 5.09 ms per 16384 samples.
  // The pins here are deliberately LOOSE (3 ms = 3x the rule): they cannot
  // fail on a slower dev machine or a CI box, and they catch a >3x
  // regression toward the guard. Synthetic inputs stand in for the real
  // assets (CI has none): 8193 vocab-shaped lines, multibyte text, random
  // bytes, noise-scale samples.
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
  const LOOSE_MS = 3.0;
  const measureSlice = (label: string, iterations: number, fn: () => void) => {
    for (let i = 0; i < 30; i++) fn(); // warm the JIT
    const started = performance.now();
    for (let i = 0; i < iterations; i++) fn();
    const perSlice = (performance.now() - started) / iterations;
    assert.ok(
      perSlice < LOOSE_MS,
      `${label} regressed toward the guard (${perSlice.toFixed(2)} ms/slice, rule ~1)`,
    );
  };

  // The vocab stages: 8193 lines of vocab-shaped text (the real file's
  // shape: a subword marker, a word, an id).
  const vocabText = Array.from({ length: 8193 }, (_, i) => `\u2581word${i} ${i}`).join("\n");
  const vocabLines = vocabText.split("\n");
  measureSlice("split stage", 100, () => {
    const slice = vocabText.slice(0, chunked.TEXT_CHUNK);
    const parts = slice.split("\n");
    parts.pop();
    const sink: string[] = [];
    for (const part of parts) {
      const line = part.endsWith("\r") ? part.slice(0, -1) : part;
      if (line !== "") sink.push(line);
    }
  });
  measureSlice("rank stage", 100, () => {
    const sink: string[] = [];
    for (let id = 0; id < chunked.LINE_CHUNK; id++)
      sink.push(hints.bpeRankLine(vocabLines[id], id));
  });
  const ranked = vocabLines.map((line, id) => hints.bpeRankLine(line, id));
  measureSlice("join stage", 100, () => ranked.slice(0, chunked.LINE_CHUNK).join(""));

  // The utf8 decode stage: multibyte text, one UTF8_CHUNK slice ending at a
  // sequence start (the stage's own walk).
  const multibyte = "caf\u00e9 \u2581b \u4e16\u754c \ud83d\ude00 ".repeat(2000);
  const multibyteBytes = utf8.encode(multibyte);
  measureSlice("utf8 decode", 100, () => {
    let to = Math.min(chunked.UTF8_CHUNK, multibyteBytes.length);
    while (to < multibyteBytes.length && (multibyteBytes[to] & 0xc0) === 0x80) to++;
    utf8.decode(multibyteBytes.subarray(0, to));
  });

  // The base64 scan stage: one BASE64_CHUNK slice of real base64 text.
  const scanBytes = new Uint8Array(64 * 1024);
  for (let i = 0; i < scanBytes.length; i++) scanBytes[i] = (i * 7919) % 256;
  const scanText = base64.encode(scanBytes);
  const scanValues = new Int8Array(scanText.length);
  measureSlice("base64 scan", 100, () => {
    base64.scanInto(scanText, 0, chunked.BASE64_CHUNK, scanValues, 0);
  });

  // The numeric worst: levelRangeInto over one SAMPLE_CHUNK slice.
  const count = 3072;
  assert.equal(count, chunked.SAMPLE_CHUNK, "the pin measures the real SAMPLE_CHUNK");
  const samples = constant(count, 0.5);
  const gains = new Float64Array(Math.ceil(count / level.BLOCK));
  const target = new Float32Array(count);
  measureSlice("levelRange", 200, () => {
    level.levelRangeInto(samples, 0, count, gains, target);
  });
});

test("the budget bail throws the sentinel between slices", async () => {
  // The work-time budget (round 7): each slice's synchronous time
  // accumulates into budget.spent (the awaited yields and host calls never
  // count); a build over its limit throws the sentinel at the FIRST slice's
  // check. The hint build catches it and degrades gracefully (gui/app.js);
  // here the contract itself is pinned. The clock advances 500 ms per
  // reading, so every slice's accumulated time is 500.
  const advancingNow = () => {
    let t = 0;
    return () => (t += 500);
  };
  const overBudget = (): Budget => ({ spent: 0, limitMs: 100, now: advancingNow() });
  const roomBudget = (): Budget => ({ spent: 0, limitMs: 100_000, now: advancingNow() });
  const isSentinel = (err: unknown) => err === chunked.budgetSentinel;
  await assert.rejects(
    () => chunked.bpeVocabAsync("a\nb\n", undefined, undefined, overBudget()),
    isSentinel,
  );
  await assert.rejects(
    () => chunked.decodeUtf8(utf8.encode("hello"), undefined, overBudget()),
    isSentinel,
  );
  await assert.rejects(() => chunked.encodeUtf8("hello", undefined, overBudget()), isSentinel);
  await assert.rejects(
    () => chunked.decodeBase64(base64.encode(scanProbe()), undefined, overBudget()),
    isSentinel,
  );
  await assert.rejects(
    () => chunked.encodeBase64(scanProbe(), undefined, undefined, overBudget()),
    isSentinel,
  );
  // A budget with room: the same calls complete with the same results (the
  // accumulated slice times stay under the limit).
  assert.equal(
    await chunked.bpeVocabAsync("a\nb\n", undefined, undefined, roomBudget()),
    hints.bpeVocab("a\nb\n"),
  );
  assert.equal(
    await chunked.decodeUtf8(utf8.encode("caf\u00e9"), undefined, roomBudget()),
    "caf\u00e9",
  );
  // No budget at all: unchanged behaviour.
  assert.equal(await chunked.bpeVocabAsync("a\nb\n"), hints.bpeVocab("a\nb\n"));
});

// A few bytes to base64 for the decode-side budget pins.
function scanProbe(): Uint8Array {
  return new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
}

test("the progress hook fires per stage, bounded and monotonic", async () => {
  // 10k-line vocab: the split scans ~90 KB in 32768-char slices, rank and
  // join map 1024 lines per slice. Every stage emits at most
  // PROGRESS_LINES_MAX lines, done is 1-based and monotonic, and no line
  // claims the last chunk (the stage-end line closes it).
  const tokens = Array.from({ length: 10_000 }, (_, i) => `word${i} ${i}`).join("\n");
  const events: { stage: string; done: number; total: number }[] = [];
  const stats: VocabStats = {
    onProgress: (stage, done, total) => events.push({ stage, done, total }),
  };
  const built = await chunked.bpeVocabAsync(tokens, undefined, stats);
  assert.equal(built, hints.bpeVocab(tokens), "the progress hook changes no result");
  for (const stage of ["split", "rank", "join"]) {
    const list = events.filter((e) => e.stage === stage);
    assert.ok(list.length >= 1, `${stage} must emit progress for a big vocab`);
    assert.ok(
      list.length <= chunked.PROGRESS_LINES_MAX,
      `${stage} progress must stay bounded (saw ${list.length})`,
    );
    let lastDone = 0;
    for (const e of list) {
      assert.ok(e.done > lastDone, `${stage} progress must be monotonic`);
      assert.ok(e.done < e.total, `${stage} progress never claims the last chunk`);
      lastDone = e.done;
    }
  }
  // A small vocab: one chunk per stage - no progress lines at all.
  const smallEvents: unknown[] = [];
  await chunked.bpeVocabAsync("a\nb\n", undefined, {
    onProgress: (...args: unknown[]) => smallEvents.push(args),
  });
  assert.equal(smallEvents.length, 0, "a single-chunk stage emits no progress lines");
});

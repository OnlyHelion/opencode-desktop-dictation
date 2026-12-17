// The chunking glue: every synchronous stretch of the dictation path that
// scales with the recording runs here in bounded chunks, with an await
// between them.
//
// The host aborts any synchronous execution longer than 250 ms without an
// await ("The program ran longer than 250 ms without awaiting." - the
// undocumented guard that killed the tracer bullet's first stop path: a
// string-building base64 decode of a 1-2 s recording). A 5-minute recording
// is the cap to design against: 9.6 MB of WAV, 12.8 MB of base64, 4.8 M
// samples per pipeline pass. The pure modules do one pass over their input;
// this module drives those passes slice by slice and yields to the host
// event loop between slices, so no single synchronous block approaches the
// guard at any recording length.
//
// The yield is a macrotask-class await, never a bare microtask: a
// microtask-only await keeps the VM executing continuously and does not reset
// a watchdog-style guard. The ladder (contract 1.21 declares all three in the
// plugin sandbox's globals):
//  1. `setTimeout(0)` - the timer macrotask, proven in production (the
//     2026-12-17 round's window encode: 3 yields inside 42 ms wall). The
//     window half's setInterval is proven too; the app half's availability is
//     P4c(a)'s question.
//  2. `task.wait()` - the sanctioned cooperative yield when no timer exists:
//     "Cooperative scheduling on the host's frame clock. Waiting costs no
//     CPU." (P4c(a) verifies the app half's `task`.)
//  3. A plain microtask await - last resort, and knowingly weaker: it is
//     still an await (the thing the guard message counts), so an
//     await-reset guard is satisfied, but a continuous/cumulative guard is
//     NOT reset by it, and no chunk size changes that - only a real yield
//     does. Where this rung is the only one available, the chunks stay small
//     enough that the await-reset reading holds with a wide margin (below),
//     and P4c(b) settles which reading the guard actually is.
//
// Round 7 sizes EVERY slice by measured node cost, not by character count
// alone. The rule: the worst per-slice synchronous cost of any stage stays
// under ~1 ms on node, so even a 250x-slower-than-node VM stays under the
// 250 ms guard per slice. Measured 2026-12-17 (node 26, this machine, real
// assets - tokens.txt 79451 chars / 8193 vocab lines, 30 s of noise-scale
// audio, 15-300 iterations per stage, avg/max):
//
//   stage             slice size   avg ms   max ms   (before round 7)
//   base64 scan       32766 ch     1.17     1.98     (BASE64_CHUNK 32766)
//   base64 emit        8192 gr     0.09     0.15     (GROUP_CHUNK unchanged)
//   base64 encode     32766 b      0.48     0.79     (same slice, cheaper now)
//   utf8 decode       32768 b      2.07     2.48     (UTF8_CHUNK 32768)
//   utf8 encode       32768 ch     0.14     0.34     (same slice, cheaper now)
//   split stage       32768 ch     0.12     0.39     (TEXT_CHUNK unchanged -
//   rank stage         1024 ln     0.04     0.17      already <= ~1 ms per
//   join stage         1024 ln     0.01     0.08      slice; measured, kept)
//   pcm decode+peak   16384 sm     0.02     0.08     (SAMPLE_CHUNK 16384)
//   blockPeaks        16384 sm     2.03     2.44     (same constant)
//   levelRange        16384 sm     5.09     5.75     (same constant)
//   encodePcm         16384 sm     0.41*    ~3.1     (*scaled from 2.21@16384)
//   trim scan         16384 sm     0.00     0.00
//
// After the round-7 resize (this module's constants): base64 scan 16383 ch
// ~0.6 ms, utf8 decode 8192 b ~0.5 ms, levelRange 3072 sm ~1.0 ms,
// blockPeaks ~0.4 ms, encodePcm ~0.4 ms - every stage under ~1 ms avg,
// every max under ~1.2 ms. test/gui-chunked.test.ts pins every stage.
//
// The cost of the resize: MORE yields. A 1 s recording no longer fits one
// sample chunk (16000 > 3072), so even a short utterance pays ~20 yields -
// at the host's observed yield-cycle cost (best data point: ~3 yields in
// 42 ms wall, work included) that is tens to low-hundreds of ms on a typical
// utterance. Deliberate trade: the 45x-slower numeric estimate put the old
// 16384-sample levelRange slice at ~230 ms - the guard is 250, and one slow
// moment kills the half. Surviving beats being fast.
//
// The work-time budget (round 7): the hint build passes a `budget`
// ({ spent, limitMs, now }) to every chunked pass it runs; eachChunk
// accumulates the synchronous slice work time into spent (the VM's compute -
// never the awaited host calls or the yields) and throws `budgetSentinel`
// when spent exceeds limitMs. The guard counts "without awaiting": the
// spawns are awaited and guard-safe, so a WALL budget would bail every
// healthy build (the node proof measured read 173 ms + vocab write 178 ms of
// spawn wall against ~10 ms of compute). The work-time budget bails only
// when the VM's own work is excessive - under ANY guard reading this converts
// death into graceful degradation: the build aborts, hint flags are skipped
// for the process, dictation works. The budget is the hint build's - the
// recording and engine passes never carry one (transcription cannot be
// skipped).
//
// The old 32 KB rule survives as a floor, not a ceiling: no slice carries
// more than ~32 KB of data (the new slices are ~2-6 KB). The 2026-12-17
// real-host round died inside the first utterance's prepare->engine stretch
// with a 150 KB recording encoding in ONE chunk (yields=0) and the hint-vocab
// build running as one atomic pass.
//
// Async glue, not a seam-1 pure module: the pure passes it drives stay pure
// (test/gui-chunked.test.ts pins chunked === whole on the pipeline vectors).

const base64 = require("./base64.js");
const wav = require("./wav.js");
const level = require("./level.js");
const preprocess = require("./preprocess.js");
const hints = require("./hints.js");
const utf8 = require("./utf8.js");

// Characters (decode scan) or bytes (encode) per slice. A multiple of 3: an
// encoded slice boundary never lands inside a 3-byte group, so no "=" pad
// ever appears mid-stream. Sized by measured cost: the scan slice was 1.17 ms
// avg / 1.98 max at 32766 (over the ~1 ms rule); 16383 halves it (~0.6 ms).
const BASE64_CHUNK = 16383; // 3 * 5461, under 32 KB
// Value groups per decode emit slice: 8192 groups = 24576 bytes out. Measured
// 0.09 ms avg / 0.15 max - already under the rule, kept.
const GROUP_CHUNK = 8192;
// Samples per slice of the pipeline's per-sample passes. Sized by the worst
// numeric stage: levelRangeInto measured 5.09 ms avg / 5.75 max at 16384 -
// the 45x-slower numeric estimate put that slice at ~230 ms against a 250 ms
// guard, no margin. 3072 samples brings every numeric stage under ~1 ms
// (levelRange ~1.0, blockPeaks ~0.4, encodePcm ~0.4, pcm decode ~0.0, trim
// scan ~0.0). Deliberately NOT a multiple of the 160-sample levelling block
// (3072 % 160 = 32): slice edges stay off the block grid, so blockPeaksInto's
// boundary re-computation is exercised at every slice edge. The cost: a 1 s
// recording (16000 samples) no longer fits one slice - short utterances pay
// bounded yields (~20) instead of none (the header's trade-off note).
const SAMPLE_CHUNK = 3072;
// Bytes per utf8 decode slice; a slice end walks forward over continuation
// bytes to a sequence start, so no multi-byte sequence is ever split. Sized
// by measured cost: the decode slice was 2.07 ms avg / 2.48 max at 32768
// (over the rule); 8192 brings it to ~0.5 ms. The encode shares the constant
// (0.14 ms at 32768, cheaper now).
const UTF8_CHUNK = 8192;
// Characters per vocab-split scan slice. Measured 0.12 ms avg / 0.39 max at
// 32768 - already under the rule (the round-7 measurement: the split stage
// was never the cost problem; the budget bail and the progress breadcrumbs
// are its defense). Kept.
const TEXT_CHUNK = 32768;
// Vocab lines per rank/join slice. Measured: rank 0.04 ms avg / 0.17 max,
// join 0.01 ms avg / 0.08 max at 1024 lines - already under the rule, kept.
const LINE_CHUNK = 1024;
// Progress breadcrumbs per stage: the bound on the trace lines a single
// stage may emit while it runs (the stage-end line closes it).
const PROGRESS_LINES_MAX = 8;

// The budget sentinel: a unique frozen object (identity, never instanceof -
// the halves load in different realms). Thrown by every chunked pass when the
// caller's work-time budget is exceeded; caught by the hint build, which
// turns it into graceful degradation (gui/app.js).
const budgetSentinel = Object.freeze({ budgetExceeded: true });

/**
 * Yields the VM back to the host event loop, ladder and all (see the header):
 * setTimeout 0 when the sandbox has one, task.wait() when it has no timer but
 * has the frame clock, a bare microtask await as the last resort.
 * @returns {Promise}
 */
function hostYield() {
  return new Promise((resolve) => {
    if (typeof setTimeout === "function") {
      setTimeout(resolve, 0);
    } else if (typeof task !== "undefined" && task !== null && typeof task.wait === "function") {
      // wait() with no argument resolves on the next frame: the sanctioned
      // "waiting costs no CPU" yield. The rejection path resolves too - a
      // yield must never break the pipeline it is protecting.
      task.wait().then(resolve, resolve);
    } else {
      resolve();
    }
  });
}

/**
 * Runs `work(from, to)` over [0, length) in slices of `chunk`, awaiting
 * `yieldToHost` between slices (never after the last one). With `opts`,
 * fills `opts.stats` (the slice and yield counts), enforces `opts.budget`
 * (the work-time check between slices: the synchronous time of each slice
 * accumulates into budget.spent - the awaited yields and host calls never
 * count - and over limitMs throws budgetSentinel; the hint build's
 * graceful-degradation path), and calls `opts.progress` (every stride-th
 * slice, bounded by PROGRESS_LINES_MAX lines per stage; `done`/`total` are
 * 1-based chunk counts).
 * @param {number} length
 * @param {number} chunk
 * @param {() => Promise} yieldToHost
 * @param {(from: number, to: number) => void} work
 * @param {{ stats?: { chunks?: number, yields?: number },
 *   budget?: { spent: number, limitMs: number, now: () => number },
 *   progress?: { stage: string, emit: (done: number, total: number) => void } }}
 *   [opts]
 */
async function eachChunk(length, chunk, yieldToHost, work, opts = {}) {
  const total = Math.ceil(length / chunk);
  // The progress stride: at most PROGRESS_LINES_MAX lines per stage.
  const stride =
    opts.progress === undefined ? 0 : Math.max(1, Math.ceil(total / PROGRESS_LINES_MAX));
  for (let start = 0; start < length; start += chunk) {
    const end = Math.min(start + chunk, length);
    if (opts.budget !== undefined) {
      // The slice's synchronous work time is the budget's unit: only the
      // time inside work() counts (the guard counts "without awaiting";
      // the yields and the host calls between passes are awaited).
      const before = opts.budget.now();
      work(start, end);
      opts.budget.spent += opts.budget.now() - before;
      if (opts.budget.spent > opts.budget.limitMs) throw budgetSentinel;
    } else {
      work(start, end);
    }
    const done = Math.ceil(end / chunk);
    if (opts.stats !== undefined) opts.stats.chunks = (opts.stats.chunks ?? 0) + 1;
    if (opts.progress !== undefined && done < total && done % stride === 0) {
      opts.progress.emit(done, total);
    }
    if (end < length) {
      await yieldToHost();
      if (opts.stats !== undefined) opts.stats.yields = (opts.stats.yields ?? 0) + 1;
    }
  }
}

/**
 * base64.encode in slices: the whole 5-minute buffer's 12.8 M characters
 * never build in one synchronous pass.
 * @param {Uint8Array} bytes
 * @param {() => Promise} [yieldToHost]
 * @param {{ chunks?: number, yields?: number }} [stats] filled with the
 *   observed slice and yield counts
 * @param {{ spent: number, limitMs: number, now: () => number }} [budget]
 *   the work-time budget: each slice's synchronous work time accumulates
 *   into spent; over limitMs throws budgetSentinel
 * @returns {Promise<string>}
 */
async function encodeBase64(bytes, yieldToHost = hostYield, stats, budget) {
  const parts = [];
  await eachChunk(
    bytes.length,
    BASE64_CHUNK,
    yieldToHost,
    (from, to) => {
      parts.push(base64.encode(bytes.subarray(from, to)));
    },
    { stats, budget },
  );
  return parts.join("");
}

/**
 * base64.decode in slices: the scan (chars -> values) is position-independent
 * and chunked at any boundary; the emit pass (values -> bytes) chunks at
 * group boundaries. Same validation as the pure decode, same result.
 * @param {string} text
 * @param {() => Promise} [yieldToHost]
 * @param {{ spent: number, limitMs: number, now: () => number }} [budget]
 *   the work-time budget: each slice's synchronous work time accumulates
 *   into spent; over limitMs throws budgetSentinel
 * @returns {Promise<Uint8Array>}
 */
async function decodeBase64(text, yieldToHost = hostYield, budget) {
  const values = new Int8Array(text.length);
  let count = 0;
  await eachChunk(
    text.length,
    BASE64_CHUNK,
    yieldToHost,
    (from, to) => {
      count = base64.scanInto(text, from, to, values, count);
    },
    { budget },
  );
  if (count % 4 !== 0) throw new Error("Invalid base64: bad length");
  const groups = count / 4;
  const out = new Uint8Array(groups * 3);
  let size = 0;
  await eachChunk(
    groups,
    GROUP_CHUNK,
    yieldToHost,
    (from, to) => {
      size = base64.emitInto(values, count, from, to, out, size);
    },
    { budget },
  );
  return size === out.length ? out : out.subarray(0, size);
}

/**
 * utf8.decode in slices: the tokens file's ~94 KB of UTF-8 never decodes in
 * one synchronous pass. Every slice ends at a sequence start (the end walks
 * forward over continuation bytes), so no multi-byte sequence is ever split
 * and each slice's validation IS the whole-input validation - the pure
 * decode's errors (invalid lead, truncation, overlong, surrogates) surface
 * identically.
 * @param {Uint8Array} bytes
 * @param {() => Promise} [yieldToHost]
 * @param {{ spent: number, limitMs: number, now: () => number }} [budget]
 *   the work-time budget: each slice's synchronous decode time accumulates
 *   into spent; over limitMs throws budgetSentinel
 * @returns {Promise<string>}
 */
async function decodeUtf8(bytes, yieldToHost = hostYield, budget) {
  const parts = [];
  let from = 0;
  while (from < bytes.length) {
    let to = Math.min(from + UTF8_CHUNK, bytes.length);
    // A position inside a sequence (a continuation byte, 0x80..0xbf) drags
    // that whole sequence into this slice; past it the next byte is a lead.
    while (to < bytes.length && (bytes[to] & 0xc0) === 0x80) to++;
    if (budget !== undefined) {
      const before = budget.now();
      parts.push(utf8.decode(bytes.subarray(from, to)));
      budget.spent += budget.now() - before;
      if (budget.spent > budget.limitMs) throw budgetSentinel;
    } else {
      parts.push(utf8.decode(bytes.subarray(from, to)));
    }
    from = to;
    if (from < bytes.length) await yieldToHost();
  }
  return parts.join("");
}

/**
 * utf8.encode in slices: the vocab build's ~100 KB of output never encodes
 * in one synchronous pass. A slice end walks forward over low surrogates so
 * a surrogate pair is never split; the pure encode's strictness is preserved
 * (a lone surrogate throws in whichever slice holds it). The slice byte
 * arrays concatenate through one native-copy pass - no quadratic +=.
 * @param {string} text
 * @param {() => Promise} [yieldToHost]
 * @param {{ spent: number, limitMs: number, now: () => number }} [budget]
 *   the work-time budget: each slice's synchronous encode time accumulates
 *   into spent; over limitMs throws budgetSentinel
 * @returns {Promise<Uint8Array>}
 */
async function encodeUtf8(text, yieldToHost = hostYield, budget) {
  const parts = [];
  let from = 0;
  while (from < text.length) {
    let to = Math.min(from + UTF8_CHUNK, text.length);
    // A position holding a low surrogate (0xdc00..0xdfff) is the tail of a
    // pair the boundary would split: drag the tail into this slice.
    while (to < text.length) {
      const code = text.charCodeAt(to);
      if (code < 0xdc00 || code > 0xdfff) break;
      to++;
    }
    if (budget !== undefined) {
      const before = budget.now();
      parts.push(utf8.encode(text.slice(from, to)));
      budget.spent += budget.now() - before;
      if (budget.spent > budget.limitMs) throw budgetSentinel;
    } else {
      parts.push(utf8.encode(text.slice(from, to)));
    }
    from = to;
    if (from < text.length) await yieldToHost();
  }
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * hints.bpeVocab in chunks with yields between the stages - the first
 * utterance's heaviest build (the 2026-12-17 round died in it, unbounded).
 * The split scans the text in slices, carrying the partial line across
 * edges and consuming one trailing "\r" per delimiter (exactly what the
 * pure /\r?\n/ split does); the rank maps in line slices; the join
 * concatenates per-slice joins. The ranking IS the requirement's "sort":
 * there is no sort - the rank is the negated line index, an O(n) map, and
 * the engine itself orders by score at load, so no atomic block needs
 * bounding. The pure composition stays the reference (seam-1 pins it).
 * @param {string} tokens
 * @param {() => Promise} [yieldToHost]
 * @param {{ lines?: number, ranked?: number, joined?: number,
 *   onProgress?: (stage: string, done: number, total: number) => void }} [stats]
 *   observed stage sizes for the trace file; `onProgress`, when present, is
 *   called per stage with 1-based chunk counts (every stride-th slice, at
 *   most PROGRESS_LINES_MAX lines per stage - the breadcrumbs that localize
 *   a future death INSIDE a stage)
 * @param {{ spent: number, limitMs: number, now: () => number }} [budget]
 *   the work-time budget: each slice's synchronous work time accumulates
 *   into spent; over limitMs throws budgetSentinel
 * @returns {Promise<string>}
 */
async function bpeVocabAsync(tokens, yieldToHost = hostYield, stats, budget) {
  // The progress hooks: one per stage, only when the caller asked.
  const progressFor = (stage) =>
    stats !== undefined && typeof stats.onProgress === "function"
      ? { stage, emit: (done, total) => stats.onProgress(stage, done, total) }
      : undefined;
  const lines = [];
  let rest = "";
  await eachChunk(
    tokens.length,
    TEXT_CHUNK,
    yieldToHost,
    (from, to) => {
      const slice = rest === "" ? tokens.slice(from, to) : rest + tokens.slice(from, to);
      const parts = slice.split("\n");
      // The popped tail is the partial line: it carries NO trailing "\r"
      // strip (no delimiter followed it - the pure split keeps such a "\r").
      rest = parts.pop() ?? "";
      for (const part of parts) {
        const line = part.endsWith("\r") ? part.slice(0, -1) : part;
        if (line !== "") lines.push(line); // the empty-line filter rides here
      }
    },
    { budget, progress: progressFor("split") },
  );
  if (rest !== "") lines.push(rest);
  if (stats !== undefined) stats.lines = lines.length;

  const ranked = [];
  await eachChunk(
    lines.length,
    LINE_CHUNK,
    yieldToHost,
    (from, to) => {
      for (let id = from; id < to; id++) ranked.push(hints.bpeRankLine(lines[id], id));
    },
    { budget, progress: progressFor("rank") },
  );
  if (stats !== undefined) stats.ranked = ranked.length;

  // Join per slice, then concatenate the slice strings: every join is a
  // bounded primitive pass, and the few slice strings concatenate cheaply
  // (the host's string model makes per-character += quadratic - avoided).
  const sliceStrings = [];
  await eachChunk(
    ranked.length,
    LINE_CHUNK,
    yieldToHost,
    (from, to) => {
      sliceStrings.push(ranked.slice(from, to).join(""));
    },
    { budget, progress: progressFor("join") },
  );
  const vocab = sliceStrings.join("");
  if (stats !== undefined) stats.joined = vocab.length;
  return vocab;
}

/**
 * The preprocessing pipeline (preprocess.prepareUtterance's stages, in the
 * same order) driven in chunks: decode -> level -> trim -> encode. Every
 * per-sample pass slices SAMPLE_CHUNK at a time with a yield between, and
 * the trailing-silence scan walks backwards in slices (the worst case - a
 * recording that ends in minutes of silence - scans all of it).
 * @param {Uint8Array} hostWav RIFF/WAVE bytes from Audio.StartCaptureAsync
 * @param {() => Promise} [yieldToHost]
 * @param {{ samples?: number, peak?: number, rms?: number, postPeak?: number,
 *   gainMin?: number, gainMax?: number, kept?: number, reason?: string }} [stats]
 *   pipeline measurements for the trace file, filled stage by stage (the raw
 *   peak/RMS accumulate inside the decode slices - no extra pass, no new
 *   synchronous stretch)
 * @returns {Promise<{ wav: Uint8Array } | undefined>} the canonical WAV to
 *   decode, or undefined when there is no speech to transcribe
 */
async function prepareAsync(hostWav, yieldToHost = hostYield, stats) {
  const header = wav.parseWav(hostWav);
  if (header.sampleCount > wav.MAX_SECONDS * wav.SAMPLE_RATE) {
    throw new Error(`Recording too long (max ${wav.MAX_SECONDS / 60} min)`);
  }
  if (header.sampleCount < preprocess.MIN_DECODABLE_SAMPLES) {
    if (stats !== undefined) {
      stats.samples = header.sampleCount;
      stats.reason = "too-short-input";
    }
    return undefined;
  }
  const count = header.sampleCount;

  const samples = new Float32Array(count);
  let rawPeak = 0;
  let sumSq = 0;
  await eachChunk(count, SAMPLE_CHUNK, yieldToHost, (from, to) => {
    wav.pcmInto(hostWav, header.dataOffset, from, to, samples);
    for (let i = from; i < to; i++) {
      const value = Math.abs(samples[i]);
      if (value > rawPeak) rawPeak = value;
      sumSq += value * value;
    }
  });
  if (stats !== undefined) {
    stats.samples = count;
    stats.peak = rawPeak;
    stats.rms = Math.sqrt(sumSq / count);
  }

  const blocks = Math.ceil(count / level.BLOCK);
  const allowed = new Float64Array(blocks);
  await eachChunk(count, SAMPLE_CHUNK, yieldToHost, (from, to) => {
    level.blockPeaksInto(samples, from, to, allowed);
  });
  const gains = level.smoothGains(allowed);

  const levelled = new Float32Array(count);
  let postPeak = 0;
  await eachChunk(count, SAMPLE_CHUNK, yieldToHost, (from, to) => {
    level.levelRangeInto(samples, from, to, gains, levelled);
    for (let i = from; i < to; i++) {
      const value = Math.abs(levelled[i]);
      if (value > postPeak) postPeak = value;
    }
  });
  if (stats !== undefined) {
    let gainMin = Infinity;
    let gainMax = -Infinity;
    for (let b = 0; b < gains.length; b++) {
      if (gains[b] < gainMin) gainMin = gains[b];
      if (gains[b] > gainMax) gainMax = gains[b];
    }
    stats.postPeak = postPeak;
    stats.gainMin = gainMin;
    stats.gainMax = gainMax;
  }

  // The trim scan, backwards in slices: the first loud sample found IS the
  // last one overall (the scan goes from the end towards the start).
  let lastLoud = -1;
  let end = count;
  while (end > 0 && lastLoud < 0) {
    const from = Math.max(0, end - SAMPLE_CHUNK);
    lastLoud = wav.scanLoud(levelled, from, end, level.SOUND_LEVEL);
    end = from;
    if (end > 0 && lastLoud < 0) await yieldToHost();
  }
  if (lastLoud < 0) {
    if (stats !== undefined) {
      stats.kept = 0;
      stats.reason = "no-sound";
    }
    return undefined;
  }
  const trimmed = levelled.slice(0, Math.min(lastLoud + 1 + preprocess.PAD_SAMPLES, count));
  if (trimmed.length < preprocess.MIN_DECODABLE_SAMPLES) {
    if (stats !== undefined) {
      stats.kept = trimmed.length;
      stats.reason = "too-short-trimmed";
    }
    return undefined;
  }
  if (stats !== undefined) stats.kept = trimmed.length;

  const out = new Uint8Array(44 + trimmed.length * 2);
  out.set(wav.wavHeader(trimmed.length), 0);
  await eachChunk(trimmed.length, SAMPLE_CHUNK, yieldToHost, (from, to) => {
    wav.encodePcmInto(trimmed, from, to, out, 44 + from * 2);
  });
  return { wav: out };
}

/**
 * Whether the sandbox has a macrotask-class yield (the ladder's first two
 * rungs): without one, every "yield" is a microtask, which a continuous
 * guard does not reset. Callers that choose between boot-time and lazy work
 * gate on this.
 * @returns {boolean}
 */
function hasMacrotaskYield() {
  return (
    typeof setTimeout === "function" ||
    (typeof task !== "undefined" && task !== null && typeof task.wait === "function")
  );
}

module.exports = {
  BASE64_CHUNK,
  GROUP_CHUNK,
  SAMPLE_CHUNK,
  UTF8_CHUNK,
  TEXT_CHUNK,
  LINE_CHUNK,
  PROGRESS_LINES_MAX,
  budgetSentinel,
  hostYield,
  hasMacrotaskYield,
  encodeBase64,
  decodeBase64,
  decodeUtf8,
  encodeUtf8,
  bpeVocabAsync,
  prepareAsync,
};

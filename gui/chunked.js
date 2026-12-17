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
// The measured per-slice synchronous cost (node 26, this machine, real hint
// assets, 200 iterations): the WORST slice of any stage is 5.4 ms
// (levelRangeInto, 16384 samples); utf8 decode 2.6 ms, blockPeaksInto 2.3 ms,
// encodePcmInto 2.1 ms, base64 scan/encode and utf8 encode ~2 ms, everything
// else under 1 ms. A single slice would need a >45x-slower-than-node VM to
// reach the 250 ms guard; the 32 KB rule keeps it that way at every recording
// length. (The cap-scale whole-stage wall times: prepare 3.6 s, base64 decode
// 0.5 s, base64 encode 0.15 s, the hint build ~10 ms - all of it sliced.)
//
// The 32 KB rule: no single chunk of any encode/decode/prepare pass carries
// more than ~32 KB of data. The 2026-12-17 real-host round died inside the
// first utterance's prepare->engine stretch with a 150 KB recording encoding
// in ONE chunk (yields=0) and the hint-vocab build running as one atomic
// pass - on the host's interpreted VM even the old 196608-sized slices
// approach the 250 ms guard. Every slice below is ~32 KB of data or less.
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
// ever appears mid-stream.
const BASE64_CHUNK = 32766; // 3 * 10922, under 32 KB
// Value groups per decode emit slice: 8192 groups = 24576 bytes out.
const GROUP_CHUNK = 8192;
// Samples per slice of the pipeline's per-sample passes: 16384 samples =
// 32 KB of int16 audio (the WAV representation; a second fits one slice, so
// a short utterance still costs no yields). Deliberately NOT a multiple of
// the 160-sample levelling block (16384 % 160 = 64): slice edges stay off
// the block grid, so blockPeaksInto's boundary re-computation is exercised
// at every slice edge.
const SAMPLE_CHUNK = 16384;
// Bytes per utf8 decode slice; a slice end walks forward over continuation
// bytes to a sequence start, so no multi-byte sequence is ever split.
const UTF8_CHUNK = 32768;
// Characters per vocab-split scan slice.
const TEXT_CHUNK = 32768;
// Vocab lines per rank/join slice.
const LINE_CHUNK = 1024;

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
 * `yieldToHost` between slices (never after the last one: a small recording
 * costs no yields). With `stats`, counts the slices and the yields - the
 * trace file reports observed numbers, not computed ones.
 * @param {number} length
 * @param {number} chunk
 * @param {() => Promise} yieldToHost
 * @param {(from: number, to: number) => void} work
 * @param {{ chunks?: number, yields?: number }} [stats]
 */
async function eachChunk(length, chunk, yieldToHost, work, stats) {
  for (let start = 0; start < length; start += chunk) {
    const end = Math.min(start + chunk, length);
    work(start, end);
    if (stats !== undefined) stats.chunks = (stats.chunks ?? 0) + 1;
    if (end < length) {
      await yieldToHost();
      if (stats !== undefined) stats.yields = (stats.yields ?? 0) + 1;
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
 * @returns {Promise<string>}
 */
async function encodeBase64(bytes, yieldToHost = hostYield, stats) {
  const parts = [];
  await eachChunk(
    bytes.length,
    BASE64_CHUNK,
    yieldToHost,
    (from, to) => {
      parts.push(base64.encode(bytes.subarray(from, to)));
    },
    stats,
  );
  return parts.join("");
}

/**
 * base64.decode in slices: the scan (chars -> values) is position-independent
 * and chunked at any boundary; the emit pass (values -> bytes) chunks at
 * group boundaries. Same validation as the pure decode, same result.
 * @param {string} text
 * @param {() => Promise} [yieldToHost]
 * @returns {Promise<Uint8Array>}
 */
async function decodeBase64(text, yieldToHost = hostYield) {
  const values = new Int8Array(text.length);
  let count = 0;
  await eachChunk(text.length, BASE64_CHUNK, yieldToHost, (from, to) => {
    count = base64.scanInto(text, from, to, values, count);
  });
  if (count % 4 !== 0) throw new Error("Invalid base64: bad length");
  const groups = count / 4;
  const out = new Uint8Array(groups * 3);
  let size = 0;
  await eachChunk(groups, GROUP_CHUNK, yieldToHost, (from, to) => {
    size = base64.emitInto(values, count, from, to, out, size);
  });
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
 * @returns {Promise<string>}
 */
async function decodeUtf8(bytes, yieldToHost = hostYield) {
  const parts = [];
  let from = 0;
  while (from < bytes.length) {
    let to = Math.min(from + UTF8_CHUNK, bytes.length);
    // A position inside a sequence (a continuation byte, 0x80..0xbf) drags
    // that whole sequence into this slice; past it the next byte is a lead.
    while (to < bytes.length && (bytes[to] & 0xc0) === 0x80) to++;
    parts.push(utf8.decode(bytes.subarray(from, to)));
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
 * @returns {Promise<Uint8Array>}
 */
async function encodeUtf8(text, yieldToHost = hostYield) {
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
    parts.push(utf8.encode(text.slice(from, to)));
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
 * @param {{ lines?: number, ranked?: number, joined?: number }} [stats]
 *   observed stage sizes for the trace file
 * @returns {Promise<string>}
 */
async function bpeVocabAsync(tokens, yieldToHost = hostYield, stats) {
  const lines = [];
  let rest = "";
  await eachChunk(tokens.length, TEXT_CHUNK, yieldToHost, (from, to) => {
    const slice = rest === "" ? tokens.slice(from, to) : rest + tokens.slice(from, to);
    const parts = slice.split("\n");
    // The popped tail is the partial line: it carries NO trailing "\r"
    // strip (no delimiter followed it - the pure split keeps such a "\r").
    rest = parts.pop() ?? "";
    for (const part of parts) {
      const line = part.endsWith("\r") ? part.slice(0, -1) : part;
      if (line !== "") lines.push(line); // the empty-line filter rides here
    }
  });
  if (rest !== "") lines.push(rest);
  if (stats !== undefined) stats.lines = lines.length;

  const ranked = [];
  await eachChunk(lines.length, LINE_CHUNK, yieldToHost, (from, to) => {
    for (let id = from; id < to; id++) ranked.push(hints.bpeRankLine(lines[id], id));
  });
  if (stats !== undefined) stats.ranked = ranked.length;

  // Join per slice, then concatenate the slice strings: every join is a
  // bounded primitive pass, and the few slice strings concatenate cheaply
  // (the host's string model makes per-character += quadratic - avoided).
  const sliceStrings = [];
  await eachChunk(ranked.length, LINE_CHUNK, yieldToHost, (from, to) => {
    sliceStrings.push(ranked.slice(from, to).join(""));
  });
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
  hostYield,
  hasMacrotaskYield,
  encodeBase64,
  decodeBase64,
  decodeUtf8,
  encodeUtf8,
  bpeVocabAsync,
  prepareAsync,
};

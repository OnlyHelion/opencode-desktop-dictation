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
// The yield is a timer macrotask (setTimeout 0), not a microtask: a
// microtask-only await keeps the VM executing continuously and may not reset
// a watchdog-style guard. The sandbox declares timers (the window half's
// setInterval is proven on the real host); if a half ever lacks setTimeout
// the fallback is a plain microtask await - still an await, the thing the
// guard message counts.
//
// The chunk sizes keep each synchronous slice an order of magnitude under
// 250 ms even on a VM far slower than V8: 196608 base64 characters (a
// multiple of 3, so encoded slices never split a group), 65536 value groups,
// 262144 samples (~16 s of audio).
//
// Async glue, not a seam-1 pure module: the pure passes it drives stay pure
// (test/gui-chunked.test.ts pins chunked === whole on the pipeline vectors).

const base64 = require("./base64.js");
const wav = require("./wav.js");
const level = require("./level.js");
const preprocess = require("./preprocess.js");

// Characters (decode scan) or bytes (encode) per slice. A multiple of 3: an
// encoded slice boundary never lands inside a 3-byte group, so no "=" pad
// ever appears mid-stream.
const BASE64_CHUNK = 196608;
// Value groups per decode emit slice.
const GROUP_CHUNK = 65536;
// Samples per slice of the pipeline's per-sample passes (~16 s of audio).
const SAMPLE_CHUNK = 262144;

/**
 * Yields the VM back to the host event loop: a timer macrotask when the
 * sandbox has one, a microtask otherwise.
 * @returns {Promise}
 */
function hostYield() {
  return new Promise((resolve) => {
    if (typeof setTimeout === "function") setTimeout(resolve, 0);
    else resolve();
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

module.exports = {
  BASE64_CHUNK,
  GROUP_CHUNK,
  SAMPLE_CHUNK,
  hostYield,
  encodeBase64,
  decodeBase64,
  prepareAsync,
};

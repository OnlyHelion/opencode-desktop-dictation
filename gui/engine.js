// The engine-invocation module for the gui halves, ported from src/parakeet.ts
// (the one-shot CLI path): the verified flag set, the JSON result parsing, the
// readable failure quotes, the thread clamp and the ported constants. The
// spawn itself lives in the app half (Process service); the host kills the
// child when the half goes away, so no kill signal is carried here.
// Pure module, seam-1 tested in test/gui-engine.test.ts.

// The decode timeout the old CLI spawn carried (TIMEOUT_MS = 120 s), in the
// ProcessSpec's seconds.
const CLI_TIMEOUT_S = 120;

// The width caps at PHYSICAL cores, not logical: hyperthreads add 10-20% at
// most, and oversubscription made encoding 2x slower on a 6-core laptop
// (ggml-org/whisper.cpp#89, #3194, #200). The 16 ceiling stays: it was the
// measured best on a 32-core box and the gain flattens past it.
const THREAD_CAP = 16;

// Used only when the host-facts query itself fails to report core counts:
// a sane floor that keeps the decode moving on one thread's worth of cores.
const DEFAULT_THREADS = 4;

/**
 * The pure core of the thread policy, ported from src/parakeet.ts: never
 * above the logical count or the cap, never below 1.
 * @param {number | undefined} physical
 * @param {number} logical
 * @returns {number}
 */
function clampThreads(physical, logical) {
  return Math.max(1, Math.min(physical ?? logical, logical, THREAD_CAP));
}

/**
 * The CLI invocation, in the exact shape the spike verified against the real
 * engine (sherpa-onnx v2.0.4): --key=value form throughout, the wav file
 * last. The model type must be nemo_transducer: the help text lists only
 * "transducer", but the generic type crashes on this bundle (missing
 * vocab_size metadata) while nemo_transducer single-loads it.
 * @param {{ tokens: string, encoder: string, decoder: string, joiner: string, threads: number, wav: string, hints?: string[] }} input
 * @returns {string[]}
 */
function buildEngineArgs(input) {
  return [
    "--print-args=false",
    `--tokens=${input.tokens}`,
    `--encoder=${input.encoder}`,
    `--decoder=${input.decoder}`,
    `--joiner=${input.joiner}`,
    "--model-type=nemo_transducer",
    `--num-threads=${input.threads}`,
    ...(input.hints ?? []),
    input.wav,
  ];
}

/**
 * The engine prints one JSON object per line. Only "text" becomes the
 * transcript. Stray non-JSON stdout lines are skipped; a JSON object without
 * a usable text field is a malformed result, not noise. Port verbatim.
 * @param {string} stdout
 * @returns {string}
 */
function parseSherpaOutput(stdout) {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const field = parsed.text;
    if (field === undefined) throw new Error("Engine result has no text field");
    if (typeof field !== "string") throw new Error("Engine result text is not a string");
    return field.trim();
  }
  throw new Error("Engine produced no JSON result");
}

// The engine colourises its error lines with ANSI SGR codes (ESC [ ... m), so
// a toast quoting stderr verbatim would show those control codes as garbage
// (ticket #5). This CSI pattern strips them; the observed crash line was
// ESC[1;31m ... ESC[m around an onnxruntime error. Matching ESC - a control
// character - is the entire point of an ANSI stripper, so the lint rule is
// disabled here deliberately.
// eslint-disable-next-line no-control-regex
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Pure: remove ANSI escape sequences from engine output, leaving readable text.
 * @param {string} text
 * @returns {string}
 */
function stripAnsi(text) {
  return text.replace(ANSI_CSI, "");
}

/**
 * A readable one-line quote of an engine failure for the toast: strip the
 * ANSI codes, then take the last non-empty line. With nothing readable left,
 * fall back to the exit code, so a genuine failure stays distinguishable
 * from "heard nothing". Port verbatim.
 * @param {string} stderr
 * @param {number | null} code
 * @returns {string}
 */
function engineFailureQuote(stderr, code) {
  const lines = stripAnsi(stderr)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines[lines.length - 1] ?? `Engine exited (${code})`;
}

module.exports = {
  CLI_TIMEOUT_S,
  DEFAULT_THREADS,
  THREAD_CAP,
  clampThreads,
  buildEngineArgs,
  parseSherpaOutput,
  stripAnsi,
  engineFailureQuote,
};

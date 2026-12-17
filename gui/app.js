// The app half: once per process, before any window half. It owns the
// transcription path the window half reaches through the Store handoff, and
// nothing else yet - the warm websocket server and the idle release land in
// #49, the download flow in #52.
//
// The tracer bullet's path (spec #45, ticket #48): the window half captures
// through the host Audio service and hands the buffer over as base64 (plain
// data crosses the VM boundary for sure; the sandbox has no fs, and the
// Process service's stdin is text-only). Here the buffer is prepared (decode,
// level, trim - the pure gui modules), written to the plugin temp dir through
// the profile's file writer, and decoded by the one-shot sherpa-onnx CLI
// against the already-downloaded assets in the legacy dirs (#52 migrates).
//
// The cross-half transport (round 5, the 2026-12-17 trace): an async
// function's return does NOT cross the Contracts hop - the promise settles
// to an empty object on the caller's side within milliseconds while the app
// half keeps working. The sanctioned pattern is the shared Store (api.md:
// "Both halves and every window share one copy", Set "changes the value at
// once", StoreValue.Changed "fires with the new value, also when another
// window sets it"): the window Sets a plain-data request here, this half
// watches Changed, processes it serially and Sets the matching answer.
// Memory stores, not Value: the request carries megabytes of base64 that
// must never touch SQLite. probe47's P4c(d) verifies the cross-half Changed
// delivery the handoff rides on.
//
// Every host fact the sandbox cannot read (the app data root, the core
// counts) comes from ONE cached Process query; the engine path and the model
// files are the profile's pins. A program that cannot start still answers
// through ProcessOutput.error - the readable missing-engine message.
//
// The host kills spawned processes and reaps captures automatically when this
// half goes away; the temp recording is cleaned with the temp dir at app exit.
const plugin = require("@opencode/plugin");
const chunked = require("./chunked.js");
const trace = require("./trace.js");
const engine = require("./engine.js");
const hints = require("./hints.js");
const handoff = require("./handoff.js");
const { platformProfile } = require("./profile.js");

// The hint build's work-time budget (round 7): every chunked pass the build
// runs accumulates its synchronous slice work time into budget.spent and
// throws chunked.budgetSentinel between slices when it exceeds the limit.
// The awaited spawns and yields NEVER count - the guard counts "without
// awaiting", and the node proof's trace showed why: the build's 365 ms of
// wall was ~350 ms of spawn wall (tokens read 173 ms + vocab write 178 ms)
// against ~10 ms of compute, so a WALL budget bails every healthy build.
// The work-time budget bails only when the VM's own work is excessive -
// degraded accuracy, working dictation, and a half that survives under any
// guard reading. ~200 ms: the node-measured compute is ~10 ms, the budget
// exists for the host's interpreted VM, where the same work costs orders of
// magnitude more.
const HINT_BUDGET_MS = 200;

// Duck-typed message: a rejection from the host is a foreign-realm Error, and
// `instanceof Error` would miss it.
function duckMessage(err) {
  return err !== null && typeof err === "object" && typeof err.message === "string"
    ? err.message
    : String(err);
}

// Trace-file number formatting: four decimals, or "?" when the stage never
// filled the measurement.
function fmt(value) {
  return typeof value === "number" ? value.toFixed(4) : "?";
}

/**
 * @param {AppContext} ctx
 */
function setup(ctx) {
  const Contracts = ctx.GetService("Contracts");
  const Process = ctx.GetService("Process");
  const App = ctx.GetService("App");
  const System = ctx.GetService("System");
  const Store = ctx.GetService("Store");

  // The diagnostic breadcrumbs (#48): buffered until the one path query
  // answers, never throws, and call sites fire-and-forget - tracing must not
  // add latency to, or break, a dictation path.
  const tracer = trace.createTracer({
    platform: App.Platform,
    run: (spec) => Process.RunAsync(spec),
    now: () => System.Now(),
  });
  tracer.boot();
  const traceIt = (text) => {
    void tracer.write(text);
  };

  // { profile, physical, logical } once resolved; null until the first
  // utterance pays for the host-facts query.
  let resolved = null;
  // The hint flags' cache states: undefined = not attempted yet; the array
  // is the cached flags (set once a build succeeds - hints are an extra,
  // never a failure); null = the build bailed on its wall-clock budget and
  // THIS process runs without hint flags (skipped, never retried, never
  // cached as flags - an aborted build's accuracy is degraded, not dead).
  let hintFlagsCache;
  // The build in flight (or settled, pending its cache hand-off): the boot
  // build and the first utterance's share ONE attempt (ensureHints dedupes).
  let hintsBuild = null;

  /**
   * The hint flags for the engine, from the two files written once per
   * attempt: tokens.txt read as base64 (ASCII-safe stdout), ranked by
   * bpeVocab, both files written through the writer. Every stage is traced
   * and chunked: the 2026-12-17 round died in this stretch, and these points
   * localize any future death to a sub-step (the progress breadcrumbs ride
   * INSIDE the stages now). A successful build caches the flags for the
   * process; ANY failure returns [] WITHOUT caching - the next utterance
   * retries (the assets may have landed since: #52 owns the download flow) -
   * EXCEPT a budget bail, which skips the flags for the whole process (the
   * build would bail again on the same host).
   */
  async function buildHintFlags(p) {
    // The work-time budget (round 7): every chunked pass below carries it
    // and accumulates its synchronous slice work time into budget.spent
    // (the awaited spawns and yields never count - the guard counts
    // "without awaiting"). Over the limit a pass throws
    // chunked.budgetSentinel; under any guard reading this converts death
    // into graceful degradation: the catch below skips the flags and the
    // half survives. The wall clock rides along for the bail report only.
    const budget = {
      spent: 0,
      limitMs: HINT_BUDGET_MS,
      now: () => System.Now(),
    };
    const buildStarted = System.Now();
    traceIt("app hints read begin");
    try {
      const read = await Process.RunAsync(p.fileReader(p.modelFiles.tokens));
      traceIt(`app hints read end ok=${read.ok} stdout=${(read.stdout ?? "").length}`);
      if (!read.ok) {
        traceIt("app hints state=none reason=read-failed retry=later");
        return [];
      }
      // Chunked with yields at every stage: the tokens file reads as
      // ~125 KB of base64, decodes to ~94 KB of UTF-8, and the vocab
      // build is the heaviest synchronous work of the build. Every pass
      // carries the budget.
      const tokensBytes = await chunked.decodeBase64(read.stdout, undefined, budget);
      traceIt(`app hints b64 decode end bytes=${tokensBytes.length}`);
      const tokens = await chunked.decodeUtf8(tokensBytes, undefined, budget);
      traceIt(`app hints utf8 decode end chars=${tokens.length}`);
      // The progress breadcrumbs: every stage emits up to PROGRESS_LINES_MAX
      // lines while it runs, so a future death localizes INSIDE a stage
      // (the round-6 trace could only say "between utf8 decode end and split
      // end" - a window that covers all three vocab stages).
      const vocabStats = {
        onProgress: (stage, done, total) => {
          traceIt(`app hints ${stage} progress=${done}/${total}`);
        },
      };
      const vocab = await chunked.bpeVocabAsync(tokens, undefined, vocabStats, budget);
      traceIt(`app hints split end lines=${vocabStats.lines ?? 0}`);
      // The rank stage: the requirement's "sort". There IS no sort - the
      // rank is the negated line index (an O(n) map), chunked with yields;
      // the engine orders by the score at load.
      traceIt(`app hints rank end lines=${vocabStats.ranked ?? 0}`);
      traceIt(`app hints join end chars=${vocabStats.joined ?? 0}`);
      const dir = App.TempDir();
      const vocabPath = p.join(dir, "bpe.vocab");
      const wordsPath = p.join(dir, "hints.txt");
      // The utf8 encodes are chunked too: the vocab is ~100 KB of output
      // and its encode is one of the death stretch's linear builds.
      const vocabBytes = await chunked.encodeUtf8(vocab, undefined, budget);
      await writeFile(p, vocabPath, vocabBytes, budget);
      traceIt(`app hints write end file=bpe.vocab bytes=${vocabBytes.length}`);
      const wordsBytes = await chunked.encodeUtf8(
        `${hints.HINT_WORDS.join("\n")}\n`,
        undefined,
        budget,
      );
      await writeFile(p, wordsPath, wordsBytes, budget);
      traceIt(`app hints write end file=hints.txt bytes=${wordsBytes.length}`);
      hintFlagsCache = hints.hintFlagArgs(vocabPath, wordsPath);
      traceIt(
        `app hints state=${hintFlagsCache.length === 0 ? "none" : `flags=${hintFlagsCache.length}`}`,
      );
      return hintFlagsCache;
    } catch (err) {
      if (err === chunked.budgetSentinel) {
        // The work-time budget bail: skip the hint flags for THIS process
        // (a retry on the same host bails again), never cache flags from an
        // aborted build, and keep dictation working. The two numbers say
        // where the budget went - the accumulated VM work that tripped it,
        // and the build's wall time (the spawn wall is awaited and
        // guard-safe) - the next round reads them.
        const elapsed = System.Now() - buildStarted;
        traceIt(`app hints skipped budget=${Math.round(budget.spent)} wall=${Math.round(elapsed)}`);
        hintFlagsCache = null;
        return [];
      }
      // Hints are an extra: the utterance proceeds without them, and the
      // next one retries (nothing cached).
      traceIt(`app hints state=none reason=throw message=${duckMessage(err)} retry=later`);
      return [];
    }
  }

  /**
   * The one hint build attempt: dedupes the boot build and any utterance
   * that reaches it mid-flight. A settled FAILED attempt (nothing cached)
   * clears itself so the next caller retries; a successful one is cached; a
   * budget bail (null) settles the process without flags.
   */
  function ensureHints(p, source) {
    if (hintFlagsCache !== undefined) return Promise.resolve(hintFlagsCache ?? []);
    if (hintsBuild === null) {
      traceIt(`app hints build begin source=${source}`);
      hintsBuild = buildHintFlags(p).finally(() => {
        hintsBuild = null;
      });
    }
    return hintsBuild;
  }

  /**
   * The utterance path: the cached flags, the process-level budget skip, or
   * the build (boot or lazy).
   */
  async function hintFlagArgs(p) {
    if (hintFlagsCache === null) {
      // The budget bailed this process: dictation continues without hint
      // flags (degraded accuracy, working dictation).
      traceIt("app hints state=skipped reason=budget");
      return [];
    }
    if (hintFlagsCache !== undefined) {
      traceIt(`app hints state=cached flags=${hintFlagsCache.length}`);
      return hintFlagsCache;
    }
    await ensureHints(p, "utterance");
    return hintFlagsCache ?? [];
  }

  // The hint build rides at boot (round 5): the first utterance's heaviest
  // build now runs before any window exists, warm for the first dictation -
  // the 2026-12-17 death stretch was exactly this build mid-utterance.
  // Guard-gated: the build is chunked with the yield ladder like everything
  // else, but without a macrotask primitive there is no yield that resets a
  // continuous guard - and a boot death would kill the half before any
  // window exists to toast. Without a primitive the build stays lazy (the
  // first utterance pays it, as before).
  if (chunked.hasMacrotaskYield()) {
    void engineContext()
      .then(({ profile }) => {
        void ensureHints(profile, "boot");
      })
      .catch((err) => {
        traceIt(`app hints boot skipped message=${duckMessage(err)}`);
      });
  } else {
    traceIt("app hints boot skipped reason=no-macrotask-yield");
  }

  /**
   * The profile with real dirs, plus the cached core counts. The command
   * shapes need no dirs, so the pure profile is built twice (once without,
   * for the query; once with the answer) and queried exactly once.
   */
  async function engineContext() {
    if (resolved !== null) return resolved;
    const platform = App.Platform;
    const commands = platformProfile({ platform });
    // The asset query (the host facts spawn): the first utterance's first
    // Process call - traced so a death here localizes (2026-12-17 round).
    traceIt("app asset query begin");
    const out = await Process.RunAsync(commands.hostFacts);
    if (!out.ok) {
      traceIt(`app asset query end ok=false error=${out.error ?? "failed"}`);
      throw new Error(out.error ?? "Could not resolve the app data directory and core count");
    }
    const lines = out.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const assetRoot = lines[0] ?? "";
    traceIt(`app asset query end ok=${assetRoot !== "" ? "true" : "false"} lines=${lines.length}`);
    if (assetRoot === "") throw new Error("Could not resolve the app data directory");
    const count = (text) => {
      const value = Number.parseInt(text ?? "", 10);
      return Number.isFinite(value) && value > 0 ? value : undefined;
    };
    resolved = {
      profile: platformProfile({
        platform,
        ...(platform === "macos" ? { homeDir: assetRoot } : { localAppData: assetRoot }),
      }),
      physical: count(lines[1]),
      logical: count(lines[2]),
    };
    return resolved;
  }

  /**
   * Writes bytes through the profile's writer: base64 on stdin (the writer
   * decodes and creates the directory). The encode is chunked with yields -
   * a 5-minute recording's stdin is ~12.8 MB of base64. Throws readably when
   * it fails. `budget` (optional) is the hint build's wall-clock budget: it
   * rides into the encode's chunk checks (the recording path passes none -
   * transcription cannot be skipped).
   */
  async function writeFile(p, file, bytes, budget) {
    const spec = p.fileWriter(file);
    const out = await Process.RunAsync({
      program: spec.program,
      args: spec.args,
      stdin: await chunked.encodeBase64(bytes, undefined, undefined, budget),
    });
    if (!out.ok) throw new Error(`Could not write ${file}: ${out.error ?? "the writer failed"}`);
  }

  /**
   * One transcription: prepared buffer -> temp WAV -> one-shot CLI. Resolves
   * with { ok: true, text } or { ok: false, message } - plain data that
   * crosses the handoff's Store boundary as-is (a thrown Error may not).
   * @param {string} wavB64 base64 of the host capture's WAV bytes
   */
  async function transcribe(wavB64) {
    traceIt(`app transcribe begin input=${wavB64.length}`);
    try {
      // Both stretches are chunked with yields (gui/chunked.js): the decode
      // is ~12.8 MB of base64 at the 5-minute cap, the preparation four
      // passes over 4.8 M samples. No synchronous block approaches the
      // host's 250 ms guard at any recording length.
      const hostBytes = await chunked.decodeBase64(wavB64);
      const stats = {};
      let prepared;
      try {
        prepared = await chunked.prepareAsync(hostBytes, undefined, stats);
      } catch (err) {
        traceIt(`app prepare kind=throw message=${duckMessage(err)}`);
        throw err;
      }
      traceIt(
        `app decode done samples=${stats.samples ?? "?"} peak=${fmt(stats.peak)} rms=${fmt(stats.rms)}`,
      );
      // No speech: nothing to decode, no engine spawn (the window toasts).
      if (prepared === undefined) {
        traceIt(`app trim kept=${stats.kept ?? 0} reason=${stats.reason ?? "unknown"}`);
        traceIt(`app prepare kind=no-speech reason=${stats.reason ?? "unknown"}`);
        traceIt("app transcribe end ok=true text=0");
        return { ok: true, text: "" };
      }
      traceIt(
        `app level post-peak=${fmt(stats.postPeak)} gain=${fmt(stats.gainMin)}-${fmt(stats.gainMax)}`,
      );
      traceIt(`app trim kept=${stats.kept}`);
      traceIt(`app prepare kind=utterance bytes=${prepared.wav.length}`);
      const { profile: p, physical, logical } = await engineContext();
      const dir = App.TempDir();
      if (typeof dir !== "string" || dir === "") {
        throw new Error("The plugin has no temp directory to write the recording to");
      }
      const wavPath = p.join(dir, `rec-${System.RandomId()}.wav`);
      // The recording write: a 150 KB recording is ~200 KB of base64 stdin -
      // chunked (32 KB slices) and traced, the stretch the window half's own
      // encode proved can be the heaviest single pass of a round.
      traceIt(`app wav write begin bytes=${prepared.wav.length}`);
      await writeFile(p, wavPath, prepared.wav);
      traceIt(`app wav write end bytes=${prepared.wav.length}`);
      const threads = engine.clampThreads(physical, logical ?? engine.DEFAULT_THREADS);
      traceIt(
        `app threads end physical=${physical === undefined ? "?" : physical}` +
          ` logical=${logical === undefined ? "?" : logical} used=${threads}`,
      );
      const args = engine.buildEngineArgs({
        ...p.modelFiles,
        threads,
        wav: wavPath,
        hints: await hintFlagArgs(p),
      });
      traceIt("app engine begin");
      const out = await Process.RunAsync({
        program: p.enginePath,
        args,
        timeout: engine.CLI_TIMEOUT_S,
      });
      traceIt(
        `app engine end code=${out.code ?? "null"} stdout=${out.stdout?.length ?? 0} stderr=${out.stderr?.length ?? 0}` +
          (out.timedOut ? " timedOut=true" : "") +
          (out.error !== undefined ? ` error=${out.error === "" ? "unspecified" : out.error}` : ""),
      );
      if (out.error !== undefined) {
        const detail = out.error === "" ? "" : ` (${out.error})`;
        throw new Error(`Engine binary not found: ${p.enginePath}${detail}`);
      }
      if (out.timedOut) throw new Error("Transcription timed out");
      if (!out.ok) throw new Error(engine.engineFailureQuote(out.stderr, out.code ?? null));
      const text = engine.parseSherpaOutput(out.stdout);
      traceIt(`app transcribe end ok=true text=${text.length}`);
      return { ok: true, text };
    } catch (err) {
      const message = duckMessage(err);
      traceIt(`app transcribe end ok=false message=${message}`);
      return { ok: false, message };
    }
  }

  // ---- the cross-half handoff (round 5) ----
  // The sanctioned pattern (api.md §Store): both halves share one copy of
  // each value, Set "changes the value at once", and StoreValue.Changed
  // "fires with the new value, also when another window sets it". The
  // window half Sets a plain-data request here; this half watches Changed,
  // processes serially (one transcription at a time), and Sets the answer
  // carrying the request's id. Memory stores, not Value: the request
  // carries megabytes of base64 that must never touch SQLite
  // (gui/handoff.js owns the names and the shapes).
  const reqStore = Store.Memory(handoff.reqName(ctx.id), null);
  const resStore = Store.Memory(handoff.resName(ctx.id), null);
  // Serial queue: a request arriving mid-drain joins it; the drain loop's
  // condition sees it on the next iteration (single-threaded VM: nothing
  // interleaves between the loop's exit and the re-check in finally).
  const queue = [];
  let draining = false;

  function shortId(id) {
    return typeof id === "string" ? id.slice(0, 8) : "?";
  }

  function answerHandoff(id, answer) {
    try {
      resStore.Set(answer);
    } catch (err) {
      traceIt(`app handoff answer failed id=${shortId(id)} message=${duckMessage(err)}`);
    }
  }

  reqStore.Changed.Connect((request) => {
    try {
      if (request === null || request === undefined) return;
      if (typeof request !== "object") {
        traceIt(`app handoff request foreign type=${typeof request}`);
        return;
      }
      const id = typeof request.id === "string" ? request.id : "";
      if (id === "") {
        traceIt("app handoff request invalid (no id)");
        return;
      }
      if (request.kind === "alive") {
        // The liveness probe answers inline: it must never queue behind a
        // decode (a window checking liveness mid-transcription gets an
        // answer in milliseconds, not after the utterance).
        answerHandoff(id, { id, alive: true });
        traceIt(`app handoff alive id=${shortId(id)}`);
        return;
      }
      const wavB64 = typeof request.wavB64 === "string" ? request.wavB64 : "";
      if (wavB64 === "") {
        traceIt(`app handoff request invalid wav id=${shortId(id)}`);
        return;
      }
      traceIt(`app handoff request queued id=${shortId(id)} input=${wavB64.length}`);
      queue.push({ id, wavB64 });
      if (!draining) void drainQueue();
    } catch (err) {
      // The listener never breaks the half.
      traceIt(`app handoff listener error message=${duckMessage(err)}`);
    }
  });

  async function drainQueue() {
    draining = true;
    try {
      while (queue.length > 0) {
        const request = queue.shift();
        // transcribe never throws: every failure is a readable result.
        const result = await transcribe(request.wavB64);
        traceIt(`app handoff answering id=${shortId(request.id)} ok=${result.ok === true}`);
        answerHandoff(request.id, { id: request.id, result });
      }
    } catch (err) {
      // Belt and braces: transcribe catches everything, so a throw here
      // means the queue itself misbehaved - trace it and survive it.
      traceIt(`app handoff drain error message=${duckMessage(err)}`);
    } finally {
      draining = false;
      // A request pushed during the last await was seen by the loop's
      // condition; one pushed between the loop's exit and here cannot
      // interleave (single thread). Re-check anyway - it costs nothing.
      if (queue.length > 0) void drainQueue();
    }
  }

  // The window half forwards its trace points here (it has no Process
  // service); the tracer coalesces and appends them to the one log file.
  // The transcription path itself rides the Store handoff above: an async
  // function's return does NOT cross the Contracts hop (the 2026-12-17
  // round's promise settled to an empty object in 4 ms while this half
  // kept working - the trace proves it).
  Contracts.Provide(`${ctx.id}.trace`, { write: (text) => tracer.write(text) });
}

module.exports = plugin.defineApp(setup);

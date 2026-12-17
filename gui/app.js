// The app half: once per process, before any window half. It owns the
// transcription path the window half calls through Contracts, and nothing
// else yet - the warm websocket server and the idle release land in #49, the
// download flow in #52.
//
// The tracer bullet's path (spec #45, ticket #48): the window half captures
// through the host Audio service and hands the buffer over as base64 (plain
// data crosses the VM boundary for sure; the sandbox has no fs, and the
// Process service's stdin is text-only). Here the buffer is prepared (decode,
// level, trim - the pure gui modules), written to the plugin temp dir through
// the profile's file writer, and decoded by the one-shot sherpa-onnx CLI
// against the already-downloaded assets in the legacy dirs (#52 migrates).
//
// Every host fact the sandbox cannot read (the app data root, the core
// counts) comes from ONE cached Process query; the engine path and the model
// files are the profile's pins. A program that cannot start still answers
// through ProcessOutput.error - the readable missing-engine message.
//
// The host kills spawned processes and reaps captures automatically when this
// half goes away; the temp recording is cleaned with the temp dir at app exit.
const plugin = require("@opencode/plugin");
const utf8 = require("./utf8.js");
const chunked = require("./chunked.js");
const engine = require("./engine.js");
const hints = require("./hints.js");
const { platformProfile } = require("./profile.js");

/**
 * @param {AppContext} ctx
 */
function setup(ctx) {
  const Contracts = ctx.GetService("Contracts");
  const Process = ctx.GetService("Process");
  const App = ctx.GetService("App");
  const System = ctx.GetService("System");

  // { profile, physical, logical } once resolved; null until the first
  // utterance pays for the host-facts query.
  let resolved = null;
  // undefined = not attempted yet; the array is the cached hint flags (empty
  // when hints are unavailable - they are an extra, never a failure).
  let hintFlagsCache;

  /**
   * The profile with real dirs, plus the cached core counts. The command
   * shapes need no dirs, so the pure profile is built twice (once without,
   * for the query; once with the answer) and queried exactly once.
   */
  async function engineContext() {
    if (resolved !== null) return resolved;
    const platform = App.Platform;
    const commands = platformProfile({ platform });
    const out = await Process.RunAsync(commands.hostFacts);
    if (!out.ok) {
      throw new Error(out.error ?? "Could not resolve the app data directory and core count");
    }
    const lines = out.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const assetRoot = lines[0] ?? "";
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
   * it fails.
   */
  async function writeFile(p, file, bytes) {
    const spec = p.fileWriter(file);
    const out = await Process.RunAsync({
      program: spec.program,
      args: spec.args,
      stdin: await chunked.encodeBase64(bytes),
    });
    if (!out.ok) throw new Error(`Could not write ${file}: ${out.error ?? "the writer failed"}`);
  }

  /**
   * The hint flags for the engine, from the two files written once per
   * process: tokens.txt read as base64 (ASCII-safe stdout), ranked by
   * bpeVocab, both files written through the writer. Any failure falls back
   * to no hints (the old hintArgs ran without them when they could not be
   * prepared).
   */
  async function hintFlagArgs(p) {
    if (hintFlagsCache !== undefined) return hintFlagsCache;
    hintFlagsCache = [];
    try {
      const read = await Process.RunAsync(p.fileReader(p.modelFiles.tokens));
      if (read.ok) {
        // Chunked with yields: the tokens file reads as ~125 KB of base64 and
        // the vocab build is the next synchronous stretch.
        const tokens = utf8.decode(await chunked.decodeBase64(read.stdout));
        await chunked.hostYield();
        const dir = App.TempDir();
        const vocab = p.join(dir, "bpe.vocab");
        const words = p.join(dir, "hints.txt");
        await writeFile(p, vocab, utf8.encode(hints.bpeVocab(tokens)));
        await writeFile(p, words, utf8.encode(`${hints.HINT_WORDS.join("\n")}\n`));
        hintFlagsCache = hints.hintFlagArgs(vocab, words);
      }
    } catch {
      // Hints are an extra: stay on the empty fallback.
    }
    return hintFlagsCache;
  }

  /**
   * One transcription: prepared buffer -> temp WAV -> one-shot CLI. Resolves
   * with { ok: true, text } or { ok: false, message } - a plain result object
   * crosses the Contracts boundary as plain data (a thrown Error may not).
   * @param {string} wavB64 base64 of the host capture's WAV bytes
   */
  async function transcribe(wavB64) {
    try {
      // Both stretches are chunked with yields (gui/chunked.js): the decode
      // is ~12.8 MB of base64 at the 5-minute cap, the preparation four
      // passes over 4.8 M samples. No synchronous block approaches the
      // host's 250 ms guard at any recording length.
      const hostBytes = await chunked.decodeBase64(wavB64);
      const prepared = await chunked.prepareAsync(hostBytes);
      // No speech: nothing to decode, no engine spawn (the window toasts).
      if (prepared === undefined) return { ok: true, text: "" };
      const { profile: p, physical, logical } = await engineContext();
      const dir = App.TempDir();
      if (typeof dir !== "string" || dir === "") {
        throw new Error("The plugin has no temp directory to write the recording to");
      }
      const wavPath = p.join(dir, `rec-${System.RandomId()}.wav`);
      await writeFile(p, wavPath, prepared.wav);
      const args = engine.buildEngineArgs({
        ...p.modelFiles,
        threads: engine.clampThreads(physical, logical ?? engine.DEFAULT_THREADS),
        wav: wavPath,
        hints: await hintFlagArgs(p),
      });
      const out = await Process.RunAsync({
        program: p.enginePath,
        args,
        timeout: engine.CLI_TIMEOUT_S,
      });
      if (out.error !== undefined) {
        const detail = out.error === "" ? "" : ` (${out.error})`;
        throw new Error(`Engine binary not found: ${p.enginePath}${detail}`);
      }
      if (out.timedOut) throw new Error("Transcription timed out");
      if (!out.ok) throw new Error(engine.engineFailureQuote(out.stderr, out.code ?? null));
      return { ok: true, text: engine.parseSherpaOutput(out.stdout) };
    } catch (err) {
      // Duck-typed message: a rejection from the host is a foreign-realm
      // Error, and `instanceof Error` would miss it.
      const message =
        err !== null && typeof err === "object" && typeof err.message === "string"
          ? err.message
          : String(err);
      return { ok: false, message };
    }
  }

  Contracts.Provide(`${ctx.id}.transcribe`, { transcribe });
}

module.exports = plugin.defineApp(setup);

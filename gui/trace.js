// The disk breadcrumbs for the #48 diagnostic round: append-only, timestamped
// lines through the app half's Process writer to one fixed, user-inspectable
// file (the platform profile pins the path and the append shape; Windows
// <localAppData>\Temp\opencode-dictation-trace.log, macOS the home-relative
// Library/Caches equivalent). The window half has no Process service, so it
// forwards its points through the trace contract the app half provides.
//
// The tracer must never become a fifth thing that can break dictation:
// - never throws: every write is wrapped; a failing writer disables tracing
//   after a few attempts and drops the buffer;
// - no new synchronous stretches: a batch is encoded through the chunked
//   base64 wrapper (awaited) and written with one awaited Process spawn;
// - bounded memory: the pending buffer drops its oldest lines past a cap.
//
// Tracer death versus half death (the 2026-12-17 round could not tell them
// apart - both end in silence): every health event (path resolution failed,
// a writer attempt failed, tracing gave up) also goes to the sandbox
// `console` global ("host console logging for plugin scripts", contract
// 1.21 - it lands in the host's logs, a channel independent of this file).
// A failed writer attempt additionally queues a `trace writer fail` line in
// the buffer itself: if the writer recovers, the line reaches the file.
//
// Lines queue until the one path-resolution query answers (host facts line 1
// is the asset root), so the build stamp is the first line of the file.
//
// Glue, not a seam-1 pure module: it needs the Process service and the
// platform profile. Seam-2 tested in test/plugin-session.test.ts.

const utf8 = require("./utf8.js");
const chunked = require("./chunked.js");
const { platformProfile } = require("./profile.js");

// Duck-typed message: a failure from the host is a foreign-realm Error, and
// `instanceof Error` would miss it.
function errText(err) {
  return err !== null && typeof err === "object" && typeof err.message === "string"
    ? err.message
    : String(err);
}

// The health channel: the sandbox `console` global (contract 1.21 declares it
// for plugin scripts; it lands in the host's logs - a channel independent of
// the trace file). A dead tracer still speaks through it, which is how tracer
// death stays distinguishable from half death (both are silence in the file).
// Never throws, never assumes console exists (P4c(a) verifies the app half).
function consoleNote(text) {
  try {
    if (typeof console !== "undefined" && console !== null && typeof console.warn === "function") {
      console.warn(`dictation trace: ${text}`);
    }
  } catch {
    // Health notes never break the tracer.
  }
}

// The build stamp: bump this constant with every instrumented build so the
// trace file tells builds apart.
const BUILD = "trace-v3";
const FILENAME = "opencode-dictation-trace.log";
// Lines queued but not yet flushed; past this the oldest are dropped.
const MAX_BUFFER = 2000;
// Lines per append spawn.
const BATCH_LINES = 64;
// Consecutive writer failures before tracing gives up (never retries forever
// against a broken writer).
const MAX_FAILURES = 3;

/**
 * Creates the app-half tracer. Call `boot()` once at setup: it queues the
 * build stamp and starts the path-resolution query.
 * @param {{ platform: string,
 *   run: (spec: { program: string, args: string[], stdin?: string }) =>
 *     Promise<{ ok: boolean; stdout?: string; error?: string }>,
 *   now?: () => number }} deps
 */
function createTracer(deps) {
  const commands = platformProfile({ platform: deps.platform });
  let path = null; // the resolved log path; null until the query answers
  let disabled = false; // resolution failed or the writer keeps failing
  let buffer = []; // pending lines, oldest first
  let inFlight = false; // a drain is running; concurrent writes coalesce
  let failures = 0;

  function timestamp() {
    try {
      return new Date().toISOString();
    } catch {
      // No Date in the sandbox (never observed): the monotonic clock, raw.
      return String(deps.now !== undefined ? deps.now() : 0);
    }
  }

  async function resolvePath() {
    try {
      const out = await deps.run(commands.hostFacts);
      if (!out.ok) throw new Error(out.error ?? "host facts failed");
      const assetRoot = (out.stdout ?? "").split("\n")[0]?.trim() ?? "";
      if (assetRoot === "") throw new Error("no asset root");
      path = commands.tracePath(assetRoot, FILENAME);
      await flush();
    } catch (err) {
      // No path means no file to note anything in: the console is the record.
      disabled = true;
      buffer = [];
      consoleNote(`path fail error=${errText(err)}`);
    }
  }

  /**
   * Queues one timestamped line and drains the buffer (coalesced: writes
   * arriving during a drain join the running one). Never throws.
   * @param {string} text the point, without the timestamp
   */
  async function write(text) {
    try {
      if (disabled) return;
      buffer.push(`${timestamp()} ${text}\n`);
      if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
      await flush();
    } catch {
      // Tracing never breaks dictation.
    }
  }

  async function flush() {
    if (inFlight || disabled || path === null) return;
    inFlight = true;
    try {
      while (buffer.length > 0 && !disabled) {
        const batch = buffer.splice(0, BATCH_LINES).join("");
        const stdin = await chunked.encodeBase64(utf8.encode(batch));
        const spec = commands.traceWriter(path);
        const out = await deps.run({ program: spec.program, args: spec.args, stdin });
        if (!out.ok) {
          failures++;
          const detail = out.error === undefined ? "unspecified" : out.error;
          // The health point, twice over: a `trace writer fail` line in the
          // buffer (it reaches the file if the writer recovers - the next
          // flush carries it) and a console note (it survives a writer that
          // never recovers). Together they separate tracer death from half
          // death: console-only fails mean the half is alive.
          buffer.push(`${timestamp()} trace writer fail attempt=${failures} error=${detail}\n`);
          consoleNote(`writer fail attempt=${failures} error=${detail}`);
          if (failures >= MAX_FAILURES) {
            disabled = true;
            buffer = [];
            consoleNote(`disabled after ${MAX_FAILURES} writer failures`);
          }
          break; // the next write retries while the failure budget lasts
        }
        failures = 0;
      }
    } catch (err) {
      disabled = true;
      buffer = [];
      consoleNote(`writer throw error=${errText(err)}`);
    } finally {
      inFlight = false;
    }
  }

  return {
    /** The build stamp + the start of path resolution. Never throws. */
    boot() {
      try {
        void write(`build ${BUILD} platform=${deps.platform}`);
        void resolvePath();
      } catch {
        disabled = true;
      }
    },
    write,
    /** The resolved log path (null until resolution; for tests and probes). */
    getPath: () => path,
  };
}

module.exports = { createTracer, BUILD, FILENAME };

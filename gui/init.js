// The window half: the dictation session lifecycle. mod+d toggles the
// session, the status pill shows Listening with elapsed time and the level
// meter while recording (and Transcribing while decoding), plain Enter stops,
// Escape cancels - and the transcript is inserted once at the caret when the
// decode lands.
//
// The session model (spec #45): record-then-transcribe. Nothing is written to
// the composer during a session, so the baseline is never rewritten by
// construction and cancelling leaves the composer untouched by construction.
// The captured buffer crosses to the app half through the shared Store
// handoff as base64 (plain data), encoded in chunks with yields - a
// 5-minute recording is ~12.8 MB of base64 and the host aborts synchronous
// stretches over 250 ms (gui/chunked.js, gui/handoff.js). The engine path,
// the asset discovery and the decode live there. The full delivery tree
// (stop-on-empty, switch guard, clipboard recovery) lands in #50 - the
// no-composer guard below is the minimal never-lose-the-words backstop.
//
// Key handling: the host has no raw key events, so Enter-stop and
// Escape-cancel are editable command binds that DECLINE the key (return
// false) when no session is active - the composer keeps its keys. While the
// final pass runs, Enter is held (the send must not beat the transcript).
// The bind spellings are the contract's capitalized key names ("Enter",
// "Escape" - its key tables spell them so); the 2026-12-17 real-host round
// stopped and cancelled only via the pill, consistent with the lowercase
// forms never parsing. P1b (probe47) verifies the question.
//
// Boundary robustness (the 2026-12-17 rounds): an async function's return
// does NOT cross the Contracts hop (the promise settled to an empty object
// in 4 ms while the app half kept working), so the transcript rides the
// shared Store handoff instead (api.md §Store: one copy for both halves,
// Set lands at once, Changed fires cross-half). Everything that made the
// old hop survivable stays: every answer is validated against the result
// shape (a foreign answer is a readable error plus a trace of what arrived -
// never a dereference crash), the wait races a settle deadline (the CLI
// timeout plus a margin), and start() pings the app half through the same
// handoff before the microphone opens, so a dead app half fails fast
// instead of recording into a dead end.
const plugin = require("@opencode/plugin");
const chunked = require("./chunked.js");
const handoffWire = require("./handoff.js");
const pill = require("./pill.js");
const wav = require("./wav.js");
const engine = require("./engine.js");
const { SOUND_LEVEL } = require("./level.js");

// The meter/pill tick: elapsed redraws on the second boundary, the heard
// state decays within HEARD_MS, and the host's auto-stop (the 5-minute cap)
// is noticed through Recording() - the handle carries no stop signal.
const TICK_MS = 250;
// The level meter's window: the recent Level samples shown as blocks.
const METER_CELLS = 8;

const ENGINE_UNAVAILABLE =
  "The Dictation engine is not available. Reload the plugin or restart Desktop, then try again.";

// The alive probe: start() pings the app half through the handoff before the
// microphone opens. A healthy handoff answers in milliseconds; a dead app
// half must fail the START readably, not record into a dead end (the old
// contract-handle check only proved the handle existed, not the half).
const ALIVE_TIMEOUT_MS = 3_000;

// The settle deadline: the engine CLI's own timeout plus a margin. A handoff
// that stays silent past it is dead - the pill must never hang on a dead
// app half (the 2026-12-17 round hung exactly there).
const SETTLE_TIMEOUT_MS = engine.CLI_TIMEOUT_S * 1000 + 30_000;
const STALL_MESSAGE =
  `The Dictation app half did not answer within ${Math.round(SETTLE_TIMEOUT_MS / 1000)} s - ` +
  "it may have died. Reload the plugin or restart Desktop, then try again.";
const FOREIGN_RESULT_MESSAGE =
  "The Dictation app half answered with an unexpected result. Try again; restart Desktop if it persists.";
// The deadline's rejection value: identified by identity in the catch (the
// rejection is our own timer's - it never crosses a realm boundary).
const stallSentinel = { stalled: true };

// Duck-typed message: a rejection from the host is a foreign-realm Error, and
// `instanceof Error` would miss it.
function errorMessage(err) {
  return err !== null && typeof err === "object" && typeof err.message === "string"
    ? err.message
    : String(err);
}

// A safe description of a value that is NOT the contract's result shape:
// what the boundary hop answers when it did not wait for the app half (the
// 2026-12-17 trace shows the hop settling mid-decode, and finish() dying on
// result.text.length). Never touches the value unsafely.
//
// @param {unknown} value
// @returns {string}
function describeForeign(value) {
  try {
    if (value === null) return "null";
    if (typeof value === "object" && value !== null) {
      let keys = "?";
      try {
        keys = Object.keys(value).slice(0, 6).join(",") || "(none)";
      } catch {
        keys = "?";
      }
      return `object{${keys}}`;
    }
    if (typeof value === "function") return "function";
    return `${typeof value}:${String(value).slice(0, 40)}`;
  } catch {
    return "undescribed";
  }
}

// The contract's result check: { ok: true, text } or { ok: false, message }.
// finish() consumes a verdict, never the raw value - a foreign answer is a
// readable error plus a trace of what arrived, never a crash.
//
// @param {any} result the hop's answer, of any shape
// @returns {{ kind: "none" } | { kind: "foreign", described: string } | { kind: "error", message: string } | { kind: "ok", text: string }}
function contractResult(result) {
  if (result === null || result === undefined) return { kind: "none" };
  if (typeof result !== "object") return { kind: "foreign", described: describeForeign(result) };
  if (result.ok === true) {
    return typeof result.text === "string"
      ? { kind: "ok", text: result.text }
      : { kind: "foreign", described: `ok-without-text ${describeForeign(result)}` };
  }
  if (result.ok === false) {
    return typeof result.message === "string"
      ? { kind: "error", message: result.message }
      : { kind: "foreign", described: `not-ok-without-message ${describeForeign(result)}` };
  }
  return { kind: "foreign", described: describeForeign(result) };
}

/**
 * @param {WindowContext} ctx
 */
function setup(ctx) {
  const Audio = ctx.GetService("Audio");
  const Composer = ctx.GetService("Composer");
  const Toast = ctx.GetService("Toast");
  const Contracts = ctx.GetService("Contracts");
  const Store = ctx.GetService("Store");
  const System = ctx.GetService("System");

  // The diagnostic breadcrumbs (#48): the window half has no Process
  // service, so its points ride the app half's trace contract to the one log
  // file. Fire-and-forget and fully wrapped - a dead trace contract drops
  // lines, never dictation. (The transcription path itself rides the Store
  // handoff below - an async function's return does not cross the Contracts
  // hop, the 2026-12-17 round's promise settled to an empty object in 4 ms.)
  const traceHandle = Contracts.Use(`${ctx.id}.trace`);
  function tracePoint(text) {
    try {
      const api = traceHandle.Get();
      if (api !== null && api !== undefined && typeof api.write === "function") {
        void Promise.resolve(api.write(text)).catch(() => {});
      }
    } catch {
      // Tracing never breaks dictation.
    }
  }

  // The cross-half handoff (round 5): the shared Store Memory pair (gui/
  // handoff.js owns the names). This half Sets a plain-data request on the
  // req store; the app half watches Changed there, answers on the res store
  // carrying the request's id, and this half's Changed connection resolves
  // the local promise on the MATCHING id - another window's answer is
  // ignored, so two windows can dictate at once. The wait races a deadline
  // when the sandbox has a timer (a dead app half must not hang the pill).
  const reqStore = Store.Memory(handoffWire.reqName(ctx.id), null);
  const resStore = Store.Memory(handoffWire.resName(ctx.id), null);

  /**
   * One handoff: Sets the request, waits for the answer with this request's
   * id. Resolves with the answer object; rejects with stallSentinel on the
   * deadline. Foreign shapes and mismatched ids never settle it - they are
   * ignored (the deadline is the backstop), and the caller validates the
   * answer it gets.
   * @param {"transcribe" | "alive"} kind
   * @param {Record<string, unknown>} payload plain data (wavB64 for transcribe)
   * @param {number} timeoutMs the settle deadline
   */
  function handoff(kind, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = System.RandomId();
      let settled = false;
      /** @type {number | null} */
      let deadlineTimer = null;
      const conn = resStore.Changed.Connect((answer) => {
        if (settled) return;
        if (answer === null || answer === undefined || typeof answer !== "object") return;
        if (answer.id !== id) return;
        settled = true;
        conn.Disconnect();
        if (deadlineTimer !== null) clearTimeout(deadlineTimer);
        resolve(answer);
      });
      if (typeof setTimeout === "function") {
        deadlineTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          conn.Disconnect();
          reject(stallSentinel);
        }, timeoutMs);
      }
      tracePoint(`window handoff request id=${id.slice(0, 8)} kind=${kind}`);
      reqStore.Set({ id, kind, ...payload });
    });
  }

  // Session state. The old gui.tsx kept the same shape in its setup closure.
  /** @type {"idle" | "recording" | "transcribing"} */
  let phase = "idle";
  let capture = null; // the AudioCaptureHandle while recording
  let startedAt = 0;
  let lastSoundAt = null; // when the mic last heard above SOUND_LEVEL
  let levels = []; // recent level samples, oldest first
  let timer = null;
  let busy = false; // the old toggle's guard: ignore presses mid-flight
  let lastSecond = -1; // the displayed values, for redraw-only-on-change
  let lastHeard = null;
  let tickCount = 0; // meter ticks this session (trace: how long it really ran)
  let firstLevelDone = false; // the trace reports the first Level fire only

  const changed = ctx.CreateSignal();
  const statusPill = ctx.AddComposerPill({
    id: "status",
    show: () => pill.statusView(phase, System.Now() - startedAt, levels, heardNow()),
    run: () => {
      // The pointer path next to the keyboard paths: click to stop.
      if (phase === "recording") void finish();
    },
  });

  function heardNow() {
    return lastSoundAt !== null && System.Now() - lastSoundAt < pill.HEARD_MS;
  }

  function redraw() {
    changed.Fire();
    statusPill.Refresh();
  }

  function stopTick() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function startTick() {
    stopTick();
    timer = setInterval(() => {
      if (phase !== "recording" || capture === null) return;
      tickCount++;
      // The host stopped the capture itself (the maxSeconds cap) or reaped
      // it: finish with what we have.
      if (!capture.Recording()) {
        void finish();
        return;
      }
      // Redraw only when a displayed value changed: the elapsed second or
      // the heard state. The meter redraws on every Level fire.
      const second = Math.floor((System.Now() - startedAt) / 1000);
      const heard = heardNow();
      if (second !== lastSecond || heard !== lastHeard) {
        lastSecond = second;
        lastHeard = heard;
        redraw();
      }
    }, TICK_MS);
  }

  async function start() {
    if (phase !== "idle") return;
    tracePoint("window start begin");
    // Fail fast on a dead app half: the handoff's alive probe (bounded),
    // before the microphone even opens. Without a timer in the sandbox there
    // is no bounded probe: proceed optimistically (the stop path's deadline
    // is the backstop then, or nothing).
    if (typeof setTimeout === "function") {
      let alive = false;
      try {
        const answer = await handoff("alive", {}, ALIVE_TIMEOUT_MS);
        alive = answer.alive === true;
      } catch {
        alive = false;
      }
      tracePoint(`window alive probe ok=${alive}`);
      if (!alive) {
        tracePoint("window start end handle=false reason=app-unavailable");
        Toast.Error("Dictation error", ENGINE_UNAVAILABLE);
        return;
      }
    }
    let handle;
    try {
      handle = await Audio.StartCaptureAsync({
        sampleRate: wav.SAMPLE_RATE,
        channels: 1,
        format: "wav",
        maxSeconds: wav.MAX_SECONDS,
      });
    } catch (err) {
      tracePoint(`window start end handle=false reason=throw message=${errorMessage(err)}`);
      Toast.Error("Dictation error", errorMessage(err));
      return;
    }
    if (handle === null || handle === undefined) {
      tracePoint("window start end handle=false reason=mic-unavailable");
      Toast.Error(
        "Dictation error",
        "The microphone is unavailable. Check the input device and the microphone permission, then try again.",
      );
      return;
    }
    capture = handle;
    phase = "recording";
    startedAt = System.Now();
    lastSoundAt = null;
    levels = [];
    lastSecond = -1;
    lastHeard = null;
    tickCount = 0;
    firstLevelDone = false;
    // The live meter: the handle's Level signal, throttled by the host for
    // VU meters. The heard gate is the same threshold the trim uses.
    handle.Level.Connect((level) => {
      if (phase !== "recording") return;
      if (!firstLevelDone) {
        firstLevelDone = true;
        // The trace's window into the host buffer's amplitude scale: the raw
        // level the host reports before our levelling ever sees it.
        tracePoint(`window level first=${typeof level === "number" ? level.toFixed(4) : "?"}`);
      }
      levels = [...levels.slice(-(METER_CELLS - 1)), level];
      if (level > SOUND_LEVEL) lastSoundAt = System.Now();
      redraw();
    });
    startTick();
    redraw();
    tracePoint("window start end handle=true");
  }

  async function finish() {
    if (phase !== "recording" || capture === null) return;
    tracePoint(`window stop begin ticks=${tickCount}`);
    const handle = capture;
    capture = null;
    stopTick();
    // The phase flips synchronously: a concurrent stop (pill click, auto-stop
    // tick, Enter) finds the session already finishing.
    phase = "transcribing";
    redraw();
    let bytes;
    try {
      bytes = await handle.StopAsync();
      tracePoint(`window stop done bytes=${bytes.length}`);
    } catch (err) {
      phase = "idle";
      redraw();
      const message = errorMessage(err);
      tracePoint(`window stop error message=${message}`);
      tracePoint("window deliver begin");
      tracePoint(`window deliver end branch=error message=${message}`);
      Toast.Error("Dictation error", message);
      return;
    }
    try {
      await finishAfterStop(bytes);
    } catch (err) {
      // The safety net: an unexpected throw must never kill the half or hang
      // the pill - the phase resets, the user gets a readable toast. Every
      // expected failure path toasts inside finishAfterStop and returns.
      phase = "idle";
      redraw();
      const message = errorMessage(err);
      tracePoint(`window finish error message=${message}`);
      try {
        Toast.Error("Dictation error", message);
      } catch {
        // The toast itself failed: nothing is left to do but keep the state
        // consistent (done above) - the trace line above is the record.
      }
    }
  }

  // The tail of finish(): encode, cross the boundary, validate, deliver.
  // Split out so finish()'s safety net wraps it as one unit.
  async function finishAfterStop(bytes) {
    let result;
    let stalled = false;
    try {
      // The buffer crosses to the app half as base64 on the shared Store:
      // plain data, encoded in chunks with yields between (the host's
      // 250 ms guard).
      const encodeStats = {};
      const wavB64 = await chunked.encodeBase64(bytes, undefined, encodeStats);
      tracePoint(
        `window encode chunks=${encodeStats.chunks ?? 0} yields=${encodeStats.yields ?? 0} bytes=${bytes.length}`,
      );
      tracePoint("window handoff begin");
      // The handoff correlates by request id and races its own settle
      // deadline: a dead app half rejects with the stall sentinel, never
      // hangs the pill.
      const answer = await handoff("transcribe", { wavB64 }, SETTLE_TIMEOUT_MS);
      result = answer.result;
    } catch (err) {
      if (err === stallSentinel) {
        stalled = true;
        result = { ok: false, message: STALL_MESSAGE };
      } else {
        // A throw from the store machinery still carries a readable message.
        result = { ok: false, message: errorMessage(err) };
      }
    }
    if (stalled) tracePoint("window handoff settle timeout");
    phase = "idle";
    redraw();
    tracePoint("window deliver begin");
    const verdict = contractResult(result);
    if (verdict.kind === "none") {
      tracePoint("window handoff end ok=false message=handoff-returned-no-result");
      tracePoint("window deliver end branch=error message=handoff-returned-no-result");
      Toast.Error("Dictation error", "The engine returned no result");
      return;
    }
    if (verdict.kind === "foreign") {
      // The handoff answered with something that is not the result shape -
      // traced as what it was (the next round reads the shape), never
      // dereferenced. The 2026-12-17 round died here: the hop settled early
      // with a foreign object and result.text.length threw uncaught.
      tracePoint(`window handoff foreign ${verdict.described}`);
      tracePoint("window handoff end ok=false message=foreign-result");
      tracePoint("window deliver end branch=error message=foreign-result");
      Toast.Error("Dictation error", FOREIGN_RESULT_MESSAGE);
      return;
    }
    if (verdict.kind === "error") {
      tracePoint(`window handoff end ok=false message=${verdict.message}`);
      tracePoint(`window deliver end branch=error message=${verdict.message}`);
      Toast.Error("Dictation error", verdict.message);
      return;
    }
    tracePoint(`window handoff end ok=true text=${verdict.text.length}`);
    if (!verdict.text) {
      // Nothing to transcribe: the trim found no sample above the sound gate,
      // or the recording was too short for the engine. The old no-speech toast.
      tracePoint("window deliver end branch=no-speech");
      Toast.Info("No speech detected");
      return;
    }
    // Delivery: insert once at the caret, focus returned. Nothing else ever
    // wrote the composer during the session, so the baseline is untouched.
    if (!Composer.Active()) {
      // No composer to aim at: the words are recoverable, never lost.
      // (#50 owns the full delivery tree.)
      tracePoint("window deliver end branch=clipboard");
      System.CopyText(verdict.text);
      Toast.Info("Transcript copied to clipboard", "No composer was open to insert into.");
      return;
    }
    tracePoint("window deliver end branch=insert");
    Composer.InsertText(verdict.text);
    Composer.Focus();
  }

  function cancel() {
    if (phase !== "recording" || capture === null) return;
    tracePoint("window cancel begin");
    const handle = capture;
    capture = null;
    stopTick();
    try {
      handle.Cancel();
      tracePoint("window cancel end");
    } catch (err) {
      // A throwing Cancel must not strand the session: the phase resets
      // either way, and the trace says what happened.
      tracePoint(`window cancel end error=${errorMessage(err)}`);
    }
    // The composer was never written to during a session: cancelling leaves
    // it exactly as it was.
    phase = "idle";
    redraw();
  }

  ctx.AddCommand({
    id: "record",
    title: "Dictation: Start or stop recording",
    description: "Records from the microphone; press again to stop and transcribe.",
    // The primary accelerator + D. A ctrl-modified chord fires even while the
    // composer has focus, so the shortcut needs no `editable` for that case.
    bind: "mod+d",
    run: () => {
      // The busy guard the old toggle carried: presses are ignored while a
      // start or a final pass is in flight.
      if (busy) return;
      if (phase === "idle") {
        busy = true;
        return start().finally(() => {
          busy = false;
        });
      }
      if (phase === "recording") {
        busy = true;
        return finish().finally(() => {
          busy = false;
        });
      }
      // transcribing: the busy guard - ignore.
    },
  });

  ctx.AddCommand({
    id: "stop",
    title: "Dictation: Stop recording",
    // A modifier of the record command, not a palette action.
    hidden: true,
    // The capitalized spelling: the contract's key tables spell the special
    // keys capitalized (api.md UiFrameProps.keys lists `Enter`, `Escape`,
    // `ArrowUp`, ...; the chord examples are `mod+Enter`, `alt+ArrowUp`), and
    // the lowercase spellings never appear for special keys. The 2026-12-17
    // real-host round stopped and cancelled only via the pill - consistent
    // with the lowercase binds never parsing. P1b (probe47) verifies parsing,
    // focused firing and decline for both spellings.
    bind: "Enter",
    // The keybind fires while the composer has focus.
    editable: true,
    run: () => {
      // That the bind FIRES at all is the open question (P1b verifies it):
      // trace every firing, declined or handled, so the next round's file
      // answers the parse question in production.
      tracePoint(`window stop bind fired phase=${phase}`);
      if (phase === "recording") return finish();
      if (phase === "transcribing") return; // held: the send must not beat the transcript
      return false; // decline: Enter belongs to the composer
    },
  });

  ctx.AddCommand({
    id: "cancel",
    title: "Dictation: Cancel recording",
    hidden: true,
    // The capitalized spelling - see the stop command's bind comment.
    bind: "Escape",
    editable: true,
    run: () => {
      // Every firing is traced, declined or handled (the stop command's
      // bind comment: P1b verifies the question in production).
      tracePoint(`window cancel bind fired phase=${phase}`);
      if (phase === "recording") {
        cancel();
        return;
      }
      // Declined: Escape belongs to the host - dialogs, the palette and
      // panels close on it.
      return false;
    },
  });

  ctx.Disposing.Connect(() => stopTick());
}

module.exports = plugin.defineWindow(setup);

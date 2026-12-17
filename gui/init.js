// The window half: the dictation session lifecycle. mod+d toggles the
// session, the status pill shows Listening with elapsed time and the level
// meter while recording (and Transcribing while decoding), plain Enter stops,
// Escape cancels - and the transcript is inserted once at the caret when the
// decode lands.
//
// The session model (spec #45): record-then-transcribe. Nothing is written to
// the composer during a session, so the baseline is never rewritten by
// construction and cancelling leaves the composer untouched by construction.
// The captured buffer crosses to the app half through Contracts as base64
// (plain data), encoded in chunks with yields - a 5-minute recording is
// ~12.8 MB of base64 and the host aborts synchronous stretches over 250 ms
// (gui/chunked.js). The engine path, the asset discovery and the decode live
// there. The full delivery tree (stop-on-empty, switch guard, clipboard
// recovery) lands in #50 - the no-composer guard below is the minimal
// never-lose-the-words backstop.
//
// Key handling: the host has no raw key events, so Enter-stop and
// Escape-cancel are editable command binds that DECLINE the key (return
// false) when no session is active - the composer keeps its keys. While the
// final pass runs, Enter is held (the send must not beat the transcript).
const plugin = require("@opencode/plugin");
const chunked = require("./chunked.js");
const pill = require("./pill.js");
const wav = require("./wav.js");
const { SOUND_LEVEL } = require("./level.js");

// The meter/pill tick: elapsed redraws on the second boundary, the heard
// state decays within HEARD_MS, and the host's auto-stop (the 5-minute cap)
// is noticed through Recording() - the handle carries no stop signal.
const TICK_MS = 250;
// The level meter's window: the recent Level samples shown as blocks.
const METER_CELLS = 8;

const ENGINE_UNAVAILABLE =
  "The Dictation engine is not available. Reload the plugin or restart Desktop, then try again.";

// Duck-typed message: a rejection from the host is a foreign-realm Error, and
// `instanceof Error` would miss it.
function errorMessage(err) {
  return err !== null && typeof err === "object" && typeof err.message === "string"
    ? err.message
    : String(err);
}

/**
 * @param {WindowContext} ctx
 */
function setup(ctx) {
  const Audio = ctx.GetService("Audio");
  const Composer = ctx.GetService("Composer");
  const Toast = ctx.GetService("Toast");
  const Contracts = ctx.GetService("Contracts");
  const System = ctx.GetService("System");

  // The app half provides the transcription path process-wide; the window
  // half follows it live (it survives window close and hot reload).
  const engine = Contracts.Use(`${ctx.id}.transcribe`);

  // The diagnostic breadcrumbs (#48): the window half has no Process
  // service, so its points ride the app half's trace contract to the one log
  // file. Fire-and-forget and fully wrapped - a dead trace contract drops
  // lines, never dictation.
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

  function engineApi() {
    const api = engine.Get();
    if (api === null || api === undefined || typeof api.transcribe !== "function") return null;
    return api;
  }

  async function start() {
    if (phase !== "idle") return;
    tracePoint("window start begin");
    // Fail fast on a dead engine rather than recording into a dead end.
    if (engineApi() === null) {
      tracePoint("window start end handle=false reason=engine-unavailable");
      Toast.Error("Dictation error", ENGINE_UNAVAILABLE);
      return;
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
    const api = engineApi();
    if (api === null) {
      phase = "idle";
      redraw();
      tracePoint("window deliver begin");
      tracePoint("window deliver end branch=error message=engine-unavailable");
      Toast.Error("Dictation error", ENGINE_UNAVAILABLE);
      return;
    }
    let result;
    try {
      // The buffer crosses the Contracts boundary as base64: plain data,
      // encoded in chunks with yields between (the host's 250 ms guard).
      const encodeStats = {};
      const wavB64 = await chunked.encodeBase64(bytes, undefined, encodeStats);
      tracePoint(
        `window encode chunks=${encodeStats.chunks ?? 0} yields=${encodeStats.yields ?? 0} bytes=${bytes.length}`,
      );
      tracePoint("window contract begin");
      result = await api.transcribe(wavB64);
    } catch (err) {
      // A throw across the boundary still carries a readable message.
      result = { ok: false, message: errorMessage(err) };
    }
    phase = "idle";
    redraw();
    tracePoint("window deliver begin");
    if (result === null || result === undefined || result.ok === false) {
      const message =
        result !== null && result !== undefined && typeof result.message === "string"
          ? result.message
          : "The engine returned no result";
      tracePoint(`window contract end ok=false message=${message}`);
      tracePoint(`window deliver end branch=error message=${message}`);
      Toast.Error("Dictation error", message);
      return;
    }
    tracePoint(`window contract end ok=true text=${result.text.length}`);
    if (!result.text) {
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
      System.CopyText(result.text);
      Toast.Info("Transcript copied to clipboard", "No composer was open to insert into.");
      return;
    }
    tracePoint("window deliver end branch=insert");
    Composer.InsertText(result.text);
    Composer.Focus();
  }

  function cancel() {
    if (phase !== "recording" || capture === null) return;
    capture.Cancel();
    capture = null;
    stopTick();
    phase = "idle";
    // The composer was never written to during a session: cancelling leaves
    // it exactly as it was.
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
    bind: "enter",
    // The keybind fires while the composer has focus.
    editable: true,
    run: () => {
      if (phase === "recording") return finish();
      if (phase === "transcribing") return; // held: the send must not beat the transcript
      return false; // decline: Enter belongs to the composer
    },
  });

  ctx.AddCommand({
    id: "cancel",
    title: "Dictation: Cancel recording",
    hidden: true,
    bind: "escape",
    editable: true,
    run: () => {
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

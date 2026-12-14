import { Schema } from "effect";
import { createSignal, onCleanup } from "solid-js";
import {
  Command,
  type Composer,
  ComposerPill,
  type ComposerPillView,
  Ipc,
  Plugin,
  SettingsPage,
  Store,
  type ToastHandle,
  type ToastOptions,
} from "@opencode/plugin/gui";
import {
  appendBlock,
  assembleDraft,
  collectSamples,
  createLiveSession,
  insertOutcome,
  joinWithSpace,
  lateDraftArrival,
  type LiveSessionState,
  LIVE_TICK_MS,
  markDecoded,
  mergeWithDraft,
  placeCorrection,
  planDraftWrite,
  sessionSwitchOutcome,
  tailRms,
  textObservation,
  tickDecision,
  toUtteranceBytes,
} from "./live-session.ts";
import {
  startLiveServer,
  stopLiveServer,
  transcribeFinal,
  transcribeUtterance,
} from "./live-server.ts";
import { plainEnter, plainEscape } from "./keys.ts";
import { startComposerFollow, type ComposerFollow } from "./composer-follow.ts";
import { type Recording, SOUND_LEVEL, record } from "./recorder.ts";
import {
  downloadModel,
  downloadRuntime,
  findEngine,
  findModelBundle,
  modelSize,
  runtimeSize,
} from "./parakeet.ts";
import { SettingsView } from "./settings-page.tsx";
import { DEFAULT_SETTINGS, Settings, resolveInputDeviceId } from "./settings.ts";
import { MAX_SECONDS, SAMPLE_RATE } from "./wav.ts";

// How long the pill shows sound after the last sound.
const HEARD_MS = 1000;
const METER_MS = 100;
const MODIFIERS = {
  Meta: "metaKey",
  Control: "ctrlKey",
  Alt: "altKey",
  Shift: "shiftKey",
} as const;

// Shared by both first-run download declines: the runtime and the model.
const DECLINE_DESCRIPTION =
  "Nothing was downloaded. Start dictation again and confirm the download to continue.";

// One-time notices for the mid-session stops (plain, informational: no
// variant). The clear notice (issue #25 write-stop) and the switch notice
// (issue #31: a session switch ENDS the whole recording - user decision
// 2026-12-11) each fire at most once per session: both stop reasons end
// the session through the same teardown, and the tick returns early once
// `stopped` is set.
// Issue #32: the host's toast TITLE is single-line by design (toast-v2-title
// is nowrap + ellipsis - the embedded source wraps the title in
// TruncatedText), so a long notice rides the WRAPPING description instead:
// a short title + the detail (the SDK's intent; the decline toasts above
// are the in-repo precedent). The two stop notices share the title safely -
// Toasts.show only replaces a toast identical to one still showing (same
// title, description, variant, duration, persistence, action labels), and
// these differ in description.
const STOP_EMPTY_NOTICE: ToastOptions = {
  title: "Dictation stopped",
  description: "You cleared the box.",
};
const STOP_SWITCH_NOTICE: ToastOptions = {
  title: "Dictation stopped",
  description: "You switched sessions. The words spoken so far stay in that session.",
};

const formatElapsed = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

type Status =
  | { kind: "dictating"; elapsed: number; heard: boolean }
  | { kind: "transcribing" }
  | { kind: "downloading"; what: string };

// One live-draft session: the growing-buffer state (see live-session.ts) plus
// the composer handle, the baseline text captured at start, the temporal
// rendered record, and the lifecycle flags. `busy` lives in the state; the
// tick skips while it is set.
interface LiveSession {
  state: LiveSessionState;
  // The composer captured when dictation started. The host's composer handle
  // follows the route: every write through it targets the session routed AT
  // THE MOMENT OF THE WRITE, not necessarily the session dictation started
  // with. The sessionKey identity guard is what keeps live writes from
  // landing in a different session's composer after a switch.
  composer: Composer;
  // The routed session's key when dictation started (SessionRef.key: unique
  // across servers): the identity the per-tick guard compares against
  // ctx.sessions.current().
  sessionKey: string | undefined;
  // The composer text captured at start: "" when dictation started inside
  // the host's draft-load window, where issue #19 (F1) adopts the
  // late-arriving stored draft into this field.
  baseline: string;
  // Everything spoken so far, in SPEECH ORDER (issue #20): a temporal record,
  // not a claim about the composer layout - the words may sit at the end
  // (linear session) or scattered where the user's cursor placed them (cursor
  // session). extendDraft compares records, so placement is invisible to it.
  // Empty until the first placement.
  rendered: string;
  // Set once the user edits the composer's TEXT mid-dictation - typed or
  // deleted (a race also sets it): dictation KEEPS FILLING at their cursor
  // (issue #25 - the edit is never undone, dictation only ever adds). A click
  // alone does NOT set it: it redirects inserts (issue #20). Recording,
  // buffer and the final-pass plumbing continue. Survives to finish()/discard().
  userEdited: boolean;
  // Set once dictation stops for the rest of the session. "empty" (the user
  // cleared the box - deliberate silence, issue #26) and "switch" (they
  // switched sessions - the route-following composer handle would write
  // into the NEW session, issue #31: a switch ENDS the whole recording,
  // user decision 2026-12-11) both END THE WHOLE SESSION: recording
  // cancelled, no final pass, and discard's baseline restore is skipped (the
  // words already rendered stay in the session they went to). "race" (the
  // user acted mid-write; a defensive net) only stops WRITING - recording,
  // buffer and the final pass continue for it. undefined: still writing.
  // Survives to finish()/discard().
  stopped?: "empty" | "switch" | "race";
  // Set by endLive() so an in-flight decode never writes after finish()/cancel().
  done: boolean;
  toasted: boolean;
  // Diagnostics (issue #28): consecutive tick rejects - how many ticks in a
  // row the growth rule turned down. Logged to the window console (which
  // lands in Desktop's renderer.log), never acted on; a successful append
  // resets it. A rising count is the freeze fingerprint for v0.6.1.
  rejects: number;
  // Diagnostics (issue #28): the gate-transition flag - true while a
  // "silent" skip with audio appended has been logged. The gate-closed
  // fingerprint fires once per closed->open transition, not per tick.
  gateClosed: boolean;
  // The live path is over for this session: the server failed to start, or
  // died mid-session (poison-once - it is never retried within the session).
  // No more draft updates and no more tick calls; the session still runs to
  // the final pass, which delivers via the CLI fallback (stories 17, 18: a
  // live hiccup never costs the user their words).
  serverDown: boolean;
}

// One recording in, one transcript out: the final pass carries only the wav.
const TranscribeInput = Schema.Struct({
  wav: Schema.Uint8Array,
});

// One whole-buffer live utterance: the 16 kHz recording so far as f32 LE bytes
// plus the rate. The main half encodes the websocket frame; the window never
// sees the protocol.
const UtteranceInput = Schema.Struct({
  samples: Schema.Uint8Array,
  sampleRate: Schema.Number,
});

// The live-server start result: ok=false means "run the session final-only"
// (one toast with the reason, no draft updates; the final pass still
// delivers via the CLI fallback).
const StartOutput = Schema.Struct({
  ok: Schema.Boolean,
  reason: Schema.optional(Schema.String),
});

// Presence of the engine runtime and of the fixed speech model bundle, plus
// the download sizes for the first-run confirmation dialogs. The bundle is
// fixed: there is no model name to pass around.
const CheckOutput = Schema.Struct({
  runtime: Schema.Boolean,
  model: Schema.Boolean,
  runtimeSize: Schema.String,
  modelSize: Schema.String,
  error: Schema.optional(Schema.String),
});

const DictationIpc = Ipc.define({
  id: "opencode-desktop-dictation.parakeet",
  methods: {
    check: { output: CheckOutput },
    downloadRuntime: {},
    downloadModel: {},
    transcribe: { input: TranscribeInput, output: Schema.String },
    // Live draft: start/stop the resident server, and one whole-buffer
    // utterance per tick. startLiveServer/stopLiveServer never throw (a live
    // hiccup must not break dictation): a failed start returns { ok: false,
    // reason } and the window runs the session final-only. transcribeUtterance
    // throws readable errors the window toasts at most once per session.
    startLiveServer: { output: StartOutput },
    stopLiveServer: {},
    transcribeUtterance: { input: UtteranceInput, output: Schema.String },
  },
});

export default Plugin.define({
  // Windows and macOS only (spec #35): both platforms are profile-driven
  // (src/parakeet.ts - dirs, binaries, runtime asset, tar, cores, kill
  // signal); Linux stays excluded. Live dictation runs on both (the
  // orphan guard is platform-specific: a pipe watchdog on Windows, a FIFO
  // watchdog on macOS - src/live-server.ts).
  os: ["windows", "macos"],
  stores: {
    settings: Store.global(Settings, DEFAULT_SETTINGS),
    intro: Store.global(Schema.Struct({ seen: Schema.Boolean }), { seen: false }),
  },

  setup(ctx) {
    const engine = ctx.main(DictationIpc);
    const settings = () => ctx.stores.settings.value;
    const recordCommand = `${ctx.id}.record`;
    // The keydown that holds the record shortcut, while it is held.
    let held: KeyboardEvent | undefined;
    let recording: Recording | undefined;
    let busy = false;
    let toast: ToastHandle | undefined;
    let meter: ReturnType<typeof setInterval> | undefined;
    // The live-draft session, while one is running (live dictation on).
    let live: LiveSession | undefined;
    // The composer follow-scroll for the live session (issue #29): keeps
    // the newest words visible while the user watches, and stands down
    // when they scroll elsewhere. Attached at session start, stopped at
    // every teardown path (discard, finish's exits).
    let follow: ComposerFollow | undefined;
    let liveTimer: ReturnType<typeof setInterval> | undefined;
    const [status, setStatus] = createSignal<Status>();

    const notify = (options: ToastOptions) => {
      toast?.dismiss();
      toast = ctx.toast.show(options);
    };

    // Issue #26/#27: clearing the box ends the ENTIRE session - the clear is
    // a deliberate stop signal. One teardown path for both detectors: the
    // meter (issue #27, ~100 ms - the primary detector, so the stop is
    // immediate) and the decode tick (backstop). Sets the stop reason FIRST
    // so discard()'s baseline restore is skipped (the cleared box stays as
    // the user left it), fires the one-time notice, then tears everything
    // down: recording cancelled, meter off, no final pass (the stop guard
    // would have delivered nothing anyway).
    const stopForClear = (session: LiveSession) => {
      session.stopped = "empty";
      notify(STOP_EMPTY_NOTICE);
      discard();
    };

    // Issue #31: a session switch ends the ENTIRE recording session (user
    // decision 2026-12-11) - the session is over, not paused. Same shape as
    // stopForClear and the same single teardown: sets the stop reason FIRST
    // (discard's baseline restore is skipped - the words already rendered
    // stay in the session they went to, never retracted, never re-delivered),
    // fires the one-time notice, then discards: recording cancelled (mic
    // tracks stopped, audio graph released), tick timer and live server
    // stopped, follow detached, meter off, pill down - and no final pass
    // (the recording is gone; delivering to the old session after the
    // switch is out of scope). Both detectors call this: the meter (~100 ms
    // - the primary detector, so the zombie mic cannot outlive the switch by
    // more than one beat) and the decode tick (backstop).
    const endForSwitch = (session: LiveSession) => {
      session.stopped = "switch";
      notify(STOP_SWITCH_NOTICE);
      discard();
    };

    const startMeter = (current: Recording) => {
      const started = Date.now();
      let lastSound = 0;
      const tick = () => {
        const now = Date.now();
        if (now - started >= MAX_SECONDS * 1000) {
          void toggle();
          return;
        }
        // Issue #27: watch the composer between decode ticks so a clear stops
        // the session immediately instead of up to LIVE_TICK_MS (2 s) later.
        // Same pure check as the tick's backstop. Issue #31: a session switch
        // ends the whole session here too - the meter is the primary
        // detector, because the tick's identity guard only runs when a decode
        // RESULT arrives and with the sound gate closed (silence after the
        // switch) none ever does. The decision is the pure seam
        // (sessionSwitchOutcome) and must run before the text check: a switch
        // is not an edit, and a switched-away composer must never be read as
        // "cleared".
        const session = live;
        if (session !== undefined && session.stopped === undefined) {
          if (
            sessionSwitchOutcome(session.sessionKey, ctx.sessions.current()?.key).kind === "ended"
          ) {
            endForSwitch(session);
            return;
          }
          if (
            textObservation(session.rendered, session.state.lastText, session.composer.text())
              .kind === "stop-empty"
          ) {
            stopForClear(session);
            return;
          }
        }
        if (current.level() > SOUND_LEVEL) lastSound = now;
        setStatus({ kind: "dictating", elapsed: now - started, heard: now - lastSound < HEARD_MS });
      };
      tick();
      meter = setInterval(tick, METER_MS);
    };

    // Stop the live draft: the tick timer stops and any in-flight decode is
    // forbidden to write to the composer afterwards (session.done).
    // `keepServer` (finish()): the resident server is left to the main half -
    // transcribeFinal turns it into an idle resident (~120 s window) once the
    // final decode settles, so the next session can start instantly (ticket
    // #10). !keepServer (discard(): cancel, window teardown): stop the server
    // now - an abandoned session does not get to hold its RAM. Fire-and-forget
    // - with no slot the main side no-ops.
    const endLive = (keepServer = false) => {
      if (liveTimer !== undefined) {
        clearInterval(liveTimer);
        liveTimer = undefined;
      }
      const session = live;
      live = undefined;
      if (session) session.done = true;
      if (!keepServer) void engine.stopLiveServer().catch(() => {});
    };

    // Stop this session's tick timer: the server is down and the draft side
    // is over (the final pass still delivers). Only clears the timer when it
    // is this session's - a newer session owns any current timer.
    const stopTicking = (session: LiveSession) => {
      if (session === live && liveTimer !== undefined) {
        clearInterval(liveTimer);
        liveTimer = undefined;
      }
    };

    // The live path is over for this session (poison-once): mark the server
    // down, stop the tick timer, and toast the reason exactly once - the
    // shared `toasted` flag keeps the count at one even when the failed start
    // and an in-flight tick fail on the same session. The last good draft
    // stays on screen and the final pass still delivers via the CLI fallback.
    // Issue #33: the reason is unbounded (server strings, err.message), so it
    // rides the WRAPPING description under a fixed short title - the single-
    // line toast title would truncate it.
    const poisonServer = (session: LiveSession, reason: string) => {
      session.serverDown = true;
      stopTicking(session);
      if (!session.toasted) {
        session.toasted = true;
        notify({ title: "Live dictation stopped", description: reason, variant: "error" });
      }
    };

    // Warm the resident server at session start. Inside the idle window this
    // returns instantly (reuse). A failed start means ONE clear toast (reason
    // verbatim) and a final-only session: no draft updates, no retry spam -
    // the final pass still delivers via the CLI fallback. The shared
    // `toasted` flag keeps the count at exactly one even when an in-flight
    // tick fails on the same start.
    const warmServer = async (session: LiveSession) => {
      let result: { ok: boolean; reason?: string } | undefined;
      try {
        result = await engine.startLiveServer();
      } catch {
        // startLiveServer never throws by contract; a transport failure is
        // treated as a start failure.
      }
      if (session.done) return;
      if (result === undefined || !result.ok) {
        poisonServer(session, result?.reason ?? "Live dictation server failed to start");
      }
    };

    // One live-draft tick: re-decode the whole buffer when there is new speech
    // and the previous decode is not still running. The growing-buffer design
    // means every send covers the whole recording so far, so skipping a tick
    // (busy or silent) loses nothing - the next send re-decodes everything.
    const liveTick = (session: LiveSession) => {
      // Server down (start failed or died mid-session): the draft side is
      // over - no tick calls, no toasts. The final pass still delivers.
      if (session.serverDown) return;
      const decision = tickDecision(session.state);
      if (decision !== "send") {
        // Diagnostics (issue #28): the gate blind spot. A "silent" skip
        // with audio appended since the watermark means the new-speech RMS
        // gate closed on soft speech: live words freeze with no other
        // trace (busy/silent skips are otherwise invisible in the log).
        // Log the transition once with the tail RMS - the fingerprint.
        if (
          decision === "silent" &&
          session.state.sampleCount > session.state.decoded &&
          !session.gateClosed
        ) {
          session.gateClosed = true;
          console.log(
            `[dictation] gate closed: new audio below the sound gate (tail RMS ${tailRms(session.state).toFixed(4)} <= ${SOUND_LEVEL}); live words stop growing until speech passes it`,
          );
        }
        return; // busy or silent: skip, nothing consumed
      }
      if (session.gateClosed) {
        // The gate reopened (louder speech arrived): log the transition back.
        session.gateClosed = false;
        console.log("[dictation] gate reopened: new speech passes the sound gate");
      }
      session.state.busy = true;
      const samples = collectSamples(session.state);
      // The send covers everything appended so far: advance the watermark so
      // the next tick's new-speech gate only looks at audio that arrives after.
      markDecoded(session.state);
      void runUtterance(session, samples);
    };

    // Send one whole-buffer utterance and grow the draft with the result.
    // Growth-only (issue #17): the rendered record is never rewritten
    // mid-session; a fresh decode that revises earlier words is skipped (the
    // final pass repairs). Cursor-following placement (issue #20): every
    // write is an insert at the host's cursor, so the words land where the
    // user's cursor sits - the end for the default flow, mid-text when the
    // user clicked a gap (before dictation, between sessions or between
    // ticks). Keep filling (issue #25): a TEXT change (typing/deleting) no
    // longer stops dictation - the user's edit is never undone and the words
    // keep appearing at their cursor; only a detected race stops WRITING
    // (recording and the final pass still run for it). Clearing the box
    // ENDS THE WHOLE SESSION (issue #26), and a session switch ENDS IT TOO
    // (issue #31, user decision 2026-12-11): both are deliberate stop
    // signals, so the recording is cancelled and there is no final pass.
    // Errors: toast at most once per session, freeze the draft at its last
    // good text, stop ticking (the poisoned server is never retried within
    // the session) - the final pass still delivers the full transcript.
    const runUtterance = async (session: LiveSession, samples: Float32Array) => {
      try {
        const text = await engine.transcribeUtterance({
          samples: toUtteranceBytes(samples),
          sampleRate: SAMPLE_RATE,
        });
        // finish()/discard() may have landed while the decode was in flight.
        if (session.done) return;
        // An empty result keeps the last good draft (one bad update must not
        // ruin the dictation); the final pass repairs everything anyway.
        if (text === "") {
          // Diagnostics (issue #28): window console.* lands in Desktop's
          // renderer.log - evidence for the v0.6.1 hitch investigation.
          console.log("[dictation] empty decode (last good draft kept)");
          return;
        }
        // Writing already stopped (a clear, a switch or a race): the user's
        // context wins. A clear or a switch ENDS the whole session before
        // here (stopForClear/endForSwitch), so this also catches an in-flight
        // decode landing after the teardown; a race only stops writing.
        if (session.stopped !== undefined) return;
        // Session-identity guard (issue #25, reshaped for issue #31): the
        // composer handle follows the route, so after a switch every write
        // would land in the NEW session's composer. The divergence check
        // alone cannot tell a switch (another session's text) from an edit
        // (this session's text moved) - the pure seam (sessionSwitchOutcome)
        // compares the routed session's key with the one dictation started
        // with, and a mismatch ENDS THE WHOLE RECORDING (user decision
        // 2026-12-11): the session is over, not paused. The guard runs
        // BEFORE the text observation - a switch is not an edit. The words
        // already rendered stay in the session they went to; delivering them
        // to the old session after the switch is out of scope (#19
        // territory: never write into the wrong place, no delivery magic).
        // The meter is the primary switch detector (~100 ms); this is the
        // backstop for a switch between decode results.
        if (
          sessionSwitchOutcome(session.sessionKey, ctx.sessions.current()?.key).kind === "ended"
        ) {
          endForSwitch(session);
          return;
        }
        const current = session.composer.text();
        // Issue #19 (F1): dictation may have started inside the host's
        // draft-load window - text() is "" until the stored draft hydrates,
        // so the baseline captured at start was "" and the draft then
        // ARRIVES LATE. While the session is untouched, the appearing text
        // can only be the stored draft: adopt it as baseline + lastText.
        // Keeps the change detection honest (the late draft is not a user
        // edit - S3's false flag), cancel restores the stored draft instead
        // of "", and the growth check compares against the true baseline.
        if (
          lateDraftArrival(
            session.userEdited,
            session.rendered,
            session.baseline,
            session.state.lastText,
            current,
          )
        ) {
          session.baseline = current;
          session.state.lastText = current;
        }
        // The composer-text check (issue #25): a divergence means the user
        // edited - keep filling at their cursor (the edit is never undone),
        // NOT a stop. An empty box WITH rendered words means the user cleared
        // it: deliberate silence, stop writing (the empty check runs first, so
        // an empty composer never receives inserts). Layout-agnostic: the
        // record may sit anywhere in the text.
        const observation = textObservation(session.rendered, session.state.lastText, current);
        if (observation.kind === "stop-empty") {
          // Issue #26/#27: the meter is the primary clear detector (it stops
          // the session within ~100 ms); this tick branch is the backstop for
          // a clear that happens while no meter beat lands (e.g. mid-decode).
          stopForClear(session);
          return;
        }
        if (observation.kind === "edited") session.userEdited = true;
        // The pure growth decision: skip on a revision or an empty suffix,
        // otherwise the new suffix is ready to insert.
        const decision = planDraftWrite(session.rendered, text);
        if (decision.kind === "none") {
          // Diagnostics (issue #28): the consecutive-reject count IS the
          // freeze fingerprint - a stable head revision the growth rule keeps
          // turning down shows here as a rising count while words stop.
          session.rejects += 1;
          console.log(
            `[dictation] tick rejected: no growth (rendered ${session.rendered.length} chars, decode ${text.length} chars, consecutive ${session.rejects})`,
          );
          return;
        }
        // Insert at the host's cursor (non-destructive: the host does not
        // replace selected text). The first placement inserts too (issue
        // #20): the session's words follow the cursor from word one - the
        // baseline is already in the composer, and a cursor the user placed
        // before dictation (or between sessions) is where the words land.
        // After a mid-session edit the cursor sits wherever the user left it,
        // so the words keep filling at it (issue #25).
        session.composer.insert(decision.suffix);
        // Post-insert accounting: the insert is a pure splice, so a length
        // that grew by exactly the suffix means it landed cleanly; anything
        // else is a race (the user acted mid-write) - stop writing, and the
        // raced write is not recorded (removing it could erase a concurrent
        // edit). A clean landing at the end keeps the session linear; a clean
        // landing elsewhere is the cursor feature (issue #20), not a stop:
        // the session becomes a cursor session and dictation keeps going.
        const after = session.composer.text();
        const outcome = insertOutcome(current, after, decision.suffix);
        if (outcome.kind === "race") {
          // Never keep writing after a detected race (issue #25): the user
          // acted mid-write, so their text wins for the rest of the session.
          // Diagnostics (issue #28): a race is the other SILENT way live
          // words stop - log the lengths so the two suspects stay separate.
          console.log(
            `[dictation] race stop (before ${current.length} chars, after ${after.length} chars, suffix ${decision.suffix.length} chars)`,
          );
          session.userEdited = true;
          session.stopped = "race";
          return;
        }
        if (outcome.kind === "spatial") session.state.linear = false;
        // Issue #30: the first words landing at the end of non-empty text
        // that does not end in whitespace used to join raw ("my unsent
        // prompthello there"). The insert is a pure splice at the host's
        // cursor and the Composer API has no caret accessor, so the
        // boundary is only known AFTER a verified end landing: a linear
        // outcome proves the text before the cursor was exactly `current`,
        // and the seam's joined form becomes the landed text. One extra
        // store write on the first words only (rendered === "" - later
        // suffixes carry the decode's own spacing, or are mid-word
        // continuations the growth rules own); a spatial or race outcome
        // never takes the fixup, so mid-text placement is unchanged (the
        // cursor feature stands). The separator is not part of the spoken
        // record: rendered grows by the suffix alone.
        let landed = after;
        if (outcome.kind === "linear" && session.rendered === "") {
          landed = joinWithSpace(current, decision.suffix);
          if (landed !== after) session.composer.setText(landed);
        }
        session.rendered += decision.suffix;
        session.state.lastText = landed;
        session.rejects = 0;
        // Issue #29: poke the follow after a cleanly landed insert. The
        // ResizeObserver on the editor is the primary trigger; this
        // covers a replaced editor element (the observer went silent
        // with it). reveal() coalesces into one rAF and measures at
        // frame time, so a write the host has not rendered yet simply
        // reveals nothing this frame.
        follow?.reveal();
      } catch (err) {
        // Mid-session death (or a failed start landing on this tick): the
        // draft side is over for this session - one toast, the last good
        // draft stays on screen, and the final pass still arrives.
        if (!session.done) {
          const message = err instanceof Error ? err.message : String(err);
          // Diagnostics (issue #28): the third way live words stop - the
          // toast is not logged anywhere, so the reason goes to renderer.log.
          console.log(`[dictation] session stopped writing (server death): ${message}`);
          poisonServer(session, message);
        }
      } finally {
        session.state.busy = false;
      }
    };

    const endRecording = () => {
      if (recording && !ctx.stores.intro.value.seen) ctx.stores.intro.set({ seen: true });
      clearInterval(meter);
      meter = undefined;
      recording = undefined;
      setStatus(undefined);
    };

    // Issue #29: stop the follow now - no delivery write is pending.
    const stopFollow = () => {
      follow?.stop();
      follow = undefined;
    };

    const discard = () => {
      // Cancel (or window teardown): capture the live session before endLive
      // clears it, then stop everything now.
      const session = live;
      recording?.cancel();
      endLive();
      // Issue #29: detach BEFORE the restore write below - the baseline
      // restore must never trigger a follow chase.
      stopFollow();
      // Cancel restores the composer to the baseline EXACTLY: an abandoned
      // dictation leaves no trace - no draft, no stray text (spec #7, story
      // 22). But ONLY while the session was left alone: no user edit and no
      // stop. Once the user edited (keep-filling, issue #25) or dictation
      // stopped (a clear, a session switch or a race), their text wins and
      // cancel leaves it as-is - the dictation words and their edit cannot be
      // separated safely. The stop check covers a switch too: the composer
      // handle follows the route, so a setText after a switch would write the
      // baseline into the NEW session's composer. While untouched, the
      // composer holds only the baseline plus dictation words (clicks redirect
      // inserts but never change text), so setText(baseline) erases exactly
      // them - safe in both layouts (issue #20: the words may sit mid-text).
      // The lastText comparison closes the window a tick cannot: the user may
      // have typed or deleted since the last tick without a tick seeing it
      // yet. The restore runs AFTER endLive set done, so an in-flight decode
      // can never write after it (runUtterance checks done before writing). A
      // cancelled session toasts nothing. Best effort: at window teardown the
      // composer handle may be gone, and a failed restore must never break
      // the discard path.
      if (session !== undefined && !session.userEdited && session.stopped === undefined) {
        // Issue #19 (F3): the composer handle follows the route, and a
        // switch between the last tick and this cancel is never seen by the
        // per-tick guard - the restore write would land in the NEW session's
        // composer (S6: coincidental text equality passes the lastText
        // check). Mirror the tick guard: restore only while the routed
        // session is still the one dictation started with. On a mismatch
        // the old session's words stay (there is no safe write target) and
        // cancel still toasts nothing.
        if (ctx.sessions.current()?.key === session.sessionKey) {
          try {
            const current = session.composer.text();
            // Skip the write when nothing was placed: setText would reset the
            // cursor for no reason.
            if (current !== session.baseline && current === session.state.lastText) {
              session.composer.setText(session.baseline);
            }
          } catch {
            // Best effort: stale composer at teardown.
          }
        }
      }
      endRecording();
    };

    onCleanup(discard);

    // The key names for the plain-text Hold notice. The host displays keybinds
    // as per-part keycap chips (Ui.Keybind; the settings page does the same),
    // so there is no host text convention to copy - join with " + ", the
    // Windows convention (issue #34: join("") read "CtrlD").
    const recordKeys = () => ctx.keybinds.keybind(recordCommand).join(" + ");

    // True when the engine runtime and the speech model are ready, after
    // optional confirmed downloads. Each download is asked for once, shows its
    // size, and runs behind a progress pill. A decline or a failed download
    // stops gracefully with a clear message; the next attempt retries (a
    // failed lookup or extraction leaves nothing behind to trip it up).
    const ready = async () => {
      const check = await engine.check();
      if (check.error) {
        // Issue #33: the engine error is unbounded - fixed short title, the
        // message rides the wrapping description.
        notify({ title: "Dictation error", description: check.error, variant: "error" });
        return false;
      }
      if (!check.runtime) {
        const downloaded = await ctx.dialogs.confirm({
          title: "Download the dictation engine?",
          description: `Dictation needs the sherpa-onnx runtime (${check.runtimeSize}). It is downloaded once from GitHub releases, checksum-verified, and extracted into your local app data.`,
          confirm: "Download",
        });
        if (!downloaded) {
          notify({
            title: "Dictation needs the engine runtime",
            description: DECLINE_DESCRIPTION,
          });
          return false;
        }
        setStatus({ kind: "downloading", what: "engine runtime" });
        try {
          await engine.downloadRuntime();
        } finally {
          setStatus(undefined);
        }
        // downloadRuntime() verifies the binary appeared after extraction and
        // throws otherwise, so success means the runtime is ready; the model
        // state from check() is still current.
      }
      if (check.model) return true;
      const confirmed = await ctx.dialogs.confirm({
        title: "Download the speech model?",
        description: `Dictation needs the Parakeet speech model (${check.modelSize}). It is downloaded once from GitHub releases, checksum-verified, and extracted into your local app data.`,
        confirm: "Download",
      });
      if (!confirmed) {
        notify({
          title: "Dictation needs the speech model",
          description: DECLINE_DESCRIPTION,
        });
        return false;
      }
      setStatus({ kind: "downloading", what: `speech model (${check.modelSize})` });
      try {
        await engine.downloadModel();
      } finally {
        setStatus(undefined);
      }
      return true;
    };

    const start = async (hold: boolean) => {
      const composer = ctx.screen.current()?.composer;
      if (!composer) {
        notify({ title: "Dictation needs an open session", variant: "error" });
        return;
      }
      if (!(await ready())) return;
      // Pin the recording to the chosen mic, if any; a stale deviceId falls
      // back to the default mic with a toast instead of failing.
      const deviceId = resolveInputDeviceId(settings().inputDeviceId);
      // With live dictation on, create the live session before record() so the
      // tap's first block has somewhere to land (the tap starts with the
      // recording). The baseline is the composer text captured at start: it
      // seeds the session's change detection (lastText) too.
      const baseline = composer.text();
      const liveSession: LiveSession | undefined = settings().liveDictation
        ? {
            state: createLiveSession(baseline),
            composer,
            // The routed session's identity at start: the per-tick guard
            // compares against it (issue #25).
            sessionKey: ctx.sessions.current()?.key,
            baseline,
            rendered: "",
            userEdited: false,
            stopped: undefined,
            done: false,
            toasted: false,
            rejects: 0,
            gateClosed: false,
            serverDown: false,
          }
        : undefined;
      // Issue #33: the fallback message is a dynamic callback arg (today's
      // recorder string is 59 chars - over the title budget), so a fixed
      // short title carries the headline and the message wraps below it.
      recording = await record({
        deviceId: deviceId || undefined,
        onFallback: (message) => notify({ title: "Microphone fallback", description: message }),
        onSamples: liveSession
          ? (samples, micRate) => appendBlock(liveSession.state, samples, micRate)
          : undefined,
      });
      if (hold && !held) {
        discard();
        // Issue #33: the key names are dynamic (the user's keybinds), so the
        // fixed headline stays and the holding instruction wraps below it.
        notify({
          title: "Push-to-talk dictation",
          description: `Hold ${recordKeys()} while you talk`,
        });
        return;
      }
      toast?.dismiss();
      startMeter(recording);
      if (liveSession) {
        live = liveSession;
        // Issue #29: follow the live draft's words. The pin starts true
        // per session (a fresh instance). A previous instance whose
        // delivery detach is still pending is stopped first - stop() is
        // per-instance, so a pending timeout can only stop its own.
        follow?.stop();
        follow = startComposerFollow();
        liveTimer = setInterval(() => liveTick(liveSession), LIVE_TICK_MS);
        // Warm the resident server so its model load overlaps the first
        // seconds of speech. Inside the idle window this returns instantly
        // (reuse of the previous session's server). Fire-and-forget: a
        // failed start means one toast and a final-only session (the final
        // pass still delivers); transcribeUtterance waits out the warm-up.
        void warmServer(liveSession);
      } else {
        // Without live dictation the same warm-up hides the model load (~1.3 s)
        // behind the speech, so the final pass only waits for the decode. No
        // toast on failure: the final pass falls back to the CLI.
        void engine.startLiveServer().catch(() => {});
      }
    };

    const finish = async (current: Recording) => {
      // End the live draft first: the tick timer stops and any in-flight decode
      // is forbidden to write to the composer afterwards. The resident server
      // stays alive through the final decode - it rides the decode when it can
      // (ticket #9) - and the main half turns it into an idle resident once
      // the decode settles (ticket #10): no stop call here; the ~120 s window
      // and the auto-stop live on the main side, so the next session can
      // start instantly and the RAM is released after the window.
      const liveSession = live;
      endLive(true);
      endRecording();
      setStatus({ kind: "transcribing" });
      let text: string;
      try {
        // The final pass: trim trailing silence, ride the resident server when
        // it is alive, fall back to the one-shot CLI spawn otherwise (see
        // transcribeFinal). Empty text means nothing to transcribe.
        text = await engine.transcribe({ wav: await current.stop() });
      } finally {
        setStatus(undefined);
      }
      if (!text) {
        // Nothing to transcribe: the trim found no sample above the sound
        // gate, or the recording is too short for the engine to decode. This
        // is the no-speech case - the same toast as before the live path.
        // Issue #29: no delivery write happened - stop the follow now.
        stopFollow();
        notify({ title: "No speech detected" });
        return;
      }
      const composer = ctx.screen.current()?.composer;
      const session = ctx.sessions.current();
      if (!composer || !session) {
        await ctx.system.copy(text);
        // Issue #29: the transcript went to the clipboard, not the
        // composer - stop the follow now. Issue #32: short title + wrapping
        // description - the old single-line title truncated exactly where
        // it mattered (the words were NOT lost, they are on the clipboard).
        stopFollow();
        notify({
          title: "Transcript copied to clipboard",
          description: "No session was open to insert into.",
        });
        return;
      }
      // A session that must not be delivered to gets NO delivery (issues
      // #25/#31): a stop already fired its notice, and a clear or a switch
      // now ENDS the whole recording mid-dictation (issue #31), so the
      // stopped checks are the backstop - the session normally cannot even
      // reach finish. The routed-session check closes the gap the detectors
      // leave: a switch between the last meter/tick beat and the stop click
      // would otherwise deliver into the NEW session, since the composer
      // handle follows the route. (autoSend included for the same reason.)
      // A race stopped writing too, but its layout logic still applies
      // below.
      if (
        liveSession !== undefined &&
        (liveSession.stopped === "empty" ||
          liveSession.stopped === "switch" ||
          session.key !== liveSession.sessionKey)
      ) {
        // Issue #29: no delivery write happens - stop the follow now.
        stopFollow();
        return;
      }
      // A non-empty prompt may hold mentions or attachments, so it is left for the user to send.
      if (settings().autoSend && composer.text().trim() === "") {
        const model = composer.model();
        const { client } = session.server;
        if (model)
          await client.session.switchModel({
            sessionID: session.id,
            model: { id: model.modelID, providerID: model.providerID, variant: model.variant },
          });
        await client.session.prompt({ sessionID: session.id, text });
        // Issue #29: the send settled; the composer write path is done.
        stopFollow();
        return;
      }
      // Where the final text lands (issue #25, extended for issue #19). An
      // edit made BETWEEN the last tick and finish (no tick saw it) must
      // still win: the divergence check treats it as an edit, so the repair
      // never erases it. The order of decisions:
      // 1. NOTHING was ever placed (rendered === ""): deliver via insert -
      //    the empty-record rule (issue #19, detail at the branch below).
      // 2. An UNTOUCHED LINEAR live session replaces its draft in place: the
      //    composer held baseline + draft while dictating, and what the user
      //    keeps is baseline + final - no seam between draft and final (both
      //    are the same engine on the same recording, so the replacement
      //    refines the draft rather than rewriting it).
      // 3. Anything else - an edited-linear session (the user typed at the
      //    end, keeping the block contiguous so the splice repairs the
      //    dictation words and the typed tail survives), a CURSOR session
      //    (issue #20) whose words form ONE contiguous, uniquely locatable
      //    block (issue #23), or a race - repairs in place via placeCorrection
      //    when it can; a race WITH a recorded draft keeps today's behavior.
      //    Scattered placements or a block broken by an edit inside it
      //    cannot be located: the words stay exactly where they were placed,
      //    SILENTLY (user decision: the "Dictation finished" notice was
      //    removed - the words are visible and the skip needs no toast).
      // A non-live session keeps today's insert-at-cursor behavior exactly.
      if (liveSession) {
        // Issue #19 (F1) at delivery: the load may have settled between the
        // last tick and finish - adopt the late-arriving stored draft before
        // the edited/linear decision reads it, so delivery never mistakes a
        // load for a divergence (S1).
        const atDelivery = liveSession.composer.text();
        if (
          lateDraftArrival(
            liveSession.userEdited,
            liveSession.rendered,
            liveSession.baseline,
            liveSession.state.lastText,
            atDelivery,
          )
        ) {
          liveSession.baseline = atDelivery;
          liveSession.state.lastText = atDelivery;
        }
        const edited =
          liveSession.userEdited || liveSession.composer.text() !== liveSession.state.lastText;
        if (liveSession.rendered === "") {
          // Issue #19 (F2 + the S5/S5' rule): NOTHING was ever placed - a
          // quick stop before the first tick, or a false race stop inside
          // the load window (the queued insert is invisible to the plugin).
          // There is no draft to repair in place and placeCorrection returns
          // undefined for an empty record (the transcript would be silently
          // dropped), so the final delivers via insert: queue-safe (a queued
          // setText would REPLACE the stored draft - S2) and non-destructive
          // (the user's text still wins; a race's unrecorded words merely
          // get the corrected final appended - the accepted, decided wart).
          // Issue #30 applies the same verified fixup as the tick: the
          // transcript joining the end of non-whitespace text used to render
          // raw, and the fixup fires only on a verified linear landing
          // (after === before + text) with a non-empty `before` - the #19
          // load-window timeline reads "" there (the rule never fires) and
          // keeps the pure queue-safe insert; a fired fixup's setText
          // carries the visible draft, so the stored draft is never lost.
          const before = liveSession.composer.text();
          liveSession.composer.insert(text);
          const after = liveSession.composer.text();
          if (after === before + text) {
            const landed = joinWithSpace(before, text);
            if (landed !== after) liveSession.composer.setText(landed);
          }
          liveSession.composer.focus();
        } else if (!edited && liveSession.state.linear) {
          // Merge rescues trailing words the final decode dropped (#16
          // residual): the draft holds what was spoken, the final holds the
          // corrections - the merge keeps both.
          const merged = mergeWithDraft(liveSession.rendered, text);
          liveSession.composer.setText(assembleDraft(liveSession.baseline, merged));
          liveSession.composer.focus();
        } else {
          const current = liveSession.composer.text();
          const merged = mergeWithDraft(liveSession.rendered, text);
          const corrected = placeCorrection(current, liveSession.rendered, merged);
          if (corrected !== undefined && corrected !== current) {
            // Skip the write when the corrections changed nothing: setText
            // would reset the cursor for no reason.
            liveSession.composer.setText(corrected);
            liveSession.composer.focus();
          }
        }
        // Issue #29: keep the follow attached THROUGH the delivery write -
        // it is a queued store write the host renders asynchronously, so
        // detach one macrotask later and let the settle reveal land (the
        // final transcript's end becomes visible). Best-effort: if the
        // host renders later than the macrotask, the delivery reveal is
        // skipped - a documented residual; the next session re-attaches a
        // fresh instance. The handle is captured so a session started in
        // the meantime is never stopped by this timeout (stop() is
        // per-instance).
        const handle = follow;
        follow = undefined;
        setTimeout(() => handle?.stop(), 0);
      } else {
        composer.insert(text);
        composer.focus();
      }
    };

    const toggle = async (hold = false) => {
      if (busy) return;
      busy = true;
      try {
        await (recording ? finish(recording) : start(hold));
      } catch (err) {
        discard();
        // Issue #33: err.message is unbounded - fixed short title, the
        // message rides the wrapping description.
        notify({
          title: "Dictation error",
          description: err instanceof Error ? err.message : String(err),
          variant: "error",
        });
      } finally {
        busy = false;
      }
    };

    ctx.add(ComposerPill, {
      id: "status",
      show: (): ComposerPillView | undefined => {
        const current = status();
        if (current?.kind === "downloading")
          return { label: `Downloading ${current.what}…`, icon: "download" };
        if (current?.kind === "transcribing")
          return { label: "Transcribing…", icon: "pencil-line" };
        if (current?.kind !== "dictating") return undefined;
        return {
          label: `Listening ${formatElapsed(current.elapsed)}`,
          icon: current.heard ? "waveform" : "dash",
          tone: current.heard ? "success" : "warning",
          title: current.heard
            ? "The mic hears you. Click to stop, Esc to cancel"
            : "No sound from the mic. Click to stop, Esc to cancel",
          run: () => void toggle(),
        };
      },
    });

    // The visible cancel affordance (issue #14): one click discards the
    // session - the composer returns to the baseline exactly, nothing is
    // sent, no toast (spec #7, story 22; the palette command stays too).
    // Shown only while recording: during the final pass the transcript
    // still lands, so there is nothing left to cancel. Sorts after the
    // listening pill (ties keep contribution order) and before the intro
    // pill (order 1).
    ctx.add(ComposerPill, {
      id: "cancel",
      show: (): ComposerPillView | undefined =>
        status()?.kind === "dictating"
          ? {
              label: "Cancel",
              icon: "close",
              title: "Discard this recording - the text you had before stays",
              run: () => discard(),
            }
          : undefined,
    });

    ctx.add(ComposerPill, {
      id: "intro",
      order: 1,
      show: (): ComposerPillView | undefined =>
        status()?.kind === "dictating" && !ctx.stores.intro.value.seen
          ? {
              label: "Dictation settings",
              icon: "info",
              run: () => ctx.layout.settings("dictation"),
            }
          : undefined,
    });

    // In push-to-talk, the shortcut's keydown and keyup drive recording. Commands only fire on keydown.
    const release = () => {
      held = undefined;
      if (recording) void toggle();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // While dictating - or while the final pass is still running - a plain
      // Enter is blocked instead of sent: sending then would ship the composer
      // before the transcript lands. During the final pass the recording has
      // already stopped, so here it only blocks the send. The capture phase
      // keeps the host's own Enter handler off the composer. Shift+Enter stays
      // a newline, and Enter during an IME composition commits the composition.
      if (plainEnter(event)) {
        if (recording || busy) {
          event.preventDefault();
          event.stopPropagation();
          if (recording) void toggle();
          return;
        }
      }
      // A plain Escape while recording cancels the session (issue #14):
      // discard() restores the baseline exactly, sends nothing, toasts
      // nothing (spec #7, story 22). Only while recording - during the final
      // pass the transcript still lands, and any other time Escape belongs
      // to the host (dialogs, the palette and panels close on it), so the
      // key is never claimed outside the recording window. A push-to-talk
      // hold is no exception: the release that follows finds no recording
      // and no-ops (release()), so the cancelled session cannot resurrect.
      if (plainEscape(event) && recording) {
        event.preventDefault();
        event.stopPropagation();
        discard();
        return;
      }
      if (!settings().pushToTalk) return;
      if (event.repeat || !ctx.keybinds.matches(recordCommand, event)) return;
      held = event;
      if (!recording) void toggle(true);
    };
    // A key released while a modifier is held may not deliver its keyup, so a
    // released modifier also counts.
    const onKeyUp = (event: KeyboardEvent) => {
      if (!held) return;
      const modifier = MODIFIERS[event.key as keyof typeof MODIFIERS];
      if (event.code === held.code || (modifier && held[modifier])) release();
    };
    const onBlur = () => {
      if (held) release();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    });

    ctx.add(SettingsPage, {
      id: "dictation",
      title: "Dictation",
      icon: "waveform",
      entries: [
        {
          id: "dictation",
          title: "Dictation",
          description: "Voice dictation with Parakeet",
          keywords:
            "voice speech parakeet sherpa microphone input device auto-send push-to-talk live dictation",
        },
      ],
      render: () => (
        <SettingsView
          ui={ctx.ui}
          settings={ctx.stores.settings}
          keys={() => ctx.keybinds.keybind(recordCommand)}
          notify={(title, description) => notify({ title, description, variant: "success" })}
        />
      ),
    });

    ctx.add(Command, (): Command => ({
      id: "record",
      title: "Dictation: record / transcribe",
      section: "prompt",
      bind: "mod+d",
      editable: true,
      // The shortcut's own keydown runs first. In push-to-talk, it already handled the key.
      run: () => {
        setTimeout(() => {
          if (!held) void toggle();
        });
      },
    }));

    ctx.add(Command, (): Command => ({
      id: "cancel",
      title: "Dictation: cancel recording",
      section: "prompt",
      run: () => {
        if (recording) discard();
      },
    }));
  },

  main(ctx) {
    // Concurrent calls to the same download share one promise; a failure
    // clears it so the next attempt retries.
    let pendingRuntime: Promise<string> | undefined;
    let pendingModel: Promise<void> | undefined;

    ctx.provide(DictationIpc, {
      check: async () => {
        try {
          const runtime = findEngine() !== undefined;
          const model = findModelBundle() !== undefined;
          return {
            runtime,
            model,
            // Sizes only for what is missing: the dialogs show them, and a
            // failed lookup surfaces as a readable error the next attempt
            // retries (the memoized lookups clear themselves on failure).
            runtimeSize: runtime ? "" : await runtimeSize(),
            modelSize: model ? "" : await modelSize(),
          };
        } catch (err) {
          return {
            runtime: false,
            model: false,
            runtimeSize: "",
            modelSize: "",
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },

      downloadRuntime: async () => {
        pendingRuntime ??= downloadRuntime().finally(() => (pendingRuntime = undefined));
        await pendingRuntime;
      },

      downloadModel: async () => {
        pendingModel ??= downloadModel().finally(() => (pendingModel = undefined));
        await pendingModel;
      },

      // The final pass (ticket #9): trim trailing silence, ride the resident
      // server when it is alive (a sub-second decode, not a cold CLI load),
      // and fall back to the one-shot CLI spawn whenever the server is
      // unavailable. The window's ready() gates on presence, so the
      // missing-install case is a backstop with a readable message. Empty
      // text means nothing to transcribe: the window shows the "No speech
      // detected" toast.
      transcribe: async ({ wav }) => transcribeFinal(wav),

      // The live draft. start/stop never throw (a live hiccup must not break
      // dictation): start returns { ok, reason? } - ok=false runs the session
      // final-only with one toast; an utterance failure throws a readable
      // error the window toasts once and the final pass still delivers.
      startLiveServer: () => startLiveServer(),
      stopLiveServer: () => stopLiveServer(),
      transcribeUtterance: ({ samples, sampleRate }) =>
        transcribeUtterance({ samples, sampleRate }),
    });
  },
});

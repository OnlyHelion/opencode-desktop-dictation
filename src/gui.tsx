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
import { dedupeChunk } from "./chunks.ts";
import { type BrowsedFolder } from "./model-row.ts";
import { type Chunk, type Recording, record } from "./recorder.ts";
import {
  ensureChunkServer,
  findWhisperServer,
  stopChunkServer as stopServer,
  transcribeChunkServer,
} from "./server.ts";
import { SettingsView } from "./settings-page.tsx";
import {
  DEFAULT_SETTINGS,
  Settings,
  isModelPath,
  resolveLanguage,
  resolveModel,
} from "./settings.ts";
import {
  downloadModel,
  downloadRuntime,
  findModel,
  findWhisper,
  listModelFiles,
  modelSize,
  transcribe,
  whisperThreads,
} from "./whisper.ts";
import { MAX_SECONDS } from "./wav.ts";

// RMS above this counts as sound. Silence with noise suppression stays well below.
const SOUND_LEVEL = 0.01;
// How long the pill shows sound after the last sound.
const HEARD_MS = 1000;
const METER_MS = 100;
// How often the live-dictation tick looks for the next chunk. The recorder
// only hands out a chunk every HOP_MS (2 s), so this polls.
const LIVE_MS = 500;
const MODIFIERS = {
  Meta: "metaKey",
  Control: "ctrlKey",
  Alt: "altKey",
  Shift: "shiftKey",
} as const;

const formatElapsed = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

// Desktop hides the real defect behind a generic IPC message on err.cause, and the
// renderer log serializes nested objects shallowly ("[object Object]"), so flatten
// the error chain into one string before logging it. Bounded depth keeps cycles safe.
const dumpError = (err: unknown, depth = 6): string => {
  const walk = (value: unknown, left: number): string => {
    if (left <= 0 || value === null || typeof value !== "object") return String(value);
    if (value instanceof Error) {
      const cause = (value as Error & { cause?: unknown }).cause;
      const inner = cause === undefined ? "" : ` | cause: ${walk(cause, left - 1)}`;
      return `${value.name}: ${value.message}${inner}`;
    }
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([key, item]) => `${key}=${walk(item, left - 1)}`,
    );
    return `{${entries.join(", ")}}`;
  };
  return walk(err, depth);
};

type Status =
  | { kind: "dictating"; elapsed: number; heard: boolean }
  | { kind: "transcribing" }
  | { kind: "downloading"; what: string };

// One live-dictation session per recording. The composer text at start is the
// baseline; chunk transcripts compose into the draft; the composer shows
// baseline + draft until the final pass replaces it.
interface LiveSession {
  recording: Recording;
  // The composer captured when dictation started: every live write, and the
  // final replacement, go to this one.
  composer: Composer;
  baseline: string;
  draft: string;
  // True while a chunk transcription is in flight. The tick skips while busy,
  // so chunk() is not called and no hop is consumed; the next call covers a
  // wider window and dedupeChunk repairs the seam.
  busy: boolean;
  // Set by endLive() so an in-flight chunk never writes after finish()/cancel().
  done: boolean;
  // Chunk errors toast at most once per recording.
  toasted: boolean;
}

// Same shape for the final pass and each live chunk: a WAV plus the model and
// language to transcribe it with.
const TranscribeInput = Schema.Struct({
  wav: Schema.Uint8Array,
  model: Schema.String,
  language: Schema.String,
});

// One .bin file in a browsed folder, as listModelFiles() reports it.
const ModelFileInfo = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  size: Schema.Number,
});

const DictationIpc = Ipc.define({
  id: "opencode-dictation.whisper",
  methods: {
    check: {
      input: Schema.String,
      output: Schema.Struct({
        whisper: Schema.Boolean,
        model: Schema.Boolean,
        name: Schema.String,
        size: Schema.String,
        platform: Schema.String,
        error: Schema.optional(Schema.String),
      }),
    },
    download: { input: Schema.String },
    downloadRuntime: { output: Schema.String },
    // Browse… picks a folder, not a file: the native dialog refuses files over
    // 20 MB, so the main process lists the folder's .bin models instead.
    listModels: { input: Schema.String, output: Schema.Array(ModelFileInfo) },
    transcribe: { input: TranscribeInput, output: Schema.String },
    // Live dictation: one overlapping chunk at a time, same shape as transcribe.
    transcribeChunk: { input: TranscribeInput, output: Schema.String },
    // Resident whisper-server control for live chunks. Both return a boolean
    // the window ignores: any failure just means chunks fall back to the CLI
    // path, so dictation never breaks because of the server.
    startChunkServer: {
      input: Schema.Struct({ model: Schema.String, language: Schema.String }),
      output: Schema.Boolean,
    },
    stopChunkServer: { output: Schema.Boolean },
  },
});

export default Plugin.define({
  os: ["macos", "windows"],
  stores: {
    settings: Store.global(Settings, DEFAULT_SETTINGS),
    intro: Store.global(Schema.Struct({ seen: Schema.Boolean }), { seen: false }),
  },

  setup(ctx) {
    const whisper = ctx.main(DictationIpc);
    const settings = () => ctx.stores.settings.value;
    const recordCommand = `${ctx.id}.record`;
    // The keydown that holds the record shortcut, while it is held.
    let held: KeyboardEvent | undefined;
    let recording: Recording | undefined;
    let busy = false;
    let toast: ToastHandle | undefined;
    let meter: ReturnType<typeof setInterval> | undefined;
    let live: LiveSession | undefined;
    let liveTimer: ReturnType<typeof setInterval> | undefined;
    const [status, setStatus] = createSignal<Status>();

    const notify = (options: ToastOptions) => {
      toast?.dismiss();
      toast = ctx.toast.show(options);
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
        if (current.level() > SOUND_LEVEL) lastSound = now;
        setStatus({ kind: "dictating", elapsed: now - started, heard: now - lastSound < HEARD_MS });
      };
      tick();
      meter = setInterval(tick, METER_MS);
    };

    const endRecording = () => {
      if (recording && !ctx.stores.intro.value.seen) ctx.stores.intro.set({ seen: true });
      clearInterval(meter);
      meter = undefined;
      recording = undefined;
      setStatus(undefined);
    };

    // Stop the chunk timer and mark the session done, so an in-flight chunk
    // transcription never writes to the composer afterwards. Returns the
    // session for the final pass; undefined when not live-dictating.
    const endLive = (): LiveSession | undefined => {
      clearInterval(liveTimer);
      liveTimer = undefined;
      const session = live;
      live = undefined;
      if (session) session.done = true;
      // Fire-and-forget (endLive stays synchronous): the final pass runs on
      // the CLI path, and the next live session warms a fresh server. When no
      // session was live this is a no-op on the main side.
      void whisper.stopChunkServer().catch(() => {});
      return session;
    };

    const discard = () => {
      recording?.cancel();
      // Drop queued/in-flight live work and every composer write with it.
      endLive();
      endRecording();
      // Safety net for paths that never reached a live session; stopping a
      // server that is not running is a no-op.
      void whisper.stopChunkServer().catch(() => {});
    };

    onCleanup(discard);

    // One live-dictation tick: take the next chunk when the queue is idle.
    // While a chunk is in flight the tick skips entirely - chunk() is not
    // called, so the hop is not consumed and the next call covers a wider
    // window (dedupeChunk repairs the seam).
    const liveTick = (session: LiveSession) => {
      if (session.done || session.busy) return;
      const chunk = session.recording.chunk();
      if (!chunk) return;
      session.busy = true;
      void runChunk(session, chunk);
    };

    // Transcribe one chunk in the background and fold it into the draft.
    // Errors: toast at most once per recording, then keep going - a failed
    // chunk only costs its own words; the final pass still repairs the rest.
    const runChunk = async (session: LiveSession, chunk: Chunk) => {
      try {
        const { model, language } = settings();
        const text = await whisper.transcribeChunk({ wav: chunk.wav, model, language });
        // finish()/discard() may have landed while this chunk was in flight.
        if (session.done || !text) return;
        const added = dedupeChunk(session.draft, text);
        if (added === "") return;
        session.draft = session.draft === "" ? added : `${session.draft} ${added}`;
        // v1 limitation: setText overwrites any edits the user makes in the
        // composer mid-dictation. The final pass replaces the whole draft once.
        session.composer.setText(session.baseline + session.draft);
      } catch (err) {
        if (!session.toasted) {
          session.toasted = true;
          notify({ title: err instanceof Error ? err.message : String(err), variant: "error" });
        }
      } finally {
        session.busy = false;
      }
    };

    const recordKeys = () => ctx.keybinds.keybind(recordCommand).join("");

    // True when whisper-cli and the model are ready, after an optional download.
    const ready = async () => {
      const check = await whisper.check(settings().model);
      if (check.error) {
        notify({ title: check.error, variant: "error" });
        return false;
      }
      if (!check.whisper) {
        if (check.platform === "darwin") {
          notify({
            title: "whisper-cli not found",
            description: "Install it with: brew install whisper-cpp",
            variant: "error",
          });
          return false;
        }
        const downloaded = await ctx.dialogs.confirm({
          title: "Download the whisper.cpp runtime?",
          description:
            "Dictation needs whisper-cli. The official CPU build is downloaded once from GitHub releases, checksum-verified, and extracted into your local app data.",
          confirm: "Download",
        });
        if (!downloaded) return false;
        setStatus({ kind: "downloading", what: "whisper.cpp runtime" });
        try {
          await whisper.downloadRuntime();
        } finally {
          setStatus(undefined);
        }
        if (!(await whisper.check(settings().model)).whisper) {
          notify({
            title: "whisper-cli not found",
            description: "The runtime download finished but no usable binary appeared.",
            variant: "error",
          });
          return false;
        }
      }
      if (check.model) return true;
      const confirmed = await ctx.dialogs.confirm({
        title: "Download the speech model?",
        description: `Dictation needs the ${check.name} whisper model (${check.size}). It is downloaded once from Hugging Face.`,
        confirm: "Download",
      });
      if (!confirmed) return false;
      setStatus({ kind: "downloading", what: `speech model (${check.size})` });
      try {
        await whisper.download(check.name);
      } finally {
        setStatus(undefined);
      }
      return true;
    };

    const start = async (hold: boolean) => {
      const composer = ctx.screen.current()?.composer;
      if (!composer) {
        notify({ title: "Open a session first", variant: "error" });
        return;
      }
      if (!(await ready())) return;
      recording = await record();
      if (hold && !held) {
        discard();
        notify({ title: `Hold ${recordKeys()} while you talk` });
        return;
      }
      toast?.dismiss();
      startMeter(recording);
      // Live dictation is opt-in and only starts with this recording. With
      // the toggle off nothing below runs and behavior is exactly as before.
      if (settings().liveDictation) {
        const session: LiveSession = {
          recording,
          composer,
          baseline: composer.text(),
          draft: "",
          busy: false,
          done: false,
          toasted: false,
        };
        live = session;
        liveTimer = setInterval(() => liveTick(session), LIVE_MS);
        // Warm the resident whisper-server so its model load overlaps the
        // first seconds of speech. Fire-and-forget: the result is ignored
        // because chunks fall back to the CLI path when the server is not up.
        const { model, language } = settings();
        void whisper.startChunkServer({ model, language }).catch(() => {});
      }
    };

    const finish = async (current: Recording) => {
      // End live dictation first: the chunk timer stops and any in-flight
      // chunk is forbidden to write to the composer (session.done).
      const liveSession = endLive();
      endRecording();
      setStatus({ kind: "transcribing" });
      let text: string;
      try {
        const { model, language } = settings();
        text = await whisper.transcribe({ wav: await current.stop(), model, language });
      } catch (err) {
        // The server log only sees calls that arrive; a rejection here means the
        // window-side or IPC side failed. renderer.log is the place to look.
        console.error("[dictation] final pass failed", dumpError(err));
        throw err;
      } finally {
        setStatus(undefined);
      }
      if (!text) {
        // The final pass heard nothing: in live mode the draft is already in
        // the composer, so keep it instead of claiming no speech.
        if (liveSession?.draft) return;
        notify({ title: "No speech detected" });
        return;
      }
      const composer = ctx.screen.current()?.composer;
      const session = ctx.sessions.current();
      if (!composer || !session) {
        await ctx.system.copy(text);
        notify({ title: "No session open: transcript copied to clipboard" });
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
        return;
      }
      if (liveSession) {
        // Replace the live draft with the final transcript instead of
        // appending: the final pass repairs the chunk seams. The write goes to
        // the composer the draft went to, captured when dictation started.
        liveSession.composer.setText(liveSession.baseline + text);
        liveSession.composer.focus();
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
        console.error("[dictation] dictation failed", dumpError(err));
        discard();
        notify({ title: err instanceof Error ? err.message : String(err), variant: "error" });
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
        const keys = recordKeys();
        const hint = keys
          ? ` · ${settings().pushToTalk ? `Release ${keys}` : keys} or Enter to stop`
          : " · Enter to stop";
        return {
          label: `Dictating ${formatElapsed(current.elapsed)}${hint}`,
          icon: current.heard ? "waveform" : "dash",
          tone: current.heard ? "success" : "warning",
          title: current.heard ? "The mic hears you. Click to stop" : "No sound from the mic",
          run: () => void toggle(),
        };
      },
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
      // While dictating - or while the final pass is still running - a plain Enter
      // stops the session instead of sending: sending then would ship the raw draft
      // and skip the cleanup pass that repairs the chunk seams. The capture phase
      // keeps the host's own Enter handler off the composer. Shift+Enter stays a
      // newline, and Enter during an IME composition commits the composition.
      if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.isComposing
      ) {
        if (recording || busy) {
          event.preventDefault();
          event.stopPropagation();
          if (recording) void toggle();
          return;
        }
      }
      if (!settings().pushToTalk) return;
      if (event.repeat || !ctx.keybinds.matches(recordCommand, event)) return;
      held = event;
      if (!recording) void toggle(true);
    };
    // macOS sends no keyup for a key released while ⌘ is down, so a released modifier also counts.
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

    // The Browse button behind the Model row. Desktop's native file dialog
    // refuses selections over 20 MB (its attachment limit), which every whisper
    // model exceeds, so Browse picks a FOLDER and the main process lists the
    // .bin files inside it for a second pick in the settings row. Cancelled
    // folders resolve to undefined; a failed listing toasts and resolves to the
    // folder with no files, so the row still says where it looked.
    // Hidden on web, where ctx.desktop does not exist.
    const browse = (() => {
      // Captured in a local: ctx.desktop's narrowing does not survive the closure.
      const desktop = ctx.desktop;
      if (!desktop) return undefined;
      return async (): Promise<BrowsedFolder | undefined> => {
        let folder: string | undefined;
        try {
          [folder] = await desktop.pick({
            directory: true,
            title: "Choose the folder with your whisper models",
          });
        } catch (err) {
          // Desktop wraps handler failures in a generic message and hides the real
          // defect on err.cause; renderer console lines land in the app's
          // renderer.log, so dump the whole chain there before guiding the user.
          console.error("[dictation] folder picker failed", dumpError(err));
          notify({
            title: "Could not pick a model folder",
            description: `${err instanceof Error ? err.message : String(err)}. You can type the model file path in the field instead.`,
            variant: "error",
          });
          return undefined;
        }
        if (folder === undefined) return undefined;
        try {
          // The row heads its list with the folder's name, so the path travels with
          // the files rather than being read back out of one of their paths.
          return { folder, files: await whisper.listModels(folder) };
        } catch (err) {
          console.error("[dictation] model folder listing failed", dumpError(err));
          notify({
            title: "Could not list the folder",
            // The usual cause right after an update: the window already runs the new
            // bundle while the server-side plugin still serves the old method set.
            description: `${err instanceof Error ? err.message : String(err)}. Restart Desktop if this persists.`,
            variant: "error",
          });
          return { folder, files: [] };
        }
      };
    })();

    ctx.add(SettingsPage, {
      id: "dictation",
      title: "Dictation",
      icon: "waveform",
      entries: [
        {
          id: "dictation",
          title: "Dictation",
          description: "Voice dictation with whisper.cpp",
          keywords: "voice speech whisper microphone auto-send push-to-talk model language",
        },
      ],
      render: () => (
        <SettingsView
          ui={ctx.ui}
          system={ctx.system}
          settings={ctx.stores.settings}
          keys={() => ctx.keybinds.keybind(recordCommand)}
          browse={browse}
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
    const log = (level: "debug" | "info", message: string) =>
      ctx.log.write(level, `[dictation] ${message}`);
    let downloading: Promise<void> | undefined;

    // The whisper-cli transcription path, with resolved inputs. Shared by the
    // final pass and by the live-chunk fallback (no server binary, or the
    // server failed for this chunk), so resolution happens once per call.
    const transcribeViaCli = async (
      wav: Uint8Array,
      resolved: { modelFile: string; binary: string; language: string },
      what: string,
    ) => {
      const started = Date.now();
      const text = await transcribe(wav, {
        binary: resolved.binary,
        model: resolved.modelFile,
        language: resolved.language,
      });
      log("info", `Transcribed ${what}: ${wav.length} bytes in ${Date.now() - started} ms`);
      return text;
    };

    // The final pass always runs whisper-cli (never the resident server):
    // resolve the settings names to files, then hand off. `what` labels the
    // debug log line.
    const runTranscribe = async (
      wav: Uint8Array,
      model: string,
      language: string,
      what: string,
    ) => {
      const modelFile = findModel(resolveModel(model));
      const binary = findWhisper();
      if (!modelFile || !binary) throw new Error("Speech model or whisper-cli missing");
      return transcribeViaCli(
        wav,
        { modelFile, binary, language: resolveLanguage(language) },
        what,
      );
    };

    ctx.provide(DictationIpc, {
      check: async (name) => {
        try {
          const model = resolveModel(name);
          const found = findModel(model) !== undefined;
          // A browsed path that no longer exists is a settings problem, not a
          // missing download: name/size would offer a Hugging Face download of
          // the wrong file, so report it as an error instead.
          if (!found && isModelPath(model)) throw new Error(`Model file not found: ${model}`);
          return {
            whisper: findWhisper() !== undefined,
            model: found,
            name: model,
            size: found ? "" : await modelSize(model),
            platform: process.platform,
          };
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          return {
            whisper: false,
            model: false,
            name: "",
            size: "",
            platform: process.platform,
            error,
          };
        }
      },

      downloadRuntime: async () => {
        const binary = await downloadRuntime();
        log("info", `Installed the whisper.cpp runtime at ${binary}`);
        return binary;
      },

      listModels: async (dir) => listModelFiles(dir),

      download: async (name) => {
        const model = resolveModel(name);
        // A browsed model is a local file, not a Hugging Face name: there is
        // nothing to download for it. check() already errors before ready()
        // could offer a download, so this is a guard against a direct call.
        if (isModelPath(model)) throw new Error(`Cannot download a local model file: ${model}`);
        downloading ??= downloadModel(model)
          .then(() => log("info", `Downloaded model ${model}`))
          .finally(() => (downloading = undefined));
        await downloading;
      },

      transcribe: async ({ wav, model, language }) => runTranscribe(wav, model, language, "final"),

      // Live chunks prefer the resident whisper-server (the model stays
      // loaded across chunks); the final pass never takes this path. A server
      // failure drops this chunk to the CLI path, and the module stays poisoned
      // for the rest of the session (server.ts already killed the slot), so
      // later chunks go straight to CLI instead of stalling the queue on a
      // retry. The window's endLive()/discard() stopChunkServer() resets it
      // for the next session.
      transcribeChunk: async ({ wav, model, language }) => {
        const modelFile = findModel(resolveModel(model));
        const binary = findWhisper();
        if (!modelFile || !binary) throw new Error("Speech model or whisper-cli missing");
        const resolvedLanguage = resolveLanguage(language);
        const serverBinary = findWhisperServer();
        if (serverBinary !== undefined) {
          try {
            const started = Date.now();
            await ensureChunkServer({
              binary: serverBinary,
              model: modelFile,
              language: resolvedLanguage,
              threads: whisperThreads(),
            });
            const text = await transcribeChunkServer(wav);
            // Info level so opencode.log records which path served the chunk and
            // how long it took: the first chunk of a session includes the server
            // start + model load, later ones are inference only.
            log("info", `chunk via server in ${Date.now() - started} ms`);
            return text;
          } catch (err) {
            // No stopServer() here on purpose: it would clear the poison and
            // make every later chunk retry (and stall on) a broken server.
            const reason = err instanceof Error ? err.message : String(err);
            log("info", `chunk via cli (${reason})`);
          }
        }
        return transcribeViaCli(wav, { modelFile, binary, language: resolvedLanguage }, "chunk");
      },

      // Warm-up for a live session: the window fires this and ignores the
      // result. false on any failure (no server binary, no model, invalid
      // settings) just means chunks fall back to the CLI path - never throw.
      startChunkServer: async ({ model, language }) => {
        try {
          const serverBinary = findWhisperServer();
          const modelFile = findModel(resolveModel(model));
          if (serverBinary === undefined || modelFile === undefined) return false;
          await ensureChunkServer({
            binary: serverBinary,
            model: modelFile,
            language: resolveLanguage(language),
            threads: whisperThreads(),
          });
          return true;
        } catch {
          return false;
        }
      },

      // Clears the slot and the poison flag; safe to call anytime, so it
      // cannot throw and the window never needs the boolean it gets back.
      stopChunkServer: () => {
        stopServer();
        return true;
      },
    });
  },
});

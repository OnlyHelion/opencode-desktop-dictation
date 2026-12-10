import { Schema } from "effect";
import { createSignal, onCleanup } from "solid-js";
import {
  Command,
  ComposerPill,
  type ComposerPillView,
  Ipc,
  Plugin,
  SettingsPage,
  Store,
  type ToastHandle,
  type ToastOptions,
} from "@opencode/plugin/gui";
import { type Recording, record } from "./recorder.ts";
import {
  downloadModel,
  downloadRuntime,
  findEngine,
  findModelBundle,
  modelSize,
  parakeetThreads,
  runtimeSize,
  transcribe,
} from "./parakeet.ts";
import { SettingsView } from "./settings-page.tsx";
import { DEFAULT_SETTINGS, Settings, resolveInputDeviceId } from "./settings.ts";
import { MAX_SECONDS, SOUND_LEVEL } from "./wav.ts";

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

const formatElapsed = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

type Status =
  | { kind: "dictating"; elapsed: number; heard: boolean }
  | { kind: "transcribing" }
  | { kind: "downloading"; what: string };

// One recording in, one transcript out: the final pass carries only the wav.
const TranscribeInput = Schema.Struct({
  wav: Schema.Uint8Array,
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
  id: "opencode-dictation.parakeet",
  methods: {
    check: { output: CheckOutput },
    downloadRuntime: {},
    downloadModel: {},
    transcribe: { input: TranscribeInput, output: Schema.String },
  },
});

export default Plugin.define({
  os: ["windows"],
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

    const discard = () => {
      recording?.cancel();
      endRecording();
    };

    onCleanup(discard);

    const recordKeys = () => ctx.keybinds.keybind(recordCommand).join("");

    // True when the engine runtime and the speech model are ready, after
    // optional confirmed downloads. Each download is asked for once, shows its
    // size, and runs behind a progress pill. A decline or a failed download
    // stops gracefully with a clear message; the next attempt retries (a
    // failed lookup or extraction leaves nothing behind to trip it up).
    const ready = async () => {
      const check = await engine.check();
      if (check.error) {
        notify({ title: check.error, variant: "error" });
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
        notify({ title: "Open a session first", variant: "error" });
        return;
      }
      if (!(await ready())) return;
      // Pin the recording to the chosen mic, if any; a stale deviceId falls
      // back to the default mic with a toast instead of failing.
      const deviceId = resolveInputDeviceId(settings().inputDeviceId);
      recording = await record({
        deviceId: deviceId || undefined,
        onFallback: (message) => notify({ title: message }),
      });
      if (hold && !held) {
        discard();
        notify({ title: `Hold ${recordKeys()} while you talk` });
        return;
      }
      toast?.dismiss();
      startMeter(recording);
    };

    const finish = async (current: Recording) => {
      endRecording();
      setStatus({ kind: "transcribing" });
      let text: string;
      try {
        text = await engine.transcribe({ wav: await current.stop() });
      } finally {
        setStatus(undefined);
      }
      if (!text) {
        // The final pass heard nothing: digital silence decodes to empty text
        // (verified against the engine), so this is the no-speech case.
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
      composer.insert(text);
      composer.focus();
    };

    const toggle = async (hold = false) => {
      if (busy) return;
      busy = true;
      try {
        await (recording ? finish(recording) : start(hold));
      } catch (err) {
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
        return {
          label: `Listening ${formatElapsed(current.elapsed)}`,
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
      // While dictating - or while the final pass is still running - a plain
      // Enter is blocked instead of sent: sending then would ship the composer
      // before the transcript lands. During the final pass the recording has
      // already stopped, so here it only blocks the send. The capture phase
      // keeps the host's own Enter handler off the composer. Shift+Enter stays
      // a newline, and Enter during an IME composition commits the composition.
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

      // The final pass. The window's ready() gates on presence, so the
      // missing-install case is a backstop with a readable message.
      transcribe: async ({ wav }) => {
        const binary = findEngine();
        const modelDir = findModelBundle();
        if (binary === undefined || modelDir === undefined)
          throw new Error("Dictation engine or speech model missing");
        return transcribe(wav, { binary, modelDir, threads: parakeetThreads() });
      },
    });
  },
});

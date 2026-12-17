// Seam 2: the plugin halves driven against fake hosts (spec #45's story 37).
// The window half's dictation lifecycle and the app half's engine path are
// observed through what the halves DO to their fake hosts: the commands and
// pills they register, the services they call, the processes they spawn.
//
// The halves load through testutil/load-half.ts (the host's evaluation
// pattern: CommonJS in a vm context, injected require). The load-path pins
// live in test/plugin-halves.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";
import { loadHalf } from "../testutil/load-half.ts";

// The host library: defineWindow/defineApp capture their setup functions.
function fakePluginLibrary() {
  const captured: { window?: (ctx: unknown) => void; app?: (ctx: unknown) => void } = {};
  return {
    captured,
    library: {
      contract: "1.21",
      defineWindow: (setup: (ctx: unknown) => void) => {
        captured.window = setup;
        return { __opencodeBrand: "PluginHalf" };
      },
      defineApp: (setup: (ctx: unknown) => void) => {
        captured.app = setup;
        return { __opencodeBrand: "PluginHalf" };
      },
    },
  };
}

// A minimal ScriptSignal stand-in.
function fakeSignal<T>() {
  const callbacks: ((...args: T[]) => void)[] = [];
  return {
    callbacks,
    Connect: (cb: (...args: T[]) => void) => {
      callbacks.push(cb);
      return { Connected: true, Disconnect: () => {} };
    },
    Once: (cb: (...args: T[]) => void) => {
      callbacks.push(cb);
      return { Connected: true, Disconnect: () => {} };
    },
    Wait: () => Promise.resolve(undefined as T),
    Fire: (...args: T[]) => {
      for (const cb of callbacks) cb(...args);
    },
    Version: () => callbacks.length,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---------------------------------------------------------------------------
// The app half: the Contracts-provided transcription path.
// ---------------------------------------------------------------------------

interface SpawnCall {
  program: string;
  args: string[];
  stdin?: string;
  timeout?: number;
}

interface FakeProcess {
  calls: SpawnCall[];
  service: { RunAsync: (spec: Record<string, unknown>) => Promise<Record<string, unknown>> };
  engineCalls: () => SpawnCall[];
}

const WIN_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const ENGINE =
  "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\sherpa\\bin\\sherpa-onnx-offline.exe";
const MODELS = "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\models";
const TEMP_DIR = "C:\\Users\\t\\AppData\\Local\\Temp\\plugin-data";

const base64 = loadGuiModule<{ encode(bytes: Uint8Array): string; decode(t: string): Uint8Array }>(
  "base64.js",
);
const utf8 = loadGuiModule<{ encode(t: string): Uint8Array; decode(b: Uint8Array): string }>(
  "utf8.js",
);

// Builds a host-shaped RIFF/WAVE (with a LIST chunk) of int16 samples.
function hostWav(samples: number[]): Uint8Array {
  const dataBytes = samples.length * 2;
  const body = 12 + 8 + 16 + 8 + dataBytes;
  const out = new Uint8Array(12 + body);
  const view = new DataView(out.buffer);
  let cursor = 0;
  const ascii = (text: string) => {
    for (let i = 0; i < text.length; i++) out[cursor++] = text.charCodeAt(i);
  };
  const u32 = (value: number) => {
    view.setUint32(cursor, value, true);
    cursor += 4;
  };
  const u16 = (value: number) => {
    view.setUint16(cursor, value, true);
    cursor += 2;
  };
  ascii("RIFF");
  u32(body);
  ascii("WAVE");
  ascii("LIST");
  u32(4);
  ascii("INFO");
  ascii("fmt ");
  u32(16);
  u16(1);
  u16(1);
  u32(16000);
  u32(32000);
  u16(2);
  u16(16);
  ascii("data");
  u32(dataBytes);
  for (const sample of samples) {
    view.setInt16(cursor, Math.round(sample * 32768), true);
    cursor += 2;
  }
  return out;
}

// The happy-path spawn answers: writers succeed, the tokens read returns a
// tiny vocab, the facts query answers root + cores, the engine one JSON line.
const defaultScript = (call: SpawnCall): Record<string, unknown> => {
  const command = call.args.join(" ");
  if (call.stdin !== undefined) return { ok: true, code: 0, stdout: "", stderr: "" };
  if (command.includes("ReadAllBytes")) {
    return { ok: true, code: 0, stdout: base64.encode(utf8.encode("<unk> 0\n▁b 1\n")), stderr: "" };
  }
  if (command.includes("LOCALAPPDATA")) {
    return { ok: true, code: 0, stdout: "C:\\Users\\t\\AppData\\Local\n8\n16\n", stderr: "" };
  }
  return { ok: true, code: 0, stdout: '{"text": "hello world"}\n', stderr: "" };
};

// The scripted Process service: routes each spawn by its shape and records
// every call.
function fakeProcess(
  script: (call: SpawnCall) => Record<string, unknown> = defaultScript,
): FakeProcess {
  const calls: SpawnCall[] = [];
  return {
    calls,
    engineCalls: () => calls.filter((call) => call.program.endsWith("sherpa-onnx-offline.exe")),
    service: {
      RunAsync: async (spec: Record<string, unknown>) => {
        const call: SpawnCall = {
          program: String(spec.program),
          args: (spec.args as string[]) ?? [],
          stdin: spec.stdin as string | undefined,
          timeout: spec.timeout as number | undefined,
        };
        calls.push(call);
        return script(call);
      },
    },
  };
}

interface TranscribeApi {
  transcribe: (
    wavB64: string,
  ) => Promise<{ ok: true; text: string } | { ok: false; message: string }>;
}

interface AppHarness {
  ctx: Record<string, unknown>;
  process: FakeProcess;
  provisions: { id: string; value: unknown }[];
  provided: { id: string; value: TranscribeApi };
}

function fakeAppContext(process: FakeProcess, platform = "windows") {
  const provisions: { id: string; value: unknown }[] = [];
  const ctx = {
    id: "opencode-desktop-dictation",
    half: "app",
    contract: "1.21",
    options: {},
    CreateSignal: () => fakeSignal(),
    GetService: (name: string) => {
      if (name === "Contracts") {
        return {
          Provide: (id: string, value: unknown) => {
            provisions.push({ id, value });
            return { Withdraw: () => {}, Refresh: () => {} };
          },
        };
      }
      if (name === "Process") return process.service;
      if (name === "App") {
        return { Platform: platform, TempDir: () => TEMP_DIR };
      }
      if (name === "System") {
        return { RandomId: () => "uuid-1", Now: () => 0 };
      }
      throw new Error(`unexpected service: ${name}`);
    },
  };
  return {
    ctx,
    process,
    provisions,
    getProvided: () =>
      provisions.find((p) => p.id === "opencode-desktop-dictation.transcribe") as
        | { id: string; value: TranscribeApi }
        | undefined,
  };
}

function runAppHalf(
  process: FakeProcess,
  platform = "windows",
  globals: Record<string, unknown> = {},
): AppHarness {
  const { captured, library } = fakePluginLibrary();
  loadHalf("app.js", { "@opencode/plugin": library }, globals);
  const { ctx, process: fake, provisions, getProvided } = fakeAppContext(process, platform);
  captured.app?.(ctx);
  const provided = getProvided();
  assert.ok(provided, "the app half must Provide the contract");
  return { ctx, process: fake, provisions, provided };
}

test("the app half provides the transcription contract under the plugin id", () => {
  const harness = runAppHalf(fakeProcess());
  assert.equal(harness.provided.id, "opencode-desktop-dictation.transcribe");
  assert.equal(typeof harness.provided.value.transcribe, "function");
});

test("a captured buffer decodes through the one-shot CLI against the legacy assets", async () => {
  const process = fakeProcess();
  const harness = runAppHalf(process);
  const speech = Array.from({ length: 16000 }, () => 0.5); // 1 s at 0.5
  const result = await harness.provided.value.transcribe(base64.encode(hostWav(speech)));
  assert.deepEqual({ ...result }, { ok: true, text: "hello world" });

  // One host-facts query, one tokens read, three file writes, one engine run.
  assert.equal(process.engineCalls().length, 1);
  const engine = process.engineCalls()[0];
  assert.equal(engine.program, ENGINE);
  assert.deepEqual(
    [...engine.args],
    [
      "--print-args=false",
      `--tokens=${MODELS}\\tokens.txt`,
      `--encoder=${MODELS}\\encoder.int8.onnx`,
      `--decoder=${MODELS}\\decoder.int8.onnx`,
      `--joiner=${MODELS}\\joiner.int8.onnx`,
      "--model-type=nemo_transducer",
      "--num-threads=8",
      "--decoding-method=modified_beam_search",
      "--modeling-unit=bpe",
      `--bpe-vocab=${TEMP_DIR}\\bpe.vocab`,
      `--hotwords-file=${TEMP_DIR}\\hints.txt`,
      "--hotwords-score=2.5",
      `${TEMP_DIR}\\rec-uuid-1.wav`,
    ],
  );

  // The WAV that reached the writer is the prepared one: canonical header,
  // the whole second kept, and levelled (raw 0.5 would encode as 16383).
  const wavWrites = process.calls.filter((call) => call.stdin !== undefined);
  const recording = wavWrites.find(
    (call) => call.program === WIN_POWERSHELL && call.args.join(" ").includes("rec-uuid-1.wav"),
  );
  assert.ok(recording, "the recording must be written through the profile writer");
  const bytes = base64.decode(recording.stdin as string);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number) =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  assert.equal(ascii(0), "RIFF");
  assert.equal(ascii(8), "WAVE");
  assert.equal(view.getUint32(40, true), 32000, "one second of samples kept");
  const peak = Math.max(
    ...Array.from({ length: 16000 }, (_, i) => Math.abs(view.getInt16(44 + i * 2, true))),
  );
  assert.ok(peak > 20000, `levelling must lift the 0.5 speech (peak ${peak})`);
});

test("the host facts, the tokens read and the hint files are cached per process", async () => {
  const process = fakeProcess();
  const harness = runAppHalf(process);
  const speech = base64.encode(hostWav(Array.from({ length: 16000 }, () => 0.5)));
  await harness.provided.value.transcribe(speech);
  // The trace log's appends are not dictation spawns; the pin counts the
  // engine path only (and the tracer's own path query rides at setup).
  const dictationSpawns = (p: FakeProcess) =>
    p.calls.filter((call) => !call.args.join(" ").includes("AppendAllText"));
  const afterFirst = dictationSpawns(process).length;
  await harness.provided.value.transcribe(speech);
  // The second utterance spawns only the recording writer and the engine.
  assert.equal(dictationSpawns(process).length - afterFirst, 2);
  assert.equal(process.engineCalls().length, 2);
});

test("a silent recording is no-speech: empty text, no engine spawn", async () => {
  const process = fakeProcess();
  const harness = runAppHalf(process);
  const result = await harness.provided.value.transcribe(
    base64.encode(hostWav(Array.from({ length: 16000 }, () => 0))),
  );
  assert.deepEqual({ ...result }, { ok: true, text: "" });
  assert.equal(process.engineCalls().length, 0, "the engine must not spawn for no-speech");
});

test("an engine that cannot start surfaces a readable missing-engine error", async () => {
  const process = fakeProcess((call) => {
    const fallback = defaultScript(call);
    if (call.program.endsWith("sherpa-onnx-offline.exe")) {
      return { ok: false, code: undefined, stdout: "", stderr: "", error: "program not found" };
    }
    return fallback;
  });
  const harness = runAppHalf(process);
  const result = await harness.provided.value.transcribe(
    base64.encode(hostWav(Array.from({ length: 16000 }, () => 0.5))),
  );
  assert.equal(result.ok, false);
  assert.ok(result.message.includes("not found"), result.message);
  assert.ok(result.message.includes("sherpa-onnx-offline.exe"), result.message);
});

test("an engine failure quotes its last readable stderr line", async () => {
  const process = fakeProcess((call) => {
    if (call.program.endsWith("sherpa-onnx-offline.exe")) {
      return {
        ok: false,
        code: 1,
        stdout: "",
        stderr: "config dump\nStarted\n\u001b[1;31monnxruntime error: bad shape\u001b[m\n",
      };
    }
    return defaultScript(call);
  });
  const harness = runAppHalf(process);
  const result = await harness.provided.value.transcribe(
    base64.encode(hostWav(Array.from({ length: 16000 }, () => 0.5))),
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, "onnxruntime error: bad shape");
});

test("a decode timeout is its own readable message", async () => {
  const process = fakeProcess((call) => {
    if (call.program.endsWith("sherpa-onnx-offline.exe")) {
      return { ok: false, code: undefined, stdout: "", stderr: "", timedOut: true };
    }
    return defaultScript(call);
  });
  const harness = runAppHalf(process);
  const result = await harness.provided.value.transcribe(
    base64.encode(hostWav(Array.from({ length: 16000 }, () => 0.5))),
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, "Transcription timed out");
});

test("garbage input is a readable failure, never a crash", async () => {
  const harness = runAppHalf(fakeProcess());
  const result = await harness.provided.value.transcribe("not base64 !!");
  assert.equal(result.ok, false);
  assert.equal(typeof result.message, "string");
  assert.ok(result.message.length > 0);
});

test("the app half yields between chunks on a cap-scale buffer", async () => {
  // The host aborts synchronous stretches over 250 ms ("The program ran
  // longer than 250 ms without awaiting."). A 30 s recording decodes as
  // ~1.3 MB of base64 and prepares four passes over 480 k samples - the
  // transcribe path must yield between chunks, and the fake sandbox timer
  // records every one.
  let yields = 0;
  const fakeSetTimeout = (cb: () => void) => {
    yields++;
    cb();
    return 0;
  };
  const process = fakeProcess();
  const harness = runAppHalf(process, "windows", { setTimeout: fakeSetTimeout });
  const samples = Array.from({ length: 30 * 16000 }, () => 0.5);
  const result = await harness.provided.value.transcribe(base64.encode(hostWav(samples)));
  assert.deepEqual({ ...result }, { ok: true, text: "hello world" });
  assert.equal(process.engineCalls().length, 1);
  assert.ok(yields >= 2, `the transcribe path must yield between chunks (saw ${yields})`);
  // The prepared WAV's stdin rides in full: ~1.28 MB of chunked base64.
  const wavWrite = process.calls.find(
    (call) => call.stdin !== undefined && call.args.join(" ").includes("rec-"),
  );
  assert.ok(wavWrite, "the recording write must have happened");
  assert.ok(
    (wavWrite.stdin?.length ?? 0) > 1_000_000,
    `the writer's stdin must carry the full buffer (saw ${wavWrite.stdin?.length})`,
  );
});

// ---------------------------------------------------------------------------
// The window half: the dictation session lifecycle against a fake host.
// ---------------------------------------------------------------------------

interface FakeCapture {
  startCalls: unknown[];
  result: unknown;
  throwOnStart?: Error;
  stopCount: () => number;
  isCancelled: () => boolean;
  setRecording: (recording: boolean) => void;
  level: ReturnType<typeof fakeSignal<number>>;
  handle: Record<string, unknown>;
}

function fakeCapture(wavBytes: Uint8Array): FakeCapture {
  const level = fakeSignal<number>();
  let recording = true;
  let cancelled = false;
  let stops = 0;
  const handle: Record<string, unknown> = {
    StopAsync: async () => {
      stops++;
      return wavBytes;
    },
    Cancel: () => {
      cancelled = true;
      recording = false;
    },
    Recording: () => recording,
    Level: level,
  };
  return {
    startCalls: [],
    // The default capture result is the handle itself; the unavailable-mic
    // test overrides it with null.
    result: handle,
    stopCount: () => stops,
    isCancelled: () => cancelled,
    setRecording: (value: boolean) => {
      recording = value;
    },
    level,
    handle,
  };
}

interface FakeClock {
  now: () => number;
  globals: Record<string, unknown>;
  tick: (ms: number) => void;
  intervals: { id: number; ms: number; alive: boolean }[];
}

function fakeClock(): FakeClock {
  let now = 1_000_000;
  const intervals: { id: number; ms: number; cb: () => void; alive: boolean }[] = [];
  let nextId = 1;
  return {
    now: () => now,
    globals: {
      setInterval: (cb: () => void, ms: number) => {
        const id = nextId++;
        intervals.push({ id, ms, cb, alive: true });
        return id;
      },
      clearInterval: (id: number) => {
        const found = intervals.find((it) => it.id === id);
        if (found) found.alive = false;
      },
    },
    tick: (ms: number) => {
      now += ms;
      for (const it of intervals) {
        if (!it.alive) continue;
        const times = Math.max(1, Math.floor(ms / it.ms));
        for (let k = 0; k < times; k++) it.cb();
      }
    },
    intervals,
  };
}

interface ComposerState {
  active: boolean;
  insertText: string[];
  setText: string[];
  focus: number;
}

interface ToastState {
  infos: [string, string | undefined][];
  errors: [string, string | undefined][];
}

// The contribution shapes the window half registers (CommandSpec /
// ComposerPillSpec, the fields the tests read).
interface RegisteredCommand {
  id: string;
  title?: string;
  description?: string;
  bind?: string;
  editable?: boolean;
  hidden?: boolean;
  run: (...args: unknown[]) => unknown;
}

interface RegisteredPill {
  id: string;
  show?: (props: unknown) => unknown;
  run?: (props: unknown) => void;
}

interface WindowHarness {
  commands: RegisteredCommand[];
  pills: RegisteredPill[];
  audio: FakeCapture;
  clock: FakeClock;
  composer: ComposerState;
  toast: ToastState;
  copied: string[];
  contractsUsed: string[];
  command: (id: string) => RegisteredCommand;
  statusPill: RegisteredPill;
  show: () => unknown;
  setEngineApi: (api: unknown) => void;
}

function runWindowHalf(
  capture: FakeCapture,
  clock: FakeClock,
  engineApi: unknown,
  extraGlobals: Record<string, unknown> = {},
): WindowHarness {
  const { captured, library } = fakePluginLibrary();
  loadHalf("init.js", { "@opencode/plugin": library }, { ...clock.globals, ...extraGlobals });
  const commands: RegisteredCommand[] = [];
  const pills: RegisteredPill[] = [];
  const composer: ComposerState = { active: true, insertText: [], setText: [], focus: 0 };
  const toast: ToastState = { infos: [], errors: [] };
  const copied: string[] = [];
  const contractsUsed: string[] = [];
  let api = engineApi;
  const ctx = {
    id: "opencode-desktop-dictation",
    half: "window",
    contract: "1.21",
    options: {},
    CreateSignal: () => fakeSignal(),
    GetService: (name: string) => {
      switch (name) {
        case "Audio":
          return {
            StartCaptureAsync: async (opts: unknown) => {
              capture.startCalls.push(opts);
              if (capture.throwOnStart !== undefined) throw capture.throwOnStart;
              return capture.result;
            },
          };
        case "Composer":
          return {
            Active: () => composer.active,
            InsertText: (text: string) => composer.insertText.push(text),
            SetText: (text: string) => composer.setText.push(text),
            Focus: () => composer.focus++,
          };
        case "Toast":
          return {
            Info: (title: string, description?: string) => toast.infos.push([title, description]),
            Error: (title: string, description?: string) => toast.errors.push([title, description]),
          };
        case "Contracts":
          return {
            Use: (id: string) => {
              contractsUsed.push(id);
              return {
                State: () => "active",
                Get: () => api,
                Generation: () => 1,
                Changed: fakeSignal(),
              };
            },
          };
        case "System":
          return {
            Now: () => clock.now(),
            CopyText: (text: string) => copied.push(text),
            RandomId: () => "uuid-1",
          };
        default:
          throw new Error(`unexpected service: ${name}`);
      }
    },
    AddCommand: (spec: RegisteredCommand) => {
      commands.push(spec);
      return { Withdraw: () => {}, Refresh: () => {} };
    },
    AddComposerPill: (spec: RegisteredPill) => {
      pills.push(spec);
      return { Withdraw: () => {}, Refresh: () => {} };
    },
    Disposing: fakeSignal(),
  };
  captured.window?.(ctx);
  const command = (id: string) => {
    const found = commands.find((spec) => spec.id === id);
    assert.ok(found, `command ${id} must be registered`);
    return found;
  };
  const statusPill = pills.find((pill) => pill.id === "status");
  assert.ok(statusPill, "the status pill must be registered");
  return {
    commands,
    pills,
    audio: capture,
    clock,
    composer,
    toast,
    copied,
    contractsUsed,
    command,
    statusPill,
    show: () => statusPill.show?.({ sessionId: "s1", directory: "K:/" }) ?? null,
    setEngineApi: (next: unknown) => {
      api = next;
    },
  };
}

const SPEECH = new Uint8Array([1, 2, 3, 4]); // stand-in host capture bytes

function recordingHarness(text = "hello world") {
  const capture = fakeCapture(SPEECH);
  const clock = fakeClock();
  const api: TranscribeApi = { transcribe: async () => ({ ok: true as const, text }) };
  const harness = runWindowHalf(capture, clock, api);
  return { harness, capture, clock, api };
}

test("the window half registers the record, stop and cancel commands and the status pill", () => {
  const { harness } = recordingHarness();
  assert.equal(harness.commands.length, 3);
  const record = harness.command("record");
  assert.equal(record.bind, "mod+d");
  // Enter-stop and Escape-cancel fire while the composer has focus, stay out
  // of the palette, and decline the key when no session is active. The bind
  // spellings are the contract's capitalized key names (the 2026-12-17 round
  // never fired the lowercase forms - consistent with them not parsing;
  // P1b in probe47 verifies the question for both spellings).
  for (const id of ["stop", "cancel"]) {
    const spec = harness.command(id);
    assert.equal(spec.editable, true, `${id} must be editable`);
    assert.equal(spec.hidden, true, `${id} stays out of the palette`);
  }
  assert.equal(harness.command("stop").bind, "Enter");
  assert.equal(harness.command("cancel").bind, "Escape");
  assert.equal(harness.pills.length, 1);
  assert.equal(harness.statusPill.id, "status");
  assert.equal(typeof harness.statusPill.run, "function");
  // The transcription path and the diagnostic trace contract (the window
  // half forwards its breadcrumbs through the app half).
  assert.deepEqual(harness.contractsUsed, [
    "opencode-desktop-dictation.transcribe",
    "opencode-desktop-dictation.trace",
  ]);
});

test("mod+d starts a 16 kHz mono capture and the pill shows Listening", async () => {
  const { harness, capture } = recordingHarness();
  await harness.command("record").run();
  // The opts object comes from the gui realm; spread it into this realm for
  // the strict comparison.
  assert.deepEqual(
    capture.startCalls.map((opts) => ({ ...(opts as Record<string, unknown>) })),
    [{ sampleRate: 16000, channels: 1, format: "wav", maxSeconds: 300 }],
  );
  const view = harness.show() as { label: string } | null;
  assert.ok(view, "the pill shows while recording");
  assert.ok(view.label.startsWith("Listening 0:00"), view.label);
});

test("mod+d again stops, transcribes, and inserts the transcript once at the caret", async () => {
  const { harness, capture, api } = recordingHarness("dictation works");
  const calls: string[] = [];
  api.transcribe = async (wavB64: string) => {
    calls.push(wavB64);
    return { ok: true as const, text: "dictation works" };
  };
  await harness.command("record").run(); // start
  await harness.command("record").run(); // stop
  assert.equal(capture.stopCount(), 1);
  assert.deepEqual(calls, [base64.encode(SPEECH)], "the captured buffer crosses as base64");
  assert.deepEqual(harness.composer.insertText, ["dictation works"]);
  assert.deepEqual(harness.composer.setText, [], "the baseline is never rewritten");
  assert.equal(harness.composer.focus, 1, "focus returns to the composer");
  assert.equal(harness.show(), null, "the pill hides when idle");
});

test("Enter and Escape decline while idle, so the composer keeps them", () => {
  const { harness } = recordingHarness();
  assert.equal(harness.command("stop").run(), false);
  assert.equal(harness.command("cancel").run(), false);
});

test("Escape cancels mid-recording: the capture is discarded, the composer untouched", async () => {
  const { harness, capture } = recordingHarness();
  await harness.command("record").run();
  harness.command("cancel").run();
  assert.ok(capture.isCancelled(), "the capture must be cancelled, not stopped");
  assert.equal(capture.stopCount(), 0);
  assert.deepEqual(harness.composer.insertText, []);
  assert.deepEqual(harness.toast.infos, []);
  assert.deepEqual(harness.toast.errors, []);
  assert.equal(harness.show(), null);
});

test("the pill click stops the recording (the pointer path)", async () => {
  const { harness, capture } = recordingHarness();
  await harness.command("record").run();
  harness.statusPill.run?.({ sessionId: "s1", directory: "K:/" });
  await flush();
  assert.equal(capture.stopCount(), 1);
});

test("Enter is held during the final pass: it neither sends nor re-stops", async () => {
  const { harness, capture } = recordingHarness();
  let release: ((value: { ok: true; text: string }) => void) | undefined;
  harness.setEngineApi({
    transcribe: () =>
      new Promise<{ ok: true; text: string }>((resolve) => {
        release = resolve;
      }),
  });
  await harness.command("record").run(); // start
  const stopping = harness.command("record").run(); // stop -> transcribing, pending
  // finish() suspends at StopAsync first; let the microtasks run so the
  // transcribe call (and the release assignment above) has happened.
  await flush();
  // While decoding: Enter is swallowed (the send must not beat the transcript)
  // and Escape belongs to the host again; the capture is not re-stopped.
  assert.notEqual(harness.command("stop").run(), false);
  assert.equal(harness.command("cancel").run(), false);
  assert.equal(capture.stopCount(), 1);
  release?.({ ok: true, text: "late" });
  await stopping;
  await flush();
  assert.deepEqual(harness.composer.insertText, ["late"]);
});

test("a missing engine is a readable toast, and no capture starts", async () => {
  const capture = fakeCapture(SPEECH);
  const harness = runWindowHalf(capture, fakeClock(), null);
  await harness.command("record").run();
  assert.equal(capture.startCalls.length, 0, "no capture with no engine");
  assert.equal(harness.toast.errors.length, 1);
  assert.equal(harness.toast.errors[0][0], "Dictation error");
  assert.ok((harness.toast.errors[0][1] ?? "").length > 0);
});

test("an engine failure toasts its message and leaves the composer alone", async () => {
  const { harness } = recordingHarness();
  harness.setEngineApi({
    transcribe: async () => ({ ok: false as const, message: "engine exploded" }),
  });
  await harness.command("record").run();
  await harness.command("record").run();
  assert.deepEqual(harness.toast.errors, [["Dictation error", "engine exploded"]]);
  assert.deepEqual(harness.composer.insertText, []);
  assert.equal(harness.show(), null, "the session ends on failure");
});

test("an empty transcript is the no-speech notice, nothing is inserted", async () => {
  const { harness } = recordingHarness("");
  await harness.command("record").run();
  await harness.command("record").run();
  assert.deepEqual(harness.toast.infos, [["No speech detected", undefined]]);
  assert.deepEqual(harness.composer.insertText, []);
});

test("a closed composer gets the clipboard fallback, never a silent loss", async () => {
  const { harness } = recordingHarness("orphan words");
  harness.composer.active = false;
  await harness.command("record").run();
  await harness.command("record").run();
  assert.deepEqual(harness.copied, ["orphan words"]);
  assert.deepEqual(harness.composer.insertText, []);
  assert.ok(harness.toast.infos.some(([title]) => title === "Transcript copied to clipboard"));
});

test("the host auto-stop (Recording false) finishes the session", async () => {
  const { harness, capture } = recordingHarness("five minutes up");
  await harness.command("record").run();
  capture.setRecording(false);
  harness.clock.tick(1000);
  await flush();
  assert.equal(capture.stopCount(), 1, "the session must finish on the host's auto-stop");
  assert.deepEqual(harness.composer.insertText, ["five minutes up"]);
});

test("the pill tracks elapsed time, the level meter and the heard state", async () => {
  const { harness, capture } = recordingHarness();
  await harness.command("record").run();
  harness.clock.tick(5000);
  capture.level.Fire(0.5);
  capture.level.Fire(0.5);
  let view = harness.show() as { label: string; tone: string } | null;
  assert.ok(view);
  assert.ok(view.label.startsWith("Listening 0:05"), view.label);
  assert.ok(view.label.includes("▅▅"), `the meter rides the label: ${view.label}`);
  assert.equal(view.tone, "success", "a recent level above SOUND_LEVEL is heard");
  // Two seconds of silence later the heard state decays, the elapsed grows.
  harness.clock.tick(2000);
  view = harness.show() as { label: string; tone: string } | null;
  assert.ok(view);
  assert.ok(view.label.startsWith("Listening 0:07"), view.label);
  assert.equal(view.tone, "warning");
});

test("an unavailable microphone is a readable toast, not a crash", async () => {
  const capture = fakeCapture(SPEECH);
  capture.result = null;
  const harness = runWindowHalf(capture, fakeClock(), {
    transcribe: async () => ({ ok: true as const, text: "x" }),
  });
  await harness.command("record").run();
  assert.equal(harness.toast.errors.length, 1);
  assert.ok((harness.toast.errors[0][1] ?? "").toLowerCase().includes("microphone"));
  assert.equal(harness.show(), null);
});

test("a throwing capture start toasts its message", async () => {
  const capture = fakeCapture(SPEECH);
  capture.throwOnStart = new Error("mic denied");
  const harness = runWindowHalf(capture, fakeClock(), {
    transcribe: async () => ({ ok: true as const, text: "x" }),
  });
  await harness.command("record").run();
  assert.equal(harness.toast.errors.length, 1);
  assert.ok(harness.toast.errors[0][1]?.includes("mic denied"));
  assert.equal(harness.show(), null);
});

test("the window half encodes a cap-scale capture in chunks with yields", async () => {
  // The stop path base64-encodes the whole capture before it crosses the
  // Contracts boundary. At the 5-minute cap that is ~12.8 MB of base64, so
  // the encode runs in chunks with an await between them (the host's 250 ms
  // guard). Here: a large capture, a fake sandbox timer that counts every
  // yield, and an engine api that captures the string it was handed.
  const big = new Uint8Array(2 * 1024 * 1024); // 2 MB -> ~2.7 MB of base64
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) % 256;
  const capture = fakeCapture(big);
  const timers = fakeTimers();
  let received = "";
  const api = {
    transcribe: async (wavB64: string) => {
      received = wavB64;
      return { ok: true as const, text: "x" };
    },
  };
  const harness = runWindowHalf(capture, fakeClock(), api, timers.globals);
  await harness.command("record").run(); // start
  await harness.command("record").run(); // stop -> chunked encode -> transcribe
  await flush();
  assert.ok(timers.yields() >= 2, `the encode must yield between chunks (saw ${timers.yields()})`);
  assert.equal(received, base64.encode(big), "the chunked encode must equal the pure one");
  assert.deepEqual(harness.composer.insertText, ["x"]);
});

test("a 150 KB recording encodes in bounded chunks, not one pass", async () => {
  // The 2026-12-17 round encoded a 150 KB recording in ONE chunk
  // (yields=0): the 32 KB rule must slice it into 150382 / 32766 = 5 chunks
  // with 4 yields between them.
  const big = new Uint8Array(150382);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) % 256;
  const capture = fakeCapture(big);
  const timers = fakeTimers();
  let received = "";
  const api = {
    transcribe: async (wavB64: string) => {
      received = wavB64;
      return { ok: true as const, text: "x" };
    },
  };
  const harness = runWindowHalf(capture, fakeClock(), api, timers.globals);
  await harness.command("record").run(); // start
  await harness.command("record").run(); // stop -> chunked encode -> transcribe
  await flush();
  assert.equal(timers.yields(), 4, "the 150 KB encode must yield between its 5 chunks");
  assert.equal(received, base64.encode(big), "the chunked encode must equal the pure one");
  assert.deepEqual(harness.composer.insertText, ["x"]);
});

// ---------------------------------------------------------------------------
// The diagnostic breadcrumbs (#48): one append-only trace file, written
// through the app half's Process writer; the window half's points ride the
// trace contract. The fake writer captures every append's stdin and turns it
// back into lines.
// ---------------------------------------------------------------------------

const TRACE_LOG = "C:\\Users\\t\\AppData\\Local\\Temp\\opencode-dictation-trace.log";

// Drain the fire-and-forget trace writes: each flush is promise-internal, so
// a few macrotask rounds settle every pending append.
async function settleTraces() {
  for (let i = 0; i < 10; i++) await flush();
}

// The fake sandbox timers: 0 ms yields resolve immediately (the counts live
// in the chunked encode/prepare stats); deadline-scale timers (the settle
// deadline: the CLI timeout plus a margin) park for the test to fire or let
// be - a fake that fires those too would time out every session.
function fakeTimers() {
  let yields = 0;
  const deadlines: { cb: () => void; ms: number }[] = [];
  const setTimeout = (cb: () => void, ms?: number) => {
    if (typeof ms === "number" && ms >= 1000) {
      deadlines.push({ cb, ms });
      return deadlines.length;
    }
    yields++;
    cb();
    return 0;
  };
  return {
    globals: { setTimeout, clearTimeout: () => {} },
    yields: () => yields,
    deadlines,
  };
}

function traceLinesOf(process: FakeProcess): string[] {
  const lines: string[] = [];
  for (const call of process.calls) {
    if (!call.args.join(" ").includes("AppendAllText") || call.stdin === undefined) continue;
    for (const line of utf8.decode(base64.decode(call.stdin)).split("\n")) {
      if (line !== "") lines.push(line);
    }
  }
  return lines;
}

// A full wired session: the app half's transcribe AND trace provisions serve
// the window half (the fake Contracts.Use answers every id with one object).
// extraGlobals replaces the timer globals when a test needs to fire the
// settle deadline by hand.
function wiredSession(
  app: AppHarness,
  capture: FakeCapture,
  extraGlobals: Record<string, unknown> = {},
): { harness: WindowHarness; write: (text: string) => Promise<void> } {
  const traceProvision = app.provisions.find((p) => p.id === "opencode-desktop-dictation.trace");
  assert.ok(traceProvision, "the app half must Provide the trace contract");
  const write = (traceProvision.value as { write: (text: string) => Promise<void> }).write;
  const harness = runWindowHalf(
    capture,
    fakeClock(),
    { transcribe: app.provided.value.transcribe, write },
    { ...fakeTimers().globals, ...extraGlobals },
  );
  return { harness, write };
}

test("a full session leaves disk breadcrumbs through the app half's writer", async () => {
  const process = fakeProcess();
  const app = runAppHalf(process, "windows", fakeTimers().globals);
  const capture = fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5)));
  const { harness } = wiredSession(app, capture);

  await harness.command("record").run(); // start
  capture.level.Fire(0.5); // the first Level fire
  harness.clock.tick(1000); // four meter ticks at TICK_MS 250
  await harness.command("record").run(); // stop -> transcribe -> insert
  await settleTraces();

  assert.deepEqual(harness.composer.insertText, ["hello world"], "the session must complete");
  // The path comes from the profile + the host facts answer; every point of
  // the requirement's list is in the file, in order.
  const appends = process.calls.filter((call) => call.args.join(" ").includes("AppendAllText"));
  assert.ok(appends.length >= 1, "the trace must have been written");
  assert.ok(appends[0].args.join(" ").includes(TRACE_LOG), `the trace path must be ${TRACE_LOG}`);
  const lines = traceLinesOf(process);
  const has = (fragment: string) =>
    assert.ok(
      lines.some((line) => line.includes(fragment)),
      `missing trace line: ${fragment}`,
    );
  has("build trace-v2 platform=windows");
  has("window start begin");
  has("window start end handle=true");
  has("window level first=0.5000");
  has("window stop begin ticks=4");
  has("window stop done bytes=32056");
  has("window encode chunks=1 yields=0");
  has("window contract begin");
  has("window contract end ok=true text=11");
  has("window deliver begin");
  has("window deliver end branch=insert");
  has("app transcribe begin input=42744");
  has("app decode done samples=16000 peak=0.5000 rms=0.5000");
  has("app level post-peak=0.9000 gain=1.8000-1.8000");
  has("app trim kept=16000");
  has("app prepare kind=utterance bytes=32044");
  // The prepare->engine stretch, point by point: the 2026-12-17 round died
  // in it, and these points localize the next death to a sub-step.
  has("app asset query begin");
  has("app asset query end ok=true lines=3");
  has("app wav write begin bytes=32044");
  has("app wav write end bytes=32044");
  has("app threads end physical=8 logical=16 used=8");
  has("app hints read begin");
  has("app hints read end ok=true stdout=20");
  has("app hints b64 decode end bytes=15");
  has("app hints utf8 decode end chars=13");
  has("app hints split end lines=2");
  has("app hints rank end lines=2");
  has("app hints join end chars=14");
  has("app hints write end file=bpe.vocab bytes=16");
  has("app hints write end file=hints.txt bytes=325");
  has("app hints state=flags=5");
  has("app engine begin");
  has("app engine end code=0 stdout=24 stderr=0");
  has("app contract end ok=true text=11");
  // Order: the build stamp leads, the deliver point ends the session.
  assert.ok(lines[0].includes("build trace-v2"), `first line must be the build stamp: ${lines[0]}`);
  assert.ok(
    lines[lines.length - 1].includes("window deliver end branch=insert"),
    `last line must close the session: ${lines[lines.length - 1]}`,
  );
});

test("a hop that never settles times out readably instead of hanging the pill", async () => {
  // The 2026-12-17 round: a dead app half left the transcript await pending
  // forever and the pill hung. The settle deadline (the CLI timeout plus a
  // margin) must fire: the phase resets, a readable toast names the stall,
  // the trace records it - and the deadline is a deadline-scale timer, not
  // an immediate yield.
  const process = fakeProcess();
  const app = runAppHalf(process, "windows", fakeTimers().globals);
  const timers = fakeTimers();
  const capture = fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5)));
  const { harness, write } = wiredSession(app, capture, timers.globals);
  harness.setEngineApi({ transcribe: () => new Promise(() => {}), write }); // never settles
  await harness.command("record").run(); // start
  const stopping = harness.command("record").run(); // stop -> race pending
  await flush();
  assert.equal(timers.deadlines.length, 1, "the settle deadline must be armed");
  assert.equal(timers.deadlines[0].ms, 150_000, "the deadline is the CLI timeout plus a margin");
  timers.deadlines[0].cb(); // the deadline fires
  await stopping;
  await flush();
  await settleTraces();
  assert.equal(harness.show(), null, "the pill must not hang on a dead app half");
  assert.equal(harness.toast.errors.length, 1);
  assert.ok(
    (harness.toast.errors[0][1] ?? "").includes("did not answer within 150 s"),
    `the toast must name the stall: ${harness.toast.errors[0][1]}`,
  );
  assert.deepEqual(harness.composer.insertText, []);
  const lines = traceLinesOf(process);
  assert.ok(
    lines.some((line) => line.includes("window contract settle timeout")),
    "the settle timeout must leave a trace line",
  );
});

test("a foreign hop answer is a readable error, never a crash", async () => {
  // The 2026-12-17 round: the hop settled early with a foreign object and
  // finish() died on result.text.length (uncaught). The contract check must
  // turn ANY foreign answer into a readable toast plus a trace of the shape
  // that arrived - the next round reads that shape.
  const process = fakeProcess();
  const app = runAppHalf(process, "windows", fakeTimers().globals);
  const capture = fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5)));
  const { harness, write } = wiredSession(app, capture);
  harness.setEngineApi({ transcribe: async () => ({ ok: "maybe" }), write });
  await harness.command("record").run(); // start
  await harness.command("record").run(); // stop -> the foreign answer
  await flush();
  await settleTraces();
  assert.equal(harness.show(), null, "the session must end, never hang");
  assert.equal(harness.toast.errors.length, 1);
  assert.equal(harness.toast.errors[0][0], "Dictation error");
  assert.ok((harness.toast.errors[0][1] ?? "").includes("unexpected result"));
  assert.deepEqual(harness.composer.insertText, [], "nothing is delivered from a foreign answer");
  const lines = traceLinesOf(process);
  assert.ok(
    lines.some((line) => line.includes("window contract foreign object{ok}")),
    `the foreign shape must be traced: ${lines.join(" | ")}`,
  );
  assert.ok(lines.some((line) => line.includes("window deliver end branch=error")));
});

test("the bind-fire trace answers the parse question in production", async () => {
  // Every firing of the stop/cancel binds is traced, declined or handled:
  // the next round's file says whether Enter/Escape fire at all - P1b's
  // question answered without the probe round.
  const process = fakeProcess();
  const app = runAppHalf(process, "windows", fakeTimers().globals);
  const { harness } = wiredSession(
    app,
    fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5))),
  );
  assert.equal(harness.command("stop").run(), false, "declined while idle");
  assert.equal(harness.command("cancel").run(), false, "declined while idle");
  await settleTraces();
  const lines = traceLinesOf(process);
  assert.ok(
    lines.some((line) => line.includes("window stop bind fired phase=idle")),
    "the decline must be traced",
  );
  assert.ok(
    lines.some((line) => line.includes("window cancel bind fired phase=idle")),
    "the decline must be traced",
  );
});

test("cancel leaves its breadcrumbs, and a throwing Cancel never strands it", async () => {
  const process = fakeProcess();
  const app = runAppHalf(process, "windows", fakeTimers().globals);
  const capture = fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5)));
  const { harness } = wiredSession(app, capture);
  await harness.command("record").run(); // start
  harness.command("cancel").run();
  await settleTraces();
  assert.ok(capture.isCancelled(), "the capture must be cancelled");
  const lines = traceLinesOf(process);
  assert.ok(lines.some((line) => line.includes("window cancel begin")));
  assert.ok(lines.some((line) => line.includes("window cancel end")));
  assert.equal(harness.show(), null);

  // A throwing Cancel: the phase resets anyway and the trace says so.
  const process2 = fakeProcess();
  const app2 = runAppHalf(process2, "windows", fakeTimers().globals);
  const capture2 = fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5)));
  capture2.handle.Cancel = () => {
    throw new Error("cancel exploded");
  };
  const { harness: h2 } = wiredSession(app2, capture2);
  await h2.command("record").run();
  h2.command("cancel").run();
  await settleTraces();
  assert.equal(h2.show(), null, "a throwing Cancel must not strand the session");
  const lines2 = traceLinesOf(process2);
  assert.ok(
    lines2.some((line) => line.includes("window cancel end error=cancel exploded")),
    "the throwing Cancel must be traced",
  );
});

test("a failing or throwing trace writer never breaks the session", async () => {
  // A writer that answers ok:false: the failure budget disables tracing.
  const failing = fakeProcess((call) => {
    if (call.args.join(" ").includes("AppendAllText")) {
      return { ok: false, code: 1, stdout: "", stderr: "denied" };
    }
    return defaultScript(call);
  });
  const app1 = runAppHalf(failing, "windows", fakeTimers().globals);
  const { harness: h1 } = wiredSession(
    app1,
    fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5))),
  );
  await h1.command("record").run();
  await h1.command("record").run();
  await settleTraces();
  assert.deepEqual(h1.composer.insertText, ["hello world"], "the session must complete");
  assert.equal(h1.toast.errors.length, 0, "tracing failures must not toast");
  const failingAppends = failing.calls.filter((c) => c.args.join(" ").includes("AppendAllText"));
  assert.ok(
    failingAppends.length <= 3,
    `tracing must give up after the failure budget (saw ${failingAppends.length})`,
  );

  // A writer that REJECTS: the same tolerance, one attempt then silence.
  const throwing = fakeProcess((call) => {
    if (call.args.join(" ").includes("AppendAllText")) throw new Error("spawn exploded");
    return defaultScript(call);
  });
  const app2 = runAppHalf(throwing, "windows", fakeTimers().globals);
  const { harness: h2 } = wiredSession(
    app2,
    fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5))),
  );
  await h2.command("record").run();
  await h2.command("record").run();
  await settleTraces();
  assert.deepEqual(h2.composer.insertText, ["hello world"], "the session must complete");
  assert.equal(h2.toast.errors.length, 0);
});

test("a trace path query that fails disables tracing silently", async () => {
  // The tracer's boot query is the FIRST host-facts call; failing only that
  // one keeps the engine path (the second query) alive.
  let factsCalls = 0;
  const process = fakeProcess((call) => {
    const command = call.args.join(" ");
    if (command.includes("LOCALAPPDATA")) {
      factsCalls++;
      if (factsCalls === 1) return { ok: false, code: 1, stdout: "", stderr: "no facts" };
    }
    return defaultScript(call);
  });
  const app = runAppHalf(process, "windows", fakeTimers().globals);
  const { harness } = wiredSession(
    app,
    fakeCapture(hostWav(Array.from({ length: 16000 }, () => 0.5))),
  );
  await harness.command("record").run();
  await harness.command("record").run();
  await settleTraces();
  assert.deepEqual(harness.composer.insertText, ["hello world"], "the session must complete");
  assert.equal(traceLinesOf(process).length, 0, "no lines without a resolved path");
  assert.equal(
    process.calls.filter((call) => call.args.join(" ").includes("AppendAllText")).length,
    0,
    "a disabled tracer must not spawn writers",
  );
});

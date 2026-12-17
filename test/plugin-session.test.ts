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
  provided: { id: string; value: TranscribeApi };
}

function fakeAppContext(process: FakeProcess, platform = "windows") {
  let provided: { id: string; value: TranscribeApi } | null = null;
  const ctx = {
    id: "opencode-desktop-dictation",
    half: "app",
    contract: "1.21",
    options: {},
    CreateSignal: () => fakeSignal(),
    GetService: (name: string) => {
      if (name === "Contracts") {
        return {
          Provide: (id: string, value: TranscribeApi) => {
            provided = { id, value };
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
    getProvided: () => provided,
  };
}

function runAppHalf(process: FakeProcess, platform = "windows"): AppHarness {
  const { captured, library } = fakePluginLibrary();
  loadHalf("app.js", { "@opencode/plugin": library });
  const { ctx, process: fake, getProvided } = fakeAppContext(process, platform);
  captured.app?.(ctx);
  const provided = getProvided();
  assert.ok(provided, "the app half must Provide the contract");
  return { ctx, process: fake, provided };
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
  const afterFirst = process.calls.length;
  await harness.provided.value.transcribe(speech);
  // The second utterance spawns only the recording writer and the engine.
  assert.equal(process.calls.length - afterFirst, 2);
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

// Local engine-decode proof for the #48 tracer bullet: runs the REAL gui/app.js
// transcription path against the REAL managed assets on this machine - the
// same one-shot CLI and model bundle the ci-decode-probe uses (ticket #38),
// but end-to-end through the production code path: the app half's prepare,
// the profile's host-facts query, the base64 file reader/writer, the hint
// preparation and the engine spawn are ALL the shipped code. Only the host
// wiring is faked, and the fake Process service really spawns.
//
// Inputs (both must exist; the first comes with the legacy download):
// - models/test_wavs/en.wav: genuine speech bundled with the sherpa-onnx
//   assets. Resampled to 16 kHz here (the probe stands in for the mic) and
//   fed through as the window half would: base64 of a host WAV. The verdict
//   is a real English transcript, non-empty.
// - test/fixtures/ci-tone-3s.wav: the committed tone fixture. A tone is not
//   speech; the decode must succeed with a parseable (possibly empty) result
//   - the same assertion the CI probe makes.
//
// Run: node scripts/t48-decode-proof.ts (node strips the types natively).
// Needs the legacy assets already downloaded (the plugin's own download flow,
// or an earlier Desktop run). Reads nothing outside the asset dirs, the
// fixture and a fresh temp dir.
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadGuiModule } from "../testutil/load-gui.ts";
import { loadHalf } from "../testutil/load-half.ts";

const FIXTURE = path.join(import.meta.dirname, "..", "test", "fixtures", "ci-tone-3s.wav");

const guiWav = loadGuiModule<{
  SAMPLE_RATE: number;
  encodeWav(samples: Float32Array, sampleRate?: number): Uint8Array;
}>("wav.js");
const guiBase64 = loadGuiModule<{ encode(bytes: Uint8Array): string }>("base64.js");

// The genuine-speech sample that ships inside the legacy model download.
function speechWavPath(): string {
  const root =
    process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA ?? "", "opencode-desktop-dictation")
      : path.join(os.homedir(), "Library", "Application Support", "opencode-desktop-dictation");
  return path.join(root, "models", "test_wavs", "en.wav");
}

// The probe's stand-in for the host Audio service's bytes: a plain RIFF walk
// (gui/wav.js's decodeWav pins the 16 kHz capture rate, and en.wav is 24 kHz),
// then linear resampling to the engine's rate.
function decodeRawPcm(bytes: Uint8Array): { samples: Float32Array; sampleRate: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number) =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  if (ascii(0) !== "RIFF" || ascii(8) !== "WAVE") throw new Error("not RIFF/WAVE");
  let rate = -1;
  let channels = -1;
  let bits = -1;
  let dataOffset = -1;
  let dataSize = 0;
  for (let i = 12; i + 8 <= bytes.length;) {
    const id = ascii(i);
    const size = view.getUint32(i + 4, true);
    if (id === "fmt ") {
      channels = view.getUint16(i + 10, true);
      rate = view.getUint32(i + 12, true);
      bits = view.getUint16(i + 22, true);
    } else if (id === "data") {
      dataOffset = i + 8;
      dataSize = size;
    }
    i += 8 + size + (size % 2);
  }
  if (channels !== 1 || bits !== 16 || dataOffset < 0) {
    throw new Error("expected mono 16-bit PCM");
  }
  const count = Math.floor(dataSize / 2);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) samples[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
  return { samples, sampleRate: rate };
}

function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  const ratio = fromRate / toRate;
  const outLength = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const index = Math.floor(pos);
    const frac = pos - index;
    const a = samples[index] ?? 0;
    const b = samples[Math.min(index + 1, samples.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The fake host: real Process spawns, real platform facts, real temp dir.
// ---------------------------------------------------------------------------

interface ProcessSpec {
  program: string;
  args: string[];
  stdin?: string;
  timeout?: number;
}

interface ProcessResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
}

const spawnLog: string[] = [];

function runReal(spec: ProcessSpec): Promise<ProcessResult> {
  spawnLog.push(
    `${path.basename(spec.program)} args=${spec.args.length}` +
      (spec.stdin !== undefined ? ` stdin=${spec.stdin.length}b64` : "") +
      (spec.timeout !== undefined ? ` timeout=${spec.timeout}s` : ""),
  );
  return new Promise((resolve) => {
    const child = spawn(spec.program, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const timer =
      spec.timeout !== undefined
        ? setTimeout(() => {
            timedOut = true;
            // The profile's kill signal on both platforms (AGENTS.md).
            child.kill("SIGKILL");
          }, spec.timeout * 1000)
        : undefined;
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
    child.stdin.on("error", () => {}); // the program may exit before reading
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({ ok: false, code: null, stdout: "", stderr: "", error: String(err) });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (timedOut) {
        resolve({ ok: false, code: null, stdout, stderr, timedOut: true });
        return;
      }
      resolve({ ok: code === 0, code, stdout, stderr });
    });
    if (spec.stdin !== undefined) child.stdin.end(spec.stdin);
    else child.stdin.end();
  });
}

interface TranscribeResult {
  ok: boolean;
  text?: string;
  message?: string;
}

let appSetup: ((ctx: unknown) => void) | undefined;
const provisions: {
  id: string;
  value: {
    transcribe?(wavB64: string): Promise<TranscribeResult>;
    write?(text: string): Promise<void>;
  };
}[] = [];
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t48-decode-proof-"));

loadHalf("app.js", {
  "@opencode/plugin": {
    contract: "1.21",
    defineWindow: () => ({}),
    defineApp: (setup: (ctx: unknown) => void) => {
      appSetup = setup;
      return {};
    },
  },
});

const ctx = {
  id: "opencode-desktop-dictation",
  GetService: (name: string) => {
    switch (name) {
      case "Contracts":
        return {
          Provide: (
            id: string,
            value: {
              transcribe?(wavB64: string): Promise<TranscribeResult>;
              write?(text: string): Promise<void>;
            },
          ) => {
            provisions.push({ id, value });
          },
        };
      case "Process":
        return { RunAsync: runReal };
      case "App":
        return {
          Platform: process.platform === "darwin" ? "macos" : "windows",
          TempDir: () => tempDir,
        };
      case "System":
        return { RandomId: () => randomUUID(), Now: () => Date.now() };
      default:
        throw new Error(`unexpected service: ${name}`);
    }
  },
};
appSetup?.(ctx);
const provided = provisions.find((p) => p.id === "opencode-desktop-dictation.transcribe");
if (provided === undefined || provided.value.transcribe === undefined) {
  throw new Error("the app half did not Provide the contract");
}
const transcribe = provided.value.transcribe;
console.log(`contract: ${provided.id}`);
console.log(`temp dir: ${tempDir}`);

// ---------------------------------------------------------------------------
// The two utterances, through the production path.
// ---------------------------------------------------------------------------

const speechPath = speechWavPath();
if (!fs.existsSync(speechPath)) {
  throw new Error(`genuine-speech sample not found: ${speechPath} (run the plugin once first)`);
}
const speech = decodeRawPcm(new Uint8Array(fs.readFileSync(speechPath)));
const resampled =
  speech.sampleRate === guiWav.SAMPLE_RATE
    ? speech.samples
    : resampleLinear(speech.samples, speech.sampleRate, guiWav.SAMPLE_RATE);
const speechHostWav = guiWav.encodeWav(resampled, guiWav.SAMPLE_RATE);
const toneBytes = new Uint8Array(fs.readFileSync(FIXTURE));

console.log(
  `speech: ${speechPath} (${speech.sampleRate} Hz -> ${guiWav.SAMPLE_RATE} Hz, ` +
    `${resampled.length} samples)`,
);
console.log(`tone:   ${FIXTURE} (${toneBytes.length} bytes)`);

const speechStarted = Date.now();
const speechResult = await transcribe(guiBase64.encode(speechHostWav));
const speechMs = Date.now() - speechStarted;
console.log(`speech result (${speechMs} ms): ${JSON.stringify(speechResult)}`);

const toneStarted = Date.now();
const toneResult = await transcribe(guiBase64.encode(toneBytes));
const toneMs = Date.now() - toneStarted;
console.log(`tone result (${toneMs} ms): ${JSON.stringify(toneResult)}`);

console.log("spawns:");
for (const line of spawnLog) console.log(`  ${line}`);

// The verdict: genuine speech must decode to non-empty English text; the tone
// must decode cleanly (empty text is a valid result for a non-speech input).
const speechOk = speechResult.ok === true && (speechResult.text ?? "").trim().length > 0;
const toneOk = toneResult.ok === true;
console.log(`verdict: speech=${speechOk ? "PASS" : "FAIL"} tone=${toneOk ? "PASS" : "FAIL"}`);
if (!speechOk || !toneOk) process.exitCode = 1;

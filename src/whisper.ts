import { execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SOUND_LEVEL } from "./chunks.ts";
import { DEFAULT_MODEL, MODELS_URL, isModelPath } from "./settings.ts";
import { SAMPLE_RATE, assertWav, trimTrailingSilence } from "./wav.ts";

// Checked even if Hugging Face serves a different file. Other models use the hash Hugging Face reports.
const MODEL_SHA256: Record<string, string> = {
  "large-v3-turbo-q5_0": "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
  [DEFAULT_MODEL]: "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d",
};
const MAX_MODEL_BYTES = 4e9;

const DOWNLOAD_DIR = path.join(os.homedir(), ".local", "share", "whisper-cpp");
// Also where opencode-voice and the whisper-cpp Homebrew formula keep models.
const MODEL_DIRS = [
  DOWNLOAD_DIR,
  "/opt/homebrew/share/whisper-cpp/models",
  "/usr/local/share/whisper-cpp/models",
];
// Desktop starts with a minimal PATH that misses Homebrew.
const BINARY_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];
const TIMEOUT_MS = 120_000;
// Trailing-silence pad kept when trimming before transcription: long enough
// to protect a soft word ending from the cut.
const SILENCE_PAD_MS = 300;

// Windows runtime: the official ggml-org/whisper.cpp release with prebuilt CPU binaries.
// Only "b"-tagged CI releases currently bundle Windows assets; bump the tag when that changes.
const RUNTIME_RELEASE = "b5907";
const RUNTIME_RELEASE_URL = `https://api.github.com/repos/ggml-org/whisper.cpp/releases/tags/${RUNTIME_RELEASE}`;
const MAX_RUNTIME_BYTES = 100e6;

// The window sandbox evaluates this bundle without the `process` global (node: modules are
// available, process is not), so every process access goes through this guarded reference.
// The values that matter are only read in the main process, where `process` exists.
const proc: NodeJS.Process | undefined = typeof process === "undefined" ? undefined : process;
// Shared with server.ts, which looks for whisper-server next to whisper-cli.
export const IS_WINDOWS = proc?.platform === "win32";
const WHISPER_BIN = IS_WINDOWS ? "whisper-cli.exe" : "whisper-cli";
const RUNTIME_ASSET =
  proc?.arch === "arm64" ? "whisper-bin-win-cpu-arm64.zip" : "whisper-bin-x64.zip";
// Where downloadRuntime() extracts the build on Windows. macOS keeps using Homebrew's whisper-cli.
const RUNTIME_DIR = IS_WINDOWS
  ? path.join(
      proc?.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
      "opencode-dictation",
      "bin",
    )
  : path.join(DOWNLOAD_DIR, "runtime");

const fileName = (model: string) => `ggml-${model}.bin`;
const modelUrl = (model: string) =>
  `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${fileName(model)}`;

// A .bin model file inside a browsed folder, for the settings file picker.
export interface ModelFile {
  path: string;
  name: string;
  size: number;
}

// The .bin files directly inside an absolute folder path, sorted by name. The
// native file dialog refuses selections over 20 MB (Desktop's attachment limit),
// which every whisper model exceeds, so Browse picks a folder and this lists its
// models in the main process instead. Throws readable errors for the window to
// toast; never follows into subfolders.
export function listModelFiles(dir: string): ModelFile[] {
  if (!path.isAbsolute(dir)) throw new Error(`Not an absolute folder path: ${dir}`);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())
    throw new Error(`Folder not found: ${dir}`);
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".bin"))
    .map((entry) => {
      const file = path.join(dir, entry.name);
      return { path: file, name: entry.name, size: fs.statSync(file).size };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function findModel(model: string): string | undefined {
  // A browsed model is an absolute path: use it as-is when it exists, and never
  // search or download for it (a path is not a Hugging Face name).
  if (isModelPath(model)) return fs.existsSync(model) ? model : undefined;
  return MODEL_DIRS.map((dir) => path.join(dir, fileName(model))).find((file) =>
    fs.existsSync(file),
  );
}

const isExecutable = (file: string) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// The zip layout can shift between builds, so look one directory deep in the managed dir too.
function findIn(dir: string, binary: string): string | undefined {
  const direct = path.join(dir, binary);
  if (isExecutable(direct)) return direct;
  if (!IS_WINDOWS || !fs.existsSync(dir)) return undefined;
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name, binary))
    .find(isExecutable);
}

// Searches for a whisper.cpp binary by name. Shared by whisper-cli and the
// sibling whisper-server (see server.ts), which ship in the same directories.
export function findWhisperBinary(binary: string): string | undefined {
  const dirs = [
    ...(IS_WINDOWS ? [RUNTIME_DIR] : []),
    ...BINARY_DIRS,
    ...(proc?.env.PATH ?? "").split(path.delimiter),
  ].filter((dir) => path.isAbsolute(dir));
  for (const dir of dirs) {
    const file = dir === RUNTIME_DIR ? findIn(dir, binary) : path.join(dir, binary);
    if (file !== undefined && isExecutable(file)) return file;
  }
  return undefined;
}

export function findWhisper(): string | undefined {
  return findWhisperBinary(WHISPER_BIN);
}

export function formatSize(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

// Hugging Face answers with a redirect to its CDN, and reports the file's size and sha256.
async function modelInfo(model: string) {
  const response = await fetch(modelUrl(model), { method: "HEAD", redirect: "manual" });
  if (response.status === 404) throw new Error(`Unknown model "${model}". See ${MODELS_URL}`);
  if (response.status >= 400) throw new Error(`Model lookup failed: HTTP ${response.status}`);
  const sha256 = response.headers.get("x-linked-etag")?.replaceAll('"', "") ?? "";
  const size = Number(response.headers.get("x-linked-size"));
  if (!/^[0-9a-f]{64}$/.test(sha256) || !(size > 0))
    throw new Error("Model lookup failed: no size or checksum");
  if (size > MAX_MODEL_BYTES) throw new Error(`Model too large: ${formatSize(size)}`);
  return { sha256, size };
}

export async function modelSize(model: string): Promise<string> {
  return formatSize((await modelInfo(model)).size);
}

// Writes `source` to `file`, and rejects unless its size and sha256 match.
export async function writeVerified(
  source: AsyncIterable<Uint8Array>,
  file: string,
  expected: { sha256: string; size: number },
) {
  const hash = createHash("sha256");
  let bytes = 0;
  await pipeline(
    source,
    async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > expected.size) throw new Error("Model download is larger than expected");
        hash.update(chunk);
        yield chunk;
      }
    },
    fs.createWriteStream(file),
  );
  if (bytes !== expected.size || hash.digest("hex") !== expected.sha256)
    throw new Error("Model download failed the integrity check");
}

export async function downloadModel(model: string) {
  const info = await modelInfo(model);
  const sha256 = MODEL_SHA256[model] ?? info.sha256;
  const response = await fetch(modelUrl(model));
  if (!response.ok || !response.body) throw new Error(`Download failed: HTTP ${response.status}`);
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const target = path.join(DOWNLOAD_DIR, fileName(model));
  const partial = `${target}.part`;
  try {
    await writeVerified(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      partial,
      { sha256, size: info.size },
    );
    fs.renameSync(partial, target);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
}

interface RuntimeAsset {
  name: string;
  url: string;
  size: number;
  sha256: string;
}

let runtimeAssetPromise: Promise<RuntimeAsset> | undefined;

// GitHub reports the release asset's size and sha256 digest. The CPU build is a few MB.
async function fetchRuntimeAsset(): Promise<RuntimeAsset> {
  const response = await fetch(RUNTIME_RELEASE_URL, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "opencode-dictation" },
  });
  if (!response.ok) throw new Error(`whisper.cpp release lookup failed: HTTP ${response.status}`);
  const release = (await response.json()) as {
    assets?: { name?: string; size?: number; digest?: string; browser_download_url?: string }[];
  };
  const asset = release.assets?.find((entry) => entry.name === RUNTIME_ASSET);
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? "")?.[1];
  const size = asset?.size ?? 0;
  if (!asset?.browser_download_url || !sha256 || !(size > 0))
    throw new Error(`No verified ${RUNTIME_ASSET} in whisper.cpp release ${RUNTIME_RELEASE}`);
  if (size > MAX_RUNTIME_BYTES) throw new Error("whisper.cpp runtime is larger than expected");
  return { name: RUNTIME_ASSET, url: asset.browser_download_url, size, sha256 };
}

// Memoized; a failed lookup clears the cache so the next attempt retries.
function runtimeAsset(): Promise<RuntimeAsset> {
  const pending =
    runtimeAssetPromise ??
    fetchRuntimeAsset().catch((err) => {
      runtimeAssetPromise = undefined;
      throw err;
    });
  runtimeAssetPromise = pending;
  return pending;
}

// Downloads and extracts the official Windows build into RUNTIME_DIR.
// tar.exe ships with Windows 10 1803 and later, and System32 is on even Desktop's minimal PATH.
export async function downloadRuntime(): Promise<string> {
  const asset = await runtimeAsset();
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-dictation-"));
  const zip = path.join(dir, asset.name);
  try {
    const response = await fetch(asset.url);
    if (!response.ok || !response.body)
      throw new Error(`Runtime download failed: HTTP ${response.status}`);
    await writeVerified(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      zip,
      { sha256: asset.sha256, size: asset.size },
    );
    const tar = path.join(proc?.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    let extracted;
    try {
      extracted = await run(tar, ["-xf", zip, "-C", RUNTIME_DIR]);
    } catch {
      throw new Error("Could not run tar.exe; Windows 10 version 1803 or later is required");
    }
    const { code, stderr } = extracted;
    if (code !== 0) throw new Error(`Extraction failed: ${stderr.trim().split("\n").pop()}`);
    const binary = findWhisper();
    if (!binary) throw new Error(`${WHISPER_BIN} not found after extraction`);
    return binary;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// whisper-cli and whisper-server both default to a handful of threads: measured
// ~8 s for an 8 s clip on a 32-core box, 2.9 s with 16. Shared with server.ts
// so both paths run the same width.
//
// The width caps at PHYSICAL cores, not logical: hyperthreads add 10-20% at
// most, and oversubscription made encoding 2x slower on a 6-core laptop
// (ggml-org/whisper.cpp#89, #3194, #200; details and sources in
// docs/research/whisper-cpp-live-performance.md). The 16 ceiling stays: it was
// the measured best on a 32-core box and the gain flattens past it.
const THREAD_CAP = 16;

// Physical-core detection, attempted once per process. macOS: sysctl. Windows:
// one PowerShell CIM query (summed over sockets), ~0.5 s on the first call -
// never at startup. Failure (or another platform) leaves the value undefined;
// clampThreads then falls back to logical cores, the previous behaviour.
const EXEC_OPTS = { timeout: 5_000, windowsHide: true };
let physicalCores: number | undefined;
let physicalCoresTried = false;

function detectPhysicalCores(): number | undefined {
  if (physicalCoresTried) return physicalCores;
  physicalCoresTried = true;
  let command: string | undefined;
  if (proc?.platform === "darwin") command = "sysctl -n hw.physicalcpu";
  else if (IS_WINDOWS)
    command =
      'powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum"';
  if (command === undefined) return physicalCores;
  try {
    const parsed = Number.parseInt(execSync(command, EXEC_OPTS).toString().trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) physicalCores = parsed;
  } catch {
    // Detection failed: stay on logical cores.
  }
  return physicalCores;
}

// The pure core of whisperThreads(), exported for unit tests: never above the
// logical count or the cap, never below 1.
export function clampThreads(physical: number | undefined, logical: number): number {
  return Math.max(1, Math.min(physical ?? logical, logical, THREAD_CAP));
}

export function whisperThreads(): number {
  return clampThreads(detectPhysicalCores(), os.cpus().length);
}

export function parseWhisperOutput(stdout: string): string {
  return stdout
    .replace(/\[.*?\]/g, "")
    .replace(/\(.*?\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function transcribe(
  wav: Uint8Array,
  input: { binary: string; model: string; language: string },
): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-dictation-"));
  const file = path.join(dir, "recording.wav");
  try {
    assertWav(wav);
    // Trailing-silence trim: whisper hallucinates words over long silent
    // stretches (a stray "you" appended after the real transcript), so only
    // the audio plus a short pad gets decoded. A WAV with no sound above the
    // gate skips whisper entirely: the empty result makes the window report
    // no speech (or keep a live draft), instead of decoding silence.
    const trimmed = trimTrailingSilence(
      wav,
      SOUND_LEVEL,
      Math.round((SILENCE_PAD_MS * SAMPLE_RATE) / 1000),
    );
    if (trimmed === undefined) return "";
    fs.writeFileSync(file, trimmed.wav);
    const args = [
      "-m",
      input.model,
      "-f",
      file,
      "-l",
      input.language,
      "-np",
      "-nt",
      "-t",
      String(whisperThreads()),
    ];
    const { code, stdout, stderr } = await run(input.binary, args);
    // whisper-cli exits 0 on an unknown language and prints the error instead.
    const languageError = stderr.match(/error: unknown language '([^']+)'/);
    if (languageError) throw new Error(`Unknown whisper language: ${languageError[1]}`);
    if (code !== 0)
      throw new Error(stderr.trim().split("\n").pop() || `whisper-cli exited (${code})`);
    return parseWhisperOutput(stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function run(binary: string, args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const proc = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("Transcription timed out"));
    }, TIMEOUT_MS);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// The dictation engine: sherpa-onnx running the Parakeet TDT 0.6b v3 model.
// Windows and macOS (spec #35): the engine is a spawned subprocess (the
// profile's engine binary - sherpa-onnx-offline on macOS, sherpa-onnx-
// offline.exe on Windows), never a native module: the packaging rules
// forbid install scripts and OpenCode installs the plugin from Git. One CLI
// invocation per dictation transcribes the whole recording; its JSON
// result's text field is the transcript. Downloads (runtime + model bundle)
// are verified against the release API's reported size and sha256 before
// use.

import { execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { hintArgs } from "./hints.ts";
import { assertWav, HEADER_BYTES } from "./wav.ts";

// The window sandbox evaluates this bundle without the `process` global (node: modules are
// available, process is not), so every process access goes through this guarded reference.
// The values that matter are only read in the main process, where `process` exists.
const proc: NodeJS.Process | undefined = typeof process === "undefined" ? undefined : process;

// Decode timeout for one final pass. The 5-min (300 s) cap decodes in ~17 s on
// CPU (RTF rises with length), so 120 s is generous headroom.
const TIMEOUT_MS = 120_000;

// Tar extraction gets its own timeout: the 120 s above bounds one decode pass,
// while unpacking the ~487 MB model tarball is disk-bound and a slow disk can
// legitimately take much longer (10 min, independent of the recording cap).
const EXTRACTION_TIMEOUT_MS = 600_000;

// The pinned engine-runtime release tag: the profile's runtime asset name
// embeds it (the model-release pin and the download caps stay with the
// download code below).
const RUNTIME_RELEASE = "v2.0.4";

// The one home for every value that differs between Windows and macOS
// (spec #35, ticket #36): the install dirs, the engine and live-server
// binary names, the runtime asset per platform and arch, the extraction
// tool and its missing-tar quote, the physical-cores detection command,
// the engine kill signal and the platform fact itself (isDarwin - ticket
// #39's live gate keys on it, so no consumer ever compares a platform
// string outside this profile).
// Pure - explicit inputs only, no ambient reads; the glue (hostProfile)
// reads process/os/env once and passes the values in. darwin is the only
// alternative profile: every other platform - including the window
// sandbox's undefined, where `process` does not exist - keeps the Windows
// values the plugin ships with, and none of these values are consumed
// there anyway.
export interface PlatformProfileInputs {
  platform?: string; // process.platform
  arch?: string; // process.arch
  homeDir: string; // os.homedir()
  localAppData?: string; // process.env.LOCALAPPDATA (Windows only)
  systemRoot?: string; // process.env.SystemRoot (Windows only)
}

export interface PlatformProfile {
  // The platform fact every other value derives from. Main-side glue asks
  // this instead of reading process.platform itself (the window sandbox
  // has no process and keeps the Windows default - false - like every
  // other value here).
  isDarwin: boolean;
  // Install dirs under the per-user app data, deliberately NOT the legacy
  // whisper runtime dir (... \opencode-dictation\bin), so post-hand-check
  // cleanup of legacy files cannot touch the new install.
  runtimeDir: string;
  modelsDir: string;
  engineBinary: string;
  serverBinary: string;
  runtimeAsset: string;
  tarPath: string;
  // The readable quote for extract()'s missing-tar (ENOENT) path. The
  // platform-conditional wording lives here (the seam invariant): a macOS
  // user with a missing or broken tar is never told a Windows requirement.
  tarMissingMessage: string;
  coresCommand: string;
  killSignal: NodeJS.Signals;
}

export function platformProfile(inputs: PlatformProfileInputs): PlatformProfile {
  const { platform, arch, homeDir, localAppData, systemRoot } = inputs;
  const isDarwin = platform === "darwin";
  // Path joining follows the PROFILED platform, not the host: the pure
  // function must produce darwin paths on any host (path.posix) and
  // Windows paths on any host (path.win32), so the unit tests pin exact
  // literals wherever they run. On the real host each matches its own
  // path.join exactly (Windows: path.join === path.win32.join).
  const join = isDarwin ? path.posix.join : path.win32.join;
  // The asset-name arch policy from before the profile (anything that is not
  // arm64 got x64), now applied to both platforms.
  const assetArch = arch === "arm64" ? "arm64" : "x64";
  if (isDarwin) {
    // The macOS-conventional per-user app data: the one-for-one mirror of
    // the Windows local-app-data semantics (spec #35). The Windows env
    // inputs are ignored here.
    const appData = join(homeDir, "Library", "Application Support", "opencode-desktop-dictation");
    const tarPath = "/usr/bin/tar";
    return {
      isDarwin: true,
      runtimeDir: join(appData, "sherpa"),
      modelsDir: join(appData, "models"),
      engineBinary: "sherpa-onnx-offline",
      serverBinary: "sherpa-onnx-offline-websocket-server",
      runtimeAsset: `sherpa-onnx-${RUNTIME_RELEASE}-osx-${assetArch}-shared-no-tts.tar.bz2`,
      tarPath,
      // macOS ships tar in every release: a missing or broken copy means a
      // damaged system, not a missing feature to install.
      tarMissingMessage: `Could not run ${tarPath}; macOS ships tar in every release, so a missing or broken copy means a damaged system`,
      coresCommand: "sysctl -n hw.physicalcpu",
      killSignal: "SIGKILL",
    };
  }
  const appData = join(
    localAppData ?? join(homeDir, "AppData", "Local"),
    "opencode-desktop-dictation",
  );
  return {
    isDarwin: false,
    runtimeDir: join(appData, "sherpa"),
    modelsDir: join(appData, "models"),
    engineBinary: "sherpa-onnx-offline.exe",
    serverBinary: "sherpa-onnx-offline-websocket-server.exe",
    runtimeAsset: `sherpa-onnx-${RUNTIME_RELEASE}-win-${assetArch}-shared-MD-Release-no-tts.tar.bz2`,
    tarPath: join(systemRoot ?? "C:\\Windows", "System32", "tar.exe"),
    // Byte-identical to the message the plugin shipped before the profile
    // (the Windows byte-identity requirement): Windows 10 1803+ ships
    // tar.exe, so a missing one means an older Windows.
    tarMissingMessage: "Could not run tar.exe; Windows 10 version 1803 or later is required",
    coresCommand:
      'powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum"',
    killSignal: "SIGKILL",
  };
}

// This process's profile, resolved once: the ambient reads live here (the
// window sandbox has no `process`, so platform/arch/env stay undefined and
// the profile keeps its Windows defaults there). Every platform-dependent
// code path in this module and in live-server.ts consumes it - no
// platform-conditional constant or branch exists outside platformProfile.
export const hostProfile: PlatformProfile = platformProfile({
  platform: proc?.platform,
  arch: proc?.arch,
  homeDir: os.homedir(),
  localAppData: proc?.env.LOCALAPPDATA,
  systemRoot: proc?.env.SystemRoot,
});

const isExecutable = (file: string) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// The tarball layout can shift between releases, so look one directory deep in
// the managed dir too: the extracted bin/ lands right under it.
function findIn(dir: string, binary: string): string | undefined {
  const direct = path.join(dir, binary);
  if (isExecutable(direct)) return direct;
  if (!fs.existsSync(dir)) return undefined;
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name, binary))
    .find(isExecutable);
}

// Searches for an engine binary: the managed runtime dir first (Desktop
// starts with a minimal PATH), then PATH itself. Pure discovery against the
// two search roots; exported so the live dictation server binary (a sibling
// of the final-pass engine binary in the same runtime) uses the same lookup.
export function findRuntimeBinary(binary: string): string | undefined {
  const managed = findIn(hostProfile.runtimeDir, binary);
  if (managed !== undefined) return managed;
  for (const dir of (proc?.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, binary);
    if (isExecutable(file)) return file;
  }
  return undefined;
}

// The final-pass engine binary.
export function findEngine(): string | undefined {
  return findRuntimeBinary(hostProfile.engineBinary);
}

// The fixed Parakeet TDT 0.6b v3 int8 bundle, as extracted from its tarball:
// these four files directly in the model directory are the whole contract.
export const MODEL_FILE_NAMES = {
  tokens: "tokens.txt",
  encoder: "encoder.int8.onnx",
  decoder: "decoder.int8.onnx",
  joiner: "joiner.int8.onnx",
} as const;

// The four files travel together as one bundle: full paths under a model
// directory, handed out by findModelBundle() and consumed whole downstream.
export interface ModelBundle {
  tokens: string;
  encoder: string;
  decoder: string;
  joiner: string;
}

// The four bundle files under `dir`, as full paths. Pure path joining, so the
// composition is testable without a model install; exported for unit tests
// like clampThreads.
export function modelFilesIn(dir: string): ModelBundle {
  return {
    tokens: path.join(dir, MODEL_FILE_NAMES.tokens),
    encoder: path.join(dir, MODEL_FILE_NAMES.encoder),
    decoder: path.join(dir, MODEL_FILE_NAMES.decoder),
    joiner: path.join(dir, MODEL_FILE_NAMES.joiner),
  };
}

const MODEL_FILES = Object.values(MODEL_FILE_NAMES);

// True when `dir` holds every file of the model bundle as a regular file.
// Pure discovery against a directory path: testable with temp dirs, and the
// check downloadModel() runs after extraction.
export function hasModelFiles(dir: string): boolean {
  return MODEL_FILES.every((name) => {
    try {
      return fs.statSync(path.join(dir, name)).isFile();
    } catch {
      return false;
    }
  });
}

// The installed model bundle, or undefined when it is missing or incomplete.
export function findModelBundle(): ModelBundle | undefined {
  const dir = hostProfile.modelsDir;
  return hasModelFiles(dir) ? modelFilesIn(dir) : undefined;
}

// The project model-release pin and the download caps (the runtime tag
// lives up in the platform profile, whose asset name embeds it). Both
// tarballs are verified against the release API's reported size and sha256
// digest at download time (user story: every downloaded file is checked
// before use; a corrupt or tampered download is rejected, not run).
const MODEL_RELEASE = "asr-models";
const MODEL_ASSET = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2";
const MAX_RUNTIME_BYTES = 100e6; // the runtime tarball is ~27 MB
const MAX_MODEL_BYTES = 1e9; // the model tarball is ~487 MB

interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
  sha256: string;
}

// Unauthenticated api.github.com calls are limited to 60 requests per hour
// per source IP, and CI runners egress through shared IPs, so an exhausted
// pool 403s for reasons unrelated to this plugin. When the environment
// provides a token (CI passes the built-in GITHUB_TOKEN; user machines leave
// it unset) authenticate instead and ride the per-repo budget. The typeof
// guard keeps the renderer bundle (gui.tsx imports this module) from
// touching process at all.
const GITHUB_TOKEN = typeof process !== "undefined" ? process.env.GITHUB_TOKEN : undefined;

async function fetchReleaseAsset(
  tag: string,
  name: string,
  maxBytes: number,
  what: string,
): Promise<ReleaseAsset> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "opencode-desktop-dictation",
  };
  if (GITHUB_TOKEN !== undefined && GITHUB_TOKEN !== "")
    headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  const response = await fetch(
    `https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/tags/${tag}`,
    { headers },
  );
  if (!response.ok) {
    // GitHub's 403 body names whose budget ran out; the bare status code was
    // missing exactly that diagnosis. Headers plus a body snippet make the
    // next failure explain itself.
    const remaining = response.headers.get("x-ratelimit-remaining") ?? "unknown";
    const reset = response.headers.get("x-ratelimit-reset") ?? "unknown";
    const body = (await response.text()).slice(0, 200);
    throw new Error(
      `${what} release lookup failed: HTTP ${response.status} ` +
        `(x-ratelimit-remaining: ${remaining}, x-ratelimit-reset: ${reset}); body: ${body}`,
    );
  }
  const release = (await response.json()) as {
    assets?: { name?: string; size?: number; digest?: string; browser_download_url?: string }[];
  };
  const asset = release.assets?.find((entry) => entry.name === name);
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? "")?.[1];
  const size = asset?.size ?? 0;
  if (!asset?.browser_download_url || !sha256 || !(size > 0))
    throw new Error(`No verified ${name} in sherpa-onnx release ${tag}`);
  if (size > maxBytes) throw new Error(`${what} is larger than expected`);
  return { name, url: asset.browser_download_url, size, sha256 };
}

// Memoized lookups; a failed lookup clears the cache so the next attempt
// retries (an interrupted download must not brick the plugin).
function memoized<T>(fetcher: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= fetcher().catch((err: unknown) => {
      pending = undefined;
      throw err;
    });
    return pending;
  };
}

const runtimeAsset = memoized(() =>
  fetchReleaseAsset(RUNTIME_RELEASE, hostProfile.runtimeAsset, MAX_RUNTIME_BYTES, "runtime"),
);
const modelAsset = memoized(() =>
  fetchReleaseAsset(MODEL_RELEASE, MODEL_ASSET, MAX_MODEL_BYTES, "speech model"),
);

// The download sizes for the first-run confirmation dialogs.
export async function runtimeSize(): Promise<string> {
  return formatSize((await runtimeAsset()).size);
}

export async function modelSize(): Promise<string> {
  return formatSize((await modelAsset()).size);
}

async function downloadVerified(asset: ReleaseAsset, archive: string, what: string) {
  const response = await fetch(asset.url);
  if (!response.ok || !response.body)
    throw new Error(`${what} download failed: HTTP ${response.status}`);
  await writeVerified(
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
    archive,
    { sha256: asset.sha256, size: asset.size },
  );
}

// The system tar from the profile: Windows 10 1803 and later ship bsdtar in
// System32 (on even Desktop's minimal PATH); macOS always has /usr/bin/tar.
// Both handle bzip2 and keep the exec bits. --strip-components=1 drops the
// tarball's top-level directory so bin/ (resp. the model files) land
// directly under the target dir.
async function extract(archive: string, dir: string): Promise<void> {
  const tar = hostProfile.tarPath;
  let extracted;
  try {
    extracted = await run(
      tar,
      ["--strip-components=1", "-xf", archive, "-C", dir],
      "Extraction timed out",
      EXTRACTION_TIMEOUT_MS,
    );
  } catch (err) {
    // The missing-tar quote is the profile's (every platform-conditional
    // string lives there - no inline platform branch here): each platform
    // is told its own requirement, readably (spec story 21, ticket #39).
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT")
      throw new Error(hostProfile.tarMissingMessage);
    throw err;
  }
  if (extracted.code !== 0)
    throw new Error(`Extraction failed: ${extracted.stderr.trim().split("\n").pop()}`);
}

// One download+verify+extract for both tarballs: create the target dir, stage
// the download under a temp dir, verify size+sha256 against the release API's
// report, extract into the target, then run the caller's post-extraction
// check. The staging dir is removed on every exit path.
async function downloadAndExtract<T>(
  asset: ReleaseAsset,
  what: string,
  dir: string,
  afterExtract: () => T,
): Promise<T> {
  fs.mkdirSync(dir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-desktop-dictation-"));
  const archive = path.join(staging, asset.name);
  try {
    await downloadVerified(asset, archive, what);
    await extract(archive, dir);
    return afterExtract();
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// Downloads and extracts the runtime into the profile's runtime dir; returns
// the engine binary the extraction produced.
export async function downloadRuntime(): Promise<string> {
  return downloadAndExtract(await runtimeAsset(), "Runtime", hostProfile.runtimeDir, () => {
    const binary = findEngine();
    if (!binary) throw new Error(`${hostProfile.engineBinary} not found after extraction`);
    return binary;
  });
}

// Downloads and extracts the model bundle into the profile's model dir. The
// bundle is fixed: there is nothing to name and no model picker.
export async function downloadModel(): Promise<void> {
  await downloadAndExtract(await modelAsset(), "Speech model", hostProfile.modelsDir, () => {
    if (!hasModelFiles(hostProfile.modelsDir))
      throw new Error("Speech model files not found after extraction");
  });
}

// Writes `source` to `file`, and rejects unless its size and sha256 match the
// release API's report. Both downloads (runtime tarball, model tarball) go
// through here, so a corrupt or tampered download is rejected before use.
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
        if (bytes > expected.size) throw new Error("Download is larger than expected");
        hash.update(chunk);
        yield chunk;
      }
    },
    fs.createWriteStream(file),
  );
  if (bytes !== expected.size || hash.digest("hex") !== expected.sha256)
    throw new Error("Download failed the integrity check");
}

export function formatSize(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

// The width caps at PHYSICAL cores, not logical: hyperthreads add 10-20% at
// most, and oversubscription made encoding 2x slower on a 6-core laptop
// (ggml-org/whisper.cpp#89, #3194, #200). The 16 ceiling stays: it was the
// measured best on a 32-core box and the gain flattens past it.
const THREAD_CAP = 16;

// The pure core of parakeetThreads(), exported for unit tests: never above the
// logical count or the cap, never below 1.
export function clampThreads(physical: number | undefined, logical: number): number {
  return Math.max(1, Math.min(physical ?? logical, logical, THREAD_CAP));
}

// Physical-core detection, attempted once per process: one query - the
// profile's coresCommand (a PowerShell CIM sum on Windows, sysctl on
// macOS), ~0.5 s on the first call - never at startup. Failure leaves the
// value undefined; clampThreads then falls back to logical cores.
const EXEC_OPTS = { timeout: 5_000, windowsHide: true };
let physicalCores: number | undefined;
let physicalCoresTried = false;

function detectPhysicalCores(): number | undefined {
  if (physicalCoresTried) return physicalCores;
  physicalCoresTried = true;
  try {
    const parsed = Number.parseInt(
      execSync(hostProfile.coresCommand, EXEC_OPTS).toString().trim(),
      10,
    );
    if (Number.isFinite(parsed) && parsed > 0) physicalCores = parsed;
  } catch {
    // Detection failed: stay on logical cores.
  }
  return physicalCores;
}

export function parakeetThreads(): number {
  return clampThreads(detectPhysicalCores(), os.cpus().length);
}

// The CLI invocation, in the exact shape the spike verified against the real
// engine (sherpa-onnx v2.0.4): --key=value form throughout, the wav file last.
// The model type must be nemo_transducer: the help text lists only "transducer",
// but the generic type crashes on this bundle (missing vocab_size metadata)
// while nemo_transducer single-loads it (~1.3 s vs ~2.5 s).
export interface EngineArgs extends ModelBundle {
  threads: number;
  wav: string;
  // The word-hint flags from hintArgs (see hints.ts).
  hints?: string[];
}

export function buildEngineArgs(input: EngineArgs): string[] {
  return [
    "--print-args=false",
    `--tokens=${input.tokens}`,
    `--encoder=${input.encoder}`,
    `--decoder=${input.decoder}`,
    `--joiner=${input.joiner}`,
    "--model-type=nemo_transducer",
    `--num-threads=${input.threads}`,
    ...(input.hints ?? []),
    input.wav,
  ];
}

// The engine prints one JSON object per line. Only "text" becomes the
// transcript; the timestamp/token/log-probability fields are ignored. Digital
// silence decodes to an empty text (verified against the real engine), which
// is a valid result: the window turns an empty transcript into the "no speech
// detected" toast. Stray non-JSON stdout lines are skipped; a JSON object
// without a usable text field is a malformed result, not noise.
export function parseSherpaOutput(stdout: string): string {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const field = (parsed as { text?: unknown }).text;
    if (field === undefined) throw new Error("Engine result has no text field");
    if (typeof field !== "string") throw new Error("Engine result text is not a string");
    return field.trim();
  }
  throw new Error("Engine produced no JSON result");
}

function run(binary: string, args: string[], timeoutMessage: string, timeoutMs: number) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill(hostProfile.killSignal);
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// The engine colourises its error lines with ANSI SGR codes (ESC [ ... m), so
// a toast quoting stderr verbatim would show those control codes as garbage
// (ticket #5). This CSI pattern strips them; the observed crash line was
// ESC[1;31m ... ESC[m around an onnxruntime error. Matching ESC - a control
// character - is the entire point of an ANSI stripper, so the lint rule is
// disabled here deliberately.
// eslint-disable-next-line no-control-regex
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

// Pure: remove ANSI escape sequences from engine output, leaving readable text.
export function stripAnsi(text: string): string {
  return text.replace(ANSI_CSI, "");
}

// A readable one-line quote of an engine failure for the toast: strip the ANSI
// codes, then take the last non-empty line - the most recent message, which on
// a crash is the engine's error (the config dump and progress lines come
// first). With nothing readable left, fall back to the exit code, so a genuine
// failure stays distinguishable from "heard nothing" (story 17).
export function engineFailureQuote(stderr: string, code: number | null): string {
  const lines = stripAnsi(stderr)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines[lines.length - 1] ?? `Engine exited (${code})`;
}

// The engine's frontend conv needs at least one feature frame. Measured against
// sherpa-onnx v2.0.4 + the Parakeet v3 int8 bundle (ticket #5 probe): a WAV of
// <=79 samples gives it an empty input ({0,128}) and onnxruntime aborts the
// whole process, while >=80 samples decode cleanly (digital silence to empty
// text). 80 samples is 5 ms - far below any real word - so a recording this
// short is a near-zero-length tap, not speech.
const MIN_DECODABLE_SAMPLES = 80;

// Pure: does this (assertWav-valid) recording hold enough samples for the
// engine to decode? Below the boundary the engine crashes, so the final pass
// treats it as "heard nothing" instead of spawning it.
export function hasDecodableSamples(wav: Uint8Array): boolean {
  return (wav.length - HEADER_BYTES) / 2 >= MIN_DECODABLE_SAMPLES;
}

// One final pass: write the recording to a temp WAV, run the engine CLI on the
// whole file, and return the transcript from its JSON result. No trim and no
// no-speech gate: the engine decodes digital silence (>= MIN_DECODABLE_SAMPLES)
// to empty text (verified), which the window turns into the "no speech
// detected" toast. A recording too short to decode - the near-zero-length tap
// of a quick shortcut press, the zero-sample watch item from the spec's Further
// Notes - is treated as no speech rather than crashing the engine (ticket #5:
// a user-authorised narrowing, since it rejects only sub-5 ms recordings, not
// silence).
export async function transcribe(
  wav: Uint8Array,
  input: { binary: string; model: ModelBundle; threads: number },
): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-desktop-dictation-"));
  const file = path.join(dir, "recording.wav");
  try {
    assertWav(wav);
    // A recording too short to decode is "heard nothing", not a crash: return
    // the empty transcript the window already shows as "No speech detected".
    if (!hasDecodableSamples(wav)) return "";
    fs.writeFileSync(file, wav);
    // The bundle spreads into the engine args here, the one spread site.
    const args = buildEngineArgs({
      ...input.model,
      threads: input.threads,
      wav: file,
      hints: hintArgs(dir, input.model.tokens),
    });
    const { code, stdout, stderr } = await run(
      input.binary,
      args,
      "Transcription timed out",
      TIMEOUT_MS,
    ).catch((err: unknown) => {
      // A spawn failure (missing binary) rejects before anything runs:
      // quote it readably instead of leaking a bare ENOENT. Timeouts keep
      // their own message.
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT")
        throw new Error(`Engine binary not found: ${input.binary}`);
      throw err;
    });
    if (code !== 0) throw new Error(engineFailureQuote(stderr, code));
    return parseSherpaOutput(stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

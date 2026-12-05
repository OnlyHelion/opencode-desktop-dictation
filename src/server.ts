import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { findWhisperBinary, IS_WINDOWS } from "./whisper.ts";

// Resident whisper-server for live dictation chunks. Unlike the per-chunk
// whisper-cli spawn (which reloads the model every time), the server keeps the
// model in memory across chunks. One slot at a time, keyed by (model, language):
// a request for a different key stops the old server and starts a new one.
// ANY failure poisons the slot so the caller falls back to the CLI path - live
// dictation must never break because of the server.
//
// This bundle is also evaluated in the window sandbox, so (like whisper.ts) this
// module only touches node: builtins and never `process`/`os` directly; the one
// platform check comes from whisper.ts's guarded constant.

// Callers distinguish "server path unavailable, use the CLI" from real errors.
export class ChunkServerUnavailable extends Error {
  constructor(message = "whisper-server is unavailable") {
    super(message);
    this.name = "ChunkServerUnavailable";
  }
}

const SERVER_BIN = IS_WINDOWS ? "whisper-server.exe" : "whisper-server";
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 250;
// A probe that gets no answer within this window counts as "not ready yet";
// the port may be mid-bind. The overall 30 s deadline still applies.
const PROBE_TIMEOUT_MS = 2_000;
const INFER_TIMEOUT_MS = 30_000;
// Safety net: a window that dies without calling stopChunkServer() would leave a
// ~600 MB resident process behind, so auto-stop 120 s after the last chunk. A
// killed OpenCode main process can still orphan the server until the idle timer
// fires in a NEW main process - documented v2 limitation, no process sweeping.
const IDLE_TIMEOUT_MS = 120_000;
// Keep the last ~64 KB of server output so startup failures quote a log tail.
const MAX_LOG_BYTES = 64 * 1024;

interface EnsureOptions {
  // whisper-server path from findWhisperServer().
  binary: string;
  // Resolved model FILE path (findModel result), not the settings name.
  model: string;
  // Already-resolved language code ('auto' allowed).
  language: string;
  // whisperThreads(): min(cpus, 16). The server defaults to 4 and must be told.
  threads: number;
}

interface Slot {
  proc: ChildProcess;
  port: number;
  model: string;
  language: string;
  log: { push(text: string): void; tail(): string };
  dead: boolean;
}

let slot: Slot | undefined;
// Set by the first ensure/infer failure; only stopChunkServer() clears it, so a
// broken server is never retried within a session (chunks go straight to CLI).
let poisoned = false;
// Serializes concurrent ensureChunkServer calls into a single start. The window
// starts one live session at a time, so concurrent ensures share one key.
let starting: Promise<void> | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
// Bumped by every killSlot(); an in-flight start whose generation went stale
// discards its result instead of resurrecting a server the caller just stopped.
let slotGeneration = 0;

export function findWhisperServer(): string | undefined {
  return findWhisperBinary(SERVER_BIN);
}

// Keeps the last MAX_LOG_BYTES of server output; older chunks fall off the front.
function createLog() {
  const parts: string[] = [];
  let size = 0;
  return {
    push(text: string) {
      parts.push(text);
      size += text.length;
      while (size > MAX_LOG_BYTES && parts.length > 1) size -= parts.shift()?.length ?? 0;
    },
    tail: () => parts.join(""),
  };
}

// Binds port 0 so the OS assigns a free ephemeral port, then releases it for the
// server. Never hardcode 8080: another app (or a previous server) may hold it.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address !== null && typeof address === "object") resolve(address.port);
        else reject(new Error("Could not pick a free port"));
      });
    });
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Flags per the binary's --help: -t defaults to 4 (always pass min(cpus,16)),
// -nt drops timestamps, -sns suppresses non-speech tokens. No --vad: it needs a
// separate VAD model, and the window already gates RMS.
function spawnServer(opts: EnsureOptions, port: number) {
  const log = createLog();
  const proc = spawn(
    opts.binary,
    [
      "-m",
      opts.model,
      "-t",
      String(opts.threads),
      "-l",
      opts.language,
      "-nt",
      "-sns",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  proc.stdout?.on("data", (chunk: Buffer) => log.push(chunk.toString("utf8")));
  proc.stderr?.on("data", (chunk: Buffer) => log.push(chunk.toString("utf8")));
  return { proc, log };
}

// Any HTTP answer (even an error status) means the server is listening; using
// node:http keeps the poll working even where fetch is missing.
function probeReady(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ready: boolean) => {
      if (!settled) {
        settled = true;
        resolve(ready);
      }
    };
    const request = http.get(`http://127.0.0.1:${port}/`, (response) => {
      response.resume(); // drain the body; only the answer matters
      done(true);
    });
    request.setTimeout(PROBE_TIMEOUT_MS, () => request.destroy());
    request.on("error", () => done(false));
    // destroy() may end the request without an error event; settle either way.
    request.on("close", () => done(false));
  });
}

// A start failure where the process died before becoming ready: worth one retry
// on a fresh port. Timeouts are NOT retried - the port answered but the model
// load is slow or stuck, and a fresh spawn would be slow again.
class DiedDuringStartup extends Error {}

function withLogTail(message: string, log: { tail(): string }): string {
  const tail = log.tail().trim();
  return tail === "" ? message : `${message}; server log: ${tail}`;
}

// Polls GET / every 250 ms until the server answers or the deadline passes.
// Rejects with DiedDuringStartup (log tail appended by the caller) if the
// process exits or errors first, so a dead spawn surfaces immediately instead
// of waiting out the full timeout.
async function awaitReady(candidate: Slot): Promise<void> {
  const died = new Promise<DiedDuringStartup>((resolve) => {
    candidate.proc.once("error", (err) =>
      resolve(new DiedDuringStartup(`whisper-server failed to start: ${err.message}`)),
    );
    candidate.proc.once("close", (code) =>
      resolve(new DiedDuringStartup(`whisper-server exited (code ${String(code)}) during startup`)),
    );
  });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (await probeReady(candidate.port)) return;
    const outcome = await Promise.race([sleep(READY_POLL_MS), died]);
    if (outcome !== undefined) throw outcome;
    if (Date.now() >= deadline)
      throw new Error(`whisper-server did not become ready within ${READY_TIMEOUT_MS / 1000} s`);
  }
}

function killProc(proc: ChildProcess): void {
  try {
    // Default signal: verified to terminate whisper-server cleanly, on both
    // platforms (Windows maps it to TerminateProcess).
    proc.kill();
  } catch {
    // The process is already gone; nothing to clean up.
  }
}

async function startSlot(opts: EnsureOptions): Promise<Slot> {
  let lastError: Error | undefined;
  // One retry with a fresh port if the spawn dies during startup.
  for (let attempt = 0; attempt < 2; attempt++) {
    const port = await freePort();
    const { proc, log } = spawnServer(opts, port);
    const candidate: Slot = {
      proc,
      port,
      model: opts.model,
      language: opts.language,
      log,
      dead: false,
    };
    try {
      await awaitReady(candidate);
      return candidate;
    } catch (err) {
      const failure = err instanceof Error ? err : new Error(String(err));
      killProc(proc);
      lastError = new Error(withLogTail(failure.message, log));
      if (!(failure instanceof DiedDuringStartup)) break;
    }
  }
  throw lastError ?? new Error("whisper-server failed to start");
}

export async function ensureChunkServer(opts: EnsureOptions): Promise<void> {
  if (poisoned) throw new ChunkServerUnavailable("whisper-server failed earlier in this session");
  if (
    slot !== undefined &&
    !slot.dead &&
    slot.model === opts.model &&
    slot.language === opts.language
  )
    return; // idempotent: this (model, language) is already warm.
  starting ??= startNewSlot(opts);
  return starting;
}

async function startNewSlot(opts: EnsureOptions): Promise<void> {
  // A server for a different (model, language) must go before the new one.
  killSlot();
  const generation = slotGeneration;
  try {
    const next = await startSlot(opts);
    if (generation !== slotGeneration) {
      // stopChunkServer() ran mid-start: discard the result instead of leaking
      // a server the caller just asked to kill.
      killProc(next.proc);
      return;
    }
    next.proc.once("close", () => {
      // Mark the slot dead so a crashed server is not trusted; the next infer
      // fails fast and poisons, and a fresh ensure() restarts it.
      if (slot === next) slot.dead = true;
    });
    slot = next;
    armIdleTimer();
  } catch (err) {
    // Only poison when the slot was not stopped meanwhile: stop() must always
    // leave the module clean for the next session.
    if (generation === slotGeneration) poisoned = true;
    throw err;
  } finally {
    starting = undefined;
  }
}

// whisper-server answers with JSON like { "text": " The quick brown fox...\n" }:
// stray leading space and trailing newline, so trim before returning. Exported
// for unit tests (the fetch path below needs no other seam).
export function parseInferenceResponse(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("whisper-server returned invalid JSON");
  }
  const record = (typeof parsed === "object" && parsed !== null ? parsed : {}) as {
    text?: unknown;
  };
  if (typeof record.text !== "string") throw new Error("whisper-server response has no text field");
  return record.text.trim();
}

// Manual multipart/form-data body: one `file` part carrying the WAV bytes, for
// Node builds without fetch/FormData. The boundary is randomized so audio bytes
// can never contain it. Exported for unit tests.
export function buildMultipartBody(wav: Uint8Array): { contentType: string; body: Uint8Array } {
  const boundary = `opencode-dictation-${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="chunk.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, wav, tail]),
  };
}

// Electron's main is modern Node with fetch/FormData/Blob; feature-detect anyway
// so the manual path above stays a real fallback.
const hasFetch = () =>
  typeof fetch === "function" && typeof FormData === "function" && typeof Blob === "function";

async function inferViaFetch(port: number, wav: Uint8Array, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const form = new FormData();
    // slice() copies into a plain ArrayBuffer-backed view (BlobPart rejects the
    // ArrayBufferLike flavor a Uint8Array parameter carries); a chunk is ~96 KB.
    form.append("file", new Blob([wav.slice()], { type: "audio/wav" }), "chunk.wav");
    const response = await fetch(`http://127.0.0.1:${port}/inference`, {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
    if (response.status !== 200)
      throw new Error(`whisper-server inference failed: HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

function inferViaHttp(port: number, wav: Uint8Array, timeoutMs: number): Promise<string> {
  const { contentType, body } = buildMultipartBody(wav);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/inference",
        method: "POST",
        headers: {
          "content-type": contentType,
          // whisper-server's HTTP layer does not accept chunked bodies.
          "content-length": String(body.byteLength),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          if (response.statusCode !== 200)
            reject(
              new Error(`whisper-server inference failed: HTTP ${String(response.statusCode)}`),
            );
          else resolve(Buffer.concat(chunks).toString("utf8"));
        });
      },
    );
    request.setTimeout(timeoutMs, () =>
      request.destroy(new Error("whisper-server inference timed out")),
    );
    request.on("error", reject);
    request.end(body);
  });
}

export async function transcribeChunkServer(
  wav: Uint8Array,
  timeoutMs: number = INFER_TIMEOUT_MS,
): Promise<string> {
  const current = slot;
  if (poisoned || current === undefined || current.dead)
    throw new ChunkServerUnavailable("whisper-server is not running");
  try {
    const body = hasFetch()
      ? await inferViaFetch(current.port, wav, timeoutMs)
      : await inferViaHttp(current.port, wav, timeoutMs);
    const text = parseInferenceResponse(body);
    armIdleTimer();
    return text;
  } catch (err) {
    // Any request failure (non-200, bad JSON, timeout, connection reset)
    // poisons the slot: the caller falls back to the CLI path for this chunk
    // and all later ones, until stopChunkServer() resets.
    killSlot();
    poisoned = true;
    throw err;
  }
}

function clearIdleTimer(): void {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

function armIdleTimer(): void {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    killSlot();
  }, IDLE_TIMEOUT_MS);
  // Node's Timeout handle: a pending idle timer must not hold the event loop
  // (or the test runner) open by itself.
  (idleTimer as { unref?: () => void } | undefined)?.unref?.();
}

function killSlot(): void {
  slotGeneration += 1;
  clearIdleTimer();
  if (slot === undefined) return;
  slot.dead = true;
  killProc(slot.proc);
  slot = undefined;
}

export function stopChunkServer(): void {
  killSlot();
  // Also the poison reset: after a stop/start cycle (e.g. a new live session),
  // a previously failed server gets one more chance.
  poisoned = false;
}

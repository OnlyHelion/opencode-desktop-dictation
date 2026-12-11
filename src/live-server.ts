// The resident sherpa-onnx offline websocket server behind the live draft.
// Protocol (spike-verified 2026-12 against the resident server and the
// official python example): per utterance, one binary frame of
// [u32 LE sample rate][u32 LE payload BYTE count][f32 samples in -1..1],
// ONE JSON reply per utterance on ONE connection, text "Done" to close.
//
// Lifecycle for ticket #8 (minimal): the server is spawned at dictation-
// session start, one connection serves the session's whole-buffer utterances,
// and it is stopped when the session ends - nothing orphaned on the normal
// path. Residency, idle auto-stop, orphan-proofing (a killed window) and
// degradation polish are ticket #10; the slot/kill structure below is the
// shape #10 extends, but this ticket builds none of that.
//
// The window never sees the protocol: it sends the f32 LE sample bytes plus
// the rate over Ipc, and the frame is built here.

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  findModelBundle,
  findRuntimeBinary,
  parakeetThreads,
  type ModelBundle,
} from "./parakeet.ts";
import { MAX_SECONDS } from "./wav.ts";

// Windows-only: the binary name is always the .exe form. It ships in the same
// runtime tarball as sherpa-onnx-offline.exe (zero new downloads).
const SERVER_BINARY = "sherpa-onnx-offline-websocket-server.exe";

// The server loads the model before it accepts a connection (TCP accept =
// ready). The spike measured ~2.6 s on the default double-load; with
// --model-type=nemo_transducer (single-load, verified in the ticket #8 flag
// probe) it is ~1.3-1.5 s. 30 s is generous headroom for a slow disk.
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 250;
// The websocket handshake once the port accepts.
const CONNECT_TIMEOUT_MS = 10_000;

// One whole-buffer decode. The 600 s cap decodes in ~24 s at RTF ~0.04, so
// 60 s is generous headroom; a tick that exceeds it abandons the server (the
// window toasts once, the final pass still delivers).
const UTTERANCE_TIMEOUT_MS = 60_000;

// Keep the last ~64 KB of server output so a startup failure quotes a tail.
const MAX_LOG_BYTES = 64 * 1024;

// The frame is split into 10240-byte pieces, like the official python example.
const FRAME_SPLIT_BYTES = 10240;

// --max-utterance-length must cover the recording cap: an over-length
// utterance REJECTS THE CONNECTION (the help says so). 600 s cap + 60 s slack.
const MAX_UTTERANCE_SECONDS = MAX_SECONDS + 60;

// The model type the offline CLI already uses: nemo_transducer single-loads
// this bundle (~1.3 s vs ~2.5 s). The help's valid-values list omits it (same
// as the CLI's help), but it works - verified on the ws-server in the ticket
// #8 flag probe (ready 3108 ms -> ~1300 ms, transcripts unchanged). The
// generic "transducer" type crashes on this bundle (missing vocab_size), so
// it is never used.
const MODEL_TYPE = "nemo_transducer";

// The live server binary, found the same way as the CLI engine (managed
// runtime dir first, then PATH).
export function findLiveServer(): string | undefined {
  return findRuntimeBinary(SERVER_BINARY);
}

// One utterance frame for the live server. `samples` is the f32 LE payload
// (the window's 16 kHz recording so far, as bytes); the frame prepends the
// 8-byte header.
export function encodeUtterance(sampleRate: number, samples: Uint8Array): Uint8Array {
  // THE CORRECTION (pinned by the unit test): the second header field is the
  // payload's size in BYTES (numSamples * 4), NOT the sample count. The
  // official python example sends samples.size * 4 and the spike - which the
  // server accepted - writes the byte length. Sending the sample count
  // instead makes the server wait for 4x the payload (hang) or misread.
  const frame = new Uint8Array(8 + samples.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, sampleRate, true);
  view.setUint32(4, samples.length, true);
  frame.set(samples, 8);
  return frame;
}

// The server replies with one JSON object per utterance - the same shape as
// the CLI's JSON line (captured from the spike; see test/live-server.test.ts).
// Only "text" becomes the live draft; the other fields are ignored. The
// errors are readable: the window toasts them verbatim, at most once per
// session.
export function parseUtteranceReply(reply: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.trim());
  } catch {
    throw new Error("Live dictation server returned invalid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Live dictation server returned invalid JSON");
  const field = (parsed as { text?: unknown }).text;
  if (field === undefined) throw new Error("Live dictation server result has no text field");
  if (typeof field !== "string")
    throw new Error("Live dictation server result text is not a string");
  return field.trim();
}

// ---------------------------------------------------------------------------
// Lifecycle glue. None of this is unit-tested (repo precedent: glue is covered
// by the e2e probe + the Desktop hand-check); the pure exports above are the
// tested seam. One slot at a time: a dictation session starts it, utterances
// ride its one connection, stopLiveServer() ends it.
// ---------------------------------------------------------------------------

interface PendingUtterance {
  resolve(text: string): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface Slot {
  proc: ChildProcess;
  port: number;
  ws: WebSocket;
  log: { push(text: string): void; tail(): string };
  // Temp dir holding the server's --log-file, removed on kill.
  logDir: string;
  dead: boolean;
  // The one utterance in flight. The window serializes ticks with its busy
  // flag; this guards the one connection against a concurrent send.
  pending?: PendingUtterance;
}

let slot: Slot | undefined;
// Serializes concurrent startLiveServer() calls into one start.
let starting: Promise<boolean> | undefined;
// Bumped by every killSlot(); a start whose generation went stale discards its
// result instead of resurrecting a server the caller just stopped.
let slotGeneration = 0;
// Why the live path is unavailable (missing binary/model, a failed start), so
// a later transcribeUtterance can quote it instead of a bare "not running".
let startFailure: string | undefined;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

// Binds port 0 so the OS assigns a free ephemeral port, then releases it for
// the server. Never hardcode a port: another app (or a previous server) may
// hold it.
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

// The spawn flags, in the --key=value form the server requires. num-threads
// carries the physical-core-capped policy (the ONNX intra-op knob for one
// decode stream - see the ticket #8 notes); num-work-threads is left at its
// default because it only spreads across concurrent streams, and this design
// has one connection per session.
function spawnServer(
  binary: string,
  model: ModelBundle,
  port: number,
  logFile: string,
  threads: number,
) {
  const log = createLog();
  const proc = spawn(
    binary,
    [
      `--port=${port}`,
      `--tokens=${model.tokens}`,
      `--encoder=${model.encoder}`,
      `--decoder=${model.decoder}`,
      `--joiner=${model.joiner}`,
      `--model-type=${MODEL_TYPE}`,
      `--num-threads=${threads}`,
      `--max-utterance-length=${MAX_UTTERANCE_SECONDS}`,
      `--log-file=${logFile}`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  proc.stdout?.on("data", (chunk: Buffer) => log.push(chunk.toString("utf8")));
  proc.stderr?.on("data", (chunk: Buffer) => log.push(chunk.toString("utf8")));
  return { proc, log };
}

// True once the port answers a TCP connect. The server loads the model before
// it accepts, so a successful connect means it is ready.
function probeTcp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    const done = (ready: boolean) => {
      sock.destroy();
      resolve(ready);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

// Waits for the server to accept, surfacing a process that dies first instead
// of waiting out the full timeout.
async function awaitReady(proc: ChildProcess, port: number): Promise<void> {
  const died = new Promise<Error>((resolve) => {
    proc.once("error", (err) =>
      resolve(new Error(`Live dictation server failed to start: ${err.message}`)),
    );
    proc.once("close", (code) =>
      resolve(new Error(`Live dictation server exited (code ${String(code)}) during startup`)),
    );
  });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (await probeTcp(port)) return;
    const outcome = await Promise.race([sleep(READY_POLL_MS), died]);
    if (outcome !== undefined) throw outcome;
    if (Date.now() >= deadline)
      throw new Error(
        `Live dictation server did not become ready within ${READY_TIMEOUT_MS / 1000} s`,
      );
  }
}

function connectWebSocket(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Live dictation server websocket connection timed out"));
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      clearTimeout(timer);
      ws.onopen = null;
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Live dictation server websocket connection failed"));
    };
  });
}

function failPending(current: Slot, err: Error): void {
  const pending = current.pending;
  if (pending === undefined) return;
  current.pending = undefined;
  clearTimeout(pending.timer);
  pending.reject(err);
}

// Routes the connection's events to the slot: one reply per utterance lands on
// the pending promise; a dropped connection or a dead process marks it dead so
// later ticks fail fast instead of hanging.
function attachSlotHandlers(next: Slot): void {
  next.ws.onmessage = (event) => {
    const pending = next.pending;
    if (pending === undefined) return; // unsolicited message: ignore
    next.pending = undefined;
    clearTimeout(pending.timer);
    try {
      pending.resolve(parseUtteranceReply(typeof event.data === "string" ? event.data : ""));
    } catch (err) {
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    }
  };
  next.ws.onerror = () => failPending(next, new Error("Live dictation server connection failed"));
  next.ws.onclose = () => {
    failPending(next, new Error("Live dictation server connection closed"));
    if (slot === next) next.dead = true;
  };
  next.proc.once("close", () => {
    if (slot === next) next.dead = true;
    // The process is dead, so its log-file handle is released: the temp log
    // dir can go now (best effort). This is the reliable cleanup path - the
    // synchronous removal in killSlot usually races the dying handle.
    removeLogDir(next.logDir);
  });
}

function killProc(proc: ChildProcess): void {
  try {
    // Default signal: Windows maps it to TerminateProcess, which reclaims the
    // server (and its RAM) immediately.
    proc.kill();
  } catch {
    // The process is already gone; nothing to clean up.
  }
}

// Best-effort removal of a session's temp log dir. The server may still hold
// the log file a moment after kill (Windows keeps the handle briefly), so this
// also runs from the process-close path, when the handle is definitely
// released. Never throws: a leaked temp dir is a minor wart the OS reclaims,
// and stopLiveServer staying silent matters far more.
function removeLogDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort: OS temp cleanup will get it eventually.
  }
}

function killSlot(): void {
  slotGeneration += 1;
  const current = slot;
  slot = undefined;
  if (current === undefined) return;
  current.dead = true;
  failPending(current, new Error("Live dictation server stopped"));
  // Best effort: tell the server the stream is done, close, kill. Nothing here
  // may throw - stopLiveServer stays silent. The temp log dir is removed from
  // the process-close handler (below), once the server's log handle is freed.
  try {
    current.ws.send("Done");
  } catch {
    // The connection may already be gone.
  }
  try {
    current.ws.close();
  } catch {
    // ignore
  }
  killProc(current.proc);
  removeLogDir(current.logDir);
}

// Starts the resident server for a dictation session: free port, spawn, wait
// for ready, connect. Returns true when the server is up; false (never
// throws) when the binary, the model, or the start fails - the window then
// runs the session without a live draft, and the final pass still delivers.
export async function startLiveServer(): Promise<boolean> {
  starting ??= startNewSlot().finally(() => (starting = undefined));
  return starting;
}

async function startNewSlot(): Promise<boolean> {
  startFailure = undefined;
  const binary = findLiveServer();
  if (binary === undefined) {
    startFailure = `Live dictation server not found (${SERVER_BINARY})`;
    return false;
  }
  const model = findModelBundle();
  if (model === undefined) {
    startFailure = "Speech model not found for live dictation";
    return false;
  }
  killSlot();
  const generation = slotGeneration;
  let logDir: string | undefined;
  let proc: ChildProcess | undefined;
  try {
    const port = await freePort();
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-dictation-"));
    const spawned = spawnServer(
      binary,
      model,
      port,
      path.join(logDir, "ws-server.log"),
      parakeetThreads(),
    );
    proc = spawned.proc;
    await awaitReady(proc, port);
    const ws = await connectWebSocket(port);
    if (generation !== slotGeneration) {
      // Stopped mid-start: discard instead of resurrecting a stopped server.
      ws.close();
      killProc(proc);
      if (logDir !== undefined) removeLogDir(logDir);
      return false;
    }
    const next: Slot = { proc, port, ws, log: spawned.log, logDir, dead: false };
    attachSlotHandlers(next);
    slot = next;
    return true;
  } catch (err) {
    if (proc !== undefined) killProc(proc);
    if (logDir !== undefined) removeLogDir(logDir);
    startFailure = err instanceof Error ? err.message : String(err);
    return false;
  }
}

// One whole-buffer utterance on the session's connection: send the frame
// (split into 10240-byte pieces), await the one JSON reply, return its text.
// Throws readable errors; any failure kills the slot so later ticks fail fast
// (the window toasts once) and the next session starts a fresh server.
export async function transcribeUtterance(input: {
  samples: Uint8Array;
  sampleRate: number;
}): Promise<string> {
  // The first tick can fire before the warm-up finishes; wait for an
  // in-progress start rather than failing spuriously.
  const inflight = starting;
  if (inflight !== undefined) {
    const ok = await inflight.catch(() => false);
    if (!ok) throw new Error(startFailure ?? "Live dictation server is not running");
  }
  const current = slot;
  if (current === undefined || current.dead)
    throw new Error(startFailure ?? "Live dictation server is not running");
  if (current.pending !== undefined) {
    // The window serializes ticks with its busy flag; a second concurrent call
    // would interleave utterances on the one connection. Refuse it.
    killSlot();
    throw new Error("Live dictation server got a concurrent utterance");
  }
  const frame = encodeUtterance(input.sampleRate, input.samples);
  try {
    return await new Promise<string>((resolve, reject) => {
      current.pending = {
        resolve,
        reject,
        timer: setTimeout(() => {
          current.pending = undefined;
          reject(new Error("Live dictation server timed out on an utterance"));
        }, UTTERANCE_TIMEOUT_MS),
      };
      for (let off = 0; off < frame.length; off += FRAME_SPLIT_BYTES) {
        current.ws.send(frame.subarray(off, Math.min(off + FRAME_SPLIT_BYTES, frame.length)));
      }
    });
  } catch (err) {
    killSlot();
    throw err;
  }
}

// Stops the resident server: end the stream, close, kill, remove the temp log.
// Never throws. Called when the dictation session ends, so nothing is
// orphaned on the normal path.
export function stopLiveServer(): void {
  killSlot();
  startFailure = undefined;
}

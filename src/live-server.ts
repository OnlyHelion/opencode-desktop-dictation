// The resident sherpa-onnx offline websocket server behind the live draft.
// Protocol (spike-verified 2026-12 against the resident server and the
// official python example): per utterance, one binary frame of
// [u32 LE sample rate][u32 LE payload BYTE count][f32 samples in -1..1],
// ONE JSON reply per utterance on ONE connection, text "Done" to close.
//
// Lifecycle (ticket #10 completes it): the server is spawned at dictation-
// session start and the final pass (ticket #9) rides it; once the final
// decode settles, transcribeFinal turns the server into an idle RESIDENT -
// it stays warm ~120 s for the next session (which then starts instantly on
// the same process) and auto-stops after the window, releasing the RAM.
// A platform watchdog (a PowerShell pipe on Windows, a FIFO + /bin/sh on
// macOS) proves the server dies with the app even when main is hard-killed
// (orphan-proofing), and a failing server is poisoned once per session: one
// toast, the session runs final-only or on its last good draft, and the
// final pass still delivers via the CLI fallback.
//
// The window never sees the protocol: it sends the f32 LE sample bytes plus
// the rate over Ipc, and the frame is built here.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  findEngine,
  findModelBundle,
  findRuntimeBinary,
  hasDecodableSamples,
  hostProfile,
  parakeetThreads,
  transcribe,
  type ModelBundle,
  type PlatformProfile,
} from "./parakeet.ts";
import { SOUND_LEVEL } from "./recorder.ts";
import { HEADER_BYTES, MAX_SECONDS, SAMPLE_RATE, trimTrailingSilence } from "./wav.ts";

// The binary name comes from the platform profile (the .exe form on
// Windows). It ships in the same runtime tarball as the CLI engine (zero
// new downloads).
const SERVER_BINARY = hostProfile.serverBinary;

// The server loads the model before it accepts a connection (TCP accept =
// ready). The spike measured ~2.6 s on the default double-load; with
// --model-type=nemo_transducer (single-load, verified in the ticket #8 flag
// probe) it is ~1.3-1.5 s. 30 s is generous headroom for a slow disk.
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 250;
// The websocket handshake once the port accepts.
const CONNECT_TIMEOUT_MS = 10_000;

// One whole-buffer decode. The 5-min (300 s) cap decodes in ~17 s (RTF rises
// with length), so 60 s is generous headroom; a tick that exceeds it abandons
// the server (the window toasts once, the final pass still delivers).
const UTTERANCE_TIMEOUT_MS = 60_000;

// Idle residency (ticket #10, spec Q10): after a dictation session the server
// stays warm ~120 s for the next one, which then starts instantly on the same
// process. After the window the server is gone and the RAM is released (story
// 24); the next session respawns it with the warm-up hidden behind the
// accumulating audio. The timer is unref'd (never holds the event loop) and
// generation-guarded (a stale timer can never kill the wrong slot).
const IDLE_TIMEOUT_MS = 120_000;

// Keep the last ~64 KB of server output so a startup failure quotes a tail.
const MAX_LOG_BYTES = 64 * 1024;

// The frame is split into 10240-byte pieces, like the official python example.
const FRAME_SPLIT_BYTES = 10240;

// --max-utterance-length must cover the recording cap: an over-length
// utterance REJECTS THE CONNECTION (the help says so). 5-min (300 s) cap +
// 60 s slack; both sit under the engine's ~400 s decodable ceiling.
const MAX_UTTERANCE_SECONDS = MAX_SECONDS + 60;

// The model type the offline CLI already uses: nemo_transducer single-loads
// this bundle (~1.3 s vs ~2.5 s). The help's valid-values list omits it (same
// as the CLI's help), but it works - verified on the ws-server in the ticket
// #8 flag probe (ready 3108 ms -> ~1300 ms, transcripts unchanged). The
// generic "transducer" type crashes on this bundle (missing vocab_size), so
// it is never used.
const MODEL_TYPE = "nemo_transducer";

// Trailing-silence pad kept when trimming before the final decode (ticket
// #9): long enough to protect a soft word ending from the cut. Raised from
// 300 ms (the proven whisper-era value) to 600 ms: the #16 diagnosis
// measured that trimTrailingSilence cuts a trailing word whose every sample
// peaks at or below SOUND_LEVEL when the pad is only 300 ms, and 600 ms
// recovers that marginal band. The threshold is SOUND_LEVEL, the same gate
// the live ticks use (see recorder.ts).
const SILENCE_PAD_MS = 600;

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

// TEMPORARY: the macOS live gate (ticket #39, removed by #40). Live
// dictation needs the resident server's orphan guard, and the guard is the
// PowerShell pipe watchdog - which silently fails on POSIX, so shipping
// macOS live now would reopen the orphan hole (a hard-killed app could
// leave the server running). #40 ports the watchdog (FIFO + /bin/sh) and
// deletes this gate: the removal is this function plus its one call site in
// startLiveServer(). The reason is the one honest sentence the user gets:
// the window toasts it under the shared "Live dictation stopped" title and
// runs the session final-only - the CLI fallback still delivers the
// transcript, so "dictation still works" is what the user gets, not a
// platitude.
const LIVE_MACOS_REASON =
  "Live dictation is not yet available on macOS. Dictation still works: the transcript arrives when you stop.";

// Pure decision (tested): darwin gates with the honest reason; Windows and
// every other profile return undefined and live starts exactly as today.
export function liveStartGate(profile: PlatformProfile): StartResult | undefined {
  return profile.isDarwin ? { ok: false, reason: LIVE_MACOS_REASON } : undefined;
}

// ---------------------------------------------------------------------------
// Lifecycle glue. None of this is unit-tested (repo precedent: glue is covered
// by the e2e probe + the Desktop hand-check); the pure exports above are the
// tested seam. One slot at a time: a dictation session starts it (or reuses
// the idle resident), utterances ride its one connection, and the session end
// (transcribeFinal) leaves it resident for ~120 s before the auto-stop.
// ---------------------------------------------------------------------------

interface PendingUtterance {
  resolve(text: string): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

// The start result the window acts on: ok=false means "run the session
// final-only" - one toast with the reason, no draft updates, and the final
// pass still delivers via the CLI fallback (stories 17, 18).
export interface StartResult {
  ok: boolean;
  reason?: string;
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

// The orphan-proofing watchdog (ticket #10): a PowerShell child that blocks
// on a named pipe main holds. Main's death - graceful, crash, hard kill, any
// cause - closes the pipe handle; the watchdog's read ends and it kills the
// engine process, so the engine can never outlive the app (story 19). Normal
// engine deaths disarm it first (killSlot), so it only ever fires when main
// is gone. Why a watchdog and not a Windows job object: Node has no job-
// object API and the repo forbids native deps (no install scripts, single
// bundled cjs); why PowerShell and not node-as-watchdog: a name-based kill of
// all OpenCode.exe processes would take a same-image watchdog down with it,
// while powershell.exe (a Windows built-in, zero package deps) survives.
interface Watchdog {
  pipeServer: net.Server;
  conn: net.Socket | undefined;
  proc: ChildProcess;
  disarmed: boolean;
}

// Guards the async pipe-listen against a start that is already over: the
// listen callback checks `cancelled` before spawning, so a failed/stopped
// start never leaves a watchdog that nothing will disarm.
interface WatchdogRequest {
  cancelled: boolean;
}

let slot: Slot | undefined;
// Serializes concurrent startLiveServer() calls into one start.
let starting: Promise<StartResult> | undefined;
// Bumped by every killSlot(); a start whose generation went stale discards its
// result instead of resurrecting a server the caller just stopped, and the
// idle timer's callback uses it the same way (a stale timer cannot kill the
// wrong slot).
let slotGeneration = 0;
// Why the live path is unavailable (missing binary/model, a failed start), so
// a later transcribeUtterance can quote it instead of a bare "not running".
let startFailure: string | undefined;
// Poison-once (ticket #10): a start failure or an utterance failure poisons
// the session - the live path is never retried within it (no per-tick retry,
// no respawn; nothing respawns mid-session by construction, the check makes
// the contract airtight). A NEW session clears it (startLiveServer): a
// previously broken server gets one more chance.
let poisoned = false;
// The idle auto-stop timer (see IDLE_TIMEOUT_MS). Unref'd; armed by
// transcribeFinal when the session closes with a live server.
let idleTimer: ReturnType<typeof setTimeout> | undefined;
// The orphan-proofing watchdog for the current engine process (see Watchdog).
let watchdog: Watchdog | undefined;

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
    if (slot === next) {
      next.dead = true;
      // The connection is gone for good (the server closed or rejected it -
      // e.g. an over-length utterance). The slot is unusable, so reclaim the
      // process now instead of leaking it until session end, and disarm the
      // watchdog: there is nothing left to protect. killSlot's own close
      // sequence never lands here (it clears the slot first).
      killProc(next.proc);
      disarmWatchdog();
    }
  };
  next.proc.once("close", () => {
    if (slot === next) {
      next.dead = true;
      // The engine died on its own (mid-session death): the watchdog has
      // nothing left to protect - disarm it so it cannot fire on a recycled
      // pid if main dies later.
      disarmWatchdog();
    }
    // The process is dead, so its log-file handle is released: the temp log
    // dir can go now (best effort). This is the reliable cleanup path - the
    // synchronous removal in killSlot usually races the dying handle.
    removeLogDir(next.logDir);
  });
}

function killProc(proc: ChildProcess): void {
  try {
    // The profile's kill signal, SIGKILL: Windows maps it to
    // TerminateProcess - the same immediate hard kill as the default signal
    // (probe-verified, and no consumer reads the close event's signal) -
    // and macOS delivers it directly: exact parity (spec #35).
    proc.kill(hostProfile.killSignal);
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

// ---------------------------------------------------------------------------
// Orphan-proofing: the named-pipe liveness watchdog (ticket #10). Main holds
// the pipe server; the watchdog child blocks on a read of it. Whatever kills
// main also closes the pipe handle, the watchdog's read ends, and it kills
// the engine - the engine dies with the window even on a hard kill. Normal
// engine deaths disarm the watchdog first, so it never fires on a live app.
// ---------------------------------------------------------------------------

// The watchdog script, embedded per spawn (base64 UTF-16LE via
// -EncodedCommand, so quoting is a non-issue). It connects to main's pipe and
// blocks on Read: "disarm" -> exit clean; read 0 / any exception (the pipe
// server died with main) -> kill the engine pid and exit. The connect timeout
// is generous because the pipe is listening before the watchdog spawns; a
// timeout means something is deeply wrong and the conservative kill is right.
// The 4-arg NamedPipeClientStream ctor is the PS 5.1 (.NET Framework) shape -
// the 5-arg overload with PipeAccessRights does not exist there (probe-
// verified; using it made every watchdog crash on construction).
function watchdogScript(pipeName: string, serverPid: number): string {
  return [
    '$ErrorActionPreference = "Stop"',
    "try {",
    `  $pipe = [System.IO.Pipes.NamedPipeClientStream]::new(".", "${pipeName}", [System.IO.Pipes.PipeDirection]::In, [System.IO.Pipes.PipeOptions]::None)`,
    "  $pipe.Connect(10000)",
    "  $buf = New-Object byte[] 64",
    "  while ($true) {",
    "    $n = $pipe.Read($buf, 0, $buf.Length)",
    '    if ($n -eq 0) { throw "pipe closed" }',
    "    $text = [System.Text.Encoding]::UTF8.GetString($buf, 0, $n)",
    '    if ($text -match "disarm") { $pipe.Dispose(); exit 0 }',
    "  }",
    "} catch {}",
    `try { Stop-Process -Id ${serverPid} -Force -ErrorAction SilentlyContinue } catch {}`,
    "exit 0",
  ].join("\n");
}

// Retire the watchdog whose pipe this is: drop the reference and close the
// pipe. Identity-checked so a stale exit handler can never close a NEWER
// watchdog's pipe (every engine spawn gets its own watchdog).
function retireWatchdog(pipeServer: net.Server): void {
  const current = watchdog;
  if (current !== undefined && current.pipeServer !== pipeServer) return;
  watchdog = undefined;
  if (current !== undefined) {
    try {
      current.conn?.destroy();
    } catch {
      // ignore
    }
  }
  try {
    pipeServer.close();
  } catch {
    // ignore
  }
}

function spawnWatchdog(serverPid: number, request: WatchdogRequest): void {
  // The platform branch (ticket #40): darwin gets the FIFO + /bin/sh guard
  // below; every other profile keeps the named-pipe + PowerShell guard here,
  // byte-identical. The fact comes from the profile - no other platform read.
  if (hostProfile.isDarwin) {
    spawnFifoWatchdog(serverPid, request);
    return;
  }
  const pipeName = "opencode-dictation-" + randomUUID();
  const pipeServer = net.createServer();
  pipeServer.on("error", () => {
    // Best effort: a pipe hiccup costs the orphan guard, not dictation.
    retireWatchdog(pipeServer);
  });
  pipeServer.on("connection", (socket) => {
    socket.on("error", () => {});
    if (watchdog === undefined || watchdog.pipeServer !== pipeServer || watchdog.disarmed) {
      // Disarmed (or gone) already: a watchdog that connects late gets the
      // disarm immediately, so it can never kill a recycled pid.
      try {
        socket.end("disarm\n");
      } catch {
        // ignore
      }
      return;
    }
    if (watchdog.conn !== undefined) {
      try {
        watchdog.conn.destroy();
      } catch {
        // ignore
      }
    }
    watchdog.conn = socket;
  });
  try {
    pipeServer.listen("\\\\.\\pipe\\" + pipeName, () => {
      if (request.cancelled) {
        // The start this watchdog would protect is already over: do not
        // spawn a watchdog that nothing will ever disarm.
        retireWatchdog(pipeServer);
        return;
      }
      // An unref'd listener must not hold the event loop open (the probe and
      // the test runner rely on natural exit).
      pipeServer.unref();
      const script = watchdogScript(pipeName, serverPid);
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const proc = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { stdio: "ignore" },
      );
      watchdog = { pipeServer, conn: undefined, proc, disarmed: false };
      proc.on("error", () => retireWatchdog(pipeServer));
      // The watchdog exits when it disarms (normal) or after it fires (main
      // is gone; this handler then never runs and the OS cleans up). Either
      // way the pipe can go.
      proc.on("exit", () => retireWatchdog(pipeServer));
    });
  } catch {
    retireWatchdog(pipeServer);
  }
}

// Disarm the watchdog (normal engine death): it exits WITHOUT killing. A
// watchdog that has not connected yet sees the disarmed flag when it does
// and gets an immediate disarm, so it can never fire on a stale pid.
function disarmWatchdog(): void {
  // The platform branch (ticket #40): the FIFO guard has its own disarm.
  if (hostProfile.isDarwin) {
    disarmFifoWatchdog();
    return;
  }
  if (watchdog === undefined) return;
  watchdog.disarmed = true;
  if (watchdog.conn !== undefined) {
    try {
      watchdog.conn.end("disarm\n");
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Orphan-proofing on macOS (ticket #40): the FIFO liveness watchdog, the
// /bin/sh mirror of the named-pipe guard above. Same guarantee, POSIX
// mechanism: main holds a FIFO's write end for the resident server's
// lifetime; an /bin/sh child blocks reading it. Main's death - graceful,
// crash, hard kill, any cause - closes the write end; the read ends with EOF
// and the child kills the engine pid, so the engine can never outlive the
// app (story 19). Normal engine deaths disarm it first (the same call sites
// as the pipe guard), so it only ever fires when main is gone. The reader
// never opens the FIFO itself - main opens the read end and hands it over as
// the child's stdin - so the EOF guarantee holds from the first moment the
// child exists, with no window in which main could die before the read end
// does. Covers the RESIDENT LIVE SERVER only: the one-shot CLI engine stays
// bounded by its decode timeout, matching Windows.
// ---------------------------------------------------------------------------

interface FifoWatchdog {
  // The temp dir holding the FIFO, removed when the guard is retired.
  dir: string;
  // The FIFO itself, unlinked when the guard is retired (the temp dirs must
  // not leak).
  fifo: string;
  // Main's write end, held open for the server's lifetime: main's death is
  // the EOF that fires the guard.
  writeFd: number;
  // The read end, handed to the child as stdin. Main keeps its copy until
  // the child exits (the fd number must not be reused under the child before
  // it dups it), then closes it with the rest.
  readFd: number;
  proc: ChildProcess;
  disarmed: boolean;
}

let fifoWatchdog: FifoWatchdog | undefined;

// The macOS watchdog script, embedded per spawn (/bin/sh -c). It blocks
// reading the FIFO main handed it as stdin: a "disarm" line -> exit clean;
// EOF (main gone, any cause) -> kill -9 the engine pid and exit. The POSIX
// mirror of watchdogScript above, line for line in semantics: the same
// disarm match, the same conservative exit-0-after-kill, and the same
// never-fire-on-a-live-app guarantee (normal deaths disarm first, so the
// guard can never fire on a recycled pid).
function fifoWatchdogScript(serverPid: number): string {
  return [
    "while IFS= read -r line; do",
    '  case "$line" in',
    "    *disarm*) exit 0 ;;",
    "  esac",
    "done",
    `kill -9 ${serverPid} 2>/dev/null`,
    "exit 0",
  ].join("\n");
}

// Best-effort cleanup of a guard's resources: close both ends, unlink the
// FIFO, remove the temp dir. Never throws - a leaked temp dir is a minor
// wart the OS reclaims, and dictation staying up matters far more.
function retireFifoResources(
  dir: string | undefined,
  fifo: string | undefined,
  writeFd: number | undefined,
  readFd: number | undefined,
): void {
  if (writeFd !== undefined) {
    try {
      fs.closeSync(writeFd);
    } catch {
      // ignore
    }
  }
  if (readFd !== undefined) {
    try {
      fs.closeSync(readFd);
    } catch {
      // ignore
    }
  }
  if (fifo !== undefined) {
    try {
      fs.unlinkSync(fifo);
    } catch {
      // ignore
    }
  }
  if (dir !== undefined) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

// Retire the guard whose resources these are: drop the reference and clean
// up. Identity-checked so a stale exit handler can never clean up a NEWER
// guard's resources (every engine spawn gets its own watchdog) - the same
// discipline as retireWatchdog above.
function retireFifoWatchdog(guard: FifoWatchdog): void {
  if (fifoWatchdog !== guard) return;
  fifoWatchdog = undefined;
  retireFifoResources(guard.dir, guard.fifo, guard.writeFd, guard.readFd);
}

// Creates the FIFO, opens both ends and spawns the /bin/sh reader. Any
// failure forgoes the guard and keeps dictation running - the same graceful
// degradation as the pipe-error path above: a watchdog hiccup must never
// break a live session.
function spawnFifoWatchdog(serverPid: number, request: WatchdogRequest): void {
  // A fast restart can land here while the previous guard's reader is still
  // exiting (killSlot disarmed it, but its exit handler is async): retire
  // any stale guard first so its fds and FIFO do not leak. The stale reader
  // drains the buffered disarm line after the write end closes (a FIFO
  // buffer survives the writer) and still exits clean - it never kills.
  if (fifoWatchdog !== undefined) retireFifoWatchdog(fifoWatchdog);
  let dir: string | undefined;
  let fifo: string | undefined;
  let writeFd: number | undefined;
  let readFd: number | undefined;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-dictation-"));
    fifo = path.join(dir, "watchdog.fifo");
    // mkfifo is a base-system macOS binary (like /usr/bin/tar and sysctl);
    // the bare name resolves on Desktop's system PATH. Missing or failing:
    // the catch below forgoes the guard.
    const made = spawnSync("mkfifo", [fifo], { stdio: "ignore" });
    if (made.error !== undefined || made.status !== 0) throw new Error("mkfifo failed");
    // Main holds the write end for the server's lifetime. O_NONBLOCK: a
    // write-only open of a FIFO blocks until a reader shows up, and the
    // reader does not exist yet.
    writeFd = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    // The read end, opened now - it succeeds immediately because the write
    // end above is already open. The child gets it as stdin (below), so the
    // reader never opens the FIFO itself.
    readFd = fs.openSync(fifo, fs.constants.O_RDONLY);
    if (request.cancelled) {
      // The start this watchdog would protect is already over: do not spawn
      // a reader that nothing will ever disarm.
      retireFifoResources(dir, fifo, writeFd, readFd);
      return;
    }
    const script = fifoWatchdogScript(serverPid);
    const proc = spawn("/bin/sh", ["-c", script], { stdio: [readFd, "ignore", "ignore"] });
    const guard: FifoWatchdog = { dir, fifo, writeFd, readFd, proc, disarmed: false };
    fifoWatchdog = guard;
    proc.on("error", () => retireFifoWatchdog(guard));
    // The reader exits when it disarms (normal) or after it fires (main is
    // gone; this handler then never runs and the OS cleans up). Either way
    // the FIFO can go.
    proc.on("exit", () => retireFifoWatchdog(guard));
  } catch {
    // Best effort: a FIFO hiccup costs the orphan guard, not dictation.
    retireFifoResources(dir, fifo, writeFd, readFd);
  }
}

// Disarm the FIFO guard (normal engine death): write the disarm line so the
// reader exits WITHOUT killing. Mirrors disarmWatchdog above: the flag makes
// a second disarm a no-op, and the line sits in the FIFO buffer until the
// reader gets to it - a reader that starts late still sees it and exits
// clean, so the guard can never fire on a recycled pid.
function disarmFifoWatchdog(): void {
  const current = fifoWatchdog;
  if (current === undefined || current.disarmed) return;
  current.disarmed = true;
  try {
    fs.writeSync(current.writeFd, "disarm\n");
  } catch {
    // The reader is already gone (it exited before the disarm): nothing left
    // to protect; the exit handler retires the guard.
  }
}

// ---------------------------------------------------------------------------
// Idle residency (ticket #10).
// ---------------------------------------------------------------------------

function clearIdleTimer(): void {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

// Arm the idle auto-stop for the CURRENT slot. The generation is captured so
// a stale timer - the slot was stopped or replaced in between, bumping the
// generation - can never kill the wrong server: the callback checks the
// generation before acting, and killSlot clears the timer outright.
function armIdleTimer(): void {
  clearIdleTimer();
  const generation = slotGeneration;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (generation !== slotGeneration) return;
    killSlot();
  }, IDLE_TIMEOUT_MS);
  // Node's Timeout handle: a pending idle timer must not hold the event loop
  // (or the test runner) open by itself.
  (idleTimer as { unref?: () => void } | undefined)?.unref?.();
}

function killSlot(): void {
  slotGeneration += 1;
  clearIdleTimer();
  disarmWatchdog();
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

// Starts the resident server for a dictation session. Never throws:
// { ok: false, reason } means "run the session final-only" - the window
// toasts the reason once, stops draft updates, and the final pass still
// delivers via the CLI fallback. Inside the idle window the previous
// session's resident server is reused as-is (the session starts instantly
// on the same process); otherwise a fresh server is spawned (free port,
// spawn, ready, connect) with the orphan-proofing watchdog armed from the
// first moment the process exists.
export async function startLiveServer(): Promise<StartResult> {
  // The temporary macOS gate (ticket #39): darwin never spawns the resident
  // server - one honest reason, and the window's poison-once path (shared
  // with every failure below) turns it into a final-only session whose
  // final pass rides the CLI fallback. startFailure + poisoned are set like
  // every failure path, so even a tick that beats the warm-up quotes the
  // same honest reason.
  const gated = liveStartGate(hostProfile);
  if (gated !== undefined) {
    startFailure = gated.reason;
    poisoned = true;
    return gated;
  }
  // A new session: the previous session's poison does not carry over (a NEW
  // session may retry - poison is per-session, per the ticket).
  poisoned = false;
  startFailure = undefined;
  // Residency: a live server from a previous session (inside the idle
  // window) is reused as-is - no respawn, no warm-up - and the idle
  // countdown restarts from this session's end (transcribeFinal re-arms it).
  const current = slot;
  if (current !== undefined && !current.dead) {
    clearIdleTimer();
    return { ok: true };
  }
  starting ??= startNewSlot().finally(() => (starting = undefined));
  return starting;
}

async function startNewSlot(): Promise<StartResult> {
  startFailure = undefined;
  const binary = findLiveServer();
  if (binary === undefined) {
    startFailure = `Live dictation server not found (${SERVER_BINARY})`;
    poisoned = true;
    return { ok: false, reason: startFailure };
  }
  const model = findModelBundle();
  if (model === undefined) {
    startFailure = "Speech model not found for live dictation";
    poisoned = true;
    return { ok: false, reason: startFailure };
  }
  killSlot();
  const generation = slotGeneration;
  // This start's watchdog request: the async pipe-listen checks `cancelled`
  // before spawning, so a start that fails or is stopped mid-start never
  // leaves a watchdog behind that nothing will disarm.
  const watchdogRequest: WatchdogRequest = { cancelled: false };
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
    // Orphan guard from the first moment the process exists: if main dies
    // during the warm-up, the watchdog kills the half-warmed server too.
    if (proc.pid !== undefined) spawnWatchdog(proc.pid, watchdogRequest);
    await awaitReady(proc, port);
    const ws = await connectWebSocket(port);
    if (generation !== slotGeneration) {
      // Stopped mid-start: discard instead of resurrecting a stopped server.
      // The engine and its watchdog both go: this start owns neither any more.
      watchdogRequest.cancelled = true;
      ws.close();
      killProc(proc);
      disarmWatchdog();
      if (logDir !== undefined) removeLogDir(logDir);
      return { ok: false };
    }
    const next: Slot = { proc, port, ws, log: spawned.log, logDir, dead: false };
    attachSlotHandlers(next);
    slot = next;
    return { ok: true };
  } catch (err) {
    watchdogRequest.cancelled = true;
    if (proc !== undefined) killProc(proc);
    disarmWatchdog();
    if (logDir !== undefined) removeLogDir(logDir);
    startFailure = err instanceof Error ? err.message : String(err);
    poisoned = true;
    return { ok: false, reason: startFailure };
  }
}

// Waits out an in-progress start rather than failing spuriously: the first
// tick can fire before the warm-up finishes, and a session shorter than the
// warm-up can stop before the server is ready. Undefined means no start is
// in progress; a rejected start resolves to { ok: false } - startNewSlot
// quotes its failures itself, so the rejection is the backstop both callers
// already carried (the tick quotes the failure, the final pass ignores the
// result and falls back to the CLI).
function awaitInflightStart(): Promise<StartResult | undefined> {
  const inflight = starting;
  if (inflight === undefined) return Promise.resolve(undefined);
  return inflight.catch(() => ({ ok: false }) as StartResult);
}

// One whole-buffer utterance on the session's connection: send the frame
// (split into 10240-byte pieces), await the one JSON reply, return its text.
// Throws readable errors; any failure poisons the session and kills the slot
// (poison-once: no per-tick retry, no respawn within the session - the window
// toasts once, keeps the last good draft, and the final pass still delivers
// via the CLI fallback). A new session clears the poison.
export async function transcribeUtterance(input: {
  samples: Uint8Array;
  sampleRate: number;
}): Promise<string> {
  // Poison-once: a server that failed earlier in this session is never
  // retried - the failure is quoted again so the window's at-most-one toast
  // still has something readable, and the session runs on.
  if (poisoned)
    throw new Error(startFailure ?? "Live dictation server failed earlier in this session");
  // The first tick can fire before the warm-up finishes; wait for an
  // in-progress start rather than failing spuriously.
  const inflightResult = await awaitInflightStart();
  if (inflightResult !== undefined && !inflightResult.ok)
    throw new Error(
      inflightResult.reason ?? startFailure ?? "Live dictation server is not running",
    );
  const current = slot;
  if (current === undefined || current.dead) {
    // The session's live path is over - the server died mid-session (or
    // never came up). Poison-once: no retry within the session; the window
    // toasts once, keeps the last good draft, and the final pass still
    // delivers via the CLI fallback.
    poisoned = true;
    throw new Error(startFailure ?? "Live dictation server is not running");
  }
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
    // Any failure poisons the session: the slot is killed, later ticks fail
    // fast with the readable error (no retry spam), and the final pass still
    // delivers via the CLI fallback.
    poisoned = true;
    killSlot();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The final pass (ticket #9): one whole-recording decode that closes the
// dictation session. It trims trailing silence, rides the resident server when
// it is alive (the post-stop wait drops from a cold CLI load to a sub-second
// decode), and falls back to the one-shot CLI spawn whenever the server is
// unavailable - a dead server never costs the user the transcript.
// ---------------------------------------------------------------------------

// The recorded WAV (16-bit PCM mono at SAMPLE_RATE) as f32 samples for the
// utterance protocol. The WAV is the authoritative recording (the live buffer
// is the tapped view), so the final decode covers the COMPLETE recording -
// including any words spoken after the last live-draft tick.
function wavToFloatSamples(wav: Uint8Array): Float32Array {
  const count = (wav.length - HEADER_BYTES) / 2;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) samples[i] = view.getInt16(HEADER_BYTES + i * 2, true) / 32768;
  return samples;
}

// The final decode rides the resident server when it is alive; undefined means
// "not available" and the caller falls back to the CLI.
async function rideResidentServer(wav: Uint8Array): Promise<string | undefined> {
  // Wait out an in-progress start rather than failing spuriously: a session
  // shorter than the warm-up can stop before the server is ready (the same
  // wait the ticks do). The result is not inspected here: a failed start
  // lands on the slot check below, which sends the final pass to the CLI
  // fallback.
  await awaitInflightStart();
  const current = slot;
  if (current === undefined || current.dead) return undefined;
  // Drain an in-flight tick decode so the final utterance never collides with
  // it (the window's busy flag serializes ticks; the final pass is the only
  // other sender). The tick settles on its reply, a dropped connection, or
  // the utterance timeout - whichever comes first.
  const deadline = Date.now() + UTTERANCE_TIMEOUT_MS;
  while (current.pending !== undefined && !current.dead && Date.now() < deadline) {
    await sleep(READY_POLL_MS);
  }
  try {
    const samples = wavToFloatSamples(wav);
    return await transcribeUtterance({
      samples: new Uint8Array(samples.buffer),
      sampleRate: SAMPLE_RATE,
    });
  } catch {
    // The ride failed (dead, poisoned, timed out): the CLI fallback delivers.
    return undefined;
  }
}

// One final pass: trim trailing silence, then decode the complete recording.
// Returns "" when there is nothing to transcribe: no sample above the sound
// gate (the trim reports no sound) or a recording too short for the engine to
// decode - the window shows the "No speech detected" toast, exactly as today.
// The existing guarantees ride along: the CLI fallback keeps its assertWav,
// decode timeout and sanitised failure quote; the ride keeps the utterance
// timeout.
//
// The final pass settling IS the session-end point on the main side: once it
// settles, a still-alive server becomes an idle resident (~120 s window, then
// auto-stop - ticket #10). Arming happens even when the pass returned "" or
// threw: a healthy server is worth keeping warm, and the generation guard
// keeps a stale timer from killing a server a new session has taken.
export async function transcribeFinal(wav: Uint8Array): Promise<string> {
  try {
    return await finalPass(wav);
  } finally {
    if (slot !== undefined && !slot.dead) armIdleTimer();
  }
}

async function finalPass(wav: Uint8Array): Promise<string> {
  const padSamples = Math.round((SILENCE_PAD_MS * SAMPLE_RATE) / 1000);
  const trimmed = trimTrailingSilence(wav, SOUND_LEVEL, padSamples);
  if (trimmed === undefined || !hasDecodableSamples(trimmed.wav)) return "";
  const ridden = await rideResidentServer(trimmed.wav);
  if (ridden !== undefined) return ridden;
  // The one-shot CLI path, verbatim: today's final pass, kept as the fallback
  // whenever the server is unavailable (spawn failed, dead, poisoned, or
  // never started).
  const binary = findEngine();
  const model = findModelBundle();
  if (binary === undefined || model === undefined)
    throw new Error("Dictation engine or speech model missing");
  return transcribe(trimmed.wav, { binary, model, threads: parakeetThreads() });
}

// Stops the resident server outright: end the stream, close, kill, disarm the
// watchdog, remove the temp log, clear the idle timer. Never throws. The
// window calls it on cancel and window teardown (discard); the normal finish()
// path does NOT call it - transcribeFinal arms the idle residency instead.
// Idempotent: with no slot the call is a no-op.
export function stopLiveServer(): void {
  killSlot();
  startFailure = undefined;
}

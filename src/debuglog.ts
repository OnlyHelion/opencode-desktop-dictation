import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Diagnostics for the trailing-word bug (transcripts occasionally gain a
// stray "you" at the end): keeps the audio and the raw model output of recent
// transcriptions so a repro can be replayed by hand. Every entry point is
// best effort - diagnostics must never break dictation. Bounded: the last
// KEEP_WAVS recordings and one rotated log. See docs/debugging.md.
//
// This bundle is also evaluated in the window sandbox (no `process` global),
// so process access goes through the same guarded reference whisper.ts uses.

const proc: NodeJS.Process | undefined = typeof process === "undefined" ? undefined : process;

// Keep the last 20 recordings; a minute of 16 kHz mono WAV is ~2 MB.
const KEEP_WAVS = 20;
// Rotate the log past this size instead of growing without bound.
const MAX_LOG_BYTES = 8e6;

// OPENCODE_DICTATION_DEBUG_DIR overrides the default location (tests, or a
// user who wants the artifacts elsewhere). Default: %LOCALAPPDATA% on Windows
// (next to the managed runtime dir), ~/.local/share elsewhere.
export function debugDir(): string | undefined {
  try {
    const override = proc?.env.OPENCODE_DICTATION_DEBUG_DIR;
    if (override !== undefined && override !== "") return override;
    const base =
      proc?.platform === "win32"
        ? (proc?.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
        : path.join(os.homedir(), ".local", "share");
    return path.join(base, "opencode-dictation", "debug");
  } catch {
    return undefined;
  }
}

// Filesystem-safe, sortable timestamp: 2026-12-07T142233.
const stamp = () => new Date().toISOString().slice(0, 19).replaceAll(":", "");

// Copies a finished recording into the debug dir as <stamp>-<label>.wav and
// prunes the oldest beyond KEEP_WAVS. Returns the kept path, or undefined
// when diagnostics cannot run.
export function saveWav(source: string, label: string): string | undefined {
  try {
    const dir = debugDir();
    if (dir === undefined) return undefined;
    fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, `${stamp()}-${label}`);
    let target = `${base}.wav`;
    for (let n = 2; fs.existsSync(target); n++) target = `${base}-${n}.wav`;
    fs.copyFileSync(source, target);
    const wavs = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".wav"))
      .sort();
    for (const stale of wavs.slice(0, Math.max(0, wavs.length - KEEP_WAVS))) {
      fs.rmSync(path.join(dir, stale), { force: true });
    }
    return target;
  } catch {
    return undefined;
  }
}

// Appends one entry to <debug dir>/transcribe.log, rotating the previous log
// to transcribe.log.old past MAX_LOG_BYTES. Never throws.
export function logTranscript(entry: string[]): void {
  try {
    const dir = debugDir();
    if (dir === undefined) return;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "transcribe.log");
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      // No log yet.
    }
    if (size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${entry.join("\n")}\n`);
  } catch {
    // Diagnostics must never break dictation.
  }
}

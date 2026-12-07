import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { debugDir, logTranscript, saveWav } from "../src/debuglog.ts";

// Every test runs against its own debug dir via the override, never the real
// %LOCALAPPDATA% location.
function withDebugDir(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-debug-"));
  const previous = process.env.OPENCODE_DICTATION_DEBUG_DIR;
  process.env.OPENCODE_DICTATION_DEBUG_DIR = dir;
  try {
    run(dir);
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_DICTATION_DEBUG_DIR;
    else process.env.OPENCODE_DICTATION_DEBUG_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the env override relocates the debug dir", () => {
  withDebugDir((dir) => {
    assert.equal(debugDir(), dir);
  });
});

test("saveWav keeps the last 20 recordings and prunes the rest", () => {
  withDebugDir((dir) => {
    // Source lives in the dir but without a .wav name so pruning ignores it.
    const source = path.join(dir, "source");
    fs.writeFileSync(source, "RIFF....WAVE");
    for (let i = 0; i < 22; i++) {
      const kept = saveWav(source, `t${String(i).padStart(2, "0")}`);
      assert.ok(kept !== undefined);
      assert.ok(kept.startsWith(dir));
      assert.ok(kept.endsWith(`-t${String(i).padStart(2, "0")}.wav`));
    }
    const wavs = fs.readdirSync(dir).filter((name) => name.endsWith(".wav"));
    assert.equal(wavs.length, 20);
    assert.ok(!wavs.some((name) => name.includes("t00")));
    assert.ok(!wavs.some((name) => name.includes("t01")));
    assert.ok(wavs.some((name) => name.includes("t21")));
    // The copies carry the audio bytes.
    const newest = wavs.find((name) => name.includes("t21"));
    assert.equal(fs.readFileSync(path.join(dir, newest ?? ""), "utf8"), "RIFF....WAVE");
  });
});

test("logTranscript appends timestamped entries", () => {
  withDebugDir((dir) => {
    logTranscript(["cli final 10 ms exit=0", '  text="hello"']);
    logTranscript(["server chunk 96000 bytes", '  text="world"']);
    const lines = fs.readFileSync(path.join(dir, "transcribe.log"), "utf8").trimEnd().split("\n");
    assert.equal(lines.length, 4);
    assert.match(lines[0] ?? "", /^\d{4}-\d{2}-\d{2}T.* cli final 10 ms exit=0$/);
    assert.equal(lines[1], '  text="hello"');
    assert.match(lines[2] ?? "", / server chunk 96000 bytes$/);
    assert.equal(lines[3], '  text="world"');
  });
});

test("the log rotates to .old past the size cap", () => {
  withDebugDir((dir) => {
    fs.writeFileSync(path.join(dir, "transcribe.log"), "x".repeat(8e6 + 1));
    logTranscript(["fresh"]);
    const log = fs.readFileSync(path.join(dir, "transcribe.log"), "utf8");
    assert.ok(log.endsWith("fresh\n"));
    assert.ok(log.length < 100);
    assert.equal(fs.statSync(path.join(dir, "transcribe.log.old")).size, 8e6 + 1);
  });
});

test("diagnostics swallow failures instead of throwing", () => {
  withDebugDir((dir) => {
    // A debug dir whose parent is a plain file: every mkdirSync inside fails.
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "");
    process.env.OPENCODE_DICTATION_DEBUG_DIR = path.join(blocker, "debug");
    assert.equal(saveWav(path.join(dir, "source"), "final"), undefined);
    assert.doesNotThrow(() => logTranscript(["x"]));
    assert.equal(fs.existsSync(path.join(dir, "transcribe.log")), false);
  });
});

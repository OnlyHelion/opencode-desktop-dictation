import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { encodeWav, SAMPLE_RATE } from "../src/wav.ts";
import {
  buildEngineArgs,
  clampThreads,
  formatSize,
  hasModelFiles,
  modelFilesIn,
  parseSherpaOutput,
  transcribe,
  writeVerified,
} from "../src/parakeet.ts";

// Unit tests for the engine module's pure exports. The real-binary behavior
// (transcripts, timing, silence) was verified in the spike and belongs to the
// Desktop hand-check, not to CI: these tests drive the promised external
// behavior only - text out, readable errors out.

test("parses the engine's JSON result line to its text", () => {
  // The exact shape sherpa-onnx-offline v2.0.4 printed for a test clip on
  // 2026-12-11: one JSON object per line; the timestamp/token/log-probability
  // fields are ignored, only "text" becomes the transcript.
  const line =
    '{"lang": "", "lang_probs": [], "emotion": "", "event": "", "text": "Looks to be fine for me.", "timestamps": [0.00, 0.24, 0.48], "durations": [0.24, 0.24, 0.24], "tokens": [" Looks", " to", " be"], "ys_log_probs": [-0.007, -0.001, -0.0004], "words": []}';
  assert.equal(parseSherpaOutput(line), "Looks to be fine for me.");
});

test("digital silence decodes to empty text, a valid result", () => {
  // Verified against the real engine on a silence clip: the same JSON shape
  // with an empty text. The window turns an empty transcript into the
  // "no speech detected" toast; parsing must not treat it as an error.
  const line =
    '{"lang": "", "text": "", "timestamps": [], "durations": [], "tokens": [], "ys_log_probs": [], "words": []}';
  assert.equal(parseSherpaOutput(line), "");
});

test("picks the JSON result out of stray non-JSON stdout lines", () => {
  assert.equal(parseSherpaOutput('log noise\n{"text": "hello"}\n'), "hello");
});

test("trims surrounding whitespace off the transcript", () => {
  assert.equal(parseSherpaOutput('{"text": "  hello  "}'), "hello");
});

test("rejects output with no JSON result line", () => {
  assert.throws(() => parseSherpaOutput("not json at all"), /no JSON result/);
  assert.throws(() => parseSherpaOutput(""), /no JSON result/);
  // A malformed JSON line is noise, not a result: nothing usable is left.
  assert.throws(() => parseSherpaOutput('{"text": '), /no JSON result/);
});

test("rejects a result object without a usable text field", () => {
  assert.throws(() => parseSherpaOutput('{"nope": 1}'), /no text field/);
  assert.throws(() => parseSherpaOutput('{"text": 42}'), /not a string/);
});

test("builds the verified sherpa-onnx-offline flag set", () => {
  // The exact invocation shape the spike verified against the real engine:
  // --key=value form, the nemo_transducer model type (the generic "transducer"
  // type crashes on this bundle: missing vocab_size metadata), the wav last.
  const args = buildEngineArgs({
    tokens: "C:\\models\\tokens.txt",
    encoder: "C:\\models\\encoder.int8.onnx",
    decoder: "C:\\models\\decoder.int8.onnx",
    joiner: "C:\\models\\joiner.int8.onnx",
    threads: 8,
    wav: "C:\\tmp\\recording.wav",
  });
  assert.deepEqual(args, [
    "--print-args=false",
    "--tokens=C:\\models\\tokens.txt",
    "--encoder=C:\\models\\encoder.int8.onnx",
    "--decoder=C:\\models\\decoder.int8.onnx",
    "--joiner=C:\\models\\joiner.int8.onnx",
    "--model-type=nemo_transducer",
    "--num-threads=8",
    "C:\\tmp\\recording.wav",
  ]);
});

test("modelFilesIn joins the four bundle files under a directory", () => {
  // The four paths travel together as one ModelBundle; the join is pure, so
  // the composition is testable without a model install.
  assert.deepEqual(modelFilesIn("C:\\models"), {
    tokens: "C:\\models\\tokens.txt",
    encoder: "C:\\models\\encoder.int8.onnx",
    decoder: "C:\\models\\decoder.int8.onnx",
    joiner: "C:\\models\\joiner.int8.onnx",
  });
});

test("a ModelBundle spreads into the engine args as one", () => {
  // The spread happens in one place (transcribe); this pins the composition:
  // bundle fields + threads + wav produce the verified flag set.
  const args = buildEngineArgs({
    ...modelFilesIn("C:\\models"),
    threads: 4,
    wav: "C:\\tmp\\recording.wav",
  });
  assert.deepEqual(args, [
    "--print-args=false",
    "--tokens=C:\\models\\tokens.txt",
    "--encoder=C:\\models\\encoder.int8.onnx",
    "--decoder=C:\\models\\decoder.int8.onnx",
    "--joiner=C:\\models\\joiner.int8.onnx",
    "--model-type=nemo_transducer",
    "--num-threads=4",
    "C:\\tmp\\recording.wav",
  ]);
});

test("model-bundle discovery needs all four files of the fixed bundle", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-"));
  try {
    assert.equal(hasModelFiles(dir), false); // empty directory
    for (const name of ["tokens.txt", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx"])
      fs.writeFileSync(path.join(dir, name), "x");
    assert.equal(hasModelFiles(dir), true);
    fs.rmSync(path.join(dir, "joiner.int8.onnx"));
    assert.equal(hasModelFiles(dir), false); // one file missing
    assert.equal(hasModelFiles(path.join(dir, "missing")), false); // no such directory
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writes a download only when its size and sha256 match", async () => {
  // Same integrity contract the whisper downloads had: the release API reports
  // size + digest, the download is checked against both before use.
  const data = Buffer.from("runtime bytes");
  const expected = { sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-")),
    "bundle.tar.bz2",
  );

  await writeVerified(Readable.from([data]), file, expected);
  assert.deepEqual(fs.readFileSync(file), data);

  const tampered = Buffer.from("runtime bytez");
  await assert.rejects(writeVerified(Readable.from([tampered]), file, expected), /integrity/);
  const longer = Buffer.concat([data, data]);
  await assert.rejects(writeVerified(Readable.from([longer]), file, expected), /larger/);
});

test("formats download sizes", () => {
  assert.equal(formatSize(27_600_878), "28 MB"); // the runtime tarball
  assert.equal(formatSize(487_211_443), "487 MB"); // the model tarball
  assert.equal(formatSize(1_624_555_275), "1.6 GB");
});

test("clamps threads to physical cores and the cap", () => {
  assert.equal(clampThreads(8, 16), 8); // 8C/16T: skip the hyperthreads
  assert.equal(clampThreads(6, 6), 6); // 6C/6T laptop
  assert.equal(clampThreads(undefined, 4), 4); // detection failed: logical cores
  assert.equal(clampThreads(32, 32), 16); // the ceiling holds on big machines
  assert.equal(clampThreads(0, 8), 1); // degenerate detection stays >= 1
});

test("transcribe reports a missing engine binary readably", async () => {
  // The repo's established bogus-input pattern: the spawn dies during startup
  // (ENOENT), and the caller gets a readable error quoting the failure -
  // "something broke" stays distinguishable from "heard nothing".
  const wav = encodeWav(new Float32Array(SAMPLE_RATE)); // 1 s of silence
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-"));
  try {
    await assert.rejects(
      transcribe(wav, {
        binary: "definitely-not-an-engine-binary",
        model: modelFilesIn(dir),
        threads: 1,
      }),
      /Engine binary not found/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

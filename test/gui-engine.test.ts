// Seam 1: the engine-invocation module the gui halves port from src/parakeet.ts
// (one-shot CLI path): the verified flag set, the JSON result parsing, the
// readable failure quotes and the thread clamp. The test cases port
// test/parakeet.test.ts - the expected values are the shapes the real engine
// was verified against, not a recomputation of the implementation.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface Engine {
  CLI_TIMEOUT_S: number;
  DEFAULT_THREADS: number;
  buildEngineArgs(input: {
    tokens: string;
    encoder: string;
    decoder: string;
    joiner: string;
    threads: number;
    wav: string;
    hints?: string[];
  }): string[];
  parseSherpaOutput(stdout: string): string;
  stripAnsi(text: string): string;
  engineFailureQuote(stderr: string, code: number | null): string;
  clampThreads(physical: number | undefined, logical: number): number;
}

const engine = loadGuiModule<Engine>("engine.js");

test("parses the engine's JSON result line to its text", () => {
  // The exact shape sherpa-onnx-offline v2.0.4 printed for a test clip on
  // 2026-12-11: one JSON object per line; only "text" becomes the transcript.
  const line =
    '{"lang": "", "lang_probs": [], "emotion": "", "event": "", "text": "Looks to be fine for me.", "timestamps": [0.00, 0.24, 0.48], "durations": [0.24, 0.24, 0.24], "tokens": [" Looks", " to", " be"], "ys_log_probs": [-0.007, -0.001, -0.0004], "words": []}';
  assert.equal(engine.parseSherpaOutput(line), "Looks to be fine for me.");
});

test("digital silence decodes to empty text, a valid result", () => {
  const line =
    '{"lang": "", "text": "", "timestamps": [], "durations": [], "tokens": [], "ys_log_probs": [], "words": []}';
  assert.equal(engine.parseSherpaOutput(line), "");
});

test("picks the JSON result out of stray non-JSON stdout lines", () => {
  assert.equal(engine.parseSherpaOutput('log noise\n{"text": "hello"}\n'), "hello");
});

test("trims surrounding whitespace off the transcript", () => {
  assert.equal(engine.parseSherpaOutput('{"text": "  hello  "}'), "hello");
});

test("rejects output with no JSON result line", () => {
  assert.throws(() => engine.parseSherpaOutput("not json at all"), /no JSON result/);
  assert.throws(() => engine.parseSherpaOutput(""), /no JSON result/);
  assert.throws(() => engine.parseSherpaOutput('{"text": '), /no JSON result/);
});

test("rejects a result object without a usable text field", () => {
  assert.throws(() => engine.parseSherpaOutput('{"nope": 1}'), /no text field/);
  assert.throws(() => engine.parseSherpaOutput('{"text": 42}'), /not a string/);
});

test("strips the ANSI colour codes the engine writes around its errors", () => {
  // The exact bytes sherpa-onnx v2.0.4 put on stderr when the frontend conv
  // got an empty input (ticket #5 probe, 2026-12-11).
  const raw =
    "\u001b[1;31m2026-12-11 00:38:00.6010848 [E:onnxruntime:, sequential_executor.cc:671 onnxruntime::ExecuteKernel] " +
    "Non-zero status code returned while running ConvInteger node. Status Message: Invalid input shape: {0,128}\u001b[m";
  assert.equal(
    engine.stripAnsi(raw),
    "2026-12-11 00:38:00.6010848 [E:onnxruntime:, sequential_executor.cc:671 onnxruntime::ExecuteKernel] " +
      "Non-zero status code returned while running ConvInteger node. Status Message: Invalid input shape: {0,128}",
  );
  assert.equal(engine.stripAnsi("Started"), "Started");
});

test("quotes the meaningful engine failure line, readable", () => {
  const stderr = [
    "OfflineRecognizerConfig(feat_config=FeatureExtractorConfig(...))",
    "Creating recognizer ...",
    "recognizer created in 1.373 s",
    "Started",
    "\u001b[1;31m2026-12-11 00:38:00 [E:onnxruntime:, sequential_executor.cc:671] Invalid input shape: {0,128}\u001b[m",
    "",
  ].join("\n");
  assert.equal(
    engine.engineFailureQuote(stderr, -1073740791),
    "2026-12-11 00:38:00 [E:onnxruntime:, sequential_executor.cc:671] Invalid input shape: {0,128}",
  );
});

test("falls back to the exit code when stderr holds nothing readable", () => {
  assert.equal(engine.engineFailureQuote("", 1), "Engine exited (1)");
  assert.equal(engine.engineFailureQuote("\n\n   \n", 2), "Engine exited (2)");
});

test("builds the verified sherpa-onnx-offline flag set", () => {
  // The exact invocation shape the spike verified against the real engine:
  // --key=value form, the nemo_transducer model type, the wav last.
  const args = engine.buildEngineArgs({
    tokens: "C:\\models\\tokens.txt",
    encoder: "C:\\models\\encoder.int8.onnx",
    decoder: "C:\\models\\decoder.int8.onnx",
    joiner: "C:\\models\\joiner.int8.onnx",
    threads: 8,
    wav: "C:\\tmp\\recording.wav",
  });
  // The module's array comes from the gui realm; spread it into this realm so
  // the strict comparison sees one prototype (vm realms never share them).
  assert.deepEqual(
    [...args],
    [
      "--print-args=false",
      "--tokens=C:\\models\\tokens.txt",
      "--encoder=C:\\models\\encoder.int8.onnx",
      "--decoder=C:\\models\\decoder.int8.onnx",
      "--joiner=C:\\models\\joiner.int8.onnx",
      "--model-type=nemo_transducer",
      "--num-threads=8",
      "C:\\tmp\\recording.wav",
    ],
  );
});

test("the word-hint flags ride between the threads and the wav", () => {
  const args = engine.buildEngineArgs({
    tokens: "tokens.txt",
    encoder: "encoder.int8.onnx",
    decoder: "decoder.int8.onnx",
    joiner: "joiner.int8.onnx",
    threads: 4,
    wav: "recording.wav",
    hints: ["--hotwords-score=2.5"],
  });
  assert.deepEqual(
    [...args],
    [
      "--print-args=false",
      "--tokens=tokens.txt",
      "--encoder=encoder.int8.onnx",
      "--decoder=decoder.int8.onnx",
      "--joiner=joiner.int8.onnx",
      "--model-type=nemo_transducer",
      "--num-threads=4",
      "--hotwords-score=2.5",
      "recording.wav",
    ],
  );
});

test("clamps threads to physical cores and the cap", () => {
  assert.equal(engine.clampThreads(8, 16), 8); // 8C/16T: skip the hyperthreads
  assert.equal(engine.clampThreads(6, 6), 6); // 6C/6T laptop
  assert.equal(engine.clampThreads(undefined, 4), 4); // detection failed: logical cores
  assert.equal(engine.clampThreads(32, 32), 16); // the ceiling holds on big machines
  assert.equal(engine.clampThreads(0, 8), 1); // degenerate detection stays >= 1
});

test("the decode timeout and the thread fallback are the ported constants", () => {
  // 120 s is the old CLI's TIMEOUT_MS; the fallback is used only when the
  // cores query itself fails.
  assert.equal(engine.CLI_TIMEOUT_S, 120);
  assert.ok(engine.DEFAULT_THREADS >= 1);
});

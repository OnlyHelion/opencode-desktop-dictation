import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_MODEL,
  isModel,
  isModelPath,
  isModelSetting,
  resolveModel,
} from "../src/settings.ts";

test("isModelPath accepts absolute .bin paths in either OS form", () => {
  assert.ok(isModelPath("C:\\Users\\tonyc\\models\\ggml-small.en.bin"));
  assert.ok(isModelPath("C:/Users/tonyc/models/ggml-small.en.bin"));
  assert.ok(isModelPath("/home/tonyc/models/ggml-small.en.bin"));
});

test("isModelPath requires the .bin suffix and an absolute form", () => {
  assert.ok(!isModelPath("C:\\models\\small.en"));
  assert.ok(!isModelPath("/models/small.en.bin.txt"));
  assert.ok(!isModelPath("models/ggml-small.en.bin"));
  assert.ok(!isModelPath("./ggml-small.en.bin"));
  assert.ok(!isModelPath("C:models\\ggml-small.en.bin"));
  assert.ok(!isModelPath("small.en"));
});

test("isModel and isModelPath reject each other's values", () => {
  assert.ok(!isModel("C:\\models\\ggml-small.en.bin"));
  assert.ok(!isModel("/models/ggml-small.en.bin"));
  assert.ok(!isModelPath("small.en"));
  assert.ok(!isModelPath("large-v3-turbo-q5_0"));
});

test("isModelSetting accepts names and paths, rejects everything else", () => {
  assert.ok(isModelSetting("small.en"));
  assert.ok(isModelSetting("large-v3-turbo-q5_0"));
  assert.ok(isModelSetting("C:\\models\\ggml-small.en.bin"));
  assert.ok(isModelSetting("/usr/local/share/whisper-cpp/models/ggml-tiny.bin"));
  assert.ok(!isModelSetting("models/ggml-small.en.bin"));
  assert.ok(!isModelSetting("small en.bin"));
  assert.ok(!isModelSetting(""));
});

test("resolveModel passes an absolute path through unchanged", () => {
  assert.equal(resolveModel("C:\\models\\ggml-small.en.bin"), "C:\\models\\ggml-small.en.bin");
  assert.equal(resolveModel("/models/ggml-tiny.bin"), "/models/ggml-tiny.bin");
  assert.equal(resolveModel(undefined), DEFAULT_MODEL);
});

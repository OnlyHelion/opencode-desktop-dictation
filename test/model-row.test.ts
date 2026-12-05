import assert from "node:assert/strict";
import test from "node:test";

import { displayName, folderBaseName, modelFileLabel, pickConfirmation } from "../src/model-row.ts";
import type { ModelFile } from "../src/whisper.ts";

const file = (name: string, size: number): ModelFile => ({
  path: `/models/${name}`,
  name,
  size,
});

test("folderBaseName takes the last segment of either separator form", () => {
  assert.equal(folderBaseName("/Users/tonyc/whisper models"), "whisper models");
  assert.equal(folderBaseName("C:\\Users\\tonyc\\whisper models"), "whisper models");
  assert.equal(folderBaseName("C:/Users/tonyc/models/"), "models");
  assert.equal(folderBaseName("C:\\Users\\tonyc\\models\\"), "models");
});

test("folderBaseName keeps a drive root or / readable instead of naming it nothing", () => {
  assert.equal(folderBaseName("/"), "/");
  assert.equal(folderBaseName("C:\\"), "C:\\");
  assert.equal(folderBaseName("models"), "models");
});

test("modelFileLabel names the file and its size", () => {
  assert.equal(
    modelFileLabel(file("ggml-small.en.bin", 465_000_000)),
    "ggml-small.en.bin (465 MB)",
  );
  assert.equal(
    modelFileLabel(file("ggml-medium.en.bin", 1_500_000_000)),
    "ggml-medium.en.bin (1.5 GB)",
  );
});

test("pickConfirmation names the file the pick applied", () => {
  assert.equal(pickConfirmation(file("ggml-small.en.bin", 1)), "Using ggml-small.en.bin");
});

test("displayName collapses a saved path to its file name", () => {
  assert.equal(displayName("small.en"), "small.en");
  assert.equal(
    displayName("C:\\Users\\tonyc\\.local\\share\\whisper-cpp\\ggml-large-v3-turbo-q5_0.bin"),
    "ggml-large-v3-turbo-q5_0.bin",
  );
  assert.equal(displayName("/models/ggml-small.en.bin"), "ggml-small.en.bin");
});

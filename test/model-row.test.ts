import assert from "node:assert/strict";
import test from "node:test";

import {
  clipLabel,
  displayName,
  folderBaseName,
  modelFileLabel,
  pickConfirmation,
} from "../src/model-row.ts";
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

test("clipLabel keeps the tail of a too-long label behind a leading ellipsis", () => {
  // A realistic name stays untouched.
  assert.equal(clipLabel("ggml-large-v3-turbo-q5_0.bin"), "ggml-large-v3-turbo-q5_0.bin");
  const long = `${"a".repeat(20)}-turbo-q5_0.bin`;
  const clipped = clipLabel(long);
  assert.equal(clipped.length, 32);
  assert.ok(clipped.startsWith("…"));
  assert.ok(clipped.endsWith("q5_0.bin"));
  assert.equal(clipped, `…${long.slice(-31)}`);
  // The cap is parameterised for callers that need a tighter budget.
  assert.equal(clipLabel("short.bin", 9), "short.bin");
  assert.equal(clipLabel("1234567890", 8), "…4567890");
});

test("displayName collapses a saved path to its file name", () => {
  assert.equal(displayName("small.en"), "small.en");
  assert.equal(
    displayName("C:\\Users\\tonyc\\.local\\share\\whisper-cpp\\ggml-large-v3-turbo-q5_0.bin"),
    "ggml-large-v3-turbo-q5_0.bin",
  );
  assert.equal(displayName("/models/ggml-small.en.bin"), "ggml-small.en.bin");
});

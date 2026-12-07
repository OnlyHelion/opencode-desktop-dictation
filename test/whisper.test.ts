import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { DEFAULT_MODEL, resolveLanguage, resolveModel } from "../src/settings.ts";
import {
  clampThreads,
  findModel,
  formatSize,
  listModelFiles,
  parseWhisperOutput,
  writeVerified,
} from "../src/whisper.ts";

test("strips whisper annotations and collapses whitespace", () => {
  assert.equal(
    parseWhisperOutput(" [BLANK_AUDIO]\n Hello (music) world.\n  Next line.\n"),
    "Hello world. Next line.",
  );
});

test("resolves the model option", () => {
  assert.equal(resolveModel(undefined), DEFAULT_MODEL);
  assert.equal(resolveModel("large-v3-q5_0"), "large-v3-q5_0");
  assert.throws(() => resolveModel("../etc"), /Invalid model name/);
  assert.throws(() => resolveModel(42), /Invalid model name/);
});

test("resolves the language option", () => {
  assert.equal(resolveLanguage(undefined), "en");
  assert.equal(resolveLanguage("auto"), "auto");
  assert.equal(resolveLanguage("yue"), "yue");
  assert.throws(() => resolveLanguage("-m"), /Invalid language/);
  assert.throws(() => resolveLanguage("French"), /Invalid language/);
});

test("writes a download only when its size and sha256 match", async () => {
  const data = Buffer.from("model bytes");
  const expected = { sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-")), "model.bin");

  await writeVerified(Readable.from([data]), file, expected);
  assert.deepEqual(fs.readFileSync(file), data);

  const tampered = Buffer.from("model bytez");
  await assert.rejects(writeVerified(Readable.from([tampered]), file, expected), /integrity/);
  const longer = Buffer.concat([data, data]);
  await assert.rejects(writeVerified(Readable.from([longer]), file, expected), /larger/);
});

test("findModel uses an absolute path as-is when the file exists", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-"));
  const file = path.join(dir, "ggml-custom.bin");
  try {
    fs.writeFileSync(file, "model bytes");
    assert.equal(findModel(file), file);
    assert.equal(findModel(path.join(dir, "missing.bin")), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("clamps threads to physical cores and the cap", () => {
  assert.equal(clampThreads(8, 16), 8); // 8C/16T: skip the hyperthreads
  assert.equal(clampThreads(6, 6), 6); // 6C/6T laptop
  assert.equal(clampThreads(undefined, 4), 4); // detection failed: logical cores
  assert.equal(clampThreads(32, 32), 16); // the ceiling holds on big machines
  assert.equal(clampThreads(0, 8), 1); // degenerate detection stays >= 1
});

test("formats model sizes", () => {
  assert.equal(formatSize(574_041_195), "574 MB");
  assert.equal(formatSize(1_624_555_275), "1.6 GB");
});

test("listModelFiles lists only the .bin files of a folder, sorted, with sizes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-"));
  try {
    fs.writeFileSync(path.join(dir, "ggml-b.bin"), "12345");
    fs.writeFileSync(path.join(dir, "ggml-a.bin"), "1234");
    fs.writeFileSync(path.join(dir, "notes.txt"), "not a model");
    fs.mkdirSync(path.join(dir, "sub"));
    const files = listModelFiles(dir);
    assert.deepEqual(
      files.map((file) => file.name),
      ["ggml-a.bin", "ggml-b.bin"],
    );
    assert.deepEqual(
      files.map((file) => file.size),
      [4, 5],
    );
    assert.equal(files[0]?.path, path.join(dir, "ggml-a.bin"));
    assert.throws(() => listModelFiles(path.join(dir, "missing")), /Folder not found/);
    assert.throws(() => listModelFiles("relative/dir"), /Not an absolute folder path/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

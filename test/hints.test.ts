import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { HINT_WORDS, bpeVocab, hintArgs } from "../src/hints.ts";

test("bpeVocab turns tokens.txt into ranked sentencepiece lines", () => {
  assert.equal(bpeVocab("<unk> 0\n▁b 1\nit 2\n"), "<unk>\t0\n▁b\t-1\nit\t-2\n");
});

test("hint words are unique, single-line and have no spaces", () => {
  assert.equal(new Set(HINT_WORDS).size, HINT_WORDS.length);
  assert.ok(HINT_WORDS.every((word) => /^\S+$/.test(word)));
});

test("hintArgs writes both files and points the engine at them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hints-test-"));
  try {
    const tokens = path.join(dir, "tokens.txt");
    fs.writeFileSync(tokens, "▁b 0\n");
    const args = hintArgs(dir, tokens);
    assert.deepEqual(args, [
      "--decoding-method=modified_beam_search",
      "--modeling-unit=bpe",
      `--bpe-vocab=${path.join(dir, "bpe.vocab")}`,
      `--hotwords-file=${path.join(dir, "hints.txt")}`,
      "--hotwords-score=2.5",
    ]);
    assert.equal(fs.readFileSync(path.join(dir, "bpe.vocab"), "utf8"), "▁b\t0\n");
    assert.deepEqual(
      fs.readFileSync(path.join(dir, "hints.txt"), "utf8").trimEnd().split("\n"),
      HINT_WORDS,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hintArgs falls back to no hints when the files cannot be prepared", () => {
  assert.deepEqual(hintArgs("missing-dir", "missing-tokens.txt"), []);
});

// Seam 1: the coding-term hint module the gui halves port from src/hints.ts.
// The fs-writing part of the old hintArgs retires with the sandbox (no fs):
// what stays pure is the word list, the tokens-to-vocab ranking and the flag
// set; the app half writes the files through the Process service. Cases port
// test/hints.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface Hints {
  HINT_WORDS: string[];
  HINT_SCORE: number;
  bpeVocab(tokens: string): string;
  hintFlagArgs(vocabPath: string, wordsPath: string): string[];
}

const hints = loadGuiModule<Hints>("hints.js");

test("bpeVocab turns tokens.txt into ranked sentencepiece lines", () => {
  assert.equal(hints.bpeVocab("<unk> 0\n▁b 1\nit 2\n"), "<unk>\t0\n▁b\t-1\nit\t-2\n");
});

test("hint words are unique, single-line and have no spaces", () => {
  assert.equal(new Set(hints.HINT_WORDS).size, hints.HINT_WORDS.length);
  assert.ok(hints.HINT_WORDS.every((word) => /^\S+$/.test(word)));
});

test("the hint flags point the engine at both files with the measured score", () => {
  // The exact flag set the real engine verified (src/hints.ts's hintArgs):
  // modified beam search over the BPE vocab, the hotword file, score 2.5.
  assert.deepEqual(
    [...hints.hintFlagArgs("D:\\tmp\\bpe.vocab", "D:\\tmp\\hints.txt")],
    [
      "--decoding-method=modified_beam_search",
      "--modeling-unit=bpe",
      "--bpe-vocab=D:\\tmp\\bpe.vocab",
      "--hotwords-file=D:\\tmp\\hints.txt",
      "--hotwords-score=2.5",
    ],
  );
  assert.equal(hints.HINT_SCORE, 2.5);
});

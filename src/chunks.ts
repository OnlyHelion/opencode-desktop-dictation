// Pure helpers for live dictation: no DOM, no process, node-testable.
// The window slices the recording tap into overlapping chunks and dedupes their
// transcripts against the running draft; both pieces live here so they can be
// unit tested without a browser.

// RMS above this counts as sound; shared by the meter and chunk gating. Silence
// with noise suppression stays well below.
export const SOUND_LEVEL = 0.01;

// New audio per chunk. Each chunk covers a HOP of fresh audio plus a WINDOW
// overall, so WINDOW_MS > HOP_MS and consecutive chunks overlap: whisper gets
// context across the cut and the dedupe below can repair the seam.
export const HOP_MS = 2000;
export const WINDOW_MS = 3000;

// whisper-cli only reads 16 kHz mono, while the tap records at the AudioContext
// rate (44.1 or 48 kHz on most machines). Linear interpolation is inaudibly
// different from a proper resampler for speech, and keeps this dependency-free.
export function resample(input: Float32Array, from: number, to: number): Float32Array {
  const output = new Float32Array(Math.max(0, Math.floor((input.length * to) / from)));
  const ratio = from / to;
  for (let i = 0; i < output.length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const next = Math.min(index + 1, input.length - 1);
    output[i] = input[index] + (input[next] - input[index]) * (position - index);
  }
  return output;
}

// Words are compared case- and punctuation-insensitively, because the same
// spoken words come back from different chunks with different punctuation
// ("world." vs "world").
const normalizeWord = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const splitWords = (text: string) =>
  text
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "");

// whisper repeats a phrase on trailing silence: "one more try, one more try,
// one more try" after a single "one more try". Collapse a run of 3+ identical
// consecutive phrases at the END of the chunk to one. The rule is deliberately
// conservative (3+ and tail only): a 2-word phrase repeated twice could be a
// real repetition by the speaker, and eating it would lose speech.
const MAX_PHRASE_WORDS = 6;

function collapseRepeatedPhrase(words: string[]): string[] {
  const normalized = words.map(normalizeWord);
  for (let size = 1; size <= MAX_PHRASE_WORDS && size * 3 <= normalized.length; size++) {
    // Count how many times the last `size` words repeat back-to-back at the end.
    let repeats = 1;
    while (
      normalized.length >= (repeats + 1) * size &&
      normalized
        .slice(normalized.length - (repeats + 1) * size, normalized.length - repeats * size)
        .every((word, i) => word === normalized[normalized.length - size + i])
    ) {
      repeats++;
    }
    if (repeats >= 3) return words.slice(0, words.length - (repeats - 1) * size);
  }
  return words;
}

// Consecutive chunks overlap by design, so the chunk head usually repeats the
// draft tail. Drop the longest suffix of the draft that equals a prefix of the
// chunk (after collapsing whisper's trailing-silence repeats) and return only
// the new words to append.
export function dedupeChunk(draft: string, chunk: string): string {
  const words = collapseRepeatedPhrase(splitWords(chunk));
  const draftWords = splitWords(draft);
  for (let overlap = Math.min(draftWords.length, words.length); overlap >= 1; overlap--) {
    const matches = [];
    for (let i = 0; i < overlap; i++) {
      const a = normalizeWord(draftWords[draftWords.length - overlap + i]);
      const b = normalizeWord(words[i]);
      // An empty normalized word (pure punctuation) never matches: two chunks
      // that only share punctuation must not be glued together.
      matches.push(a !== "" && a === b);
    }
    if (matches.every(Boolean)) return words.slice(overlap).join(" ");
  }
  return words.join(" ");
}

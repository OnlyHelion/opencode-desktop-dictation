// Pure helpers for the live draft: no DOM, no process, node-testable.
// One dictation session's growing buffer: the mic tap feeds blocks, each
// downsampled to 16 kHz on arrival; every ~2 s tick re-decodes the whole
// recording so far and grows the draft (spec #7; growth-only since #17,
// cursor-following placement since #20).

import { SOUND_LEVEL } from "./recorder.ts";
import { SAMPLE_RATE } from "./wav.ts";

// How often the whole buffer is re-decoded while dictating (~2 s cadence, spec
// #7). The window's tick timer uses this; the pure decisions below are
// cadence-agnostic.
export const LIVE_TICK_MS = 2000;

// One dictation session's growing buffer: the 16 kHz tap blocks appended so
// far, plus the accounting the tick decisions need.
export interface LiveSessionState {
  // 16 kHz tap blocks in arrival order.
  blocks: Float32Array[];
  // Total 16 kHz samples in the buffer.
  sampleCount: number;
  // Watermark: samples covered by the last sent decode. The new-speech gate
  // only looks at the tail after it.
  decoded: number;
  // True while a whole-buffer decode is in flight.
  busy: boolean;
  // The composer text observed at the last tick (issue #20): the change-
  // detection baseline. A click does not change text, so a divergence at
  // tick time means the user typed/deleted/cleared/sent/switched sessions
  // -> yield (edits win). Initialized to the session baseline at start.
  lastText: string;
  // True while every dictation insert has landed at the end of the composer
  // text (issue #20). One insert cleanly redirected to the user's cursor
  // (mid-text) makes the session a cursor session: linear turns false for
  // good, and the final pass keeps the words as placed instead of repairing
  // them in place.
  linear: boolean;
}

export function createLiveSession(baseline: string): LiveSessionState {
  return {
    blocks: [],
    sampleCount: 0,
    decoded: 0,
    busy: false,
    lastText: baseline,
    linear: true,
  };
}

// Feed one tap block: downsample from the mic rate to 16 kHz on arrival and
// append to the growing buffer, so the buffer never holds mic-rate audio.
// Called from the tap callback, so it stays cheap: a copy or the
// interpolation, then the counters.
export function appendBlock(state: LiveSessionState, block: Float32Array, micRate: number): void {
  const next = micRate === SAMPLE_RATE ? new Float32Array(block) : downsample(block, micRate);
  if (next.length === 0) return;
  state.blocks.push(next);
  state.sampleCount += next.length;
}

// The whole recording so far, concatenated in arrival order: what every tick
// re-decodes. A dedicated copy, so the caller can hand its bytes straight to
// the Ipc call (see toUtteranceBytes).
export function collectSamples(state: LiveSessionState): Float32Array {
  const out = new Float32Array(state.sampleCount);
  let offset = 0;
  for (const block of state.blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}

// Advance the watermark to the current end of the buffer: everything appended
// so far is now considered decoded. The tick calls this right before it sends,
// so the next tick's new-speech gate only looks at audio that arrived after.
export function markDecoded(state: LiveSessionState): void {
  state.decoded = state.sampleCount;
}

// True when audio arrived after the watermark that is loud enough to be
// speech. The gate RMS-gates the tail (samples after `decoded`) against
// SOUND_LEVEL - the same threshold the composer pill's heard indicator uses -
// so a mid-sentence pause produces no churn and silence decodes nothing.
export function hasNewSpeech(state: LiveSessionState): boolean {
  let sumSquares = 0;
  let count = 0;
  let start = 0;
  for (const block of state.blocks) {
    const end = start + block.length;
    // Overlap of this block with the tail after the watermark.
    const from = Math.max(start, state.decoded);
    for (let i = from - start; i < block.length; i++) {
      const sample = block[i];
      sumSquares += sample * sample;
    }
    count += Math.max(0, end - Math.max(from, start));
    start = end;
  }
  if (count === 0) return false;
  return Math.sqrt(sumSquares / count) > SOUND_LEVEL;
}

// What one tick should do. "busy": the previous decode is still running, skip
// entirely. "silent": no new speech since the watermark, skip - a pause keeps
// the draft steady. "send": re-decode the whole buffer so far.
export type TickDecision = "busy" | "silent" | "send";

export function tickDecision(state: LiveSessionState): TickDecision {
  if (state.busy) return "busy";
  if (!hasNewSpeech(state)) return "silent";
  return "send";
}

// The samples as f32 little-endian bytes: the payload the main half encodes
// into a websocket utterance frame. The window never sees the protocol - it
// hands over the raw samples plus the rate. A view, not a copy: collectSamples
// already produced a dedicated array.
export function toUtteranceBytes(samples: Float32Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

// The LINEAR layout (issue #17): the baseline (composer text captured at
// session start) plus the draft, concatenated directly - the draft sits after
// the existing text, so it is never lost (spec #7, in-composer rendering).
// A cursor session (issue #20) places words at the user's cursor instead;
// this assembly describes the linear layout only (the final-pass repair).
export function assembleDraft(baseline: string, draft: string): string {
  return baseline + draft;
}

// Growth-only draft rendering (issue #17, refined for issue #18). Since
// issue #20 the rendered draft is a TEMPORAL record of the speech so far, in
// speech order - not a claim about the composer layout: words land at the
// host's cursor (the end for the default flow, mid-text when the user
// clicked), and this growth logic never sees placement. The record is never
// rewritten mid-session: words already recorded stay exactly as they are,
// new words append to the record, and the text the user may have read (or
// positioned their cursor against) is stable.
//
// A fresh whole-buffer decode EXTENDS the rendered draft when it still
// contains the rendered words in order. The head comparison ignores
// punctuation, whitespace runs and letter case: the model retro-fits those
// while the head is still settling, and rejecting on them stalled the draft
// for the rest of the session (issue #18 measured 2 renders in 70 s with the
// raw comparison). The suffix is the decode's RAW tail after the rendered
// head, so the rendered head keeps its own characters and only new words are
// appended. Two edge cases shape the suffix:
// - the mapped end lands mid-word (the rendered last word is a partial word
//   the decode completes): the raw tail continues the word;
// - the rendered head ends in punctuation the decode disagrees with: the
//   rendered punctuation stays, the decode's disagreeing run is skipped and
//   one space separates the new words ("hello." + "hello, world" renders
//   "hello. world", never "hello., world").
//
// A decode that revises exactly ONE rendered word (a corrected mishearing or
// a flip-flop like reviewed<->review) RECOVERS instead of blocking: the
// revised word keeps whatever was rendered, and the decode's words beyond
// the rendered length are appended - they are new speech. Recovery requires
// the decode to grow in words, every other word to align 1:1 at the same
// position (a rephrase or a segmentation shift revises more than one word),
// and the appended tail to not duplicate the revised word (which would mean
// the decode shifted, not revised).
//
// A word-count-changing revision ("gonna" -> "going to", a number reformat
// like "5." -> "5.0,") breaks the positional recovery: every word after the
// split shifts, so all of them read as revised - and the revision is stable
// across decodes, so the draft would freeze for the rest of the session
// (issue #24, retest 4). A word-level LCS alignment (the #22 seam's tool,
// shared) recovers those too: when the rendered words still occur IN ORDER in
// the fresh decode above a coverage threshold, the suffix is the decode's raw
// tail after the last matched rendered word, with the #18 boundary rules at
// the seam and a mid-word continuation when the rendered head ends mid-word
// and the first fresh word strictly extends it. True rephrases (low coverage)
// stay rejected.
//
// Anything else is a REVISION: this tick renders nothing and the existing
// "final pass repairs" contract delivers the corrected text. An empty
// rendered draft (the first decode) always extends with the whole text.
export type DraftGrowth = { kind: "extend"; suffix: string } | { kind: "revision" };

export function extendDraft(rendered: string, fresh: string): DraftGrowth {
  if (rendered === "") return { kind: "extend", suffix: fresh };
  const extended = extendBySigPrefix(rendered, fresh);
  if (extended !== undefined) return extended;
  const recovered = recoverSingleRevision(rendered, fresh);
  if (recovered !== undefined) return recovered;
  const aligned = recoverByWordAlignment(rendered, fresh);
  if (aligned !== undefined) return aligned;
  return { kind: "revision" };
}

// A significant character: a letter or a digit. Punctuation, whitespace and
// case differences are not words and never block growth.
const SIGNIFICANT = /[\p{L}\p{N}]/u;

// The significant characters of text, case-folded: what the head comparison
// matches on.
function sigOf(text: string): string {
  return text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

// The trailing run of characters that are not significant ("" when the text
// ends on a word char).
function trailingNonSig(text: string): string {
  let end = text.length;
  while (end > 0 && !SIGNIFICANT.test(text[end - 1])) end -= 1;
  return text.slice(end);
}

// The significant run at the end of the text (the partial last word).
function trailingSigRun(text: string): string {
  let end = text.length;
  while (end > 0 && !SIGNIFICANT.test(text[end - 1])) end -= 1;
  let start = end;
  while (start > 0 && SIGNIFICANT.test(text[start - 1])) start -= 1;
  return text.slice(start, end);
}

// The significant run of text ending at index ("" when text[index] is not
// significant).
function sigRunEndingAt(text: string, index: number): string {
  if (index < 0 || index >= text.length || !SIGNIFICANT.test(text[index])) return "";
  let start = index;
  while (start > 0 && SIGNIFICANT.test(text[start - 1])) start -= 1;
  return text.slice(start, index + 1);
}

// The sig-prefix extension test: undefined when the rendered head is not a
// significant-character prefix of the decode (the caller tries recovery);
// otherwise the extension decision.
function extendBySigPrefix(rendered: string, fresh: string): DraftGrowth | undefined {
  const sigRendered = sigOf(rendered);
  if (sigRendered === "") {
    // A rendered head with no significant characters at all: fall back to
    // the raw test (pathological; recovery cannot reason about it).
    return fresh.startsWith(rendered)
      ? { kind: "extend", suffix: fresh.slice(rendered.length) }
      : { kind: "revision" };
  }
  if (!sigOf(fresh).startsWith(sigRendered)) return undefined;
  // Two-pointer walk: match the rendered head's significant characters
  // against the decode's in order, and remember the raw position just after
  // the last matched one.
  let matched = 0;
  let j = 0;
  let mappedEnd = fresh.length;
  while (j < fresh.length && matched < sigRendered.length) {
    if (SIGNIFICANT.test(fresh[j])) {
      if (fresh[j].toLowerCase() !== sigRendered[matched]) return undefined;
      matched += 1;
      j += 1;
      if (matched === sigRendered.length) {
        mappedEnd = j;
        break;
      }
    } else {
      j += 1;
    }
  }
  // Mid-word continuation: the mapped end sits inside a decode word. Only a
  // genuine completion of the rendered partial last word extends; a
  // boundary shift ("the cats" vs "the cat sat") goes to recovery.
  if (mappedEnd < fresh.length && SIGNIFICANT.test(fresh[mappedEnd])) {
    if (!sigRunEndingAt(fresh, mappedEnd - 1).startsWith(trailingSigRun(rendered))) {
      return undefined;
    }
    return { kind: "extend", suffix: fresh.slice(mappedEnd) };
  }
  // Word-boundary suffix.
  if (trailingNonSig(rendered) === "") {
    // The rendered head ends on a word char: keep the decode's raw tail
    // (punctuation it adds at the boundary is preserved).
    return { kind: "extend", suffix: fresh.slice(mappedEnd) };
  }
  // The rendered head ends in punctuation/whitespace the decode disagrees
  // with: the rendered keeps its own, the decode's disagreeing run is
  // skipped, and one space separates the new words.
  let end = mappedEnd;
  while (end < fresh.length && !SIGNIFICANT.test(fresh[end])) end += 1;
  let suffix = fresh.slice(end);
  if (suffix !== "" && !/\s$/.test(rendered)) suffix = ` ${suffix}`;
  return { kind: "extend", suffix };
}

// One word of a draft text: its raw start position and its significant
// characters (the alignment key).
interface DraftWord {
  start: number;
  norm: string;
}

function splitWords(text: string): DraftWord[] {
  const words: DraftWord[] = [];
  const pattern = /\S+/g;
  let match = pattern.exec(text);
  while (match !== null) {
    words.push({ start: match.index, norm: sigOf(match[0]) });
    match = pattern.exec(text);
  }
  return words;
}

// Single-word-revision recovery (issue #18): undefined unless exactly one
// rendered word was revised, the decode grows in words beyond the rendered
// length, and the appended tail does not duplicate the revised word (a
// duplicated tail means the decode shifted its segmentation, not that it
// revised one word - appending would garble). The suffix is the decode's raw
// tail from the first word beyond the rendered length, separated by one
// space. The revised word itself is never rendered - the rendered head keeps
// whatever it already holds.
function recoverSingleRevision(rendered: string, fresh: string): DraftGrowth | undefined {
  const renderedWords = splitWords(rendered);
  const freshWords = splitWords(fresh);
  const n = renderedWords.length;
  const m = freshWords.length;
  if (m <= n) return undefined; // the decode did not grow in words
  let revision = -1;
  for (let i = 0; i < n; i++) {
    if (renderedWords[i].norm !== freshWords[i].norm) {
      if (revision !== -1) return undefined; // a rephrase revises more than one word
      revision = i;
    }
  }
  if (revision === -1) return undefined; // no revision: not a recovery case
  // The appended tail must not start with the revised word: that is the
  // signature of a segmentation shift (the decode re-anchored around the
  // revision), and appending it would duplicate rendered text.
  if (freshWords[n].norm === renderedWords[revision].norm) return undefined;
  let suffix = fresh.slice(freshWords[n].start);
  if (suffix !== "" && !/\s$/.test(rendered)) suffix = ` ${suffix}`;
  return suffix === "" ? undefined : { kind: "extend", suffix };
}

// Coverage threshold for the LCS recovery (#24): the fraction of the rendered
// draft's significant words that must still occur in order in the fresh decode.
// Tuned on the fix24 probe (real-engine passage, 2 s ticks): the rephrase and
// shrink cases that must stay rejected measure 22-67%, while real segmentation
// revisions on a settled head measure 89-96% (the lowest accepted tick: 89.5%).
// 75% sits between the bands, and the costs are asymmetric: a wrong reject risks
// a PERMANENT freeze (a stable revision rejects every later tick the same way -
// the bug), while a wrong accept only appends words after the last match, so a
// mid-head rephrase simply waits for the final pass.
const LCS_COVERAGE = 0.75;

// LCS-based recovery (issue #24): undefined unless the rendered words still
// occur IN ORDER in the fresh decode above the coverage threshold, or the
// boundary is a self-validating mid-word continuation. This is what a
// word-count-changing revision needs: "gonna" -> "going to" (one word becomes
// two) or a number reformat ("5." -> "5.0,") shifts every following word, so
// the positional alignment reads them all as revised - and the revision is
// stable across decodes, so the draft would freeze for the rest of the session
// (retest 4). The suffix is the fresh decode's raw tail after the last matched
// rendered word (#18's boundary rules apply at the seam), or the mid-word
// continuation when the rendered head ends mid-word and the first fresh word
// strictly extends it. Rendered words are never rewritten: a mid-head
// revision's extra words wait for the final pass, and a word near the seam may
// duplicate (the #22 accepted caveat).
function recoverByWordAlignment(rendered: string, fresh: string): DraftGrowth | undefined {
  const renderedWords = splitWords(rendered);
  const freshWords = splitWords(fresh);
  const alignment = alignWords(
    renderedWords.map((word) => word.norm),
    freshWords.map((word) => word.norm),
  );
  if (alignment.matched === 0) return undefined;
  const significant = renderedWords.filter((word) => word.norm !== "").length;
  const coverage = alignment.matched / significant;

  // Mid-word continuation at the LCS boundary (the extendBySigPrefix mappedEnd
  // rule ported to the seam): the rendered head ends mid-word and the first
  // fresh word STRICTLY extends that partial - the suffix continues the word,
  // never duplicates it ("...out th" + "the cat" renders "...out the cat",
  // never "...out th the cat"). Self-validating: a strict prefix extension is
  // a completion, never a rephrase, so it is exempt from the coverage
  // threshold - rejecting would freeze the draft over a partial word.
  const partial = trailingSigRun(rendered);
  const tail =
    alignment.seam >= 0 && alignment.seam < freshWords.length
      ? freshWords[alignment.seam]
      : undefined;
  const continuation =
    partial !== "" &&
    alignment.lastMatch < renderedWords.length - 1 &&
    tail !== undefined &&
    tail.norm.startsWith(partial) &&
    tail.norm !== partial;
  if (!continuation && coverage < LCS_COVERAGE) return undefined;
  // Everything matched and nothing new: the head diverged (a prepend or a
  // rewrite) - a revision, like #18's empty tail.
  if (alignment.seam >= freshWords.length) return undefined;
  if (continuation && tail !== undefined) {
    // Slice the fresh text from the position after the partial's significant
    // characters inside the fresh word: a mid-word join, no leading space.
    const wordEnd =
      alignment.seam + 1 < freshWords.length ? freshWords[alignment.seam + 1].start : fresh.length;
    let seen = 0;
    let cut = wordEnd;
    for (let k = tail.start; k < wordEnd; k++) {
      if (SIGNIFICANT.test(fresh[k])) {
        seen += 1;
        if (seen === partial.length) {
          cut = k + 1;
          break;
        }
      }
    }
    return boundarySuffix(rendered, fresh, cut, true);
  }
  return boundarySuffix(rendered, fresh, freshWords[alignment.seam].start, false);
}

// The #18 boundary rules for a suffix starting at a raw position in the fresh
// decode. midWord: the position sits INSIDE a fresh word (the continuation of
// the rendered partial) - the join is raw, never spaced. Otherwise the
// position is a word start: when the rendered head ends on a word char the
// tail separates with one space, unless it starts with boundary punctuation
// (the #18 "testing, and more" rule attaches it raw); when the rendered head
// ends in punctuation/whitespace it keeps its own, the decode's disagreeing
// run is skipped and one space separates the new words. undefined when
// nothing significant remains to append.
function boundarySuffix(
  rendered: string,
  fresh: string,
  from: number,
  midWord: boolean,
): DraftGrowth | undefined {
  if (trailingNonSig(rendered) === "") {
    let suffix = fresh.slice(from);
    if (suffix !== "" && !midWord && SIGNIFICANT.test(suffix[0])) suffix = ` ${suffix}`;
    return suffix === "" ? undefined : { kind: "extend", suffix };
  }
  let end = from;
  while (end < fresh.length && !SIGNIFICANT.test(fresh[end])) end += 1;
  let suffix = fresh.slice(end);
  if (suffix !== "" && !/\s$/.test(rendered)) suffix = ` ${suffix}`;
  return suffix === "" ? undefined : { kind: "extend", suffix };
}

// What one tick should write to the composer, given the temporal record and
// the fresh decode (issue #20 reshape). The yield decision moved to the glue:
// the tick compares the composer text with the last observed text (lastText)
// - a click does not change text, so a divergence means the user
// typed/deleted/cleared/sent/switched sessions (edits win, issue #17). The
// growth decision stays pure: "none" skips the tick (a revision, or the
// decode adds nothing new), "append" carries the pure-growth suffix to insert
// at the host's cursor. Where the insert lands is accounted for AFTER the
// write (insertOutcome), never planned here.
export type DraftWrite = { kind: "none" } | { kind: "append"; suffix: string };

export function planDraftWrite(rendered: string, fresh: string): DraftWrite {
  const growth = extendDraft(rendered, fresh);
  if (growth.kind === "revision" || growth.suffix === "") return { kind: "none" };
  return { kind: "append", suffix: growth.suffix };
}

// What one composer.insert() did (issue #20): the insert is a pure splice at
// the host's cursor (it never deletes), so the text before and after it
// account for the write. "race": the length did not grow by exactly the
// suffix - the user acted mid-write (typed/deleted between the tick's read
// and the insert) - the session yields and the raced write is not recorded
// (removing it could erase a concurrent edit). "linear": the suffix landed
// at the end (after === before + suffix) - the insert extended the text
// where the draft already sat. "spatial": the suffix landed cleanly but
// elsewhere - the user's cursor redirected it mid-text. That redirect is the
// feature (issue #20), not a yield: the session becomes a cursor session and
// dictation keeps going at the cursor.
export type InsertOutcome = { kind: "race" } | { kind: "linear" } | { kind: "spatial" };

export function insertOutcome(before: string, after: string, suffix: string): InsertOutcome {
  if (after.length !== before.length + suffix.length) return { kind: "race" };
  return after === before + suffix ? { kind: "linear" } : { kind: "spatial" };
}

// Auto-append delivery of post-edit speech (issue #21, user decision). When the
// user takes over mid-dictation, the session yields (edits win) and recording
// continues - but the words spoken after the takeover were delivered nowhere
// (clipboard-only did not read as "added"). At session end those words are
// appended to the end of the user's text: they were spoken last, so the end is
// temporally right, and the user's edited text is never touched.
//
// spokenAfter(rendered, final) is the portion of the FINAL transcript beyond
// the rendered draft (what the composer showed before the takeover): the raw
// fast paths when the final simply extends the rendered text, otherwise a
// word-level seam anchored on the rendered draft's END (issue #22). The
// seam is the longest common subsequence of words on significant characters
// (sigOf): the appended tail starts after the LAST rendered word that the
// final still holds. Anchoring on the end - not a longest-common-PREFIX from
// the start - is what keeps a single early revision from dumping the whole
// tail: retest 3 saw "gonna" -> "going to" in the final decode append
// everything from that word on, most of it already on screen ("it all just
// got doubled up"). Punctuation-only words carry an empty sig and never
// anchor the seam; a word the final revised appends with its revision (the
// accepted caveat: a word or two near the seam may duplicate); a rephrase
// with nothing in common appends the whole final. The raw fast path also
// covers mid-word continuation (the rendered last word is a partial word the
// final completes): the slice continues the word in place. "" means nothing
// new.
export function spokenAfter(rendered: string, final: string): string {
  if (rendered.trim() === "") return final;
  if (final.startsWith(rendered)) return final.slice(rendered.length);
  const renderedWords = wordsWithStart(rendered);
  const finalWords = wordsWithStart(final);
  const alignment = alignWords(
    renderedWords.map((word) => sigOf(word.text)),
    finalWords.map((word) => sigOf(word.text)),
  );
  if (alignment.seam === -1) return final;
  if (alignment.seam >= finalWords.length) return "";
  return final.slice(finalWords[alignment.seam].start);
}

// What one word-level LCS alignment produced (shared by the #22 seam and the
// #24 growth recovery): matched = how many rendered words the fresh text still
// holds, lastMatch = the index of the last matched rendered word (-1 when none
// matched), seam = the index in the fresh words of the first word AFTER the
// last matched rendered word (-1 when nothing matched). Longest common
// subsequence over significant-character norms: the rendered words sit in the
// fresh text in speech order (growth-only), so the LCS is the alignment both
// consumers need. Punctuation-only words (empty norm) never match - they
// carry no speech and must not anchor anything.
interface WordAlignment {
  matched: number;
  lastMatch: number;
  seam: number;
}

function alignWords(rNorm: string[], fNorm: string[]): WordAlignment {
  const n = rNorm.length;
  const m = fNorm.length;
  // LCS length table, walked from the bottom-right up.
  const lcs: number[] = new Array((n + 1) * (m + 1)).fill(0);
  const at = (row: number, col: number) => row * (m + 1) + col;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[at(i, j)] =
        rNorm[i] !== "" && rNorm[i] === fNorm[j]
          ? lcs[at(i + 1, j + 1)] + 1
          : Math.max(lcs[at(i + 1, j)], lcs[at(i, j + 1)]);
    }
  }
  // Walk the table from the top-left: a match advances both (remembering the
  // seam and the last matched rendered word), otherwise step toward the
  // larger neighbor.
  let i = 0;
  let j = 0;
  let matched = 0;
  let lastMatch = -1;
  let seam = -1;
  while (i < n && j < m) {
    if (rNorm[i] !== "" && rNorm[i] === fNorm[j]) {
      seam = j + 1;
      lastMatch = i;
      matched += 1;
      i += 1;
      j += 1;
    } else if (lcs[at(i + 1, j)] >= lcs[at(i, j + 1)]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return { matched, lastMatch, seam };
}

// The whitespace-separated words of text with their raw start offsets: the
// appended tail is cut from the final at a word boundary, punctuation kept.
function wordsWithStart(text: string): Array<{ text: string; start: number }> {
  const words: Array<{ text: string; start: number }> = [];
  const pattern = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) words.push({ text: match[0], start: match.index });
  return words;
}

// In-place repair of a cursor session's placed words (issue #23). Between
// sessions the user clicks a gap and dictates into it: the host advances the
// cursor past every insert, so the session's words form ONE contiguous block
// whose exact string is the temporal record. When that block occurs EXACTLY
// ONCE in the composer text (the second scan starts at off+1, so substring
// overlaps and a baseline collision both count as ambiguity), the corrected
// final transcript replaces the block in place: the corrections apply, the
// user's layout survives, and no "corrections are off" notice is needed.
// undefined means the block is not uniquely locatable - scattered
// mid-session clicks (the record's concatenation does not occur
// contiguously), an ambiguous occurrence - and the caller keeps the words
// plus the honest notice.
export function placeCorrection(
  current: string,
  rendered: string,
  final: string,
): string | undefined {
  if (rendered === "") return undefined;
  const off = current.indexOf(rendered);
  if (off < 0) return undefined;
  if (current.indexOf(rendered, off + 1) !== -1) return undefined;
  return current.slice(0, off) + final + current.slice(off + rendered.length);
}

// Downsample one tap block from the mic rate (44.1 or 48 kHz on most
// machines) to 16 kHz. Linear interpolation is inaudibly different from a
// proper resampler for speech, and keeps this dependency-free (the same
// approach the whisper-era chunks module used). The growing buffer holds
// 16 kHz f32 samples (4 bytes each): ~19 MB at the 5-minute cap, versus
// ~53-58 MB at the mic rate.
export function downsample(input: Float32Array, fromRate: number): Float32Array {
  const output = new Float32Array(Math.max(0, Math.floor((input.length * SAMPLE_RATE) / fromRate)));
  const ratio = fromRate / SAMPLE_RATE;
  for (let i = 0; i < output.length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const next = Math.min(index + 1, input.length - 1);
    output[i] = input[index] + (input[next] - input[index]) * (position - index);
  }
  return output;
}

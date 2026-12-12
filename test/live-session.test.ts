import assert from "node:assert/strict";
import test from "node:test";

import {
  appendBlock,
  assembleDraft,
  collectSamples,
  createLiveSession,
  downsample,
  extendDraft,
  hasNewSpeech,
  insertOutcome,
  joinWithSpace,
  lateDraftArrival,
  markDecoded,
  mergeWithDraft,
  placeCorrection,
  planDraftWrite,
  sessionSwitchOutcome,
  tailRms,
  textObservation,
  tickDecision,
  toUtteranceBytes,
} from "../src/live-session.ts";

// Unit tests for the window-half live-session module's pure exports. The tap
// glue, the tick timer and the composer writes are glue (repo precedent: e2e
// probes + the Desktop hand-check cover them); these tests drive the promised
// external behavior only.
test("downsample converts a mic-rate block to 16 kHz by linear interpolation", () => {
  // A constant signal survives any rate change unchanged.
  const constant = new Float32Array(48000).fill(0.5);
  assert.equal(downsample(constant, 48000).length, 16000);
  assert.ok(downsample(constant, 48000).every((sample) => sample === 0.5));

  // Worked example: 6 samples at 48 kHz, ratio 3 -> 2 output samples taken at
  // positions 0 and 3; the interpolation weight is 0 at both, so they are the
  // exact source samples.
  const ramp = Float32Array.from([0, 3, 6, 9, 12, 15]);
  assert.deepEqual(Array.from(downsample(ramp, 48000)), [0, 9]);

  // At the target rate the block passes through unchanged.
  assert.deepEqual(Array.from(downsample(ramp, 16000)), [0, 3, 6, 9, 12, 15]);

  // Empty in, empty out.
  assert.equal(downsample(new Float32Array(0), 48000).length, 0);
});

test("appendBlock downsamples on arrival and accounts the growing buffer", () => {
  const session = createLiveSession("");
  assert.equal(session.sampleCount, 0);

  // A 48 kHz tap block is downsampled to 16 kHz on arrival: floor(3000/3).
  appendBlock(session, new Float32Array(3000).fill(0.25), 48000);
  assert.equal(session.sampleCount, 1000);

  // A 16 kHz block passes through; the buffer keeps its own copy (the tap's
  // event buffer is reused by the browser, so the callback must copy out).
  const block = Float32Array.from([1, 2, 3]);
  appendBlock(session, block, 16000);
  block[0] = 99; // mutating the caller's array must not touch the buffer
  assert.equal(session.sampleCount, 1003);

  // collectSamples returns the whole recording so far, in arrival order.
  assert.deepEqual(Array.from(collectSamples(session)), [
    ...new Float32Array(1000).fill(0.25),
    1,
    2,
    3,
  ]);
});

test("hasNewSpeech RMS-gates the tail after the watermark against SOUND_LEVEL", () => {
  const session = createLiveSession("");

  // An empty buffer has no new speech.
  assert.equal(hasNewSpeech(session), false);

  // Loud audio past the watermark counts as new speech.
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.equal(hasNewSpeech(session), true);

  // Once decoded catches up, that same audio is no longer "new".
  markDecoded(session);
  assert.equal(hasNewSpeech(session), false);

  // A quiet tail below SOUND_LEVEL is silence: no new speech.
  appendBlock(session, new Float32Array(1600).fill(0.001), 16000);
  assert.equal(hasNewSpeech(session), false);

  // Loud audio after the watermark is new speech again.
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.equal(hasNewSpeech(session), true);
});

// Issue #28 diagnostics: the gate-closed log line quotes the tail RMS, so
// tailRms must measure exactly what hasNewSpeech gates on (the refactor
// keeps one walk: hasNewSpeech IS tailRms > SOUND_LEVEL).
test("tailRms measures the RMS of the tail after the watermark", () => {
  const session = createLiveSession("");

  // No audio at all: the tail is empty, the RMS is 0.
  assert.equal(tailRms(session), 0);

  // Before any send the whole buffer is the tail.
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.ok(Math.abs(tailRms(session) - 0.5) < 1e-9);

  // The watermark covers it: the old audio leaves the tail.
  markDecoded(session);
  assert.equal(tailRms(session), 0);

  // A mixed tail: the RMS spans both blocks (sqrt of the mean square). The
  // expectation mirrors tailRms exactly - the same float32 values, summed
  // in the same order - so the comparison is bit-exact, not tolerance-based.
  const loud = new Float32Array(1600).fill(0.3);
  const quiet = new Float32Array(1600).fill(-0.4);
  appendBlock(session, loud, 16000);
  appendBlock(session, quiet, 16000);
  let squares = 0;
  for (const v of loud) squares += v * v;
  for (const v of quiet) squares += v * v;
  const expected = Math.sqrt(squares / (loud.length + quiet.length));
  assert.equal(tailRms(session), expected);

  // The gate and the diagnostic agree by construction.
  assert.equal(hasNewSpeech(session), tailRms(session) > 0.01);
});

test("tickDecision skips while busy or silent, sends when there is new speech", () => {
  const session = createLiveSession("");

  // Nothing appended yet: silent (nothing new to decode).
  assert.equal(tickDecision(session), "silent");

  // Loud audio after the watermark: send the whole buffer.
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.equal(tickDecision(session), "send");

  // While a decode is in flight the tick skips entirely, even with new audio.
  session.busy = true;
  appendBlock(session, new Float32Array(1600).fill(0.5), 16000);
  assert.equal(tickDecision(session), "busy");

  // Once the decode lands and the watermark covers the audio, silent again.
  session.busy = false;
  markDecoded(session);
  assert.equal(tickDecision(session), "silent");
});

// Issue #20: the session state carries the composer-text accounting the tick
// flow needs. lastText starts at the baseline (the composer text captured at
// start); a session begins linear (every insert lands at the end until one is
// redirected to the user's cursor mid-text).
test("createLiveSession seeds the change detection and the linear flag from the baseline", () => {
  const session = createLiveSession("base text");
  assert.equal(session.lastText, "base text");
  assert.equal(session.linear, true);
  assert.equal(session.busy, false);
  assert.equal(session.decoded, 0);
  assert.equal(session.sampleCount, 0);
  assert.deepEqual(session.blocks, []);
});

test("assembleDraft renders baseline + draft so existing text is never lost", () => {
  // The draft sits after the baseline (the composer text at session start).
  assert.equal(assembleDraft("TODO: ", "fix the bug"), "TODO: fix the bug");
  // An empty baseline just shows the draft.
  assert.equal(assembleDraft("", "hello"), "hello");
  // An empty draft (nothing decoded yet) is the baseline alone.
  assert.equal(assembleDraft("existing text", ""), "existing text");
  // Issue #30: the join carries the separator rule - a baseline that does
  // not end in whitespace gets exactly one space before the draft (the
  // existing text is still preserved exactly; only the join changes).
  assert.equal(assembleDraft("ab", "cd"), "ab cd");
  // Punctuation at the baseline end does not suppress the space: the
  // dictated words are a new utterance.
  assert.equal(assembleDraft("prompt.", "hello"), "prompt. hello");
});

// Issue #30: the separator rule behind assembleDraft and the insert
// fix-ups. Dictated words joining onto existing text that does not end in
// whitespace used to render raw ("my unsent prompthello there"). The rule:
// exactly one space when NEITHER side carries whitespace at the boundary;
// existing whitespace is never collapsed or doubled; an empty side gets no
// added space; punctuation at the baseline end does not suppress it.
test("joinWithSpace separates a non-empty baseline from the first dictated word", () => {
  // The user-confirmed symptom: "my unsent prompt" + "hello there".
  assert.equal(joinWithSpace("my unsent prompt", "hello there"), "my unsent prompt hello there");
  // Punctuation at the baseline end does not suppress the space.
  assert.equal(joinWithSpace("prompt.", "hello"), "prompt. hello");
  // Whitespace at the boundary is never doubled: a whitespace-ending
  // baseline joins raw...
  assert.equal(joinWithSpace("prompt ", "hello"), "prompt hello");
  // ...and so does a whitespace-leading draft.
  assert.equal(joinWithSpace("prompt", " hello"), "prompt hello");
  // ...and existing whitespace on both sides is neither collapsed nor
  // doubled.
  assert.equal(joinWithSpace("prompt ", " hello"), "prompt  hello");
});

test("joinWithSpace adds nothing when a side is empty", () => {
  // An empty baseline gets no leading space.
  assert.equal(joinWithSpace("", "hello there"), "hello there");
  // Nothing dictated: the existing text stands alone (no trailing space).
  assert.equal(joinWithSpace("existing text", ""), "existing text");
  assert.equal(joinWithSpace("", ""), "");
});

// Growth-only rendering (issue #17): the live draft is never rewritten
// mid-session. A fresh whole-buffer decode extends the rendered draft only when
// it starts with what is already rendered; a decode that revises earlier words
// is a revision the tick skips (the final pass repairs it).
test("extendDraft grows the rendered draft when the fresh decode extends it", () => {
  // Pure growth at the end: only the new suffix is rendered.
  assert.deepEqual(extendDraft("hello", "hello world"), { kind: "extend", suffix: " world" });
  // The first decode (nothing rendered yet) extends with the whole text.
  assert.deepEqual(extendDraft("", "hello"), { kind: "extend", suffix: "hello" });
  // An unchanged decode adds nothing (empty suffix the tick skips).
  assert.deepEqual(extendDraft("hello", "hello"), { kind: "extend", suffix: "" });
  // A whole new word run after a space grows by the full suffix.
  assert.deepEqual(extendDraft("I want to", "I want to eat pizza"), {
    kind: "extend",
    suffix: " eat pizza",
  });
});

test("extendDraft flags a revision when the fresh decode rewrites earlier words", () => {
  // The engine rephrased an earlier word: not pure growth, so a revision.
  assert.deepEqual(extendDraft("hello world", "hello there"), { kind: "revision" });
  // A dropped trailing word shrinks the text: also a revision (never shrink).
  assert.deepEqual(extendDraft("hello world", "hello"), { kind: "revision" });
  // A changed first word is a revision even when the tail matches.
  assert.deepEqual(extendDraft("cat sat", "the cat sat"), { kind: "revision" });
});

// Growth-only rendering, refined for issue #18: the model retro-fits
// punctuation, whitespace and case inside the still-settling head, and the
// raw startsWith test rejected EVERY such tick - the rendered draft froze for
// the rest of the session (measured: 2 renders in 70 s, 60% of words never
// rendered). The rule now compares the head ignoring those differences, and
// recovers flow past a single revised word (a corrected mishearing or a
// flip-flop) by appending the decode's new words. Rendered words are still
// never rewritten: the revised word keeps whatever was rendered.

test("extendDraft extends past punctuation retro-fit inside the rendered head", () => {
  // The model retro-fitted a comma inside the rendered text: still extends,
  // the rendered head keeps its own characters, nothing new to append.
  assert.deepEqual(extendDraft("hello world", "hello, world"), { kind: "extend", suffix: "" });
  // Punctuation retro-fit AND new words: only the new tail renders.
  assert.deepEqual(extendDraft("testing the system", "testing, the system works"), {
    kind: "extend",
    suffix: " works",
  });
  // The #18 stall: a period retro-fitted mid-head must not freeze the draft.
  assert.deepEqual(extendDraft("...left comments.", "...left comments on two of them."), {
    kind: "extend",
    suffix: " on two of them.",
  });
});

test("extendDraft extends past whitespace and case retro-fits", () => {
  // Whitespace runs differ: extends, the rendered keeps its own spacing.
  assert.deepEqual(extendDraft("new  york", "new york city"), { kind: "extend", suffix: " city" });
  // Case differs in the rendered head: extends, the rendered keeps its case.
  assert.deepEqual(extendDraft("Hello world", "hello world today"), {
    kind: "extend",
    suffix: " today",
  });
});

test("extendDraft appends the raw tail when fresh adds punctuation at the end", () => {
  // Rendered ends on a word char: the decode's added punctuation is kept.
  assert.deepEqual(extendDraft("testing", "testing, and more"), {
    kind: "extend",
    suffix: ", and more",
  });
});

test("extendDraft keeps the rendered head's punctuation when fresh disagrees", () => {
  // Rendered ends on a period; fresh retro-fitted a comma at the same spot:
  // the period stays (rendered words are never rewritten), the new words are
  // separated by one space - never "hello., world".
  assert.deepEqual(extendDraft("hello.", "hello, world"), { kind: "extend", suffix: " world" });
  // The same disagreement at a sentence boundary.
  assert.deepEqual(extendDraft("...tomorrow.", "...tomorrow, alright"), {
    kind: "extend",
    suffix: " alright",
  });
});

test("extendDraft completes a partial last word instead of blocking", () => {
  // Early decodes hear a partial word; the next decode completes it.
  assert.deepEqual(extendDraft("the c", "the cat sat"), { kind: "extend", suffix: "at sat" });
  // A word the model later splits/corrects ("cats" -> "cat sat"): the
  // single-word revision recovery appends the new words and keeps "cats".
  assert.deepEqual(extendDraft("the cats", "the cat sat"), { kind: "extend", suffix: " sat" });
});

test("extendDraft recovers flow past a single revised word", () => {
  // A corrected mishearing at the rendered tail (spoke<->spent): the
  // rendered word stays, the new words still land at the end.
  assert.deepEqual(extendDraft("I spoke", "I spent about an hour"), {
    kind: "extend",
    suffix: " about an hour",
  });
  // A head flip-flop (reviewed<->review) with new words beyond: same.
  assert.deepEqual(extendDraft("I reviewed the plan", "I review the plan today"), {
    kind: "extend",
    suffix: " today",
  });
  // pool<->pull flip-flop at the rendered tail.
  assert.deepEqual(extendDraft("the first pool", "the first pull request"), {
    kind: "extend",
    suffix: " request",
  });
  // Even an unrelated single-word revision flows: the rendered word is
  // locked (never rewritten), the new words still land - the final pass
  // repairs the locked word. Freezing would be worse than one stale word.
  assert.deepEqual(extendDraft("go left now", "go right now later"), {
    kind: "extend",
    suffix: " later",
  });
});

test("extendDraft blocks rephrases and duplicating shifts", () => {
  // More than one revised word: not a single-word revision.
  assert.deepEqual(extendDraft("I went to the store", "I went to buy milk"), { kind: "revision" });
  // A segmentation shift: the decode re-anchored and the appended tail
  // duplicates the revised word ("world" + "world") - block.
  assert.deepEqual(extendDraft("world", "oh world"), { kind: "revision" });
  // The same shift with more rendered context: block.
  assert.deepEqual(extendDraft("go home", "go to home"), { kind: "revision" });
  // A revised tail word with no new words after it: nothing to append.
  assert.deepEqual(extendDraft("I spoke", "I spent"), { kind: "revision" });
});

// Word-level LCS recovery (issue #24): a head revision that CHANGES THE WORD
// COUNT ("gonna" -> "going to" is one word becoming two; number reformatting
// like "5." -> "5.0,") shifts every following word, so the positional
// single-word recovery reads them all as revised and the revision is stable
// across decodes - the draft froze for the rest of the session (retest 4:
// "text just stopped appearing ... everything after out just didnt show").
// The LCS alignment still holds the rendered words in order (significant
// characters, case-folded) above a coverage threshold; the suffix is the
// fresh decode's raw tail after the last matched rendered word. Rendered
// words are still never rewritten: a mid-head revision's extra words wait
// for the final pass, and a word near the seam may duplicate (the #22 caveat).

test("extendDraft appends the tail past a segmentation revision that changes the word count (#24)", () => {
  // "gonna" -> "going to": one rendered word becomes two in the decode. The
  // positional recovery declines (every later word shifts), the LCS coverage
  // (10/11 = 91%) clears the threshold, and the genuinely new tail appends.
  assert.deepEqual(
    extendDraft(
      "I want to say that I'm gonna edit out this sentence",
      "I want to say that I'm going to edit out this sentence later",
    ),
    { kind: "extend", suffix: " later" },
  );
  // A number reformat next to a head revision ("5." -> "5.0,"): two
  // positional revisions decline the #18 recovery; the rendered head ends
  // mid-number, so the #18 boundary rule applies at the LCS seam - the
  // rendered keeps its own period, one space separates the new words.
  assert.deepEqual(
    extendDraft("Okay I reviewed the number 5.", "okay I review the number 5.0, which"),
    { kind: "extend", suffix: " 0, which" },
  );
});

test("extendDraft continues a mid-word partial at the LCS boundary without duplication (#24)", () => {
  // The rendered head ends mid-word ("th") and the fresh decode says
  // "the cat": the suffix CONTINUES the word ("e cat"), never duplicates it
  // ("th the cat"). The continuation is self-validating - a strict prefix
  // extension is a completion, not a rephrase - so it is accepted even
  // below the coverage threshold (6/9 = 67% here); rejecting would freeze
  // the draft over a partial word.
  assert.deepEqual(
    extendDraft(
      "I reviewed the pool request and went out th",
      "I review the pull request and went out the cat",
    ),
    { kind: "extend", suffix: "e cat" },
  );
});

test("extendDraft recovers two or more revisions above the coverage threshold (#24)", () => {
  // Two revised words (reviewed->review, the->a) defeat the positional
  // recovery; the LCS coverage (9/11 = 82%) clears the threshold and the
  // genuinely new tail appends.
  assert.deepEqual(
    extendDraft(
      "Okay this is the live dictation test I reviewed the plan",
      "Okay this is the live dictation test I review a plan today",
    ),
    { kind: "extend", suffix: " today" },
  );
});

test("extendDraft rejects true rephrases below the coverage threshold (#24)", () => {
  // Two positional revisions decline the #18 recovery, but the LCS coverage
  // (2/9 = 22%) is far below the threshold: a true rephrase stays a
  // revision - the final pass repairs it.
  assert.deepEqual(
    extendDraft(
      "the quick brown fox jumps over the lazy dog",
      "the slow red cat sleeps under the tired pup",
    ),
    { kind: "revision" },
  );
});

test("extendDraft keeps the sig norms unchanged on the LCS path (#24)", () => {
  // The LCS alignment matches on significant characters, case-folded: case
  // and punctuation differences in the head never block or corrupt the
  // append (the #18 norms hold on the new path).
  assert.deepEqual(
    extendDraft(
      "Okay I reviewed the big plans yesterday morning after lunch",
      "okay I review the big plans this morning after lunch and more",
    ),
    { kind: "extend", suffix: " and more" },
  );
});

// The per-tick composer write decision (issue #17, reshaped for issue #20):
// the growth decision is pure - "append" carries the growth suffix to insert
// at the host's cursor, "none" skips the tick (a revision or an empty
// suffix). The keep-filling decision moved to the glue: the tick reads the
// composer text and decides via textObservation (a click does not change
// text, so a divergence means the user typed/deleted - keep filling at their
// cursor, issue #25).
test("planDraftWrite appends the growth suffix", () => {
  // Pure growth: only the new suffix renders.
  assert.deepEqual(planDraftWrite("hello", "hello world"), { kind: "append", suffix: " world" });
  // First write: nothing rendered yet, the whole decode is the suffix.
  assert.deepEqual(planDraftWrite("", "hello"), { kind: "append", suffix: "hello" });
});

test("planDraftWrite skips on a revision or an empty suffix", () => {
  // The decode revised earlier words: skip, the final pass repairs.
  assert.deepEqual(planDraftWrite("hello world", "hello there"), { kind: "none" });
  // The decode added nothing new (empty suffix): skip, no write.
  assert.deepEqual(planDraftWrite("hello", "hello"), { kind: "none" });
});

test("planDraftWrite appends through the #18 growth paths", () => {
  // Punctuation retro-fit in the head with a new tail: append the tail.
  assert.deepEqual(planDraftWrite("hello world", "hello, world and more"), {
    kind: "append",
    suffix: " and more",
  });
  // Single-word revision recovery: append the decoded words beyond rendered.
  assert.deepEqual(planDraftWrite("I spoke", "I spent about an hour"), {
    kind: "append",
    suffix: " about an hour",
  });
});

// The final-pass merge (#16 residual): the engine's context-dependent floor
// drops marginal trailing words during the final decode, so a word the live
// draft captured can vanish when setText replaces the draft with the final.
// The merge rescues the dropped tail while keeping the final's corrections.
test("mergeWithDraft rescues trailing words the final decode dropped", () => {
  // The final lost the last word: append it from the draft.
  assert.equal(
    mergeWithDraft("I want to go to the store", "I want to go to the"),
    "I want to go to the store",
  );
  // Multiple dropped words: the whole tail is appended.
  assert.equal(mergeWithDraft("call me back tonight", "call me"), "call me back tonight");
  // The final keeps its punctuation; the tail appends after it.
  assert.equal(mergeWithDraft("hello world", "hello,"), "hello, world");
});

test("mergeWithDraft leaves the final untouched when it is not shorter", () => {
  // Equal content: no merge.
  assert.equal(mergeWithDraft("hello world", "hello world"), "hello world");
  // The final has more words (the draft was truncated): the final wins.
  assert.equal(mergeWithDraft("hello", "hello world"), "hello world");
  // The final reworded (not a prefix): the final wins, no merge.
  assert.equal(mergeWithDraft("I want to go", "I am going"), "I am going");
});

test("mergeWithDraft handles empty inputs", () => {
  // Empty draft: the final stands.
  assert.equal(mergeWithDraft("", "hello"), "hello");
  // Empty final with a draft: the draft stands (nothing was decoded).
  assert.equal(mergeWithDraft("hello", ""), "hello");
  // Both empty: empty.
  assert.equal(mergeWithDraft("", ""), "");
});

// The post-insert accounting (issue #20): composer.insert() is a pure splice
// at the host's cursor (it never deletes), so the text before and after the
// write decide what happened - a clean landing at the end (the session stays
// linear), a clean landing elsewhere (the cursor redirect: the feature), or a
// race (the user acted mid-write; the length did not grow by exactly the
// suffix -> stop writing, and the raced write is not recorded).
test("insertOutcome accounts for where the suffix landed", () => {
  // Landed at the end: the text grew by exactly the suffix at the end.
  assert.deepEqual(insertOutcome("base hello", "base hello world", " world"), { kind: "linear" });
  // The first placement at the end of an empty composer.
  assert.deepEqual(insertOutcome("", "hello", "hello"), { kind: "linear" });
  // Mid-word continuation at the end: same accounting, still linear.
  assert.deepEqual(insertOutcome("the c", "the cat sat", "at sat"), { kind: "linear" });
  // Redirected mid-text: a clean splice, but NOT at the end - the user's
  // cursor placed it there (issue #20), not a race.
  assert.deepEqual(insertOutcome("alpha beta gamma", "alpha beta new words gamma", "new words "), {
    kind: "spatial",
  });
  // Raced: the user typed a char between the tick's read and the insert -
  // the length grew by the suffix plus one.
  assert.deepEqual(insertOutcome("base", "baseXhello", "hello"), { kind: "race" });
  // Raced: a concurrent delete shrank the text below the accounting.
  assert.deepEqual(insertOutcome("base hello", "ase hello", "hello"), { kind: "race" });
});

// The tick's composer-text check (issue #25): keep filling at the user's cursor
// after an edit, but stop writing when the user clears the box. The empty check
// runs before the keep-filling path, so an empty composer never receives inserts.
test("textObservation stops writing when the user clears a box that had words", () => {
  // Words were rendered and the box is now empty: deliberate silence.
  assert.deepEqual(textObservation("hello world", "base hello world", ""), { kind: "stop-empty" });
  // Whitespace-only counts as empty.
  assert.deepEqual(textObservation("hello world", "base hello world", "   \n "), {
    kind: "stop-empty",
  });
});

test("textObservation does not stop an empty box that never rendered words", () => {
  // Nothing rendered yet: an empty box is just the starting point, not a clear
  // (the empty-baseline first-tick case). lastText === current, so unchanged.
  assert.deepEqual(textObservation("", "", ""), { kind: "unchanged" });
  // A non-empty baseline with nothing rendered and an empty box: a divergence
  // (the user cleared the baseline), but NOT a stop-empty - no words were placed.
  assert.deepEqual(textObservation("", "base", ""), { kind: "edited" });
});

test("textObservation keeps filling when the user edits (types or deletes)", () => {
  // The user typed at the end: the text diverged from lastText.
  assert.deepEqual(textObservation("hello", "base hello", "base hello and more"), {
    kind: "edited",
  });
  // The user deleted mid-text: also a divergence, still keep filling.
  assert.deepEqual(textObservation("hello world", "base hello world", "base helloworld"), {
    kind: "edited",
  });
});

test("textObservation is unchanged when the text did not move", () => {
  // No edit: the composer still holds what the last tick observed.
  assert.deepEqual(textObservation("hello world", "base hello world", "base hello world"), {
    kind: "unchanged",
  });
  // A click does not change text: also unchanged (it redirects inserts, #20).
});

// Issue #19 (F1): dictation may start inside the host's draft-load window -
// text() is "" until the stored draft hydrates and no API reveals a pending
// load - so the baseline captured at start was "" and the draft then
// arrives LATE. lateDraftArrival recognizes it: an untouched session plus
// appeared text can only BE the stored draft; the glue adopts it as
// baseline + lastText (the tick AND delivery both check - the load may
// settle at either point).
test("lateDraftArrival adopts a stored draft that arrives after the baseline was captured", () => {
  // The load window at start: baseline "" (text() empty then), nothing
  // rendered, no text observed - and the stored draft has now appeared.
  assert.equal(lateDraftArrival(false, "", "", "", "my unsent prompt"), true);
  // Still empty: nothing arrived yet. A quick stop before the load settles
  // is the S2 timeline - the delivery rule handles it, adoption cannot.
  assert.equal(lateDraftArrival(false, "", "", "", ""), false);
});

test("lateDraftArrival declines once the session is no longer untouched", () => {
  // The user edited: the appearing text is THEIRS, not a late draft -
  // adoption must not launder the edit flag.
  assert.equal(lateDraftArrival(true, "", "", "", "my unsent prompt"), false);
  // Words rendered: the text mixes draft and dictation, not a pure arrival.
  assert.equal(lateDraftArrival(false, "hello", "", "", "my unsent prompt"), false);
  // text() was NOT empty at start (a non-empty baseline): no load-window
  // artifact at all.
  assert.equal(lateDraftArrival(false, "", "base", "", "my unsent prompt"), false);
  // Text was already observed at a tick (lastText non-empty): the arrival
  // is not late.
  assert.equal(lateDraftArrival(false, "", "", "base", "my unsent prompt"), false);
});

// Issue #31: the routed-session identity decision for a live recording. The
// composer handle follows the route, so a switch mid-dictation used to leave
// a zombie - mic hot, pill up, delivery blocked, nothing said afterwards
// landing anywhere. User decision (2026-12-11): a switch ENDS THE WHOLE
// recording session. sessionSwitchOutcome is the pure decision both
// detectors call (the meter - primary, ~100 ms - and the decode tick -
// backstop), and it carries the guard's exact old semantics: SessionRef.key
// at dictation start against the currently routed session.
test("sessionSwitchOutcome keeps the session while the routed key is unchanged", () => {
  // Still routed to the session dictation started with: recording continues.
  assert.deepEqual(sessionSwitchOutcome("session-a", "session-a"), { kind: "same" });
  // No routed session at start and none now: not a switch (the old !==
  // comparison treated undefined === undefined as the same).
  assert.deepEqual(sessionSwitchOutcome(undefined, undefined), { kind: "same" });
});

test("sessionSwitchOutcome ends the session once the routed key diverges", () => {
  // Switched to a different session: the old guard's mismatch case, now
  // ending the whole recording instead of only stopping the writes.
  assert.deepEqual(sessionSwitchOutcome("session-a", "session-b"), { kind: "ended" });
  // The session closed under the recording.
  assert.deepEqual(sessionSwitchOutcome("session-a", undefined), { kind: "ended" });
  // A session appeared after a start without one.
  assert.deepEqual(sessionSwitchOutcome(undefined, "session-a"), { kind: "ended" });
});

test("placeCorrection splices the final transcript over a uniquely located placed block (#23)", () => {
  // Between-sessions gap fill: the session's words sit as ONE contiguous
  // block mid-text and occur exactly once - the corrected final replaces the
  // block in place, the user's layout is preserved.
  assert.equal(
    placeCorrection("alpha the quick bown fox beta", "the quick bown fox", "the quick brown fox"),
    "alpha the quick brown fox beta",
  );

  // Block at the very start (no prefix to keep).
  assert.equal(placeCorrection("hello world end", "hello world", "hello wörld"), "hello wörld end");

  // The whole text is the block (empty baseline).
  assert.equal(placeCorrection("bown fox", "bown fox", "brown fox"), "brown fox");

  // Ambiguous: the block string also occurs in the baseline - the caller
  // cannot know which occurrence is the placed block -> no correction.
  assert.equal(placeCorrection("the cat the cat", "the cat", "a dog"), undefined);

  // A substring collision counts as ambiguity too ("cat" inside "catalog").
  assert.equal(placeCorrection("catalog the cat", "cat", "dog"), undefined);

  // Scattered placement (mid-session clicks): the record's concatenation
  // does not occur contiguously -> no correction.
  assert.equal(
    placeCorrection("alpha fox beta quick", "the quick fox", "the quick fox"),
    undefined,
  );

  // Nothing rendered: nothing to correct.
  assert.equal(placeCorrection("abc", "", "def"), undefined);
});

test("toUtteranceBytes exposes the samples as f32 little-endian bytes", () => {
  // The window never sees the websocket protocol: it hands the main half the
  // raw f32 LE samples plus the rate, and the main half encodes the frame.
  const bytes = toUtteranceBytes(Float32Array.from([1, -0.5, 0.25]));
  assert.equal(bytes.length, 12); // 3 samples * 4 bytes
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getFloat32(0, true), 1);
  assert.equal(view.getFloat32(4, true), -0.5);
  assert.equal(view.getFloat32(8, true), 0.25);
});

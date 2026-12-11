import assert from "node:assert/strict";
import test from "node:test";

import {
  AT_BOTTOM_EPSILON_PX,
  FOLLOW_PADDING_PX,
  bottomRevealDelta,
  caretRevealDelta,
  followReveal,
  isAtBottom,
  pinAfterScrollEvent,
  type FollowPin,
  type RevealAnchor,
} from "../src/composer-follow.ts";

// Unit tests for the composer follow-scroll's PURE decisions (issue #29).
// Seam gap: the DOM glue - element resolution, listeners, the
// ResizeObserver trigger, the self-scroll window, the rAF coalescing -
// has no seam in node (no DOM in node --test), so it is NOT covered here
// and NOT covered by any probe: the Desktop hand-check is its verification
// (phase-5 style finding, same as the recorder's topology tests). What IS
// covered here is every number and every transition the glue delegates:
// the paste-pattern reveal math, the at-bottom epsilon, the pin state
// machine (including the self-scroll exclusion) and the reveal decision.

// A 180px viewport (the host's max-height cap in normal mode) sitting at
// y=100..280 in the window - the real numbers from the issue.
const VIEW = {
  scrollTop: 0,
  scrollHeight: 500,
  clientHeight: 180,
  viewportTop: 100,
  viewportBottom: 280,
};

test("caret 12px past the bottom edge reveals with the 16px padding: delta 28", () => {
  // The paste pattern verbatim: caret.bottom - bounds.bottom + 16.
  // 12px of overflow + 16px of scroll-padding clearance.
  const caretBottom = VIEW.viewportBottom + 12;
  assert.equal(
    caretRevealDelta(caretBottom - 20, caretBottom, VIEW.viewportTop, VIEW.viewportBottom),
    28,
  );
});

test("caret inside the padded viewport reveals nothing", () => {
  // Padding-inclusive: the caret is 1px INSIDE the bottom padding line
  // (viewportBottom - 16) - the host's check is strict (>).
  const atPaddingLine = VIEW.viewportBottom - FOLLOW_PADDING_PX;
  assert.equal(
    caretRevealDelta(atPaddingLine - 20, atPaddingLine, VIEW.viewportTop, VIEW.viewportBottom),
    0,
  );
  // Comfortably inside: no edge triggers.
  assert.equal(caretRevealDelta(150, 200, VIEW.viewportTop, VIEW.viewportBottom), 0);
});

test("one px past the padding line reveals exactly one px", () => {
  const delta = caretRevealDelta(
    200,
    VIEW.viewportBottom - FOLLOW_PADDING_PX + 1,
    VIEW.viewportTop,
    VIEW.viewportBottom,
  );
  assert.equal(delta, 1);
});

test("the top edge mirrors: a caret above the top padding scrolls up", () => {
  // caret.top - bounds.top - 16, negative (scroll up), per the host's
  // second check in the paste handler.
  const caretTop = VIEW.viewportTop + FOLLOW_PADDING_PX - 5;
  const delta = caretRevealDelta(caretTop, caretTop + 20, VIEW.viewportTop, VIEW.viewportBottom);
  assert.equal(delta, -5);
});

test("both edges sum: the host runs both checks against the same rects", () => {
  // A caret spanning past BOTH padding lines (pathological - taller than
  // the padded viewport): the bottom check adds a positive delta, the top
  // check adds a negative one, and the host's two += operations sum.
  // (30 + 16) + (-10 - 16) = 46 - 26 = 20.
  const delta = caretRevealDelta(
    VIEW.viewportTop - 10,
    VIEW.viewportBottom + 30,
    VIEW.viewportTop,
    VIEW.viewportBottom,
  );
  assert.equal(delta, 20);
});

test("bottom-stick delta is the distance to the bottom of the content", () => {
  // 500 - 180 - 0 = 320px of content below the viewport.
  assert.equal(bottomRevealDelta(0, 500, 180), 320);
  // Already at the bottom: nothing to do.
  assert.equal(bottomRevealDelta(320, 500, 180), 0);
  // Past the bottom (clamped in the browser, clamped here too).
  assert.equal(bottomRevealDelta(400, 500, 180), 0);
  // Short content that does not overflow: never scrolls.
  assert.equal(bottomRevealDelta(0, 100, 180), 0);
});

test("at-bottom: within the epsilon re-pins, beyond it does not", () => {
  // Max scroll = 500 - 180 = 320.
  assert.equal(isAtBottom(320, 500, 180), true);
  // 1px short: inside the 2px epsilon - still "at the bottom".
  assert.equal(isAtBottom(319, 500, 180), true);
  // 3px short: beyond the epsilon - user intent away.
  assert.equal(isAtBottom(317, 500, 180), false);
  // Short content: nowhere else to be - always at the bottom.
  assert.equal(isAtBottom(0, 100, 180), true);
  // The epsilon is the documented 2px.
  assert.equal(AT_BOTTOM_EPSILON_PX, 2);
});

test("pin machine: a user scroll away from the bottom unpins", () => {
  // The acceptance case: the user scrolls to read elsewhere mid-dictation.
  assert.equal(pinAfterScrollEvent("pinned", "user", false), "unpinned");
  // Already unpinned and still away: stays unpinned.
  assert.equal(pinAfterScrollEvent("unpinned", "user", false), "unpinned");
});

test("pin machine: a user scroll back to the bottom re-pins", () => {
  assert.equal(pinAfterScrollEvent("unpinned", "user", true), "pinned");
  // Pinned and at the bottom: stays pinned.
  assert.equal(pinAfterScrollEvent("pinned", "user", true), "pinned");
});

test("pin machine: self-scroll events never change the pin", () => {
  // The plugin's own writes are excluded (the async scroll event cannot
  // be told apart by element alone - the time window does it). From
  // either state, a self signal is a no-op on the pin.
  assert.equal(pinAfterScrollEvent("pinned", "self", false), "pinned");
  assert.equal(pinAfterScrollEvent("unpinned", "self", true), "unpinned");
});

test("reveal: unpinned never reveals, whatever the anchor", () => {
  // Fighting the user's scroll would be worse than the static view.
  const caret: RevealAnchor = { kind: "caret", top: 400, bottom: 420, height: 20 };
  assert.equal(followReveal("unpinned", caret, VIEW), 0);
  assert.equal(followReveal("unpinned", { kind: "bottom" }, VIEW), 0);
  assert.equal(followReveal("unpinned", { kind: "none" }, VIEW), 0);
});

test("reveal: pinned + caret anchor uses the paste math", () => {
  // The caret 12px past the bottom edge, focused editor.
  const caret: RevealAnchor = { kind: "caret", top: 272, bottom: 292, height: 20 };
  assert.equal(followReveal("pinned", caret, VIEW), 28);
  // Zero-height caret (the paste handler's guard): nothing to reveal.
  assert.equal(
    followReveal("pinned", { kind: "caret", top: 272, bottom: 292, height: 0 }, VIEW),
    0,
  );
});

test("reveal: pinned + bottom anchor sticks to the content bottom", () => {
  // Unfocused editor (the common live-dictation case): bottom-stick.
  assert.equal(followReveal("pinned", { kind: "bottom" }, VIEW), 320);
  // Already at the bottom: no write.
  assert.equal(followReveal("pinned", { kind: "bottom" }, { ...VIEW, scrollTop: 320 }), 0);
});

test("reveal: pinned + none anchor (focused, caret unusable) bottom-sticks", () => {
  // Issue #29 hand-check evidence: during programmatic dictation writes
  // the host forces the caret to the end of the content
  // (renderComposerEditor) and the caret rect at that boundary is
  // unusable, so every reveal resolved none while the text overflowed.
  // None falls back to bottom-stick - dictation words land at the end
  // anyway. (The paste handler's give-up shape is right for a paste,
  // wrong for dictation-follow - see the case comment in followReveal.)
  assert.equal(followReveal("pinned", { kind: "none" }, VIEW), 320);
  // Already at the bottom: no write.
  assert.equal(followReveal("pinned", { kind: "none" }, { ...VIEW, scrollTop: 320 }), 0);
  // The pin still gates everything: unpinned + none never scrolls.
  assert.equal(followReveal("unpinned", { kind: "none" }, VIEW), 0);
});

test("the session lifecycle: pinned start, user-away unpin, bottom re-pin", () => {
  // The full contract as a sequence through the pure seam. The glue
  // creates one instance per session (gui.tsx start()) and the pin
  // starts true there - the user is watching words land.
  let pin: FollowPin = "pinned";
  // Words land: pinned bottom-stick reveals them.
  assert.equal(followReveal(pin, { kind: "bottom" }, VIEW), 320);
  // The user scrolls up to read elsewhere: unpin.
  pin = pinAfterScrollEvent(pin, "user", false);
  assert.equal(pin, "unpinned");
  // Words keep landing: the plugin does not fight the scroll.
  assert.equal(followReveal(pin, { kind: "bottom" }, VIEW), 0);
  // The user scrolls back to the bottom: re-pin.
  pin = pinAfterScrollEvent(pin, "user", true);
  assert.equal(pin, "pinned");
  // Words land again: revealed.
  assert.equal(followReveal(pin, { kind: "bottom" }, VIEW), 320);
});

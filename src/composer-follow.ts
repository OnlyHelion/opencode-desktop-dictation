// Composer follow-scroll for the live draft (issue #29).
//
// The symptom: during a longer dictation the live draft grows past the
// visible composer area and the view does not follow the words - the text
// is correct, the viewport just stays put. Host fact (Desktop 2.4.5, read
// from the unminified app.asar source): the host NEVER scrolls on
// programmatic writes - renderComposerEditor moves the caret to the end
// with no scroll call anywhere in the store->render path, and the
// Selection API does not scroll a container in Chromium. The host's own
// paste handler carries the sanctioned fix shape: requestAnimationFrame ->
// caret rect via the selection -> scrollTop += overflow against the
// viewport rect, with a 16px margin matching the scroller's
// scroll-padding-block. This module copies that pattern plugin-side.
//
// Isolation promise: this is a stopgap. The clean-route request is filed
// upstream (anomalyco/opencode#70233); if the host ever ships a follow/
// scroll API, deleting this file plus its glue hooks in gui.tsx retires
// the stopgap wholesale.
//
// Seam gap (phase-5 style): the pure decisions below are unit-testable
// (test/composer-follow.test.ts). The DOM glue - element resolution,
// listeners, the ResizeObserver, the self-scroll window - has no seam in
// node (no DOM in node --test), so it is covered by the Desktop
// hand-check. Selector drift must degrade to a SILENT NO-OP everywhere:
// a follow bug must never break dictation.
//
// Host DOM (full tree in %TEMP%\opencode\opencode-dictation-notes\
// issue29-composer-scroll.md, read from the Desktop 2.4.5 source):
//   form[data-component="composer"]
//     > div[data-slot="composer-content"]       (scrolls in history-preview mode)
//       > div[data-component="composer-scroll"] (normal-mode scroller:
//           overflow-y-auto, max-height 180px, scroll-padding-block 16px)
//         > div[data-component="composer-editor"] (contenteditable, role=textbox)
// Multiple composer instances can exist (one per session tab): the
// VISIBLE one (offsetParent !== null) is the target, re-queried at call
// time - the host reroutes sessions and a cached element goes stale.

// The scroller's scroll-padding-block (host CSS): the reveal keeps the
// caret this far clear of the viewport edge (and of the fade masks).
export const FOLLOW_PADDING_PX = 16;

// "At the bottom" tolerance: a scroll that lands within this many px of
// the maximum counts as at-bottom (re-pin); further away is user intent
// away from the bottom.
export const AT_BOTTOM_EPSILON_PX = 2;

// Self-scroll exclusion window: a scroll event landing within this many
// ms of the plugin's OWN scrollTop write is treated as self-inflicted -
// scroll events dispatch asynchronously (before the next paint), so the
// write's own event cannot be identified by element alone. Residual risk
// (documented): a USER scroll inside the window is swallowed, delaying
// the unpin to the next scroll event; a self-write that changes nothing
// (already at the target) fires no event, leaving the window armed for
// the next user scroll - both are bounded and rare (self-writes happen
// at most per tick / per delivery, and the wheel/touchmove intent
// listeners never consult the window). Scrollbar drags fire no wheel
// event but DO fire scroll events - both signals are needed.
export const SELF_SCROLL_WINDOW_MS = 250;

export type FollowPin = "pinned" | "unpinned";

export type ScrollSignal = "self" | "user";

// The reveal anchor: the host's caret when the editor is focused and the
// caret is usable (the paste pattern's anchor), the text bottom when it
// is not (words landing mid-text in a cursor session while unfocused:
// bottom-stick is the accepted default - do not over-engineer), or
// "none" when a focused editor has no usable caret - the
// programmatic-write case (the host forces the caret to the end after
// every store-driven render, and the caret rect there is unusable; see
// the issue #29 field evidence in followReveal). followReveal
// bottom-sticks "none"; the paste handler's give-up shape is right for
// a paste (the user can scroll manually) but wrong for dictation-follow.
export type RevealAnchor =
  | { kind: "caret"; top: number; bottom: number; height: number }
  | { kind: "bottom" }
  | { kind: "none" };

// Pure decision: is the viewport at the bottom of its content? Short
// (non-overflowing) content is always "at the bottom" - there is nowhere
// else to be.
export function isAtBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  epsilon = AT_BOTTOM_EPSILON_PX,
): boolean {
  return scrollTop >= scrollHeight - clientHeight - epsilon;
}

// Pure decision: the pin state machine. The plugin's own scroll writes
// never change the pin (they only happen while pinned, and they land at
// the bottom - ignoring them is always correct). A user signal (a scroll
// event outside the self-scroll window, or a wheel/touchmove intent
// event) re-evaluates the position: at the bottom -> pinned (re-pin),
// away from it -> unpinned. The position alone decides; `current` is
// the identity the caller carries (and what the self case returns).
export function pinAfterScrollEvent(
  current: FollowPin,
  signal: ScrollSignal,
  atBottom: boolean,
): FollowPin {
  if (signal === "self") return current;
  return atBottom ? "pinned" : "unpinned";
}

// Pure decision: the paste handler's reveal math, verbatim. The host runs
//   if (caret.bottom > bounds.bottom - 16) scrollTop += caret.bottom - bounds.bottom + 16
//   if (caret.top < bounds.top + 16) scrollTop += caret.top - bounds.top - 16
// Both checks against the SAME rects (no re-measure between the two +=
// operations), so the deltas sum. Returns the delta to add to scrollTop
// (negative scrolls up - the top-edge mirror).
export function caretRevealDelta(
  caretTop: number,
  caretBottom: number,
  viewportTop: number,
  viewportBottom: number,
  padding = FOLLOW_PADDING_PX,
): number {
  let delta = 0;
  if (caretBottom > viewportBottom - padding) delta += caretBottom - viewportBottom + padding;
  if (caretTop < viewportTop + padding) delta += caretTop - viewportTop - padding;
  return delta;
}

// Pure decision: the unfocused-mode anchor - the distance to the bottom
// of the scrollable content. The glue adds it to scrollTop (the browser
// clamps); 0 when already at (or past) the bottom, or when the content
// does not overflow.
export function bottomRevealDelta(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  return Math.max(0, scrollHeight - clientHeight - scrollTop);
}

// Pure decision: the whole reveal. Unpinned -> no-op (the user is
// reading elsewhere; fighting them would be worse than the static view).
// Pinned -> the anchor's delta: caret math while the editor is focused
// with a usable caret, bottom-stick otherwise. "none" (focused but no
// usable caret) falls back to bottom-stick - see the case comment for
// the issue #29 field evidence.
export function followReveal(
  pin: FollowPin,
  anchor: RevealAnchor,
  view: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    viewportTop: number;
    viewportBottom: number;
  },
): number {
  if (pin === "unpinned") return 0;
  switch (anchor.kind) {
    case "none":
      // Focused but no usable caret = the programmatic-write case. Issue
      // #29 field evidence (renderer.log run 20261211T220110, two failed
      // hand-checks): after EVERY store-driven render the host forces the
      // caret to the end of the content (renderComposerEditor does
      // range.selectNodeContents(editor) + collapse(false) + addRange),
      // and at that end boundary the caret rect is systematically
      // unusable - every reveal of the session logged anchor=none delta=0
      // while the text overflowed the 180px cap. Bottom-stick instead:
      // (a) a working caret at the forced end would point at the end
      // anyway = bottom-stick; (b) user typing does NOT trigger a host
      // render, so the caret there is valid and measured - the caret
      // case keeps the paste math (and the browser's native caret
      // reveal already scrolls for typing); (c) dictation words land at
      // the end, so bottom-stick is where they surface. The paste
      // handler's give-up shape is right for a paste (the user can
      // scroll manually) but wrong for dictation-follow - it IS the bug.
      return bottomRevealDelta(view.scrollTop, view.scrollHeight, view.clientHeight);
    case "bottom":
      return bottomRevealDelta(view.scrollTop, view.scrollHeight, view.clientHeight);
    case "caret":
      // The paste handler's zero-height guard: nothing to reveal.
      if (anchor.height <= 0) return 0;
      return caretRevealDelta(anchor.top, anchor.bottom, view.viewportTop, view.viewportBottom);
  }
}

// The glue handle gui.tsx drives: attach once per dictation session
// (startComposerFollow), poke reveal() after landed writes, stop() at
// every teardown path. stop() is idempotent and per-instance.
export interface ComposerFollow {
  // Schedule the reveal decision for the current viewport. Coalesced
  // into one requestAnimationFrame; measures at frame time (the host's
  // paste pattern), re-resolving the elements then (the host reroutes
  // sessions - cached elements go stale).
  reveal(): void;
  // Remove every listener and observer this instance installed.
  stop(): void;
}

// Resolve the scrolling viewport AT CALL TIME: the visible composer
// scroller. Multiple composer instances can exist (one per session tab) -
// the visible one (offsetParent !== null) wins. Mirrors the host's own
// updateScroll choice: in history-preview mode the content div scrolls,
// not the max-height-capped composer-scroll. Null on selector drift or
// while no composer is visible - every caller treats null as no-op.
function findViewport(): HTMLElement | null {
  // Array.from: the tsconfig's lib has no DOM.Iterable, so the NodeList
  // is not for..of-able as typed.
  const scrollers = Array.from(
    document.querySelectorAll<HTMLElement>('div[data-component="composer-scroll"]'),
  );
  let visible: HTMLElement | null = null;
  for (const el of scrollers) {
    if (el.offsetParent !== null) {
      visible = el;
      break;
    }
  }
  if (visible === null) return null;
  const content = visible.closest('[data-slot="composer-content"]');
  if (content !== null && content.hasAttribute("data-history-preview")) {
    return content as HTMLElement;
  }
  return visible;
}

// Resolve the editor AT CALL TIME, same visibility rule.
function findEditor(): HTMLElement | null {
  const editors = Array.from(
    document.querySelectorAll<HTMLElement>('div[data-component="composer-editor"]'),
  );
  for (const el of editors) {
    if (el.offsetParent !== null) return el;
  }
  return null;
}

// Identity string for the attach diagnostic: the element's
// data-component attribute, falling back to data-slot (the
// history-preview container is a composer-content). "NULL" when the
// element could not be resolved at attach time.
function describeElement(el: HTMLElement | null): string {
  if (el === null) return "NULL";
  return el.getAttribute("data-component") ?? el.getAttribute("data-slot") ?? "?";
}

// The reveal anchor for the current editor state: focused -> the host's
// caret (paste-pattern guards verbatim); unfocused -> bottom-stick;
// focused but no usable caret -> none (the programmatic-write case -
// followReveal bottom-sticks it; see the case comment there).
function resolveAnchor(editor: HTMLElement): RevealAnchor {
  if (document.activeElement === editor) {
    const selection = window.getSelection();
    if (
      selection !== null &&
      selection.isCollapsed &&
      selection.rangeCount > 0 &&
      selection.anchorNode !== null &&
      editor.contains(selection.anchorNode)
    ) {
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      if (rect.height > 0) {
        return { kind: "caret", top: rect.top, bottom: rect.bottom, height: rect.height };
      }
    }
    return { kind: "none" };
  }
  return { kind: "bottom" };
}

// Attach the follow to the composer DOM. Call ONCE per dictation session
// (gui.tsx start()); the pin starts true - the user is watching words
// land. Returns the handle gui.tsx drives; every path degrades to a
// silent no-op when the host DOM cannot be resolved.
export function startComposerFollow(): ComposerFollow {
  let pin: FollowPin = "pinned";
  let selfScrollUntil = 0;
  let stopped = false;
  let frame = 0;
  // Diagnostics: once-per-instance flags for the drift-skip lines (see
  // the family comment at the attach log below).
  let driftLoggedReveal = false;
  let driftLoggedIntent = false;

  // The element the listeners and the observer bind to at attach time.
  // Within a session it is stable (the host rewrites the editor's
  // children, not the element); a replaced element silently disables
  // this instance - the next session re-attaches, and gui.tsx's
  // post-insert poke covers the gap (see runUtterance).
  const viewport = findViewport();
  const editor = findEditor();

  // The reveal: measure at frame time (paste pattern), decide via the
  // pure seam, write scrollTop under the self-scroll window.
  const applyReveal = () => {
    if (stopped) return;
    try {
      const currentViewport = findViewport();
      const currentEditor = findEditor();
      if (currentViewport === null || currentEditor === null) {
        // drift: no-op, logged once per instance (see the family comment
        // at the attach log).
        if (!driftLoggedReveal) {
          driftLoggedReveal = true;
          console.log("[dictation] follow reveal skipped: no viewport/editor");
        }
        return;
      }
      const bounds = currentViewport.getBoundingClientRect();
      const anchor = resolveAnchor(currentEditor);
      const delta = followReveal(pin, anchor, {
        scrollTop: currentViewport.scrollTop,
        scrollHeight: currentViewport.scrollHeight,
        clientHeight: currentViewport.clientHeight,
        viewportTop: bounds.top,
        viewportBottom: bounds.bottom,
      });
      // Every resolved reveal, decision inputs (pre-write): one compact
      // line per application - the accepted per-tick/per-render cadence
      // while dictating, same family as gui.tsx's tick-reject lines.
      console.log(
        `[dictation] follow reveal: pin=${pin} anchor=${anchor.kind} delta=${delta} top=${currentViewport.scrollTop} scrollHeight=${currentViewport.scrollHeight} clientHeight=${currentViewport.clientHeight}`,
      );
      if (delta === 0) return;
      selfScrollUntil = performance.now() + SELF_SCROLL_WINDOW_MS;
      currentViewport.scrollTop += delta;
    } catch {
      // A follow bug must never break dictation: selector drift,
      // detached elements, hostile DOM - degrade to a silent no-op.
    }
  };

  const scheduleReveal = () => {
    if (stopped || frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      applyReveal();
    });
  };

  // User-intent evaluation shared by the scroll listener (outside the
  // self-scroll window) and the wheel/touchmove listeners (never
  // self-inflicted, but evaluated against the position at event time: a
  // wheel at the bottom - already scrolled to the end - must NOT unpin).
  const evaluateUserIntent = () => {
    if (stopped) return;
    try {
      const currentViewport = findViewport();
      if (currentViewport === null) {
        // Same drift story as applyReveal, separate code path: one line
        // per instance (see the family comment at the attach log).
        if (!driftLoggedIntent) {
          driftLoggedIntent = true;
          console.log("[dictation] follow intent skipped: no viewport");
        }
        return;
      }
      const nextPin = pinAfterScrollEvent(
        pin,
        "user",
        isAtBottom(
          currentViewport.scrollTop,
          currentViewport.scrollHeight,
          currentViewport.clientHeight,
        ),
      );
      // Pin transitions are the accidental-unpin diagnostic: log before
      // assigning, so a view that stops following names the event that
      // unpinned it. The assignment stays unconditional (identical value
      // when the pin did not change - no behavior change).
      if (nextPin !== pin) {
        console.log(
          `[dictation] follow pin: ${pin} -> ${nextPin} (top=${currentViewport.scrollTop} max=${currentViewport.scrollHeight - currentViewport.clientHeight})`,
        );
      }
      pin = nextPin;
    } catch {
      // Silent no-op promise.
    }
  };

  const onScroll = () => {
    if (stopped) return;
    // Self-scroll exclusion: the event may be the plugin's own write
    // landing (scroll events dispatch asynchronously).
    if (performance.now() < selfScrollUntil) return;
    evaluateUserIntent();
  };

  const onIntent = () => evaluateUserIntent();

  if (viewport !== null) {
    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("wheel", onIntent, { passive: true });
    viewport.addEventListener("touchmove", onIntent, { passive: true });
  }

  // The host's own "editor grew" signal (ResizeObserver on the editor:
  // "Typing and width changes both resize the editor"). Covers every
  // write including the async store->render path, without knowing every
  // write site. The FIRST notification is the observe-time one (current
  // size, not a change): skipping it keeps a dictation started on an
  // already-overflowing composer from yanking the view before any word
  // lands; the next real resize - or gui.tsx's post-insert poke - covers
  // a missed frame.
  let observer: ResizeObserver | undefined;
  if (editor !== null) {
    let firstNotification = true;
    observer = new ResizeObserver(() => {
      if (firstNotification) {
        firstNotification = false;
        return;
      }
      scheduleReveal();
    });
    observer.observe(editor);
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    // Lifecycle line: fires per instance at every teardown - delivery
    // settle-detach, discard, early exits (see the family comment below).
    console.log("[dictation] follow stopped");
    if (frame !== 0) cancelAnimationFrame(frame);
    observer?.disconnect();
    viewport?.removeEventListener("scroll", onScroll);
    viewport?.removeEventListener("wheel", onIntent);
    viewport?.removeEventListener("touchmove", onIntent);
  };

  // Diagnostics family (issue #29 field failure): the follow-scroll
  // shipped and failed the Desktop hand-check - during a 2-3 minute
  // dictation the composer text outgrew the visible area and the view
  // never scrolled - yet renderer.log showed ZERO output from this
  // module, because it logs nothing by design. That is the #28
  // blind-spot pattern repeating: a silent DOM failure that cannot be
  // attributed from the log. Lesson applied: silent DOM code must be
  // attributable from renderer.log, so every decision point in this
  // instance logs a `[dictation] follow` line - attach identity +
  // scroller multiplicity (wrong-instance detection), reveal decision
  // inputs, pin transitions (accidental unpin), stopped (lifecycle).
  // Logging never changes behavior (same deltas, same pin logic, same
  // writes), and anything that could throw (the extra DOM query below)
  // is guarded: the silent-no-op promise holds.
  try {
    // Scroller multiplicity: how many composer-scroll divs exist in the
    // document and how many are visible - multiple session tabs can have
    // composers, so this is the wrong-instance diagnostic.
    let scrollers = 0;
    let visibleScrollers = 0;
    for (const el of Array.from(
      document.querySelectorAll<HTMLElement>('div[data-component="composer-scroll"]'),
    )) {
      scrollers += 1;
      if (el.offsetParent !== null) visibleScrollers += 1;
    }
    console.log(
      `[dictation] follow attached: viewport=${describeElement(viewport)} editor=${describeElement(editor)} scrollers=${scrollers} visible=${visibleScrollers}`,
    );
  } catch {
    // Diagnostics must never throw.
  }

  return { reveal: scheduleReveal, stop };
}

// The pure key predicates behind the capture-phase keydown handler in
// gui.tsx. The handler is window glue (node --test cannot dispatch DOM
// events to it); these decisions are its testable core - which keys it
// claims, before the recording/busy state check. Same repo precedent as
// live-session.ts's pure exports.

// The structural subset of KeyboardEvent the predicates read: a plain event
// object satisfies it, so the tests need no DOM.
export interface KeyLike {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly isComposing: boolean;
}

// The bare Enter key: no modifier, not during an IME composition. While a
// dictation session runs (or its final pass does), the handler blocks it -
// sending then would ship the composer before the transcript lands. Shift+
// Enter stays a newline, and a composing Enter commits the composition.
export function plainEnter(event: KeyLike): boolean {
  return (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.isComposing
  );
}

// The bare Escape key: no modifier, not during an IME composition. While a
// recording runs, the handler claims it as cancel (discard: the composer
// returns to the baseline exactly, nothing is sent, no toast). Any other
// time Escape belongs to the host - dialogs, the palette and panels close
// on it - and a composing Escape belongs to the IME (preedit cancel).
export function plainEscape(event: KeyLike): boolean {
  return (
    event.key === "Escape" &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.isComposing
  );
}

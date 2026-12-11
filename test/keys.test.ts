import assert from "node:assert/strict";
import test from "node:test";

import { plainEnter, plainEscape } from "../src/keys.ts";
import type { KeyLike } from "../src/keys.ts";

// Unit tests for the pure key predicates behind gui.tsx's capture-phase
// keydown handler. The handler itself is window glue (node --test cannot
// dispatch DOM events to it; repo precedent: live-session.ts pure exports,
// test/live-session.test.ts). These tests drive the decision core only:
// which keys the handler claims, leaving the recording/busy state checks to
// the glue.

// A plain key event: no modifiers, not composing.
const key = (over: Partial<KeyLike> = {}): KeyLike => ({
  key: "",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  ...over,
});

test("plainEnter claims the bare Enter key", () => {
  assert.equal(plainEnter(key({ key: "Enter" })), true);
});

test("plainEnter yields every modified Enter to its normal meaning", () => {
  // Shift+Enter is a newline; the others belong to the host or the OS.
  assert.equal(plainEnter(key({ key: "Enter", shiftKey: true })), false);
  assert.equal(plainEnter(key({ key: "Enter", ctrlKey: true })), false);
  assert.equal(plainEnter(key({ key: "Enter", metaKey: true })), false);
  assert.equal(plainEnter(key({ key: "Enter", altKey: true })), false);
});

test("plainEnter yields during an IME composition", () => {
  // A composing Enter commits the composition; it is not a send/stop.
  assert.equal(plainEnter(key({ key: "Enter", isComposing: true })), false);
});

test("plainEnter claims no other key", () => {
  assert.equal(plainEnter(key({ key: "Escape" })), false);
  assert.equal(plainEnter(key({ key: "a" })), false);
  assert.equal(plainEnter(key()), false);
});

test("plainEscape claims the bare Escape key while recording", () => {
  assert.equal(plainEscape(key({ key: "Escape" })), true);
});

test("plainEscape yields every modified Escape to the host", () => {
  // Escape is the host's universal dismiss key (dialogs, palette, panels);
  // only the bare key is the cancel gesture.
  assert.equal(plainEscape(key({ key: "Escape", shiftKey: true })), false);
  assert.equal(plainEscape(key({ key: "Escape", ctrlKey: true })), false);
  assert.equal(plainEscape(key({ key: "Escape", metaKey: true })), false);
  assert.equal(plainEscape(key({ key: "Escape", altKey: true })), false);
});

test("plainEscape yields during an IME composition", () => {
  // A composing Escape belongs to the IME (it cancels the preedit).
  assert.equal(plainEscape(key({ key: "Escape", isComposing: true })), false);
});

test("plainEscape claims no other key", () => {
  assert.equal(plainEscape(key({ key: "Enter" })), false);
  assert.equal(plainEscape(key({ key: "a" })), false);
  assert.equal(plainEscape(key()), false);
});

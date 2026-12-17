// Seam 1: the pill-state mapping - what the status pill shows per phase, from
// the elapsed time and the capture handle's level signal. The expected
// strings port the old plugin's pill (Listening m:ss, the heard/click hints,
// Transcribing…); the meter is the new host's level meter: the pill has no
// progress node, so the live level rides the label as block characters.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface Pill {
  HEARD_MS: number;
  formatElapsed(ms: number): string;
  meterText(levels: number[]): string;
  statusView(
    phase: "recording" | "transcribing" | undefined,
    elapsedMs: number,
    levels: number[],
    heard: boolean,
  ): { label: string; tone?: string; title?: string } | null;
}

const pill = loadGuiModule<Pill>("pill.js");

test("formatElapsed is m:ss with zero-padded seconds (the old format)", () => {
  assert.equal(pill.formatElapsed(0), "0:00");
  assert.equal(pill.formatElapsed(999), "0:00");
  assert.equal(pill.formatElapsed(1000), "0:01");
  assert.equal(pill.formatElapsed(59_999), "0:59");
  assert.equal(pill.formatElapsed(60_000), "1:00");
  assert.equal(pill.formatElapsed(65_000), "1:05");
  assert.equal(pill.formatElapsed(305_000), "5:05");
});

test("the heard window is one second (the old HEARD_MS)", () => {
  assert.equal(pill.HEARD_MS, 1000);
});

test("meterText maps each level to one block character", () => {
  assert.equal(pill.meterText([]), "");
  assert.equal(pill.meterText([0]), "▁");
  assert.equal(pill.meterText([1]), "█");
  assert.equal(pill.meterText([0.5]), "▅"); // floor(0.5 * 8) = 4
  assert.equal(pill.meterText([0.124, 0.125]), "▁▂"); // the bucket edge
  assert.equal(pill.meterText([0.999]), "█");
});

test("meterText clamps levels outside [0, 1]", () => {
  // The Level signal is documented as [0, 1]; a stray value must not throw.
  assert.equal(pill.meterText([1.5]), "█");
  assert.equal(pill.meterText([-0.2]), "▁");
});

test("the recording pill shows Listening with elapsed time and the meter", () => {
  const view = pill.statusView("recording", 5_000, [0.4, 0.1], true);
  assert.ok(view);
  assert.ok(view.label.startsWith("Listening 0:05"), view.label);
  assert.ok(view.label.includes(pill.meterText([0.4, 0.1])), "the live meter rides the label");
  assert.equal(view.tone, "success");
  assert.equal(view.title, "The mic hears you. Click to stop, Esc to cancel");
});

test("a silent mic flips the tone and the hint, never hides the pill", () => {
  const view = pill.statusView("recording", 0, [], false);
  assert.ok(view);
  assert.equal(view.label, "Listening 0:00");
  assert.equal(view.tone, "warning");
  assert.equal(view.title, "No sound from the mic. Click to stop, Esc to cancel");
});

test("the transcribing pill is Transcribing", () => {
  const view = pill.statusView("transcribing", 0, [], false);
  assert.ok(view);
  assert.equal(view.label, "Transcribing…");
});

test("no session means no pill", () => {
  assert.equal(pill.statusView(undefined, 0, [], false), null);
});

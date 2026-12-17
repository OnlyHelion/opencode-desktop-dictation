// The status pill's state mapping: what the pill above the composer shows per
// session phase, from the elapsed time and the capture handle's level signal.
//
// The expected strings port the old plugin's pill (old gui.tsx's status pill:
// "Listening m:ss", the heard/click hints, "Transcribing…", idle = hidden).
// Two adaptations for the new host:
//
// - The old pill carried the heard state as an icon (waveform/dash) from the
//   host's icon catalog, which contract 1.21 does not enumerate for plugins
//   (IconName is a bare string; unknown names are a guess). The state rides
//   the tone and the accessible title instead - both documented fields.
// - The live level meter has no dedicated pill node either, so the recent
//   Level samples ride the label as block characters (a VU strip).
//
// Pure module, seam-1 tested in test/gui-pill.test.ts.

// How long the pill keeps showing sound after the last sound (the old
// HEARD_MS): the heard state is a window, not an instant.
const HEARD_MS = 1000;

// The VU strip: one block character per recent level sample.
const BLOCKS = "▁▂▃▄▅▆▇█";

/**
 * Elapsed recording time as m:ss with zero-padded seconds (the old format).
 * @param {number} ms
 * @returns {string}
 */
function formatElapsed(ms) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * The live level meter: one block character per level sample (normalized RMS
 * in [0, 1], bucketed into the eight blocks; values outside the range clamp -
 * the signal is documented as [0, 1], and a stray must not throw).
 * @param {number[]} levels
 * @returns {string}
 */
function meterText(levels) {
  let out = "";
  for (const level of levels) {
    const bucket = Math.max(0, Math.min(BLOCKS.length - 1, Math.floor(level * BLOCKS.length)));
    out += BLOCKS[bucket];
  }
  return out;
}

/**
 * The pill view for one phase. null hides the pill (no session): the old pill
 * showed nothing while idle, and the host draws nothing for null.
 * @param {"recording" | "transcribing" | undefined} phase
 * @param {number} elapsedMs
 * @param {number[]} levels recent level samples, oldest first
 * @param {boolean} heard whether the mic heard sound in the last HEARD_MS
 * @returns {{ label: string, tone?: string, title?: string } | null}
 */
function statusView(phase, elapsedMs, levels, heard) {
  if (phase === "transcribing") return { label: "Transcribing…" };
  if (phase !== "recording") return null;
  const meter = meterText(levels);
  return {
    label: `Listening ${formatElapsed(elapsedMs)}${meter ? ` ${meter}` : ""}`,
    tone: heard ? "success" : "warning",
    title: heard
      ? "The mic hears you. Click to stop, Esc to cancel"
      : "No sound from the mic. Click to stop, Esc to cancel",
  };
}

module.exports = { HEARD_MS, formatElapsed, meterText, statusView };

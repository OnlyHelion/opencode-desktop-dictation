// The window half: the record command and the status pill above the composer.
//
// Skeleton (ticket #46): the whole load path is visible - Desktop loads the
// manifest, runs this half once per window, and the contributions register.
// The recording session, level meter, Enter/Escape handling and delivery land
// on top of it in ticket #48; settings and the intro pill in #51.
const plugin = require("@opencode/plugin");

/**
 * @param {WindowContext} ctx
 */
function setup(ctx) {
  ctx.AddCommand({
    id: "record",
    title: "Dictation: Start or stop recording",
    description: "Records from the microphone; press again to stop and transcribe.",
    // The primary accelerator + D. A ctrl-modified chord fires even while the
    // composer has focus, so the shortcut needs no `editable` for that case.
    bind: "mod+d",
    run: () => {
      // TODO(#48): toggle the dictation session. The log line is the
      // skeleton's proof that the bind fires while the session is unwired.
      console.log("dictation: record pressed (skeleton - session lands in #48)");
    },
  });

  ctx.AddComposerPill({
    id: "status",
    // Placeholder: the real pill shows Listening m:ss with the level meter
    // while recording, and Transcribing while decoding (#48).
    show: () => ({ label: "Dictation" }),
  });
}

module.exports = plugin.defineWindow(setup);

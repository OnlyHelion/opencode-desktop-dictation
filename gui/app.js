// The app half: once per process, before any window half.
//
// Skeleton (ticket #46): defined and loaded, nothing yet - its job is to
// prove the app-half load path end to end. The sherpa-onnx engine lifecycle
// (downloads, the warm websocket server, the one-shot CLI fallback, idle
// release, cleanup) ports here in tickets #48-#49 and exposes transcription
// through the Contracts service, so the transport survives window close and
// hot reload. The host kills spawned processes and closes connections
// automatically when this half goes away.
const plugin = require("@opencode/plugin");

/**
 * @param {AppContext} ctx
 */
function setup(ctx) {
  // The engine lifecycle lands here (#48-#49). The skeleton half is a no-op.
  void ctx;
}

module.exports = plugin.defineApp(setup);

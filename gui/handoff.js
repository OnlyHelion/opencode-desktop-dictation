// The handoff's wire contract (round 5): the two shared Store Memory names
// the halves exchange requests and answers on, and the request/answer
// shapes. One module owns the names so the halves cannot drift - a drifted
// name would leave the window waiting on a store the app never watches (the
// seam-2 test drives both halves against one fake store keyed by these
// names). Pure glue constants: no host service, no I/O.
//
// Why Store at all (api.md, the sanctioned cross-half pattern): "Both halves
// and every window share one copy. Every value is in memory before the
// plugin's setup runs, so a read never waits and has the saved value. A Set
// changes the value at once" and StoreValue.Changed "fires with the new
// value, also when another window sets it". Memory (not Value): the request
// carries megabytes of base64 that must never touch SQLite; Memory is
// ephemeral and survives plugin hot reloads.
//
// The shapes are plain data end to end (api.md: Set "must be plain data"):
//   request:  { id: string, kind: "transcribe" | "alive", wavB64?: string }
//   answer:   { id: string, result?: { ok, text } | { ok, message }, alive?: true }
// The id correlates: a window ignores answers whose id is not its own (two
// windows can dictate at once; each Set/Changed pair is filtered per window).

function reqName(pluginId) {
  return `${pluginId}.handoff.req`;
}

function resName(pluginId) {
  return `${pluginId}.handoff.res`;
}

module.exports = { reqName, resName };

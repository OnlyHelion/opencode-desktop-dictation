// The plugin halves' load path: each gui/*.js half is CommonJS the host
// evaluates with an injected require, and exports the PluginHalf the define
// call returns. These are the skeleton ticket's structural pins; the halves'
// BEHAVIOR (commands, pills, the dictation session, the engine path) is
// driven against fake hosts in test/plugin-session.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { loadHalf } from "../testutil/load-half.ts";

// The host library the halves require: defineWindow/defineApp capture their
// setup functions instead of running them. PluginHalf is an opaque brand;
// the shape only matters to the host.
function fakePluginLibrary() {
  const captured: { window?: (ctx: unknown) => void; app?: (ctx: unknown) => void } = {};
  return {
    captured,
    library: {
      contract: "1.21",
      defineWindow: (setup: (ctx: unknown) => void) => {
        captured.window = setup;
        return { __opencodeBrand: "PluginHalf" };
      },
      defineApp: (setup: (ctx: unknown) => void) => {
        captured.app = setup;
        return { __opencodeBrand: "PluginHalf" };
      },
    },
  };
}

test("the window half exports a defined plugin half", () => {
  const { captured, library } = fakePluginLibrary();
  const half = loadHalf("init.js", { "@opencode/plugin": library });
  assert.ok(half !== undefined && half !== null, "init.js must export module.exports");
  assert.equal(typeof captured.window, "function");
});

test("the app half exports a defined plugin half", () => {
  const { captured, library } = fakePluginLibrary();
  const half = loadHalf("app.js", { "@opencode/plugin": library });
  assert.ok(half !== undefined && half !== null, "app.js must export module.exports");
  assert.equal(typeof captured.app, "function");
});

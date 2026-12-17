// The plugin halves driven against fake hosts (spec #45, seam 2): the window
// half's registrations are observed through the contributions they make, the
// app half's load path through its setup running. The host evaluates each
// half as CommonJS with an injected require, so the test does the same in a
// vm sandbox - nothing else the halves require may leak in silently.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const guiDir = new URL("../gui/", import.meta.url);

// Evaluates one gui/*.js half the way the host does: CommonJS source, a
// require that only answers the host modules the test stubs, and the
// module's export read back afterwards.
function loadHalf(
  file: string,
  hostModules: Record<string, unknown>,
  sandboxConsole: Console = console,
): unknown {
  const source = fs.readFileSync(new URL(file, guiDir), "utf8");
  const module = { exports: {} as unknown };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (id: string) => {
      if (id in hostModules) return hostModules[id];
      throw new Error(`${file}: unexpected require("${id}")`);
    },
    console: sandboxConsole,
  });
  vm.runInNewContext(source, context, { filename: file });
  return module.exports;
}

// The host library the halves require: defineWindow/defineApp capture their
// setup functions instead of running them, so the test drives them with fake
// contexts. PluginHalf is an opaque brand; the shape only matters to the host.
function fakePluginLibrary() {
  const captured: { window?: (ctx: unknown) => void; app?: (ctx: unknown) => void } = {};
  const library = {
    contract: "1.21",
    defineWindow: (setup: (ctx: unknown) => void) => {
      captured.window = setup;
      return { __opencodeBrand: "PluginHalf" };
    },
    defineApp: (setup: (ctx: unknown) => void) => {
      captured.app = setup;
      return { __opencodeBrand: "PluginHalf" };
    },
  };
  return { captured, library };
}

// A window context that records contributions. Any service the skeleton
// half reaches for fails loudly: the skeleton must not need one.
function fakeWindowContext() {
  const commands: Record<string, unknown>[] = [];
  const pills: Record<string, unknown>[] = [];
  const ctx = {
    id: "opencode-desktop-dictation",
    half: "window",
    contract: "1.21",
    options: {},
    AddCommand: (spec: Record<string, unknown>) => {
      commands.push(spec);
      return {};
    },
    AddComposerPill: (spec: Record<string, unknown>) => {
      pills.push(spec);
      return {};
    },
    GetService: (name: string) => {
      throw new Error(`the skeleton half should not need a service (asked for ${name})`);
    },
  };
  return { ctx, commands, pills };
}

test("the window half exports a defined plugin half", () => {
  const { captured, library } = fakePluginLibrary();
  const half = loadHalf("init.js", { "@opencode/plugin": library });
  assert.ok(half !== undefined && half !== null, "init.js must export module.exports");
  assert.equal(typeof captured.window, "function");
});

test("the window half registers the record command with the accelerator+D bind", () => {
  const { captured, library } = fakePluginLibrary();
  loadHalf("init.js", { "@opencode/plugin": library });
  const { ctx, commands } = fakeWindowContext();
  captured.window?.(ctx);

  assert.equal(commands.length, 1, "the skeleton registers exactly one command");
  const record = commands[0];
  assert.equal(record.id, "record");
  assert.equal(typeof record.title, "string");
  assert.ok((record.title as string).length > 0);
  // The primary accelerator + D. A ctrl-modified chord fires even while the
  // composer has focus; that is the whole point of the bind.
  assert.equal(record.bind, "mod+d");
  assert.equal(typeof record.run, "function");
});

test("the record command runs without throwing while the session is unwired", () => {
  const { captured, library } = fakePluginLibrary();
  const lines: unknown[][] = [];
  const recordingConsole = {
    log: (...args: unknown[]) => lines.push(args),
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  };
  loadHalf("init.js", { "@opencode/plugin": library }, recordingConsole as unknown as Console);
  const { ctx, commands } = fakeWindowContext();
  captured.window?.(ctx);
  // The skeleton's run is a placeholder: pressing the shortcut must not crash
  // the half until ticket #48 wires the session, and the log line is the
  // skeleton's proof that the bind fires.
  assert.doesNotThrow(() => (commands[0].run as () => void)());
  assert.ok(
    lines.some((args) => args.some((arg) => typeof arg === "string" && arg.includes("dictation"))),
    "the placeholder run logs through the host console",
  );
});

test("the window half registers the placeholder pill above the composer", () => {
  const { captured, library } = fakePluginLibrary();
  loadHalf("init.js", { "@opencode/plugin": library });
  const { ctx, pills } = fakeWindowContext();
  captured.window?.(ctx);

  assert.equal(pills.length, 1, "the skeleton registers exactly one composer pill");
  const status = pills[0];
  assert.equal(status.id, "status");
  assert.equal(typeof status.show, "function");
  // show is synchronous and returns a view with a label: the placeholder the
  // hand-check looks for above the composer.
  const view = (status.show as (props: unknown) => unknown)({
    sessionId: "s1",
    directory: "K:/wt",
  });
  assert.ok(view !== null && view !== undefined, "the placeholder pill shows");
  assert.equal(typeof (view as { label: string }).label, "string");
  assert.ok(((view as { label: string }).label as string).length > 0);
});

test("the app half exports a defined plugin half whose setup runs", () => {
  const { captured, library } = fakePluginLibrary();
  const half = loadHalf("app.js", { "@opencode/plugin": library });
  assert.ok(half !== undefined && half !== null, "app.js must export module.exports");
  assert.equal(typeof captured.app, "function");

  // The skeleton app half is a no-op: the engine lifecycle ports here in
  // #48-#49. Its context is bare - any contribution call would throw.
  const ctx = {
    id: "opencode-desktop-dictation",
    half: "app",
    contract: "1.21",
    options: {},
    GetService: (name: string) => {
      throw new Error(`the skeleton half should not need a service (asked for ${name})`);
    },
  };
  assert.doesNotThrow(() => captured.app?.(ctx));
});

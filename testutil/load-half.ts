// Evaluates one gui/*.js half the way the host does: CommonJS source in a
// vm context, a require that answers the host modules the caller stubs and
// resolves local modules inside gui/, plus whatever sandbox globals the
// caller supplies (timers, console).
//
// The root package is type:module, so Node cannot import gui/*.js directly
// (it would read them as ESM), and the host never gives the halves Node's
// module system - the vm is the faithful stand-in for the host's evaluation.
// Local modules load through loadGuiModule's resolver, cached per call, so
// each loadHalf gets a fresh module graph.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadGuiModule } from "./load-gui.ts";

const guiDir = fileURLToPath(new URL("../gui/", import.meta.url));

export function loadHalf(
  file: string,
  hostModules: Record<string, unknown>,
  globals: Record<string, unknown> = {},
): unknown {
  const source = fs.readFileSync(path.join(guiDir, file), "utf8");
  const module = { exports: {} as Record<string, unknown> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (id: string) => {
      if (id in hostModules) return hostModules[id];
      if (id.startsWith(".")) {
        // Local modules share the half's sandbox globals (the host evaluates
        // a half and everything it requires in one context), so the timer
        // globals the caller injects reach gui/chunked.js's hostYield too.
        return loadGuiModule<Record<string, unknown>>(path.posix.join(file, "..", id), globals);
      }
      throw new Error(`${file}: unexpected require("${id}")`);
    },
    console,
    ...globals,
  });
  vm.runInNewContext(source, context, { filename: file });
  return module.exports;
}

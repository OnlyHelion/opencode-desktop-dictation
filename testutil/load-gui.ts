// Loads a gui/*.js local module the way the host evaluates it: CommonJS
// source in a fresh VM context with an injected require. Pure gui modules
// require only each other, so the loader resolves relative ids inside gui/
// and evaluates them the same way, cached per call.
//
// The root package is type:module, so Node cannot import gui/*.js directly
// (it would read them as ESM), and the host never gives the halves Node's
// module system - the vm is the faithful stand-in for the host's evaluation
// (the same pattern test/plugin-halves.test.ts uses for the halves).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const guiDir = fileURLToPath(new URL("../gui/", import.meta.url));

// `entry` is a gui/-relative path ("base64.js" or "./base64.js"); `globals`
// adds sandbox globals the module reads (pure modules need none).
export function loadGuiModule<T = Record<string, unknown>>(
  entry: string,
  globals?: Record<string, unknown>,
): T {
  const cache = new Map<string, unknown>();

  function load(file: string): unknown {
    const key = path.normalize(file);
    if (cache.has(key)) return cache.get(key);
    const source = fs.readFileSync(key, "utf8");
    const module = { exports: {} as Record<string, unknown> };
    const context = vm.createContext({
      module,
      exports: module.exports,
      require: (id: string) => {
        if (!id.startsWith(".")) {
          throw new Error(`gui module require("${id}") is not a local module`);
        }
        return load(path.resolve(path.dirname(key), id));
      },
      ...(globals ?? {}),
    });
    vm.runInNewContext(source, context, { filename: key });
    cache.set(key, module.exports);
    return module.exports;
  }

  return load(path.resolve(guiDir, entry)) as T;
}

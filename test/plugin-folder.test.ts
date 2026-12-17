// The plugin folder's shape: the manifest the host reads and the package
// export that resolves to it. These pins are the skeleton ticket's
// acceptance criteria, minus the Desktop load itself (hand-check).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const repoRoot = new URL("..", import.meta.url);
const guiDir = new URL("gui/", repoRoot);

const packageJson: {
  exports?: Record<string, string>;
  files?: string[];
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
} = JSON.parse(fs.readFileSync(new URL("package.json", repoRoot), "utf8"));

// Parses the subset of TOML the manifest uses: comment lines, quoted-string
// assignments, single-line string arrays and [[stores]] table arrays. The
// manifest is fully under this repo's control; anything the parser cannot
// read is a loud failure rather than a silent pass.
function parseManifest(source: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line === "[[stores]]") {
      const stores = (root.stores ??= []);
      assert.ok(Array.isArray(stores), "stores must be a table array");
      const store: Record<string, unknown> = {};
      stores.push(store);
      current = store;
      continue;
    }
    const match = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    assert.ok(match, `unparseable manifest line: ${rawLine}`);
    current[match[1]] = parseValue(match[2]);
  }
  return root;
}

function parseValue(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    assert.ok(trimmed.endsWith("]"), `unparseable array: ${text}`);
    const inner = trimmed.slice(1, -1).trim();
    return inner === "" ? [] : inner.split(",").map((item) => parseString(item.trim()));
  }
  return parseString(trimmed);
}

function parseString(text: string): string {
  const match = /^"((?:[^"\\]|\\.)*)"$/.exec(text);
  assert.ok(match, `expected a quoted string: ${text}`);
  return match[1];
}

const manifest = parseManifest(fs.readFileSync(new URL("plugin.toml", guiDir), "utf8"));

// The keys the contract 1.21 manifest schema accepts (plugin.schema.json,
// @opencode/plugin 2.6.x). The schema is additionalProperties: false, so an
// unknown key is a manifest the host rejects.
const SCHEMA_KEYS = new Set([
  "id",
  "name",
  "version",
  "contract",
  "description",
  "entry",
  "app",
  "os",
  "channels",
  "capabilities",
  "authors",
  "homepage",
  "license",
  "stores",
  "settings_search",
]);

test("the manifest declares the plugin's identity and the 1.21 contract", () => {
  assert.equal(manifest.id, "opencode-desktop-dictation");
  assert.match(manifest.id as string, /^[a-z][a-z0-9-]{0,63}$/);
  assert.equal(typeof manifest.name, "string");
  assert.ok((manifest.name as string).length > 0);
  assert.match(manifest.version as string, /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/);
  assert.equal(manifest.contract, "1.21");
});

test("the manifest gates the plugin to Windows and macOS", () => {
  assert.deepEqual(manifest.os, ["windows", "macos"]);
});

test("the manifest declares exactly the four capabilities the rewrite needs", () => {
  // Default-deny host: every privileged call must be declared, and an
  // undeclared one fails. More than these four widens the enable dialog for
  // nothing; fewer breaks a later ticket.
  assert.deepEqual([...(manifest.capabilities as string[])].sort(), [
    "microphone",
    "network",
    "process",
    "server-write",
  ]);
});

test("the manifest declares the stores the later tickets bind", () => {
  const stores = manifest.stores as { name: string; scope?: string }[];
  const names = stores.map((store) => store.name);
  // settings: the user settings (#51). intro: the one-time settings-pill flag
  // (#51). notice: the one-time 0.9.0 "temporarily lost" notice (#50, #51).
  for (const name of ["settings", "intro", "notice"]) {
    assert.ok(names.includes(name), `missing declared store: ${name}`);
  }
  for (const store of stores) {
    assert.ok(
      store.scope === undefined || store.scope === "global",
      `unexpected store scope: ${store.scope}`,
    );
  }
});

test("the manifest points at both halves, and both files exist", () => {
  // The entry defaults to init.js; declaring it is optional but must agree.
  assert.ok(manifest.entry === undefined || manifest.entry === "init.js");
  assert.equal(manifest.app, "app.js");
  assert.ok(
    fs.existsSync(
      new URL(manifest.entry === undefined ? "init.js" : (manifest.entry as string), guiDir),
    ),
  );
  assert.ok(fs.existsSync(new URL(manifest.app as string, guiDir)));
});

test("the manifest uses only keys the 1.21 schema accepts", () => {
  for (const key of Object.keys(manifest)) {
    assert.ok(SCHEMA_KEYS.has(key), `unknown manifest key: ${key}`);
  }
  for (const store of manifest.stores as Record<string, unknown>[]) {
    for (const key of Object.keys(store)) {
      assert.ok(key === "name" || key === "scope", `unknown store key: ${key}`);
    }
  }
});

test("the package's gui-experimental export resolves to the manifest", () => {
  const target = packageJson.exports?.["./gui-experimental"];
  assert.ok(typeof target === "string", "the gui-experimental export must exist");
  // The host only honors an export that resolves to a file NAMED plugin.toml;
  // any other target is ignored (the legacy-bundle warning's root cause).
  assert.ok(target.endsWith("plugin.toml"), `export must target plugin.toml: ${target}`);
  assert.ok(fs.existsSync(new URL(target, repoRoot)), `export target missing: ${target}`);
  // Publishing carries the folder through `files`.
  assert.ok(packageJson.files?.includes("gui"), "files must publish the gui folder");
});

test("the package carries no legacy bundle toolchain", () => {
  // The source loads directly; there is nothing to build, so the build
  // script and its dependencies stay retired.
  assert.ok(packageJson.scripts?.bundle === undefined, "the bundle script is retired");
  const devDeps = packageJson.devDependencies ?? {};
  for (const dep of ["vite", "vite-plugin-solid", "solid-js"]) {
    assert.ok(devDeps[dep] === undefined, `${dep} is retired`);
  }
  assert.ok(!packageJson.files?.includes("dist"), "dist is not published");
});

test("the repo carries no committed bundle", () => {
  assert.ok(!fs.existsSync(new URL("dist/", repoRoot)), "dist/ is retired");
});

test("the pre-commit hook and CI no longer build or check the bundle", () => {
  // Exact strings of the retired steps (no shell/YAML parsing needed): the
  // hook must not run the bundle at all, and CI must keep neither the bundle
  // step nor the dist-staleness diff. ("model bundle" comments in CI refer to
  // the sherpa model files, so CI is checked for the npm script, not the word.)
  const hook = fs.readFileSync(new URL(".githooks/pre-commit", repoRoot), "utf8");
  assert.ok(
    !hook.includes("bundle") && !hook.includes("dist"),
    "the hook drops bundle + dist steps",
  );
  const ci = fs.readFileSync(new URL(".github/workflows/ci.yml", repoRoot), "utf8");
  assert.ok(!ci.includes("npm run bundle"), "CI drops the bundle step");
  assert.ok(!ci.includes("dist/"), "CI drops the dist-staleness check");
});

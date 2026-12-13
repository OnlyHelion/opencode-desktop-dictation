// CI provisioning smoke probe (ticket #38): proves the macOS provisioning
// pipeline on the runner itself, on every push and PR. Everything goes
// through the plugin's own code: downloadRuntime() (src/parakeet.ts) does
// the release lookup, the size+sha256 verification and the system-tar
// extraction, and hostProfile resolves platform and arch automatically -
// on the macOS runner that selects the osx-arm64 runtime asset with no
// configuration here. The assertions are the ticket's layout contract:
//   - both runtime binaries exist with exec bits (no .exe on macOS),
//   - lib/ sits as a sibling of bin/ and the engine binary is the one
//     inside bin/ - its @loader_path/../lib rpath then resolves to lib/,
//   - the engine binary spawns and answers (--help).
// Run: node scripts/ci-smoke-probe.ts - node strips the types natively;
// nothing outside node: builtins and src/*.ts is imported (no gui.tsx,
// no npm packages), so the probe works straight after checkout.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { downloadRuntime, findRuntimeBinary, hostProfile } from "../src/parakeet.ts";

// The usage banner needs no model and no mic: locally it answers instantly.
// The bound only catches a binary that cannot even load its dylibs.
const HELP_TIMEOUT_MS = 60_000;

function fail(message: string): never {
  throw new Error(message);
}

function assertExecutable(file: string, what: string): void {
  if (!fs.existsSync(file)) fail(`${what} not found after extraction: ${file}`);
  if (!fs.statSync(file).isFile()) fail(`${what} is not a regular file: ${file}`);
  try {
    fs.accessSync(file, fs.constants.X_OK);
  } catch {
    fail(`${what} exists but has no exec bit: ${file}`);
  }
  console.log(`ok: ${what} is executable: ${file}`);
}

function assertDirectory(dir: string, what: string): void {
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(dir).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) fail(`${what} not found: ${dir}`);
}

// Spawns the engine with --help and collects BOTH streams: the v2.0.4 usage
// banner lands on stderr, so "answers" means exit 0 plus any output at all.
// The kill path mirrors the production run(): the profile's kill signal.
function spawnHelp(binary: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["--help"], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => {
      child.kill(hostProfile.killSignal);
      reject(new Error("Engine binary did not answer --help in time"));
    }, HELP_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

console.log(
  `runner: platform=${process.platform} arch=${process.arch}, runtime asset ${hostProfile.runtimeAsset}`,
);
console.log(`provisioning into ${hostProfile.runtimeDir} via the plugin's own code path`);

// Download + verify + extract + post-extraction engine check, all in one
// call: a throw here fails the job with the production error message.
const engine = await downloadRuntime();
assertExecutable(engine, `engine binary (${hostProfile.engineBinary})`);

const server = findRuntimeBinary(hostProfile.serverBinary);
if (server === undefined)
  fail(`live-server binary not found after extraction: ${hostProfile.serverBinary}`);
assertExecutable(server, `live-server binary (${hostProfile.serverBinary})`);

// The rpath contract: --strip-components=1 drops the tarball's top-level
// directory, so bin/ and lib/ land as siblings under the runtime dir, and
// the engine binary must be the one inside bin/ (@loader_path is bin/, so
// @loader_path/../lib is the sibling lib/ the dylibs live in).
const binDir = path.join(hostProfile.runtimeDir, "bin");
const libDir = path.join(hostProfile.runtimeDir, "lib");
assertDirectory(binDir, "bin/ (sibling of lib/)");
assertDirectory(libDir, "lib/ (sibling of bin/, the rpath target)");
if (path.dirname(engine) !== binDir)
  fail(`engine binary is not inside bin/ - the rpath layout broke: ${engine}`);
console.log(`ok: bin/ and lib/ are siblings under ${hostProfile.runtimeDir}, engine inside bin/`);

const { code, output } = await spawnHelp(engine);
if (code !== 0) fail(`engine binary exited ${code} on --help: ${output.trim()}`);
if (output.trim().length === 0) fail("engine binary produced no output on --help");
console.log(`ok: engine binary answers --help (exit 0): ${output.trim().split("\n")[0]}`);

console.log("provisioning smoke passed");

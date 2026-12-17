// The platform-profile seam for the gui halves: the single home of every
// value that differs between Windows and macOS on the new host (the AGENTS.md
// invariant, re-homed for the Psychoscript rewrite). Pure - explicit inputs
// only, no ambient reads; the app half passes App.Platform and the cached
// host-facts query in.
//
// What lives here, and why:
//
// - The LEGACY asset dirs (0.8.0's %LOCALAPPDATA%\opencode-desktop-dictation
//   \{sherpa,models} / ~/Library/Application Support/...): the tracer bullet
//   decodes against the assets the maintainer already has; #52 migrates the
//   plugin to its own data dir and moves these pins with it.
// - The runtime tar's layout: the engine binary sits one level down, in
//   bin\ (observed on the maintainer's machine, 2026-12-17; the old
//   findRuntimeBinary searched exactly this depth).
// - The Process-service command shapes. A Psychoscript half has no fs and no
//   process, so every file fact is a spawned program: hostFacts is ONE cached
//   query (asset root + physical + logical cores, one line each); fileReader
//   emits base64 of a file's bytes (ASCII-safe stdout - no console codepage
//   can mangle it); fileWriter decodes base64 stdin into the file and creates
//   its directory. Programs are absolute: Desktop's PATH is minimal.
//
// Pure module, seam-1 tested in test/gui-profile.test.ts. The trace log's
// path and append shape (gui/trace.js's disk breadcrumbs) live here too:
// they are platform facts like every other command shape.

const POWERSHELL_DIR = ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"];

// Join with the profiled separator; every input part must be separator-free
// (the env values the host-facts query returns are). Pure string work - the
// sandbox has no path module.
function makeJoin(separator) {
  return (...parts) =>
    parts.filter((part) => typeof part === "string" && part.length > 0).join(separator);
}

// Windows PowerShell single-quote escape: '' inside a quoted string.
function escapePowerShell(path) {
  return path.replace(/'/g, "''");
}

// POSIX single-quote escape: close the quote, an escaped quote, reopen.
function escapeShell(path) {
  return path.replace(/'/g, "'\\''");
}

/**
 * @param {{ platform: string, localAppData?: string, homeDir?: string, systemRoot?: string }} inputs
 */
function platformProfile(inputs) {
  const isDarwin = inputs.platform === "macos";
  // darwin is the only alternative profile: every other platform keeps the
  // Windows values the plugin ships with (the os gate ships windows+macos).
  if (isDarwin) {
    const join = makeJoin("/");
    const appData = join(
      inputs.homeDir ?? "",
      "Library",
      "Application Support",
      "opencode-desktop-dictation",
    );
    const legacyRoot = appData;
    const runtimeDir = join(legacyRoot, "sherpa");
    const modelsDir = join(legacyRoot, "models");
    const engineBinary = "sherpa-onnx-offline";
    return {
      isDarwin,
      join,
      legacyRoot,
      runtimeDir,
      modelsDir,
      engineBinary,
      enginePath: join(runtimeDir, "bin", engineBinary),
      modelFiles: {
        tokens: join(modelsDir, "tokens.txt"),
        encoder: join(modelsDir, "encoder.int8.onnx"),
        decoder: join(modelsDir, "decoder.int8.onnx"),
        joiner: join(modelsDir, "joiner.int8.onnx"),
      },
      // One cached query: line 1 the home dir (the asset root), lines 2-3 the
      // physical and logical core counts.
      hostFacts: {
        program: "/bin/sh",
        args: ["-c", 'echo "$HOME"; sysctl -n hw.physicalcpu; sysctl -n hw.logicalcpu'],
      },
      // The diagnostic trace log (gui/trace.js): home-relative scratch dir,
      // appended through base64 stdin (the tracer's lines are UTF-8 text).
      tracePath: (assetRoot, fileName) => join(assetRoot, "Library", "Caches", fileName),
      traceWriter: (path) => ({
        program: "/bin/sh",
        args: [
          "-c",
          `umask 077; mkdir -p "$(dirname '${escapeShell(path)}')" && base64 -D >> '${escapeShell(path)}'`,
        ],
      }),
      fileReader: (path) => ({
        program: "/bin/sh",
        args: ["-c", `base64 < '${escapeShell(path)}'`],
      }),
      fileWriter: (path) => ({
        program: "/bin/sh",
        args: [
          "-c",
          `umask 077; mkdir -p "$(dirname '${escapeShell(path)}')" && base64 -D > '${escapeShell(path)}'`,
        ],
      }),
    };
  }
  const join = makeJoin("\\");
  const appData = join(
    inputs.localAppData ?? join(inputs.homeDir ?? "", "AppData", "Local"),
    "opencode-desktop-dictation",
  );
  const powershell = join(inputs.systemRoot ?? "C:\\Windows", ...POWERSHELL_DIR);
  const legacyRoot = appData;
  const runtimeDir = join(legacyRoot, "sherpa");
  const modelsDir = join(legacyRoot, "models");
  const engineBinary = "sherpa-onnx-offline.exe";
  return {
    isDarwin,
    join,
    legacyRoot,
    runtimeDir,
    modelsDir,
    engineBinary,
    enginePath: join(runtimeDir, "bin", engineBinary),
    modelFiles: {
      tokens: join(modelsDir, "tokens.txt"),
      encoder: join(modelsDir, "encoder.int8.onnx"),
      decoder: join(modelsDir, "decoder.int8.onnx"),
      joiner: join(modelsDir, "joiner.int8.onnx"),
    },
    // One cached query: line 1 LOCALAPPDATA (the asset root), lines 2-3 the
    // physical and logical core counts (the old profile's CIM command, both
    // counts in one spawn).
    hostFacts: {
      program: powershell,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Write-Output $env:LOCALAPPDATA; " +
          "Write-Output ((Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum); " +
          "Write-Output ((Get-CimInstance Win32_Processor | Measure-Object NumberOfLogicalProcessors -Sum).Sum)",
      ],
    },
    // The diagnostic trace log (gui/trace.js): <localAppData>\Temp, appended
    // through base64 stdin as UTF-8 text (ASCII-safe across the boundary).
    tracePath: (assetRoot, fileName) => join(assetRoot, "Temp", fileName),
    traceWriter: (path) => ({
      program: powershell,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p='${escapePowerShell(path)}'; ` +
          "[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p)); " +
          "[IO.File]::AppendAllText($p, [Text.Encoding]::UTF8.GetString(" +
          "[Convert]::FromBase64String([Console]::In.ReadToEnd())))",
      ],
    }),
    fileReader: (path) => ({
      program: powershell,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Write-Output ([Convert]::ToBase64String([IO.File]::ReadAllBytes('${escapePowerShell(path)}')))`,
      ],
    }),
    fileWriter: (path) => ({
      program: powershell,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p='${escapePowerShell(path)}'; ` +
          "[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p)); " +
          "[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String([Console]::In.ReadToEnd()))",
      ],
    }),
  };
}

module.exports = { platformProfile };

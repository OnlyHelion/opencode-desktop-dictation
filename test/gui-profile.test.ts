// Seam 1: the platform-profile seam for the gui halves - the single home of
// every value that differs between Windows and macOS on the new host (spec
// #45: "the platform-profile seam stays the single home for per-platform
// facts"). The sandbox has no fs and no process, so the profile also carries
// the Process-service command shapes the halves use: the cached host-facts
// query (asset root + core counts), the base64 file reader and the base64
// stdin file writer. Pins are exact literals - the profile is pure, so the
// expected paths hold wherever the tests run.
import assert from "node:assert/strict";
import test from "node:test";
import { loadGuiModule } from "../testutil/load-gui.ts";

interface Profile {
  isDarwin: boolean;
  legacyRoot: string;
  runtimeDir: string;
  modelsDir: string;
  engineBinary: string;
  enginePath: string;
  modelFiles: { tokens: string; encoder: string; decoder: string; joiner: string };
  hostFacts: { program: string; args: string[] };
  tracePath: (assetRoot: string, fileName: string) => string;
  traceWriter: (path: string) => { program: string; args: string[] };
  fileReader: (path: string) => { program: string; args: string[] };
  fileWriter: (path: string) => { program: string; args: string[] };
}

interface ProfileModule {
  platformProfile(inputs: {
    platform: string;
    localAppData?: string;
    homeDir?: string;
    systemRoot?: string;
  }): Profile;
}

const { platformProfile } = loadGuiModule<ProfileModule>("profile.js");

const WIN = {
  platform: "windows",
  localAppData: "C:\\Users\\t\\AppData\\Local",
  systemRoot: "C:\\Windows",
};
const MAC = { platform: "macos", homeDir: "/Users/t" };

test("the Windows profile pins the legacy asset dirs and the engine path", () => {
  const profile = platformProfile(WIN);
  assert.equal(profile.isDarwin, false);
  assert.equal(profile.legacyRoot, "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation");
  assert.equal(
    profile.runtimeDir,
    "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\sherpa",
  );
  assert.equal(
    profile.modelsDir,
    "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\models",
  );
  assert.equal(profile.engineBinary, "sherpa-onnx-offline.exe");
  // The runtime tar's layout: the binary sits one level down, in bin\.
  assert.equal(
    profile.enginePath,
    "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\sherpa\\bin\\sherpa-onnx-offline.exe",
  );
  assert.deepEqual(
    { ...profile.modelFiles },
    {
      tokens: "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\models\\tokens.txt",
      encoder:
        "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\models\\encoder.int8.onnx",
      decoder:
        "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\models\\decoder.int8.onnx",
      joiner: "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation\\models\\joiner.int8.onnx",
    },
  );
});

test("the Windows profile falls back to the home dir and the default system root", () => {
  const profile = platformProfile({ platform: "windows", homeDir: "C:\\Users\\t" });
  assert.equal(profile.legacyRoot, "C:\\Users\\t\\AppData\\Local\\opencode-desktop-dictation");
  assert.equal(
    profile.hostFacts.program,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
});

test("the Windows host-facts query is one cached PowerShell call", () => {
  const profile = platformProfile(WIN);
  assert.equal(
    profile.hostFacts.program,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  const command = profile.hostFacts.args.join(" ");
  assert.ok(profile.hostFacts.args.includes("-NoProfile"));
  // Line 1: the asset root. Lines 2-3: physical and logical core counts.
  assert.ok(command.includes("$env:LOCALAPPDATA"));
  assert.ok(command.includes("NumberOfCores"));
  assert.ok(command.includes("NumberOfLogicalProcessors"));
});

test("the Windows file reader emits base64 of the file bytes (ASCII-safe stdout)", () => {
  const profile = platformProfile(WIN);
  const reader = profile.fileReader("C:\\models\\tokens.txt");
  assert.equal(reader.program, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  const command = reader.args.join(" ");
  assert.ok(command.includes("ToBase64String"));
  assert.ok(command.includes("ReadAllBytes('C:\\models\\tokens.txt')"));
});

test("the Windows file writer decodes base64 stdin into the file, creating dirs", () => {
  const profile = platformProfile(WIN);
  const writer = profile.fileWriter("C:\\temp\\rec.wav");
  assert.equal(writer.program, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  const command = writer.args.join(" ");
  assert.ok(command.includes("FromBase64String"));
  assert.ok(command.includes("[Console]::In.ReadToEnd()"));
  assert.ok(command.includes("WriteAllBytes"));
  assert.ok(command.includes("CreateDirectory"));
});

test("the Windows trace log lives in Temp and appends via base64 stdin", () => {
  const profile = platformProfile(WIN);
  assert.equal(
    profile.tracePath("C:\\Users\\t\\AppData\\Local", "opencode-dictation-trace.log"),
    "C:\\Users\\t\\AppData\\Local\\Temp\\opencode-dictation-trace.log",
  );
  const log = "C:\\Users\\t\\AppData\\Local\\Temp\\opencode-dictation-trace.log";
  const writer = profile.traceWriter(log);
  assert.equal(writer.program, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  const command = writer.args.join(" ");
  // Append, never truncate: the file spans the process lifetime.
  assert.ok(command.includes("AppendAllText"));
  assert.ok(command.includes("FromBase64String"));
  assert.ok(command.includes("[Console]::In.ReadToEnd()"));
  assert.ok(command.includes("CreateDirectory"));
  assert.ok(command.includes(log));
});

test("the macOS trace log is home-relative Caches and appends with base64 -D", () => {
  const profile = platformProfile(MAC);
  assert.equal(
    profile.tracePath("/Users/t", "opencode-dictation-trace.log"),
    "/Users/t/Library/Caches/opencode-dictation-trace.log",
  );
  const writer = profile.traceWriter("/Users/t/Library/Caches/opencode-dictation-trace.log");
  assert.equal(writer.program, "/bin/sh");
  const command = writer.args.join(" ");
  assert.ok(command.includes("base64 -D"));
  assert.ok(command.includes(">>"));
  assert.ok(command.includes("mkdir -p"));
});

test("the macOS profile mirrors the same shape with POSIX paths", () => {
  const profile = platformProfile(MAC);
  assert.equal(profile.isDarwin, true);
  assert.equal(
    profile.legacyRoot,
    "/Users/t/Library/Application Support/opencode-desktop-dictation",
  );
  assert.equal(
    profile.runtimeDir,
    "/Users/t/Library/Application Support/opencode-desktop-dictation/sherpa",
  );
  assert.equal(profile.engineBinary, "sherpa-onnx-offline");
  assert.equal(
    profile.enginePath,
    "/Users/t/Library/Application Support/opencode-desktop-dictation/sherpa/bin/sherpa-onnx-offline",
  );
  assert.equal(
    profile.modelFiles.tokens,
    "/Users/t/Library/Application Support/opencode-desktop-dictation/models/tokens.txt",
  );
});

test("the macOS commands are /bin/sh and the BSD base64", () => {
  const profile = platformProfile(MAC);
  assert.equal(profile.hostFacts.program, "/bin/sh");
  const facts = profile.hostFacts.args.join(" ");
  assert.ok(facts.includes("$HOME"));
  assert.ok(facts.includes("hw.physicalcpu"));
  assert.ok(facts.includes("hw.logicalcpu"));
  assert.ok(
    profile.fileReader("/x/tokens.txt").args.join(" ").includes("base64 < '/x/tokens.txt'"),
  );
  assert.ok(profile.fileWriter("/x/rec.wav").args.join(" ").includes("base64 -D"));
});

test("paths with quotes are escaped for each platform's shell", () => {
  const win = platformProfile(WIN);
  assert.ok(win.fileReader("C:\\it's\\x.txt").args.join(" ").includes("it''s"));
  const mac = platformProfile(MAC);
  // POSIX single-quote escape: close, escaped quote, reopen.
  assert.ok(mac.fileWriter("/tmp/it's.wav").args.join(" ").includes("it'\\''s"));
});

test("any platform that is not macos keeps the Windows values", () => {
  // The os gate ships windows+macos only; the default is the documented
  // fallback (the same rule the old profile applied).
  const profile = platformProfile({ platform: "linux", homeDir: "/home/t" });
  assert.equal(profile.isDarwin, false);
  assert.equal(profile.engineBinary, "sherpa-onnx-offline.exe");
});

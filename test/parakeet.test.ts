import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { encodeWav, SAMPLE_RATE } from "../src/wav.ts";
import {
  buildEngineArgs,
  clampThreads,
  engineFailureQuote,
  formatSize,
  hasDecodableSamples,
  hasModelFiles,
  modelFilesIn,
  parseSherpaOutput,
  platformProfile,
  stripAnsi,
  transcribe,
  writeVerified,
} from "../src/parakeet.ts";

// Unit tests for the engine module's pure exports. The real-binary behavior
// (transcripts, timing, silence) was verified in the spike and belongs to the
// Desktop hand-check, not to CI: these tests drive the promised external
// behavior only - text out, readable errors out.

test("parses the engine's JSON result line to its text", () => {
  // The exact shape sherpa-onnx-offline v2.0.4 printed for a test clip on
  // 2026-12-11: one JSON object per line; the timestamp/token/log-probability
  // fields are ignored, only "text" becomes the transcript.
  const line =
    '{"lang": "", "lang_probs": [], "emotion": "", "event": "", "text": "Looks to be fine for me.", "timestamps": [0.00, 0.24, 0.48], "durations": [0.24, 0.24, 0.24], "tokens": [" Looks", " to", " be"], "ys_log_probs": [-0.007, -0.001, -0.0004], "words": []}';
  assert.equal(parseSherpaOutput(line), "Looks to be fine for me.");
});

test("digital silence decodes to empty text, a valid result", () => {
  // Verified against the real engine on a silence clip: the same JSON shape
  // with an empty text. The window turns an empty transcript into the
  // "no speech detected" toast; parsing must not treat it as an error.
  const line =
    '{"lang": "", "text": "", "timestamps": [], "durations": [], "tokens": [], "ys_log_probs": [], "words": []}';
  assert.equal(parseSherpaOutput(line), "");
});

test("picks the JSON result out of stray non-JSON stdout lines", () => {
  assert.equal(parseSherpaOutput('log noise\n{"text": "hello"}\n'), "hello");
});

test("trims surrounding whitespace off the transcript", () => {
  assert.equal(parseSherpaOutput('{"text": "  hello  "}'), "hello");
});

test("rejects output with no JSON result line", () => {
  assert.throws(() => parseSherpaOutput("not json at all"), /no JSON result/);
  assert.throws(() => parseSherpaOutput(""), /no JSON result/);
  // A malformed JSON line is noise, not a result: nothing usable is left.
  assert.throws(() => parseSherpaOutput('{"text": '), /no JSON result/);
});

test("rejects a result object without a usable text field", () => {
  assert.throws(() => parseSherpaOutput('{"nope": 1}'), /no text field/);
  assert.throws(() => parseSherpaOutput('{"text": 42}'), /not a string/);
});

test("strips the ANSI colour codes the engine writes around its errors", () => {
  // The exact bytes sherpa-onnx v2.0.4 put on stderr when the frontend conv
  // got an empty input (ticket #5 probe, 2026-12-11): an SGR red prefix and a
  // reset suffix wrapped around the onnxruntime line. A toast quoting this must
  // show readable text, never the control codes.
  const raw =
    "\u001b[1;31m2026-12-11 00:38:00.6010848 [E:onnxruntime:, sequential_executor.cc:671 onnxruntime::ExecuteKernel] " +
    "Non-zero status code returned while running ConvInteger node. Status Message: Invalid input shape: {0,128}\u001b[m";
  assert.equal(
    stripAnsi(raw),
    "2026-12-11 00:38:00.6010848 [E:onnxruntime:, sequential_executor.cc:671 onnxruntime::ExecuteKernel] " +
      "Non-zero status code returned while running ConvInteger node. Status Message: Invalid input shape: {0,128}",
  );
  // Text without escapes passes through untouched.
  assert.equal(stripAnsi("Started"), "Started");
});

test("quotes the meaningful engine failure line, readable", () => {
  // Crash stderr shape from the probe: a huge config dump and progress noise,
  // then the ANSI-red onnxruntime error as the last non-empty line. The quote
  // must skip the noise, strip the codes, and point at the failure.
  const stderr = [
    "OfflineRecognizerConfig(feat_config=FeatureExtractorConfig(...))",
    "Creating recognizer ...",
    "recognizer created in 1.373 s",
    "Started",
    "\u001b[1;31m2026-12-11 00:38:00 [E:onnxruntime:, sequential_executor.cc:671] Invalid input shape: {0,128}\u001b[m",
    "",
  ].join("\n");
  assert.equal(
    engineFailureQuote(stderr, -1073740791),
    "2026-12-11 00:38:00 [E:onnxruntime:, sequential_executor.cc:671] Invalid input shape: {0,128}",
  );
});

test("falls back to the exit code when stderr holds nothing readable", () => {
  assert.equal(engineFailureQuote("", 1), "Engine exited (1)");
  assert.equal(engineFailureQuote("\n\n   \n", 2), "Engine exited (2)");
});

test("builds the verified sherpa-onnx-offline flag set", () => {
  // The exact invocation shape the spike verified against the real engine:
  // --key=value form, the nemo_transducer model type (the generic "transducer"
  // type crashes on this bundle: missing vocab_size metadata), the wav last.
  const args = buildEngineArgs({
    tokens: "C:\\models\\tokens.txt",
    encoder: "C:\\models\\encoder.int8.onnx",
    decoder: "C:\\models\\decoder.int8.onnx",
    joiner: "C:\\models\\joiner.int8.onnx",
    threads: 8,
    wav: "C:\\tmp\\recording.wav",
  });
  assert.deepEqual(args, [
    "--print-args=false",
    "--tokens=C:\\models\\tokens.txt",
    "--encoder=C:\\models\\encoder.int8.onnx",
    "--decoder=C:\\models\\decoder.int8.onnx",
    "--joiner=C:\\models\\joiner.int8.onnx",
    "--model-type=nemo_transducer",
    "--num-threads=8",
    "C:\\tmp\\recording.wav",
  ]);
});

test("modelFilesIn joins the four bundle files under a directory", () => {
  // The four paths travel together as one ModelBundle; the join is pure, so
  // the composition is testable without a model install. The expected paths
  // are built with path.join (the same ambient module the code uses) so the
  // pin holds on every platform CI runs on - Windows literals would only
  // pass on Windows.
  const dir = "models";
  assert.deepEqual(modelFilesIn(dir), {
    tokens: path.join(dir, "tokens.txt"),
    encoder: path.join(dir, "encoder.int8.onnx"),
    decoder: path.join(dir, "decoder.int8.onnx"),
    joiner: path.join(dir, "joiner.int8.onnx"),
  });
});

test("a ModelBundle spreads into the engine args as one", () => {
  // The spread happens in one place (transcribe); this pins the composition:
  // bundle fields + threads + wav produce the verified flag set. Expected
  // paths built with path.join, as above.
  const dir = "models";
  const args = buildEngineArgs({
    ...modelFilesIn(dir),
    threads: 4,
    wav: "recording.wav",
  });
  assert.deepEqual(args, [
    "--print-args=false",
    `--tokens=${path.join(dir, "tokens.txt")}`,
    `--encoder=${path.join(dir, "encoder.int8.onnx")}`,
    `--decoder=${path.join(dir, "decoder.int8.onnx")}`,
    `--joiner=${path.join(dir, "joiner.int8.onnx")}`,
    "--model-type=nemo_transducer",
    "--num-threads=4",
    "recording.wav",
  ]);
});

test("model-bundle discovery needs all four files of the fixed bundle", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-"));
  try {
    assert.equal(hasModelFiles(dir), false); // empty directory
    for (const name of ["tokens.txt", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx"])
      fs.writeFileSync(path.join(dir, name), "x");
    assert.equal(hasModelFiles(dir), true);
    fs.rmSync(path.join(dir, "joiner.int8.onnx"));
    assert.equal(hasModelFiles(dir), false); // one file missing
    assert.equal(hasModelFiles(path.join(dir, "missing")), false); // no such directory
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writes a download only when its size and sha256 match", async () => {
  // Same integrity contract the whisper downloads had: the release API reports
  // size + digest, the download is checked against both before use.
  const data = Buffer.from("runtime bytes");
  const expected = { sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-")),
    "bundle.tar.bz2",
  );

  await writeVerified(Readable.from([data]), file, expected);
  assert.deepEqual(fs.readFileSync(file), data);

  const tampered = Buffer.from("runtime bytez");
  await assert.rejects(writeVerified(Readable.from([tampered]), file, expected), /integrity/);
  const longer = Buffer.concat([data, data]);
  await assert.rejects(writeVerified(Readable.from([longer]), file, expected), /larger/);
});

test("formats download sizes", () => {
  assert.equal(formatSize(27_600_878), "28 MB"); // the runtime tarball
  assert.equal(formatSize(487_211_443), "487 MB"); // the model tarball
  assert.equal(formatSize(1_624_555_275), "1.6 GB");
});

test("clamps threads to physical cores and the cap", () => {
  assert.equal(clampThreads(8, 16), 8); // 8C/16T: skip the hyperthreads
  assert.equal(clampThreads(6, 6), 6); // 6C/6T laptop
  assert.equal(clampThreads(undefined, 4), 4); // detection failed: logical cores
  assert.equal(clampThreads(32, 32), 16); // the ceiling holds on big machines
  assert.equal(clampThreads(0, 8), 1); // degenerate detection stays >= 1
});

test("transcribe reports a missing engine binary readably", async () => {
  // The repo's established bogus-input pattern: the spawn dies during startup
  // (ENOENT), and the caller gets a readable error quoting the failure -
  // "something broke" stays distinguishable from "heard nothing".
  const wav = encodeWav(new Float32Array(SAMPLE_RATE)); // 1 s of silence
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-"));
  try {
    await assert.rejects(
      transcribe(wav, {
        binary: "definitely-not-an-engine-binary",
        model: modelFilesIn(dir),
        threads: 1,
      }),
      /Engine binary not found/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hasDecodableSamples guards the engine's measured crash boundary", () => {
  // Measured against sherpa-onnx v2.0.4 + Parakeet v3 int8 (ticket #5 probe):
  // a WAV of <=79 samples gives the frontend conv an empty input ({0,128}) and
  // the process aborts; >=80 samples decode (silence to empty text). The guard
  // keeps the engine from ever seeing a recording too short to decode.
  assert.equal(hasDecodableSamples(encodeWav(new Float32Array(0))), false); // zero samples: the quick tap
  assert.equal(hasDecodableSamples(encodeWav(new Float32Array(79))), false); // one below the boundary
  assert.equal(hasDecodableSamples(encodeWav(new Float32Array(80))), true); // the minimum that decodes
  assert.equal(hasDecodableSamples(encodeWav(new Float32Array(SAMPLE_RATE))), true); // 1 s of silence
});

test("transcribe treats a too-short recording as no speech, without the engine", async () => {
  // A near-zero-length tap (a quick shortcut press) must not spawn the engine
  // or crash it: the final pass returns an empty transcript, which the window
  // shows as "No speech detected". The bogus binary proves the guard
  // short-circuits before any spawn - it is never reached.
  const wav = encodeWav(new Float32Array(0)); // zero samples, the quick-press case
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-test-"));
  try {
    const text = await transcribe(wav, {
      binary: "definitely-not-an-engine-binary",
      model: modelFilesIn(dir),
      threads: 1,
    });
    assert.equal(text, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The platform profile (spec #35, ticket #36): the one home for every value
// that differs between Windows and macOS. Pure function, explicit inputs -
// the tests pin all four real targets against known-good literals: the
// Windows expectations are the hardcoded constants the plugin shipped with
// (the ticket's byte-identical requirement), the macOS values were verified
// against the pinned v2.0.4 osx tarballs (downloaded and inspected: layout,
// exec bits, Mach-O headers).
// ---------------------------------------------------------------------------

const WIN_INPUTS = {
  platform: "win32",
  arch: "x64",
  homeDir: "C:\\Users\\tester",
  localAppData: "C:\\Users\\tester\\AppData\\Local",
  systemRoot: "C:\\Windows",
};
// The Windows env inputs are present on purpose: darwin must IGNORE them
// (its dirs come from homeDir alone).
const DARWIN_INPUTS = {
  platform: "darwin",
  arch: "arm64",
  homeDir: "/Users/tester",
  localAppData: "C:\\Users\\tester\\AppData\\Local",
  systemRoot: "C:\\Windows",
};

test("the win32 x64 profile is exactly the Windows install the plugin ships", () => {
  assert.deepEqual(platformProfile(WIN_INPUTS), {
    isDarwin: false,
    runtimeDir: "C:\\Users\\tester\\AppData\\Local\\opencode-desktop-dictation\\sherpa",
    modelsDir: "C:\\Users\\tester\\AppData\\Local\\opencode-desktop-dictation\\models",
    engineBinary: "sherpa-onnx-offline.exe",
    serverBinary: "sherpa-onnx-offline-websocket-server.exe",
    runtimeAsset: "sherpa-onnx-v2.0.4-win-x64-shared-MD-Release-no-tts.tar.bz2",
    tarPath: "C:\\Windows\\System32\\tar.exe",
    tarMissingMessage: "Could not run tar.exe; Windows 10 version 1803 or later is required",
    coresCommand:
      'powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum"',
    killSignal: "SIGKILL",
  });
});

test("the win32 arm64 profile differs from x64 only in the runtime asset", () => {
  assert.deepEqual(platformProfile({ ...WIN_INPUTS, arch: "arm64" }), {
    isDarwin: false,
    runtimeDir: "C:\\Users\\tester\\AppData\\Local\\opencode-desktop-dictation\\sherpa",
    modelsDir: "C:\\Users\\tester\\AppData\\Local\\opencode-desktop-dictation\\models",
    engineBinary: "sherpa-onnx-offline.exe",
    serverBinary: "sherpa-onnx-offline-websocket-server.exe",
    runtimeAsset: "sherpa-onnx-v2.0.4-win-arm64-shared-MD-Release-no-tts.tar.bz2",
    tarPath: "C:\\Windows\\System32\\tar.exe",
    tarMissingMessage: "Could not run tar.exe; Windows 10 version 1803 or later is required",
    coresCommand:
      'powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum"',
    killSignal: "SIGKILL",
  });
});

test("the darwin arm64 profile installs under Application Support, no .exe names", () => {
  assert.deepEqual(platformProfile(DARWIN_INPUTS), {
    isDarwin: true,
    runtimeDir: "/Users/tester/Library/Application Support/opencode-desktop-dictation/sherpa",
    modelsDir: "/Users/tester/Library/Application Support/opencode-desktop-dictation/models",
    engineBinary: "sherpa-onnx-offline",
    serverBinary: "sherpa-onnx-offline-websocket-server",
    runtimeAsset: "sherpa-onnx-v2.0.4-osx-arm64-shared-no-tts.tar.bz2",
    tarPath: "/usr/bin/tar",
    tarMissingMessage:
      "Could not run /usr/bin/tar; macOS ships tar in every release, so a missing or broken copy means a damaged system",
    coresCommand: "sysctl -n hw.physicalcpu",
    killSignal: "SIGKILL",
  });
});

test("the darwin x64 profile differs from arm64 only in the runtime asset", () => {
  assert.deepEqual(platformProfile({ ...DARWIN_INPUTS, arch: "x64" }), {
    isDarwin: true,
    runtimeDir: "/Users/tester/Library/Application Support/opencode-desktop-dictation/sherpa",
    modelsDir: "/Users/tester/Library/Application Support/opencode-desktop-dictation/models",
    engineBinary: "sherpa-onnx-offline",
    serverBinary: "sherpa-onnx-offline-websocket-server",
    runtimeAsset: "sherpa-onnx-v2.0.4-osx-x64-shared-no-tts.tar.bz2",
    tarPath: "/usr/bin/tar",
    tarMissingMessage:
      "Could not run /usr/bin/tar; macOS ships tar in every release, so a missing or broken copy means a damaged system",
    coresCommand: "sysctl -n hw.physicalcpu",
    killSignal: "SIGKILL",
  });
});

test("the missing-tar quote is the shipped Windows string and an honest macOS one", () => {
  // extract()'s ENOENT path quotes this (spec story 21 / ticket #39). The
  // win32 wording is byte-identical to the string the plugin shipped
  // before the profile; the darwin wording names ITS tar path (from the
  // profile, so it cannot drift) and a macOS-appropriate clause - the
  // Windows sentence must never reach a Mac.
  assert.equal(
    platformProfile(WIN_INPUTS).tarMissingMessage,
    "Could not run tar.exe; Windows 10 version 1803 or later is required",
  );
  const darwin = platformProfile(DARWIN_INPUTS);
  assert.ok(darwin.tarMissingMessage.includes(darwin.tarPath));
  assert.ok(darwin.tarMissingMessage.includes("macOS"));
  assert.ok(!darwin.tarMissingMessage.includes("Windows"));
});

test("the profile normalizes arch to x64 unless it is arm64, on both platforms", () => {
  // The asset-name arch policy from before the profile (anything that is not
  // arm64 got x64), now the profile's for both platforms. The window
  // sandbox passes undefined arch; the fallback holds there too.
  assert.equal(
    platformProfile({ ...WIN_INPUTS, arch: undefined }).runtimeAsset,
    "sherpa-onnx-v2.0.4-win-x64-shared-MD-Release-no-tts.tar.bz2",
  );
  assert.equal(
    platformProfile({ ...DARWIN_INPUTS, arch: "ia32" }).runtimeAsset,
    "sherpa-onnx-v2.0.4-osx-x64-shared-no-tts.tar.bz2",
  );
});

test("the Windows profile falls back to the hardcoded constants when the env inputs are missing", () => {
  // Today's glue: LOCALAPPDATA ?? <home>\AppData\Local and SystemRoot ??
  // C:\Windows. The fallbacks live inside the profile now; the values must
  // not drift.
  const profile = platformProfile({ platform: "win32", arch: "x64", homeDir: "C:\\Users\\tester" });
  assert.equal(
    profile.runtimeDir,
    "C:\\Users\\tester\\AppData\\Local\\opencode-desktop-dictation\\sherpa",
  );
  assert.equal(profile.tarPath, "C:\\Windows\\System32\\tar.exe");
});

test("an undefined platform keeps the Windows profile (the sandbox has no process)", () => {
  // The bundle is evaluated in the window sandbox without `process`; the
  // profile must not throw there and keeps the Windows values (none of
  // them are consumed in the sandbox anyway).
  const profile = platformProfile({
    homeDir: "C:\\Users\\tester",
    localAppData: "C:\\Users\\tester\\AppData\\Local",
    systemRoot: "C:\\Windows",
  });
  assert.equal(profile.engineBinary, "sherpa-onnx-offline.exe");
  assert.equal(
    profile.runtimeDir,
    "C:\\Users\\tester\\AppData\\Local\\opencode-desktop-dictation\\sherpa",
  );
  assert.equal(profile.isDarwin, false);
});

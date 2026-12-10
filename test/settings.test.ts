import assert from "node:assert/strict";
import test from "node:test";
import { Schema } from "effect";

import {
  DEFAULT_SETTINGS,
  Settings,
  cleanDeviceLabel,
  dedupeAudioInputs,
  resolveInputDeviceId,
  stripRoleTag,
} from "../src/settings.ts";

test("the default settings keep the live toggle and drop model and language", () => {
  // The engine is one fixed bundle: there is no model to pick and no language
  // to set (Parakeet v3 auto-detects its 25 languages). The live toggle stays
  // as an inert placeholder for a future remake.
  assert.deepEqual(DEFAULT_SETTINGS, {
    autoSend: false,
    liveDictation: false,
    pushToTalk: false,
    inputDeviceId: "",
  });
});

test("stored whisper-era keys are ignored without a migration step", () => {
  // The schema library ignores excess keys (verified against effect 4.0.6),
  // so a whisper-era stored model/language value must not break loading the
  // shrunk schema: users keep their auto-send, push-to-talk and mic choice.
  const decoded = Schema.decodeUnknownSync(Settings)({
    autoSend: true,
    liveDictation: true,
    pushToTalk: true,
    inputDeviceId: "mic-1",
    model: "small.en",
    language: "fr",
  });
  assert.deepEqual(decoded, {
    autoSend: true,
    liveDictation: true,
    pushToTalk: true,
    inputDeviceId: "mic-1",
  });
});

test("the input device defaults to the system default mic", () => {
  assert.equal(DEFAULT_SETTINGS.inputDeviceId, "");
});

test("resolveInputDeviceId keeps any string and falls back to empty for junk", () => {
  assert.equal(resolveInputDeviceId("abc123"), "abc123");
  assert.equal(resolveInputDeviceId(""), "");
  assert.equal(resolveInputDeviceId(undefined), "");
  assert.equal(resolveInputDeviceId(42), "");
});

test("stripRoleTag removes the leading Windows endpoint role tag", () => {
  assert.equal(
    stripRoleTag("Default - Microphone (2- Razer BlackShark V2 Pro) (1532:0555)"),
    "Microphone (2- Razer BlackShark V2 Pro) (1532:0555)",
  );
  assert.equal(
    stripRoleTag("Communications - Microphone (2- Razer BlackShark V2 Pro) (1532:0555)"),
    "Microphone (2- Razer BlackShark V2 Pro) (1532:0555)",
  );
  // Case-insensitive, and the dash needs no surrounding spaces.
  assert.equal(stripRoleTag("default - mic"), "mic");
  assert.equal(stripRoleTag("Communications- mic"), "mic");
  // Untagged labels pass through, and a label that strips to nothing is kept.
  assert.equal(
    stripRoleTag("Microphone (Steam Streaming Microphone)"),
    "Microphone (Steam Streaming Microphone)",
  );
  assert.equal(stripRoleTag("Default - "), "Default - ");
});

test("dedupeAudioInputs keeps one entry per physical mic, untagged preferred", () => {
  const devices = [
    { deviceId: "a1", label: "Default - Microphone (Razer)" },
    { deviceId: "b2", label: "Communications - Microphone (Razer)" },
    { deviceId: "c3", label: "Microphone (Razer)" },
    { deviceId: "d4", label: "Microphone (Steam Streaming Microphone)" },
  ];
  assert.deepEqual(
    dedupeAudioInputs(devices, "").map((device) => device.deviceId),
    ["c3", "d4"],
  );
});

test("dedupeAudioInputs keeps the saved device as its group's representative", () => {
  const devices = [
    { deviceId: "a1", label: "Default - Microphone (Razer)" },
    { deviceId: "b2", label: "Communications - Microphone (Razer)" },
    { deviceId: "c3", label: "Microphone (Razer)" },
  ];
  // The saved member wins even though an untagged one exists.
  assert.deepEqual(
    dedupeAudioInputs(devices, "b2").map((device) => device.deviceId),
    ["b2"],
  );
  // With no untagged member either, the first seen wins.
  assert.deepEqual(
    dedupeAudioInputs(devices.slice(0, 2), "").map((device) => device.deviceId),
    ["a1"],
  );
});

test("dedupeAudioInputs groups case-insensitively and keeps group order", () => {
  const devices = [
    { deviceId: "a1", label: "Microphone (Steam Streaming Microphone)" },
    { deviceId: "b2", label: "microphone (steam streaming microphone)" },
    { deviceId: "c3", label: "Default - Microphone (Razer)" },
  ];
  assert.deepEqual(
    dedupeAudioInputs(devices, "").map((device) => device.deviceId),
    ["a1", "c3"],
  );
});

test("cleanDeviceLabel strips the USB id, the wrapping and the instance index", () => {
  assert.equal(
    cleanDeviceLabel("Microphone (2- Razer BlackShark V2 Pro) (1532:0555)"),
    "Razer BlackShark V2 Pro",
  );
  // Role-tagged variants clean to the same name.
  assert.equal(
    cleanDeviceLabel("Default - Microphone (2- Razer BlackShark V2 Pro) (1532:0555)"),
    "Razer BlackShark V2 Pro",
  );
  assert.equal(
    cleanDeviceLabel("Communications - Microphone (2- Razer BlackShark V2 Pro) (1532:0555)"),
    "Razer BlackShark V2 Pro",
  );
  // No USB id: the wrapping still unwraps.
  assert.equal(
    cleanDeviceLabel("Microphone (Steam Streaming Microphone)"),
    "Steam Streaming Microphone",
  );
  // Labels without the wrapping are unchanged.
  assert.equal(cleanDeviceLabel("MacBook Pro Microphone"), "MacBook Pro Microphone");
  assert.equal(cleanDeviceLabel("Microphone 1"), "Microphone 1");
});

test("cleanDeviceLabel guards steps that would strip the only information", () => {
  // The id is all that distinguishes these: a bare "Microphone" or a bare
  // "1234:5678" would be worse, so the full label stays.
  assert.equal(cleanDeviceLabel("Microphone (1234:5678)"), "Microphone (1234:5678)");
  // A label that is only a USB id stays.
  assert.equal(cleanDeviceLabel("(1234:5678)"), "(1234:5678)");
  // An empty unwrap keeps the previous stage.
  assert.equal(cleanDeviceLabel("Microphone ()"), "Microphone ()");
  // A degenerate instance index keeps the wrapped name.
  assert.equal(cleanDeviceLabel("Microphone (2-)"), "Microphone (2-)");
});

test("dedupeAudioInputs groups by the cleaned display name", () => {
  const devices = [
    { deviceId: "a1", label: "Default - Microphone (2- Razer BlackShark V2 Pro) (1532:0555)" },
    {
      deviceId: "b2",
      label: "Communications - Microphone (2- Razer BlackShark V2 Pro) (1532:0555)",
    },
    { deviceId: "c3", label: "Microphone (2- Razer BlackShark V2 Pro) (1532:0555)" },
    { deviceId: "d4", label: "Microphone (1111:2222)" },
    { deviceId: "e5", label: "Microphone (3333:4444)" },
  ];
  // The three Razer variants collapse to the untagged member; the two id-only
  // mics stay separate because their ids distinguish them.
  assert.deepEqual(
    dedupeAudioInputs(devices, "").map((device) => device.deviceId),
    ["c3", "d4", "e5"],
  );
});

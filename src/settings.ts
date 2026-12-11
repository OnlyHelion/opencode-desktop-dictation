import { Schema } from "effect";

// The settings that do something. The engine is one fixed bundle (Parakeet
// TDT 0.6b v3 via sherpa-onnx), so the whisper-era model and language keys are
// gone: there is nothing to pick and no language to set (the model
// auto-detects its 25 languages). The schema library ignores excess keys, so
// stored whisper-era values need no migration step.
export const Settings = Schema.Struct({
  autoSend: Schema.Boolean,
  // Live dictation: words appear in the composer while the user speaks
  // (the gui.tsx live session). Off: the transcript arrives after the final
  // pass.
  liveDictation: Schema.Boolean,
  pushToTalk: Schema.Boolean,
  // The chosen microphone's deviceId, or "" for the system default.
  inputDeviceId: Schema.String,
});
export type Settings = typeof Settings.Type;

export const DEFAULT_SETTINGS: Settings = {
  autoSend: false,
  liveDictation: false,
  pushToTalk: false,
  inputDeviceId: "",
};

// The chosen microphone's deviceId. Any string is a valid deviceId; "" (the
// default) means the system default mic. Anything that is not a string falls
// back to "" rather than throwing, so a bad stored value degrades to the
// default mic instead of breaking dictation.
export function resolveInputDeviceId(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// What the microphone picker needs from a MediaDeviceInfo. Plain data, so the
// dedupe logic below is pure and testable in the window sandbox.
export interface AudioInputDevice {
  deviceId: string;
  label: string;
}

// Windows exposes the same physical mic once per endpoint role and tags the
// role onto the label ("Default - Microphone (...)", "Communications - ...").
// Only these two tags are known; a mic whose name really starts with one of
// them would be over-stripped, which is the price of a clean picker.
const ROLE_TAG = /^(Default|Communications)\s*-\s*/i;

// The label without its leading Windows endpoint role tag, trimmed. A label
// that strips to nothing keeps its original text.
export function stripRoleTag(label: string): string {
  return label.replace(ROLE_TAG, "").trim() || label;
}

// A trailing USB id segment like "(1532:0555)": the driver appends the
// device's vendor/product ids to the friendly name.
const USB_ID_SUFFIX = /\s*\([0-9a-f]+:[0-9a-f]+\)\s*$/i;
// "Microphone (inner)": the generic word wrapping the model name.
const MICROPHONE_WRAP = /^Microphone\s*\((.+)\)$/i;
// A leading instance index like "2- ": Windows numbers duplicate endpoints.
const INSTANCE_INDEX = /^\d+-\s*/;
// The bare word "Microphone" alone carries no identifying information.
const BARE_MICROPHONE = /^Microphone$/i;
// A string that is nothing but a vendor/product id.
const BARE_USB_ID = /^[0-9a-f]+:[0-9a-f]+$/i;

// The display name for a device label: the friendly name without the role
// tag, the USB-id suffix, the "Microphone (...)" wrapping and the "2- "
// instance index Windows stacks onto it.
//
// Every step is guarded: a step that would empty the label, or strip away
// the only thing distinguishing this device (the bare word "Microphone", or
// a name that is nothing but a USB id), is skipped and the previous stage is
// kept. "Microphone (2- Razer BlackShark V2 Pro) (1532:0555)" cleans to
// "Razer BlackShark V2 Pro"; "MacBook Pro Microphone" is unchanged;
// "Microphone (1234:5678)" keeps its id rather than showing a bare
// "Microphone" or "1234:5678".
export function cleanDeviceLabel(label: string): string {
  // Step 1: the role tag (stripRoleTag already guards against emptying).
  let name = stripRoleTag(label);
  // Step 2: the trailing USB id, when removing it still leaves something
  // that identifies the device.
  const withoutId = name.replace(USB_ID_SUFFIX, "").trim();
  if (withoutId !== "" && !BARE_MICROPHONE.test(withoutId)) name = withoutId;
  // Step 3: unwrap "Microphone (inner)" and drop the instance index, when
  // the result still identifies the device.
  const wrapped = MICROPHONE_WRAP.exec(name);
  if (wrapped !== null) {
    const model = wrapped[1].trim().replace(INSTANCE_INDEX, "").trim();
    if (model !== "" && !BARE_USB_ID.test(model)) name = model;
  }
  return name;
}

// One entry per physical microphone. Devices are grouped by their cleaned
// display label (see cleanDeviceLabel: role tag, USB id, wrapping and
// instance index removed, lowercased) and each group keeps one
// representative: the member matching savedDeviceId when the group contains
// it (so a saved choice keeps resolving), else the first untagged member,
// else the first seen. Group order follows first appearance.
export function dedupeAudioInputs(
  devices: readonly AudioInputDevice[],
  savedDeviceId: string,
): AudioInputDevice[] {
  const groups = new Map<string, AudioInputDevice[]>();
  for (const device of devices) {
    const key = cleanDeviceLabel(device.label).toLowerCase();
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [device]);
    else group.push(device);
  }
  const result: AudioInputDevice[] = [];
  for (const group of groups.values()) {
    const saved =
      savedDeviceId === "" ? undefined : group.find((device) => device.deviceId === savedDeviceId);
    if (saved !== undefined) {
      result.push(saved);
      continue;
    }
    result.push(group.find((device) => !ROLE_TAG.test(device.label)) ?? group[0]);
  }
  return result;
}

import { Schema } from "effect";

export const DEFAULT_MODEL = "small.en";
export const DEFAULT_LANGUAGE = "en";
export const MODELS_URL = "https://huggingface.co/ggerganov/whisper.cpp/tree/main";

export const Settings = Schema.Struct({
  autoSend: Schema.Boolean,
  liveDictation: Schema.Boolean,
  pushToTalk: Schema.Boolean,
  model: Schema.String,
  language: Schema.String,
  // The chosen microphone's deviceId, or "" for the system default.
  inputDeviceId: Schema.String,
});
export type Settings = typeof Settings.Type;

export const DEFAULT_SETTINGS: Settings = {
  autoSend: false,
  liveDictation: false,
  pushToTalk: false,
  model: DEFAULT_MODEL,
  language: DEFAULT_LANGUAGE,
  inputDeviceId: "",
};

// Any model from Hugging Face's whisper.cpp repo, named without its `ggml-` prefix and `.bin` suffix.
export const isModel = (value: string) => /^[\w.-]+$/.test(value) && !value.startsWith(".");

// An absolute path to a local .bin model file, as a pick in the Browse folder panel saves it. Pure string
// logic: this runs in the window sandbox, where there is no `process` to ask which OS form
// to expect, so both the Windows drive form and the POSIX form are accepted.
export const isModelPath = (value: string) =>
  value.endsWith(".bin") && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/"));

// What the Model setting accepts: a repo name or a local file path.
export const isModelSetting = (value: string) => isModel(value) || isModelPath(value);

export const isLanguage = (value: string) => /^(auto|[a-z]{2,3})$/.test(value);

export function resolveModel(value: unknown): string {
  if (value === undefined || value === "") return DEFAULT_MODEL;
  if (typeof value === "string" && isModelSetting(value)) return value;
  throw new Error(`Invalid model name "${value}"`);
}

export function resolveLanguage(value: unknown): string {
  if (value === undefined || value === "") return DEFAULT_LANGUAGE;
  if (typeof value === "string" && isLanguage(value)) return value;
  throw new Error(`Invalid language "${value}"`);
}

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

import { formatSize, type ModelFile } from "./whisper.ts";

// The Model row's folder pick, as pure string logic. It lives outside the .tsx so
// `node --test` can exercise it: the test runner strips types but cannot parse JSX.

// What Browse… resolves to: the folder the user picked plus the .bin files inside
// it. The row names the folder in its header, so the path travels with the files
// instead of the main process guessing it back from a file path.
export interface BrowsedFolder {
  folder: string;
  files: readonly ModelFile[];
}

// The folder's own name for the "Models in <name>" header. Pure string logic on
// purpose: the window sandbox has no `process` to ask which OS form to expect, and
// a picked path may be in either, so both separators are cut on.
export function folderBaseName(folder: string): string {
  const trimmed = folder.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  const name = cut === -1 ? trimmed : trimmed.slice(cut + 1);
  // A root has no own name ("/" or "C:"): keep the whole path so the header stays readable.
  return name === "" || /^[A-Za-z]:$/.test(name) ? folder : name;
}

// One row of the list. The size is what tells two models of the same name apart at
// a glance, and it is the only other fact the listing carries.
export function modelFileLabel(file: ModelFile): string {
  return `${file.name} (${formatSize(file.size)})`;
}

// The note that confirms a pick applied. A pick that gives no feedback is
// indistinguishable from a pick that did nothing, which is what made the old
// floating list look broken.
export function pickConfirmation(file: ModelFile): string {
  return `Using ${file.name}`;
}

// What a saved value shows as in the controls: a path collapses to its file name, so
// a long .bin path cannot stretch the Model row or its dropdown. The full path stays
// in the field and in the saved value; only the display collapses. Cuts on both
// separator forms because a picked path may be either.
export function displayName(value: string): string {
  const cut = Math.max(value.lastIndexOf("\\"), value.lastIndexOf("/"));
  return cut === -1 ? value : value.slice(cut + 1);
}

// Hard cap on the trigger's label. The select is right-anchored (chevron locked next
// to Browse…), and the host ships no ellipsis rule of its own for the value text: a
// name longer than the control would wrap or overflow the fixed-height trigger. This
// keeps the tail - the identifying suffix, sitting against the chevron - and drops the
// head behind a leading ellipsis, the same direction the control grows in. The
// dropdown list still carries the full label, so nothing is lost, only not in the
// trigger.
export function clipLabel(label: string, max = 32): string {
  return label.length <= max ? label : `…${label.slice(-(max - 1))}`;
}

import {
  For,
  Show,
  createEffect,
  createSignal,
  onCleanup,
  onMount,
  type Accessor,
  type JSX,
} from "solid-js";
import type { Persisted, System, Ui } from "@opencode/plugin/gui";
import {
  type BrowsedFolder,
  clipLabel,
  displayName,
  folderBaseName,
  pickConfirmation,
} from "./model-row.ts";
import {
  DEFAULT_LANGUAGE,
  DEFAULT_MODEL,
  MODELS_URL,
  type Settings,
  cleanDeviceLabel,
  dedupeAudioInputs,
  isLanguage,
  isModelSetting,
} from "./settings.ts";
import { formatSize, type ModelFile } from "./whisper.ts";

type Props = {
  ui: Ui;
  system: System;
  settings: Persisted<Settings, Settings>;
  keys: Accessor<readonly string[]>;
  // The Model row's Browse button: resolves to the folder the user picked and the
  // .bin files in it, or undefined when the folder dialog was cancelled. Undefined on
  // web (no ctx.desktop), where the Browse button is hidden.
  browse?: () => Promise<BrowsedFolder | undefined>;
  // The host's toast, so every model save says so on screen: clicking Apply with no
  // feedback left the user unable to tell a saved change from a dead click.
  notify?: (title: string, description?: string) => void;
};

// The markup of the host's settings screens, whose stylesheet gives the page its look. Desktop 2.2.5 has no
// `ui.SettingsLayout` or `ui.SettingsRow` yet.
function Layout(props: { title: string; description: string; children: JSX.Element }) {
  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <div class="flex min-w-0 flex-col gap-1">
            <h2 class="settings-tab-title">{props.title}</h2>
            <span class="text-11-regular text-v2-text-text-muted">{props.description}</span>
          </div>
        </div>
      </div>
      <div class="settings-tab-body settings-tab-body--sectioned">
        <section class="settings-section">
          <div data-component="settings-list">{props.children}</div>
        </section>
      </div>
    </>
  );
}

function Row(props: {
  title: string;
  description: JSX.Element;
  children: JSX.Element;
  // The host's row centers its copy column ("align-items: center"); "start" pins
  // title + description to the row's top edge (host CSS: [data-align=start] ->
  // align-items: flex-start), so a control column that grows - the folder panel -
  // never drags the copy down with it.
  align?: "start";
}) {
  return (
    <div data-component="settings-row" data-align={props.align}>
      <div data-slot="settings-row-copy">
        <div data-slot="settings-row-title">{props.title}</div>
        <div data-slot="settings-row-description">{props.description}</div>
      </div>
      <div data-slot="settings-row-control">{props.children}</div>
    </div>
  );
}

// A text setting saved on Enter or Apply, and only when valid, so a half-typed
// value is never committed.
function TextRow(props: {
  ui: Ui;
  title: string;
  description: JSX.Element;
  value: string;
  placeholder: string;
  valid: (value: string) => boolean;
  save: (value: string) => void;
}) {
  const [draft, setDraft] = createSignal(props.value);
  const valid = () => draft() === "" || props.valid(draft());
  const dirty = () => draft() !== props.value;
  const save = () => {
    if (valid() && dirty()) props.save(draft());
  };
  return (
    <Row title={props.title} description={props.description}>
      <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
        {/* The host's field fills its parent, which would push the button out of the row. */}
        <div style={{ width: "200px" }}>
          <props.ui.TextInput
            label={props.title}
            value={draft()}
            placeholder={props.placeholder}
            onInput={setDraft}
            onSubmit={save}
            invalid={!valid()}
          />
        </div>
        <props.ui.Button variant="neutral" disabled={!valid() || !dirty()} onClick={save}>
          Apply
        </props.ui.Button>
      </div>
    </Row>
  );
}

// Presets for the Model dropdown, CPU-friendly sizes. Anything else arrives as a .bin
// file picked with Browse…, or typed in under Custom… and downloaded on first use.
const MODEL_PRESETS = [
  { value: "tiny.en", label: "tiny.en (75 MB)" },
  { value: "base.en", label: "base.en (141 MB)" },
  { value: "small.en", label: "small.en (465 MB)" },
  { value: "large-v3-turbo-q5_0", label: "large-v3-turbo-q5_0 (547 MB)" },
  { value: "medium.en", label: "medium.en (1.5 GB)" },
];
// The value keeps the ellipsis so it can never collide with a real model name
// (isModel rejects it); the label the user sees drops it. Picking the entry opens
// the typed-name field under the dropdown.
const CUSTOM = "Custom…";
const CUSTOM_LABEL = "Custom";
// The Input device dropdown's "System default" entry. The setting stores ""
// for the system default mic, but the host's Select treats an empty option
// value as "no selection" and renders the closed control empty, so the entry
// rides a sentinel that can never collide with a deviceId (enumerated device
// ids are opaque strings; the underscores make a collision implausible). The
// row maps the sentinel back to "" on save and back on display.
const SYSTEM_DEFAULT = "__system_default__";
const SYSTEM_DEFAULT_LABEL = "System default";
// Browse and Apply are the two buttons stacked on the control column's right edge;
// the host sizes settings buttons to their text (button-v2 { width: fit-content }),
// which made them look mismatched, and the Button component does not forward a style
// prop, so the equal width rides on a class plus a stylesheet injected into the
// document head once. The !important beats the host's non-important fit-content rule.
const EQUAL_BUTTON_CLASS = "dictation-equal-btn";
if (typeof document !== "undefined") {
  const style = document.createElement("style");
  style.textContent = `.${EQUAL_BUTTON_CLASS} { width: 72px !important; }`;
  document.head.append(style);
}

// The chevron field with a checkmarked list (ui.Select) ships in newer Desktop runtimes than
// the SDK types this repo compiles against (2.2.5 has no Select). The runtime ui object comes
// from the Desktop app, so feature-detect it and fall back to ui.Menu on older hosts.
type UiSelectProps = {
  options: { value: string; label: string }[];
  value: string | undefined;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
};

// The preset dropdown, the Custom… row it can open, and the transient folder panel.
// A saved value may be a preset name or an absolute path to a .bin file (via
// Browse…); either shows in the control.
//
// The layout is a fixed-width control column with a top row (preset select + compact Browse…) and,
// below it, the folder panel. Picking Custom… adds a second row - the typed name
// under the dropdown, Apply under Browse… - which disappears again when a preset is
// picked or a folder is confirmed. The panel opens when Browse… confirms a folder and then
// stays: picking a file saves, toasts and moves the check inside the open panel, and
// nothing else closes it - not clicks outside, not Escape. It goes away when the row
// unmounts, i.e. when the settings menu is left.
function ModelRow(props: {
  ui: Ui;
  value: string;
  save: (value: string) => void;
  description: JSX.Element;
  browse?: () => Promise<BrowsedFolder | undefined>;
  notify?: (title: string, description?: string) => void;
}) {
  // The folder Browse… last confirmed, with the .bin files inside it, drawn as the
  // panel under the controls. Not saved state, and not dismissible while mounted:
  // the panel lives exactly as long as this row does, so leaving the settings menu
  // closes it and returning opens the row clean again.
  const [folder, setFolder] = createSignal<BrowsedFolder | undefined>(undefined);
  // What the last pick applied, as a note under the panel. A pick with no visible
  // effect is indistinguishable from a click that never landed, which is what made
  // the old floating list look broken even when it worked.
  const [picked, setPicked] = createSignal<string | undefined>(undefined);
  // Custom… mode: the typed-name field under the dropdown and Apply under Browse…
  // appear while it is on. Picking a real preset or confirming a folder turns it off
  // again, so the two ways of naming a model never stack.
  const [custom, setCustom] = createSignal(false);
  const [draft, setDraft] = createSignal(props.value);
  const valid = () => draft() !== "" && isModelSetting(draft());
  // The field follows the saved value whenever that value changes: a pick, a
  // preset or a save from another window. It deliberately reads nothing of the
  // draft, so typing cannot re-trigger it and fight the user's keystrokes.
  createEffect(() => {
    setDraft(props.value);
  });
  const saveDraft = () => {
    if (!valid()) return;
    props.save(draft());
    props.notify?.("Model changed", displayName(draft()));
    // A typed name is no longer the file that was picked.
    setPicked(undefined);
  };
  const editDraft = (next: string) => {
    setDraft(next);
    setPicked(undefined);
  };
  const browse = async () => {
    const browsed = await props.browse?.();
    if (browsed === undefined) return;
    // A confirmed folder opens the panel, or refreshes it when it was already open.
    // It also closes the custom field: a folder pick is the other way of naming a
    // model, and the two must not stack.
    setCustom(false);
    setFolder(browsed);
  };
  // Save a picked model path at once and say so, so the control never keeps
  // pointing at the old value while the pick sits unsaved. The panel stays open:
  // the toast, the select's label (which shows the saved value via displayName) and
  // the check moving onto the picked row are the confirmation, and keeping the panel
  // open makes the next pick a single click.
  const pickFile = (file: ModelFile) => {
    props.save(file.path);
    setPicked(pickConfirmation(file));
    props.notify?.("Model changed", displayName(file.path));
  };
  const pick = (next: string) => {
    if (next === CUSTOM) {
      setCustom(true);
      return;
    }
    setCustom(false);
    props.save(next);
    props.notify?.("Model changed", displayName(next));
    setPicked(undefined);
  };
  // Derived on read, not captured once: the saved value can change while the row is
  // mounted (a pick here, a save from another window), and everything below follows it.
  const savedIsPreset = () => MODEL_PRESETS.some((preset) => preset.value === props.value);
  // A saved name outside the presets - a typed custom name, or a path picked with
  // Browse… - becomes its own option, so the control shows it (collapsed to the
  // file name) instead of falling back to the placeholder. Deliberately not gated
  // on custom mode: Browse… lives in the top row now and can save a path while a
  // preset is selected.
  const options = () =>
    savedIsPreset()
      ? [...MODEL_PRESETS, { value: CUSTOM, label: CUSTOM_LABEL }]
      : [
          ...MODEL_PRESETS,
          { value: props.value, label: clipLabel(displayName(props.value)) },
          { value: CUSTOM, label: CUSTOM_LABEL },
        ];
  const Select = (props.ui as Ui & { Select?: (select: UiSelectProps) => JSX.Element }).Select as
    | ((select: UiSelectProps) => JSX.Element)
    | undefined;

  return (
    <Row title="Model" description={props.description} align="start">
      {/* The fixed-width control column. The host's control slot is
          right-aligned and goes full width under 640px, so the column also caps
          itself at the slot's width. */}
      <div
        style={{
          width: "330px",
          "max-width": "100%",
          display: "flex",
          "flex-direction": "column",
          gap: "10px",
        }}
      >
        {/* Two aligned columns: the select with its Custom… field under it on the
            left, the Browse… button with Apply under it on the right. The
            right column is auto-sized by the wider of the two buttons and both sit
            right-aligned in it, so Apply lands directly under Browse…. */}
        <div
          style={{
            display: "grid",
            "grid-template-columns": "minmax(0, 1fr) auto",
            "align-items": "center",
            gap: "6px",
          }}
        >
          {/* The host's Select sizes itself to its label (settings CSS:
              select-v2-root { width: fit-content }), so stretching it was the wrong
              lever and the chevron kept sliding with the saved value's length.
              Right-anchoring instead locks the chevron: the wrapper is a
              right-aligned flex box, so the Select's right edge - and with it the
              chevron - sits at the same spot next to Browse… in every state, and a
              longer model name grows the control leftward. */}
          <div class="min-w-0 flex justify-end">
            <Show
              when={Select !== undefined}
              fallback={
                <props.ui.Menu
                  trigger="button"
                  label={custom() ? CUSTOM_LABEL : clipLabel(displayName(props.value))}
                  items={[
                    ...MODEL_PRESETS.map((preset) => ({
                      label: preset.label,
                      onSelect: () => pick(preset.value),
                    })),
                    { label: CUSTOM_LABEL, onSelect: () => pick(CUSTOM) },
                  ]}
                />
              }
            >
              {Select !== undefined ? (
                <Select
                  label="Model"
                  options={options()}
                  value={custom() ? CUSTOM : props.value}
                  onChange={pick}
                />
              ) : (
                <span />
              )}
            </Show>
          </div>
          {/* Clicking Browse… while the panel is open re-runs the folder dialog: a
              confirmed folder refreshes the panel in place, a cancelled one leaves it
              as it was. */}
          <Show when={props.browse !== undefined}>
            <span class="flex justify-end">
              <props.ui.Button
                variant="neutral"
                class={EQUAL_BUTTON_CLASS}
                onClick={() => void browse()}
              >
                Browse
              </props.ui.Button>
            </span>
          </Show>
          {/* The Custom… row: the typed name under the dropdown, Apply under Browse….
              The host's field fills its parent, which is what keeps it inside the
              left column instead of pushing the button out of the grid. Enter in the
              field applies, so Apply is a convenience, not a gate. */}
          <Show when={custom()}>
            <div class="min-w-0">
              <props.ui.TextInput
                label="Model name"
                value={draft()}
                placeholder={DEFAULT_MODEL}
                onInput={editDraft}
                onSubmit={saveDraft}
                invalid={!valid()}
              />
            </div>
            <props.ui.Button
              variant="neutral"
              disabled={!valid()}
              class={EQUAL_BUTTON_CLASS}
              onClick={saveDraft}
            >
              Apply
            </props.ui.Button>
          </Show>
        </div>
        {/* The folder panel. Every file is a full-width row - name left, size right -
            with no overlay between the user and the handler: the host's file dialog
            refuses .bin files by size, and its floating menu did not deliver a click
            on this host. The row the setting already points at carries a subtle
            accent tint and the app's check icon. The raw <button> takes the UA look
            off itself (appearance, border, background) and inherits the page font
            from the host's global button reset. */}
        <Show when={folder()}>
          {(browsed) => (
            <div class="rounded-lg border border-v2-border-border-muted" style={{ padding: "6px" }}>
              <div
                class="text-11-regular text-v2-text-text-muted uppercase"
                style={{ "letter-spacing": "0.08em", "font-weight": 600, padding: "4px 8px 2px" }}
              >
                {`Models in ${folderBaseName(browsed().folder)}`}
              </div>
              <div
                class="text-11-regular text-v2-text-text-muted"
                title={browsed().folder}
                style={{
                  padding: "0 8px 6px",
                  overflow: "hidden",
                  "text-overflow": "ellipsis",
                  "white-space": "nowrap",
                }}
              >
                {browsed().folder}
              </div>
              <Show
                when={browsed().files.length > 0}
                fallback={
                  <div
                    class="text-11-regular text-v2-text-text-muted"
                    style={{ padding: "4px 8px 6px" }}
                  >
                    No .bin files in that folder.
                  </div>
                }
              >
                <For each={browsed().files}>
                  {(file) => {
                    // Recomputed from props.value, so the highlight and check follow
                    // saves from anywhere, including a pick made in this very panel:
                    // the check moves onto the picked row the moment it is saved.
                    const current = () => file.path === props.value;
                    return (
                      <button
                        type="button"
                        class={
                          current()
                            ? "flex w-full items-center gap-2 rounded-md text-left text-v2-text-text-base"
                            : "flex w-full items-center gap-2 rounded-md text-left text-v2-text-text-base bg-transparent hover:bg-v2-overlay-simple-overlay-hover"
                        }
                        style={{
                          appearance: "none",
                          border: "none",
                          padding: "7px 8px",
                          cursor: "pointer",
                          // The saved row's subtle tint, mixed from the host's accent
                          // token so it follows the theme. Non-current rows leave
                          // `background` unset and take the hover class instead (an
                          // inline background would beat the class on hover).
                          ...(current()
                            ? {
                                background:
                                  "color-mix(in srgb, var(--color-v2-text-text-accent) 14%, transparent)",
                              }
                            : {}),
                        }}
                        onClick={() => pickFile(file)}
                      >
                        {/* The check slot keeps every row's name aligned, saved row
                            or not. */}
                        <span class="flex shrink-0 items-center" style={{ width: "14px" }}>
                          <Show when={current()}>
                            <props.ui.Icon
                              name="check"
                              size="small"
                              class="text-v2-state-fg-success"
                            />
                          </Show>
                        </span>
                        <span
                          class="min-w-0 flex-1"
                          style={{
                            overflow: "hidden",
                            "text-overflow": "ellipsis",
                            "white-space": "nowrap",
                          }}
                        >
                          {file.name}
                        </span>
                        <span class="text-11-regular text-v2-text-text-muted shrink-0 whitespace-nowrap">
                          {formatSize(file.size)}
                        </span>
                      </button>
                    );
                  }}
                </For>
              </Show>
            </div>
          )}
        </Show>
        {/* What the last pick applied. Useful when the saved value already equalled the
            click, so the select and check do not visibly change. */}
        <Show when={picked() !== undefined}>
          <span class="text-11-regular text-v2-text-text-muted" style={{ "text-align": "right" }}>
            {picked()}
          </span>
        </Show>
      </div>
    </Row>
  );
}

// The microphone picker row. Device labels and deviceIds stay empty until
// microphone permission is granted, so on mount the row opens a probe stream
// (and stops it right away) to trigger the prompt, then enumerates the audio
// inputs. If permission is still missing, generic "Microphone N" labels keep
// the list usable. The list refreshes on the devicechange event while the row
// is mounted, and the saved device stays visible even when it is not currently
// present, so the control never silently falls back to the placeholder.
//
// Windows exposes the same physical mic once per endpoint role, tagging the
// label ("Default - …", "Communications - …"); dedupeAudioInputs collapses
// those to one entry per physical mic. The "System default" entry rides the
// SYSTEM_DEFAULT sentinel because the host's Select renders an option with an
// empty value as no selection at all (chevron-only closed control).
function InputDeviceRow(props: {
  ui: Ui;
  value: string;
  save: (value: string) => void;
  description: JSX.Element;
  notify?: (title: string, description?: string) => void;
}) {
  const [devices, setDevices] = createSignal<MediaDeviceInfo[]>([]);

  const refresh = async () => {
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((track) => track.stop());
    } catch {
      // Denied or no mic at all: enumerate anyway. The generic labels below
      // still list what the OS sees; picking one of those saves "" (the
      // system default) because their deviceId is empty without permission.
    }
    const all = await navigator.mediaDevices.enumerateDevices();
    setDevices(all.filter((device) => device.kind === "audioinput"));
  };

  onMount(() => {
    void refresh();
    const onChanged = () => void refresh();
    navigator.mediaDevices.addEventListener("devicechange", onChanged);
    onCleanup(() => navigator.mediaDevices.removeEventListener("devicechange", onChanged));
  });

  // The stored value in Select space: "" (system default) becomes the
  // sentinel the dropdown can actually render as selected.
  const selectValue = () => (props.value === "" ? SYSTEM_DEFAULT : props.value);

  const options = () => {
    const raw = devices().map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label || `Microphone ${index + 1}`,
    }));
    const list = dedupeAudioInputs(raw, props.value).map((device) => ({
      value: device.deviceId,
      // The cleaned display name (no role tag, USB id, wrapping or instance
      // index), so the closed control and the menu agree.
      label: cleanDeviceLabel(device.label),
    }));
    // Keep the saved device in the list even when it is not currently
    // present, so the control shows what is saved instead of the placeholder.
    // The synthetic label deliberately bypasses cleanDeviceLabel: the
    // cleaner would unwrap "Microphone (...)" and leave just "not connected".
    if (props.value !== "" && !list.some((option) => option.value === props.value)) {
      list.unshift({ value: props.value, label: "Microphone (not connected)" });
    }
    return [{ value: SYSTEM_DEFAULT, label: SYSTEM_DEFAULT_LABEL }, ...list];
  };
  const labelOf = (value: string) =>
    options().find((option) => option.value === value)?.label ?? SYSTEM_DEFAULT_LABEL;
  const pick = (next: string) => {
    props.save(next === SYSTEM_DEFAULT ? "" : next);
    props.notify?.("Input device changed", labelOf(next));
  };

  const Select = (props.ui as Ui & { Select?: (select: UiSelectProps) => JSX.Element }).Select as
    | ((select: UiSelectProps) => JSX.Element)
    | undefined;

  return (
    <Row title="Input device" description={props.description}>
      {/* Right-anchored like every other settings dropdown (see ModelRow): the
          host's Select sizes itself to its label, so a right-aligned flex box
          locks its right edge - and with it the chevron - at the row's right
          edge in every state, and a longer mic name grows the control
          leftward instead of sliding the chevron. */}
      <div class="min-w-0 flex justify-end">
        <Show
          when={Select !== undefined}
          fallback={
            <props.ui.Menu
              trigger="button"
              label={labelOf(selectValue())}
              items={options().map((option) => ({
                label: option.label,
                onSelect: () => pick(option.value),
              }))}
            />
          }
        >
          {Select !== undefined ? (
            <Select
              label="Input device"
              options={options()}
              value={selectValue()}
              onChange={pick}
            />
          ) : (
            <span />
          )}
        </Show>
      </div>
    </Row>
  );
}

export function SettingsView(props: Props) {
  const value = () => props.settings.value;
  const set = <K extends keyof Settings>(key: K, next: Settings[K]) =>
    props.settings.update((draft) => {
      draft[key] = next;
      return undefined;
    });
  const shortcut = () => {
    const keys = props.keys();
    return keys.length ? (
      <props.ui.Keybind keys={keys} />
    ) : (
      <span class="text-v2-text-text-muted">Not bound</span>
    );
  };

  return (
    <Layout
      title="Dictation"
      description="Voice dictation with whisper.cpp. No audio leaves the machine."
    >
      <Row
        title="Shortcut"
        description="Change it in Settings → Shortcuts, under Dictation: record / transcribe."
      >
        {shortcut()}
      </Row>
      <Row
        title="Push-to-talk"
        description="Hold the shortcut while you talk, and let go to stop. Off: press once to start, once to stop."
      >
        <props.ui.Switch
          label="Push-to-talk"
          hideLabel
          checked={value().pushToTalk}
          onChange={(checked) => set("pushToTalk", checked)}
        />
      </Row>
      <Row title="Send automatically" description="Send the transcript as soon as it is ready.">
        <props.ui.Switch
          label="Send automatically"
          hideLabel
          checked={value().autoSend}
          onChange={(checked) => set("autoSend", checked)}
        />
      </Row>
      <Row
        title="Live dictation"
        description="The transcript updates as you talk, a final pass cleans it up"
      >
        <props.ui.Switch
          label="Live dictation"
          hideLabel
          checked={value().liveDictation}
          onChange={(checked) => set("liveDictation", checked)}
        />
      </Row>
      <InputDeviceRow
        ui={props.ui}
        value={value().inputDeviceId}
        save={(next) => set("inputDeviceId", next)}
        notify={props.notify}
        description="Which microphone to record from. System default follows your OS setting."
      />
      <TextRow
        ui={props.ui}
        title="Language"
        value={value().language}
        placeholder={DEFAULT_LANGUAGE}
        valid={isLanguage}
        save={(next) => set("language", next || DEFAULT_LANGUAGE)}
        description="A whisper language code such as en or fr, or auto to detect it (adds a short delay)."
      />
      <ModelRow
        ui={props.ui}
        value={value().model}
        save={(next) => set("model", next)}
        browse={props.browse}
        notify={props.notify}
        description={
          <>
            A preset or Custom name (downloads on first use from{" "}
            <a
              href={MODELS_URL}
              onClick={(event) => {
                event.preventDefault();
                props.system.openExternal(MODELS_URL);
              }}
            >
              Hugging Face
            </a>
            ), or a .bin from a picked folder. small.en is the CPU sweet spot.
          </>
        }
      />
    </Layout>
  );
}

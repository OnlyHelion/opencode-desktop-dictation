import { Show, createSignal, type Accessor, type JSX } from "solid-js";
import type { Persisted, System, Ui } from "@opencode/plugin/gui";
import {
  DEFAULT_LANGUAGE,
  DEFAULT_MODEL,
  MODELS_URL,
  type Settings,
  isLanguage,
  isModelSetting,
} from "./settings.ts";
import { formatSize, type ModelFile } from "./whisper.ts";

type Props = {
  ui: Ui;
  system: System;
  settings: Persisted<Settings, Settings>;
  keys: Accessor<readonly string[]>;
  // The Model row's Browse button: resolves to the .bin files in the folder the
  // user picked, or undefined when the folder dialog was cancelled. Undefined on
  // web (no ctx.desktop), where the Browse button is hidden.
  browse?: () => Promise<readonly ModelFile[] | undefined>;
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

function Row(props: { title: string; description: JSX.Element; children: JSX.Element }) {
  return (
    <div data-component="settings-row">
      <div data-slot="settings-row-copy">
        <div data-slot="settings-row-title">{props.title}</div>
        <div data-slot="settings-row-description">{props.description}</div>
      </div>
      <div data-slot="settings-row-control">{props.children}</div>
    </div>
  );
}

// A text setting saved on Enter or Apply, so a half-typed model name never triggers a download.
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

// Presets for the Model dropdown, CPU-friendly sizes. Anything else still works via Custom…:
// the saved value is free text, the dropdown is just a convenience.
const MODEL_PRESETS = [
  { value: "tiny.en", label: "tiny.en (75 MB)" },
  { value: "base.en", label: "base.en (141 MB)" },
  { value: "small.en", label: "small.en (465 MB)" },
  { value: "large-v3-turbo-q5_0", label: "large-v3-turbo-q5_0 (547 MB)" },
  { value: "medium.en", label: "medium.en (1.5 GB)" },
];
// Not a valid whisper model name (isModel rejects the ellipsis), so it can never collide.
const CUSTOM = "Custom…";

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

// Preset dropdown plus a free-text field: shown when Custom… is picked or when the saved
// value is not one of the presets, so an existing custom name never disappears from view.
// A saved value may also be an absolute path to a .bin file (via Browse…).
function ModelRow(props: {
  ui: Ui;
  value: string;
  save: (value: string) => void;
  description: JSX.Element;
  // Browse… resolves to the .bin files in the folder the user picked, or
  // undefined when the folder dialog was cancelled. The host's file dialog
  // cannot return them directly: it refuses selections over 20 MB.
  browse?: () => Promise<readonly ModelFile[] | undefined>;
}) {
  const [custom, setCustom] = createSignal(
    !MODEL_PRESETS.some((preset) => preset.value === props.value),
  );
  const [draft, setDraft] = createSignal(props.value);
  // Names and picked paths are both valid here; the dialog only ever returns paths.
  const valid = () => draft() !== "" && isModelSetting(draft());
  const saveDraft = () => {
    if (valid()) props.save(draft());
  };
  const [folderFiles, setFolderFiles] = createSignal<readonly ModelFile[]>([]);
  const [folderNote, setFolderNote] = createSignal<string | undefined>(undefined);
  // Save a picked model path at once and show it in the field, so the control
  // never keeps pointing at the old value while the pick sits unsaved.
  const browse = async () => {
    const files = await props.browse?.();
    if (files === undefined) return;
    setFolderFiles(files);
    setFolderNote(files.length === 0 ? "No .bin files in that folder." : undefined);
  };
  const pickFile = (path: string) => {
    setDraft(path);
    props.save(path);
  };
  const pick = (next: string) => {
    if (next === CUSTOM) {
      setCustom(true);
      return;
    }
    setCustom(false);
    props.save(next);
  };
  const savedIsPreset = MODEL_PRESETS.some((preset) => preset.value === props.value);
  // A saved name outside the presets becomes its own option in custom mode, so the control
  // shows it instead of falling back to the placeholder.
  const options = () =>
    custom() && !savedIsPreset
      ? [
          ...MODEL_PRESETS,
          { value: props.value, label: props.value },
          { value: CUSTOM, label: CUSTOM },
        ]
      : [...MODEL_PRESETS, { value: CUSTOM, label: CUSTOM }];
  const Select = (props.ui as Ui & { Select?: (select: UiSelectProps) => JSX.Element }).Select as
    | ((select: UiSelectProps) => JSX.Element)
    | undefined;
  return (
    <Row title="Model" description={props.description}>
      <div style={{ display: "flex", "flex-direction": "column", gap: "8px" }}>
        <Show
          when={Select !== undefined}
          fallback={
            <props.ui.Menu
              trigger="button"
              label={custom() ? CUSTOM : props.value}
              items={[
                ...MODEL_PRESETS.map((preset) => ({
                  label: preset.label,
                  onSelect: () => pick(preset.value),
                })),
                { type: "separator" },
                { label: CUSTOM, onSelect: () => pick(CUSTOM) },
              ]}
            />
          }
        >
          {Select !== undefined ? (
            <Select
              label="Model"
              options={options()}
              value={custom() ? (savedIsPreset ? CUSTOM : props.value) : props.value}
              onChange={pick}
              placeholder={CUSTOM}
            />
          ) : (
            <span />
          )}
        </Show>
        <Show when={custom()}>
          <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
            {/* The host's field fills its parent, which would push the button out of the row. */}
            <div style={{ width: "200px" }}>
              <props.ui.TextInput
                label="Model name"
                value={draft()}
                placeholder={DEFAULT_MODEL}
                onInput={setDraft}
                onSubmit={saveDraft}
                invalid={!valid()}
              />
            </div>
            <props.ui.Button variant="neutral" disabled={!valid()} onClick={saveDraft}>
              Apply
            </props.ui.Button>
            <Show when={props.browse !== undefined}>
              <props.ui.Button variant="neutral" onClick={() => void browse()}>
                Browse…
              </props.ui.Button>
            </Show>
          </div>
          {/* The .bin files of the last browsed folder: the host's file dialog
              refuses them by size, so the pick happens here instead. */}
          <Show when={folderFiles().length > 0}>
            <Show
              when={Select !== undefined}
              fallback={
                <props.ui.Menu
                  trigger="button"
                  label="Model file"
                  items={folderFiles().map((file) => ({
                    label: `${file.name} (${formatSize(file.size)})`,
                    onSelect: () => pickFile(file.path),
                  }))}
                />
              }
            >
              {Select !== undefined ? (
                <Select
                  label="Model file"
                  options={folderFiles().map((file) => ({
                    value: file.path,
                    label: `${file.name} (${formatSize(file.size)})`,
                  }))}
                  value={
                    folderFiles().some((file) => file.path === props.value)
                      ? props.value
                      : undefined
                  }
                  onChange={pickFile}
                />
              ) : (
                <span />
              )}
            </Show>
          </Show>
          <Show when={folderNote() !== undefined}>
            <span class="text-11-regular text-v2-text-text-muted">{folderNote()}</span>
          </Show>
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
        description={
          <>
            A preset, or Custom… for any whisper.cpp model from{" "}
            <a
              href={MODELS_URL}
              onClick={(event) => {
                event.preventDefault();
                props.system.openExternal(MODELS_URL);
              }}
            >
              Hugging Face
            </a>
            , named without ggml- and .bin. Downloads on first use. small.en is the speed/accuracy
            sweet spot on CPU.
          </>
        }
      />
    </Layout>
  );
}

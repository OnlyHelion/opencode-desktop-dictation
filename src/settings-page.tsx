import { For, Show, createEffect, createSignal, type Accessor, type JSX } from "solid-js";
import type { Persisted, System, Ui } from "@opencode/plugin/gui";
import {
  type BrowsedFolder,
  displayName,
  folderBaseName,
  modelFileLabel,
  pickConfirmation,
} from "./model-row.ts";
import {
  DEFAULT_LANGUAGE,
  DEFAULT_MODEL,
  MODELS_URL,
  type Settings,
  isLanguage,
  isModelSetting,
} from "./settings.ts";
import { type ModelFile } from "./whisper.ts";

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
  // Browse… resolves to the folder the user picked and the .bin files in it, or
  // undefined when the folder dialog was cancelled. The host's file dialog cannot
  // return them directly: it refuses selections over 20 MB.
  browse?: () => Promise<BrowsedFolder | undefined>;
  notify?: (title: string, description?: string) => void;
}) {
  const [custom, setCustom] = createSignal(
    !MODEL_PRESETS.some((preset) => preset.value === props.value),
  );
  const [draft, setDraft] = createSignal(props.value);
  // The last browsed folder and its .bin files, listed inline under the field.
  const [folder, setFolder] = createSignal<BrowsedFolder | undefined>(undefined);
  // What the last pick applied, as a note beside the field. A pick with no visible
  // effect is indistinguishable from a click that never landed, which is what made
  // the old floating list look broken even when it worked.
  const [picked, setPicked] = createSignal<string | undefined>(undefined);
  // Names and picked paths are both valid here; the dialog only ever returns paths.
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
    setFolder(browsed);
  };
  // Save a picked model path at once and say so, so the control never keeps
  // pointing at the old value while the pick sits unsaved.
  const pickFile = (file: ModelFile) => {
    setDraft(file.path);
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
  const savedIsPreset = MODEL_PRESETS.some((preset) => preset.value === props.value);
  // A saved name outside the presets becomes its own option in custom mode, so the control
  // shows it instead of falling back to the placeholder.
  const options = () =>
    custom() && !savedIsPreset
      ? [
          ...MODEL_PRESETS,
          { value: props.value, label: displayName(props.value) },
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
              label={custom() ? CUSTOM : displayName(props.value)}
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
                onInput={editDraft}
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
          {/* The only proof a pick landed: the field alone can look unchanged when
              the saved value already equals what was clicked. */}
          <Show when={picked() !== undefined}>
            <span class="text-11-regular text-v2-text-text-muted">{picked()}</span>
          </Show>
          {/* The .bin files of the last browsed folder, as inline rows. The host's
              file dialog refuses them by size, and its floating menu did not deliver
              a click on this host, so every file is a button of its own: no overlay
              between the user and the handler, and the row the setting already
              points at carries the app's check icon. */}
          <Show when={folder()}>
            {(browsed) => (
              <div
                style={{
                  display: "flex",
                  "flex-direction": "column",
                  // Rows keep their own width: a stretched button would centre its
                  // text, which reads as a label rather than as something to click.
                  "align-items": "flex-start",
                  gap: "6px",
                  padding: "8px",
                  border: "1px solid rgba(128, 128, 128, 0.3)",
                  "border-radius": "8px",
                }}
              >
                <span class="text-11-regular text-v2-text-text-muted">
                  {`Models in ${folderBaseName(browsed().folder)}`}
                </span>
                <Show
                  when={browsed().files.length > 0}
                  fallback={
                    <span class="text-11-regular text-v2-text-text-muted">
                      No .bin files in that folder.
                    </span>
                  }
                >
                  <For each={browsed().files}>
                    {(file) => (
                      <props.ui.Button
                        variant="neutral"
                        size="small"
                        icon={file.path === props.value ? "check" : undefined}
                        onClick={() => pickFile(file)}
                      >
                        {modelFileLabel(file)}
                      </props.ui.Button>
                    )}
                  </For>
                </Show>
              </div>
            )}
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
        notify={props.notify}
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

import {
  For,
  Show,
  createEffect,
  createSignal,
  onCleanup,
  type Accessor,
  type JSX,
} from "solid-js";
import type { Persisted, System, Ui } from "@opencode/plugin/gui";
import { type BrowsedFolder, displayName, folderBaseName, pickConfirmation } from "./model-row.ts";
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
//
// The layout is variant C of prototype-model-row.html ("Aligned master-detail"): a
// fixed-width control column with a top row (preset select + compact Browse…) and,
// below it, the folder panel. The panel is transient: it renders only between Browse…
// confirming a folder and the user dismissing it or picking a file. In every other
// state the row looks exactly as it did before Browse… was ever clicked.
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
  // The folder Browse… last confirmed, with the .bin files inside it, drawn as the
  // panel under the controls. This is transient UI, not saved state: the panel
  // renders only while this is set. Dismissing it (Escape or a click outside) or
  // picking a file clears it, and the row returns to its pre-Browse appearance -
  // the select and the Custom… field are untouched by the panel either way.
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
  // The panel's own node and the Browse… wrapper, for the outside-click test below.
  let panelEl: HTMLDivElement | undefined;
  let browseEl: HTMLSpanElement | undefined;
  // The panel is transient: while it is open, document-level listeners dismiss it
  // on Escape or on a click outside the panel. The effect re-runs when the panel
  // opens or closes and its onCleanup removes both listeners - so they only ever
  // exist while the panel is open, and are always removed when the row unmounts.
  // Escape is the only key intercepted, and it dismisses even from a focused input;
  // every other keystroke - including typing in the Custom… field - is left alone.
  createEffect(() => {
    if (folder() === undefined) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFolder(undefined);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      // Clicks inside the panel or on Browse… itself do not dismiss: Browse… re-runs
      // the folder dialog, a cancelled dialog must leave the panel exactly as it was,
      // and a confirmed folder refreshes the panel's contents in place.
      if (panelEl?.contains(target) || browseEl?.contains(target)) return;
      setFolder(undefined);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    onCleanup(() => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    });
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
    // Cancelling the folder dialog changes nothing: the panel, if open, stays as it was.
    if (browsed === undefined) return;
    // A confirmed folder opens the panel, or refreshes it when it was already open.
    setFolder(browsed);
  };
  // Save a picked model path at once and say so, so the control never keeps
  // pointing at the old value while the pick sits unsaved. The panel then closes:
  // the toast and the select's label - which shows the saved value via displayName -
  // are the confirmation, and the row returns to its clean state instead of keeping
  // a stacked panel. The highlight and check re-apply to the saved file's row
  // whenever the panel is shown again, because they compare against props.value.
  const pickFile = (file: ModelFile) => {
    setDraft(file.path);
    props.save(file.path);
    setPicked(pickConfirmation(file));
    props.notify?.("Model changed", displayName(file.path));
    setFolder(undefined);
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
      ? [...MODEL_PRESETS, { value: CUSTOM, label: CUSTOM }]
      : [
          ...MODEL_PRESETS,
          { value: props.value, label: displayName(props.value) },
          { value: CUSTOM, label: CUSTOM },
        ];
  const Select = (props.ui as Ui & { Select?: (select: UiSelectProps) => JSX.Element }).Select as
    | ((select: UiSelectProps) => JSX.Element)
    | undefined;
  return (
    <Row title="Model" description={props.description}>
      {/* Variant C's fixed-width control column. The host's control slot is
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
        {/* The top control row: the preset select, then the compact Browse… button. */}
        <div class="flex items-center" style={{ gap: "6px" }}>
          <div class="min-w-0 flex-1">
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
                  value={custom() ? (savedIsPreset() ? CUSTOM : props.value) : props.value}
                  onChange={pick}
                  placeholder={CUSTOM}
                />
              ) : (
                <span />
              )}
            </Show>
          </div>
          {/* Hidden on web, where there is no folder dialog. The wrapper is what the
              outside-click test spares (browseEl above): clicking Browse… while the
              panel is open re-runs the dialog instead of dismissing the panel. */}
          <Show when={props.browse !== undefined}>
            <span
              ref={(el) => {
                browseEl = el;
              }}
              class="flex shrink-0"
            >
              <props.ui.Button variant="neutral" onClick={() => void browse()}>
                Browse…
              </props.ui.Button>
            </span>
          </Show>
        </div>
        {/* The Custom… typed-name row sits directly under the control row, ABOVE the
            transient panel: a field dangling below an open panel read as an orphan,
            and the prototype keeps everything above the folder section. */}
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
          </div>
        </Show>
        {/* The folder panel. Every file is a full-width row - name left, size right -
            with no overlay between the user and the handler: the host's file dialog
            refuses .bin files by size, and its floating menu did not deliver a click
            on this host. The row the setting already points at carries a subtle
            accent tint and the app's check icon. The raw <button> takes the UA look
            off itself (appearance, border, background) and inherits the page font
            from the host's global button reset. */}
        <Show when={folder()}>
          {(browsed) => (
            <div
              ref={(el) => {
                panelEl = el;
              }}
              class="rounded-lg border border-v2-border-border-muted"
              style={{ padding: "6px" }}
            >
              <div
                class="text-11-regular text-v2-text-text-muted uppercase"
                style={{ "letter-spacing": "0.08em", "font-weight": 600, padding: "4px 8px 2px" }}
              >
                {`Models in ${folderBaseName(browsed().folder)}`}
              </div>
              {/* The full folder path, muted and ellipsized; the title attribute
                  carries the whole path when the column is too narrow to show it. */}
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
                    // saves from anywhere; they are simply not visible while the
                    // panel is closed, which is the point of a transient panel.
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
        {/* The only proof a pick landed: the field alone can look unchanged when
            the saved value already equals what was clicked. Right-aligned at the
            column's edge, where the prototype's saved line sits. */}
        <Show when={picked() !== undefined}>
          <span class="text-11-regular text-v2-text-text-muted" style={{ "text-align": "right" }}>
            {picked()}
          </span>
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

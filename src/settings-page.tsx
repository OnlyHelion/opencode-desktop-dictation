import { Show, createSignal, onCleanup, onMount, type Accessor, type JSX } from "solid-js";
import type { Persisted, Ui } from "@opencode/plugin/gui";
import { type Settings, cleanDeviceLabel, dedupeAudioInputs } from "./settings.ts";

type Props = {
  ui: Ui;
  settings: Persisted<Settings, Settings>;
  keys: Accessor<readonly string[]>;
  // The host's toast, so every device pick says so on screen: clicking Apply
  // with no feedback left the user unable to tell a saved change from a dead
  // click.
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

// The Input device dropdown's "System default" entry. The setting stores ""
// for the system default mic, but the host's Select treats an empty option
// value as "no selection" and renders the closed control empty, so the entry
// rides a sentinel that can never collide with a deviceId (enumerated device
// ids are opaque strings; the underscores make a collision implausible). The
// row maps the sentinel back to "" on save and back on display.
const SYSTEM_DEFAULT = "__system_default__";
const SYSTEM_DEFAULT_LABEL = "System default";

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
      {/* Right-anchored like every other settings dropdown: the host's Select
          sizes itself to its label, so a right-aligned flex box locks its right
          edge - and with it the chevron - at the row's right edge in every
          state, and a longer mic name grows the control leftward instead of
          sliding the chevron. */}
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
      description="Voice dictation with Parakeet. No audio leaves the machine."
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
        description="Not active yet: the transcript arrives after you stop speaking. This toggle is kept for a future live-dictation update and does nothing for now."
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
    </Layout>
  );
}

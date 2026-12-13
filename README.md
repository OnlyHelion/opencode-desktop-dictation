# opencode-voice-dictation

<a href="https://opencode.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-works-with-a-dark-20.svg">
    <img alt="Works with OpenCode" src="https://opencode.ai/brand/badges/opencode-works-with-a-light-20.svg" height="20">
  </picture>
</a>

Offline voice dictation and speech to text for the [OpenCode](https://opencode.ai) Desktop app on
Windows and macOS. Recognition is fully local - [Parakeet TDT 0.6b v3](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models)
decoded by [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) at roughly 27x realtime on CPU - so
no audio leaves your machine.

![Mock of dictating a message into the OpenCode prompt](assets/demo.gif)

- No audio leaves the machine: everything runs locally on it.
- Push-to-talk, live dictation and auto-send options.
- One fixed model covering 25 European languages; nothing to configure.
- Desktop app only. It does not run in the terminal UI.

## Requirements

- Windows 10 version 1803 or later, or macOS 11 or later (Apple Silicon or Intel) - the system
  `tar` unpacks the downloads, and macOS always ships `/usr/bin/tar`
- OpenCode Desktop 2.2.5 or later
- Nothing else: on first dictation the sherpa-onnx runtime (roughly 28-34 MB by platform and
  architecture) and the Parakeet speech model (~487 MB) are each downloaded once behind a
  confirmation dialog, checksum-verified against the release's reported digest, and extracted
  into the plugin's per-user app data: `%LOCALAPPDATA%\opencode-dictation` on Windows or
  `~/Library/Application Support/opencode-dictation` on macOS, each with a `sherpa` (runtime)
  and `models` subdirectory.

## Install

Latest from the default branch:

```bash
opencode plugin add github:OnlyHelion/opencode-voice-dictation
```

Or a pinned release - name the git tag of the version you want ([all releases](https://github.com/OnlyHelion/opencode-voice-dictation/releases); the newest is `v0.7.0`):

```bash
opencode plugin add github:OnlyHelion/opencode-voice-dictation#v0.7.0
```

Both stay on the version they installed until you run `opencode plugin update`. To move with the
branch or a semver range instead - so OpenCode checks for updates on startup and every 24 hours -
install with `#main` or `#semver:^0.7`.

Then restart Desktop. To load from a local checkout instead, put the repo's absolute path in the `plugins`
list of `~/.config/opencode/opencode.jsonc`.

## How to dictate

Press `Ctrl+D` on Windows or `Cmd+D` on macOS to start recording, and again to stop. A plain `Enter`
also stops, and so does clicking the status pill; in push-to-talk, letting go of the shortcut stops.
During the final pass, `Enter` is held back so the finished transcript is what sends. The transcript
is inserted at the cursor.
With **Live dictation** on, words appear as you speak instead (see [Live dictation](#live-dictation)).
Change the key in **Settings → Shortcuts**.

While recording, a status pill above the composer shows the elapsed time (`Listening m:ss`) and turns to
`Transcribing…` while the final pass runs; runtime and model downloads show `Downloading…`. The first
recording also shows a one-time **Dictation settings** pill. Recordings stop at 5 minutes.

## Dictation settings

Open **Settings → Dictation**.

| Setting            | Default            | What it does                                                                                                        |
| ------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Shortcut           | `Ctrl+D` / `Cmd+D` | Change it in **Settings → Shortcuts**, under Dictation: record / transcribe.                                        |
| Push-to-talk       | Off                | Hold the shortcut while you talk, and let go to stop. Off: press once to start, once to stop.                       |
| Send automatically | Off                | Send the transcript as soon as it is ready.                                                                         |
| Live dictation     | Off                | Show words as you speak: they land at your cursor and refine when you stop (see [Live dictation](#live-dictation)). |
| Input device       | System default     | Which microphone to record from. System default follows your OS setting.                                            |

## How offline recognition works

- A spawned `sherpa-onnx-offline` process (`.exe` on Windows) runs the Parakeet model over the WAV. There is no model
  picker and no language setting - the model covers 25 European languages and detects the language
  from the audio.
- Recordings stop at 5 minutes. The engine decodes audio reliably up to roughly 400 s (395 s decodes;
  405 s crashes), so the cap keeps every recording inside what the model handles. A full 5-minute
  recording decodes in roughly 18 s worst case on CPU; the final pass has a 120 s timeout. Engine
  failures (crash, timeout, missing install) surface as toast messages quoting the failure.
- Digital silence decodes to empty text, which shows as a **No speech detected** toast instead of garbage.
- Recordings pass through a fixed x8 input gain before transcription, so the engine's effective sensitivity
  floor is roughly 8x lower and soft words transcribe. Words below that floor can still be dropped - the
  floor depends on the surrounding audio.
- Engine memory scales with recording length (a bounded high-water mark; worst case around 7-8 GB peak
  on near-cap decodes) and is released within about two minutes of idle, stop or cancel.
- If OpenCode is hard-killed or crashes, a watchdog (a named pipe on Windows, a FIFO on macOS) kills
  the live server's engine with it - no orphan process holding RAM. The one-shot CLI engine is
  bounded by its decode timeout instead.

## Live dictation

With the **Live dictation** toggle on, words appear while you speak: a live draft grows in the
composer every couple of seconds, and the final pass after you stop refines it.

- **Words land at your cursor.** The default flow appends at the end of the prompt; click a gap in
  existing text first (between sessions, or before starting) and the words go there instead.
- **The draft only grows.** Words already placed are never rewritten mid-session - the engine's
  later corrections wait for the final pass. When you stop, the final pass replaces the draft in
  place, or repairs the placed words in place when they form one block; if your edits broke or
  scattered that block, the words stay exactly where they were placed.
- **Your edits win.** Type or delete mid-dictation and the words keep flowing at your cursor;
  nothing you wrote is ever undone. Clearing the box ends the whole session on the spot (an empty
  box is deliberate silence); switching chat sessions stops the writing, and a notice says which
  happened.
- **Cancel** (Escape, the Cancel pill, or the palette command) restores the pre-dictation text
  exactly - as long as you have not edited; once you have, your text stays.

## Why local, in-app dictation

- **Private and offline.** Cloud speech-to-text services and dictation apps ship your audio
  somewhere; this plugin never does. Recognition runs in a local `sherpa-onnx` process on your machine.
- **In-app, not system-wide.** Words land in the OpenCode Desktop prompt at your cursor - a
  Wispr Flow-style experience inside OpenCode, without a system-wide app, a subscription or an
  extra install. It complements system-wide dictation tools (including OpenCode's own hex app)
  instead of replacing them.
- **Honest limits.** Windows and macOS; Desktop app only, no terminal UI; one fixed model (25 European
  languages, detected from the audio); recordings capped at 5 minutes. macOS support is
  CI-smoke-tested on Apple Silicon; real-world use unverified.

## Credits

Based on [qonto/opencode-dictation](https://github.com/qonto/opencode-dictation) by
[Qonto](https://github.com/qonto), MIT licensed. Windows and macOS support, the Parakeet (sherpa-onnx)
engine, and live dictation were added in this project.

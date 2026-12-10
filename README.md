# opencode-dictation

Local voice dictation for the [OpenCode](https://opencode.ai) Desktop app on Windows.

![Dictating a message into the OpenCode prompt](assets/demo.gif)

- No audio leaves the machine.
- One fixed speech model: [Parakeet TDT 0.6b v3](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models),
  decoded by [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) at roughly 27x realtime on CPU.
- Push-to-talk and auto-send options.
- Desktop app only. It does not run in the terminal UI.

## Requirements

- Windows 10 version 1803 or later (the system `tar` unpacks the downloads)
- OpenCode Desktop 2.2.5 or later
- Nothing else: on first dictation the sherpa-onnx runtime (~27 MB) and the Parakeet speech model
  (~465 MB) are each downloaded once behind a confirmation dialog, checksum-verified against the
  release's reported digest, and extracted into `%LOCALAPPDATA%\opencode-dictation\sherpa` and
  `%LOCALAPPDATA%\opencode-dictation\models`.

## Install

```bash
opencode plugin add github:OnlyHelion/opencode-voice-dictation
```

Then restart Desktop. To load from a local checkout instead, put the repo's absolute path in the `plugins`
list of `~/.config/opencode/opencode.jsonc`.

## Usage

Press `Ctrl+D` to start recording, and again to stop. A plain `Enter` also stops, and
so does clicking the status pill; in push-to-talk, letting go of the shortcut stops. During the final pass,
`Enter` is held back so the finished transcript is what sends. The transcript is inserted at the cursor.
Change the key in **Settings → Shortcuts**.

While recording, a status pill above the composer shows the elapsed time (`Listening m:ss`) and turns to
`Transcribing…` while the final pass runs; runtime and model downloads show `Downloading…`. The first
recording also shows a one-time **Dictation settings** pill. Recordings stop at 10 minutes.

## Settings

Open **Settings → Dictation**.

| Setting            | Default        | What it does                                                                                                |
| ------------------ | -------------- | ----------------------------------------------------------------------------------------------------------- |
| Shortcut           | `Ctrl+D`       | Change it in **Settings → Shortcuts**, under Dictation: record / transcribe.                                |
| Push-to-talk       | Off            | Hold the shortcut while you talk, and let go to stop. Off: press once to start, once to stop.               |
| Send automatically | Off            | Send the transcript as soon as it is ready.                                                                 |
| Live dictation     | Off            | Not active in this version; the toggle is kept for a future remake (see [Live dictation](#live-dictation)). |
| Input device       | System default | Which microphone to record from. System default follows your OS setting.                                    |

## How it works

- The whole recording is transcribed in one final pass after you stop: a spawned `sherpa-onnx-offline.exe`
  process runs the Parakeet model over the WAV. There is no model picker and no language setting - the
  model covers 25 European languages and detects the language from the audio.
- Digital silence decodes to empty text, which shows as a **No speech detected** toast instead of garbage.
- The final pass has a 120 s timeout; the 10-minute recording cap decodes in roughly 25-30 s worst case on
  CPU. Engine failures (crash, timeout, missing install) surface as toast messages quoting the failure.

## Live dictation

Live dictation - incremental drafts while you speak - was removed in this version: the transcript now
arrives after you stop speaking. The settings toggle stays as an inert placeholder for a future remake.

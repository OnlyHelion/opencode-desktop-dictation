# opencode-dictation

Local voice dictation for the [OpenCode](https://opencode.ai) Desktop app on macOS and Windows.

![Dictating a message into the OpenCode prompt](assets/demo.gif)

- No audio leaves the machine.
- Works with any [whisper.cpp](https://github.com/ggml-org/whisper.cpp) model.
- Push-to-talk and auto-send options.
- Desktop app only. It does not run in the terminal UI.

## Requirements

- OpenCode Desktop 2.2.5 or later
- macOS: whisper.cpp:

```bash
brew install whisper-cpp
```

- Windows: nothing to install. The official whisper.cpp CPU build is downloaded, checksum-verified, and
  extracted on first dictation into `%LOCALAPPDATA%\opencode-dictation\bin`.

## Install

```bash
opencode plugin add github:OnlyHelion/opencode-dictation
```

Then restart Desktop. To load from a local checkout instead, put the repo's absolute path in the `plugins`
list of `~/.config/opencode/opencode.jsonc`.

## Usage

Press `⌘D` (macOS) or `Ctrl+D` (Windows) to start recording, and again to stop. A plain `Enter` also stops, and
so does clicking the status pill; in push-to-talk, letting go of the shortcut stops. During the final pass,
`Enter` is held back so the cleaned transcript is what sends. The transcript goes into the prompt. Change the
key in **Settings → Shortcuts**.

While recording, a status pill above the composer shows the elapsed time (`Listening m:ss`) and turns to
`Transcribing…` while the final pass runs; model and runtime downloads show `Downloading…`. The first
recording also shows a one-time **Dictation settings** pill. Recordings stop at 10 minutes.

## Settings

Open **Settings → Dictation**.

| Setting            | Default    | What it does                                                                                                                                                        |
| ------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Push-to-talk       | Off        | Hold the shortcut while you talk, and let go to stop. Off: press once to start, once to stop.                                                                       |
| Send automatically | Off        | Send the transcript as soon as it is ready.                                                                                                                         |
| Live dictation     | Off        | Transcribe while you speak; text updates as you talk. The final pass cleans up boundaries.                                                                          |
| Language           | `en`       | A whisper language code such as `fr`, or `auto` to detect it (adds a short delay).                                                                                  |
| Model              | `small.en` | Preset dropdown, or **Browse…** to a folder of [whisper.cpp models](https://huggingface.co/ggerganov/whisper.cpp/tree/main) (`.bin` files). Downloads on first use. |

## How it works

- The mic stream is tapped while you record. With live dictation on, a resident `whisper-server` transcribes
  short overlapping chunks while you speak and the composer text updates live.
- When you stop, a final pass over the whole recording replaces that draft, so chunk seams do not leak into the
  text. Without live dictation, the recording is transcribed in a single pass after you stop.
- The resident server exits about two minutes after the last chunk.

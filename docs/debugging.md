# Debugging the plugin in OpenCode Desktop (Windows)

Where each half of the plugin logs, how reloads work, and how to read the host's UI code.
Learned on Desktop 2.4.5.

## Logs

| What                                                | Where                                                                                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Window side (`setup`, `console.*`)                  | `%APPDATA%\ai.opencode.desktop\logs\<YYYYMMDDTHHMMSS>\renderer.log`. The newest folder is the current run; `main.log` and `crash.log` sit next to it. |
| OpenCode server (plugin loads and reloads, run ids) | `%USERPROFILE%\.local\share\opencode\log\opencode.log`                                                                                                |
| Main side `ctx.log.write`                           | Lands in neither file. Don't use it as evidence that code ran.                                                                                        |

- `renderer.log` records objects one level deep: an `Error` with a `cause` prints as
  `[object Object]`. To see a defect, log a string: walk the `err.cause` chain and join
  each `message`.
- The toast "Desktop IPC handler failed" is Desktop's IPC client hiding a crash. The real
  error is on `err.cause`.

## Transcription diagnostics

Temporary diagnostics for the trailing-word bug (transcripts occasionally gain a stray
"you" at the end). Every whisper-cli run keeps its audio, and every transcription
appends the raw model output to a log, so a repro can be replayed by hand. Best
effort and bounded; it never blocks dictation.

| Artifact         | Where                                                                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Debug dir        | `%LOCALAPPDATA%\opencode-dictation\debug`; override with `OPENCODE_DICTATION_DEBUG_DIR`.                                                                                                                   |
| `transcribe.log` | One entry per CLI run (label, duration, exit code, model, language, kept WAV path, raw stdout/stderr, parsed text) plus one entry per live-chunk server result. Rotates to `transcribe.log.old` past 8 MB. |
| `*.wav`          | The last 20 recordings kept, named `<timestamp>-<label>.wav` (`final` = final pass, `chunk` = live-chunk CLI fallback).                                                                                    |

The window-side companion line ("final pass empty; kept live draft") lands in
`renderer.log` (see Logs above); together they show whether a stray word came
from the final pass or survived from a live chunk.

Replaying a kept WAV by hand, with the same flags the final pass uses:

```text
whisper-cli.exe -m <model .bin path> -f <kept .wav> -l <language> -np -nt -t 16
```

The log and WAVs contain dictation audio and text. This is temporary diagnostic
code (`src/debuglog.ts` plus its call sites in `whisper.ts` and `gui.tsx`):
remove it once the bug is confirmed and fixed.

## Reloads

- Writing `dist/gui-experimental.cjs` hot-reloads the window side.
- The server-side plugin reloads separately when its watcher sees a git change, such as
  a commit. Until then a new Ipc method fails with "no method '<name>'". Commit, or
  restart Desktop, before testing a new method.

## Host limits that shaped the code

- `desktop.pick` refuses selected files over 20 MB, which rules out every whisper model.
  So Browse picks a folder and main lists its `.bin` files.

## Reading the host's UI

- The Desktop bundle is
  `%LOCALAPPDATA%\Programs\ai.opencode.desktop\resources\app.asar`. Search it with
  `rg -ao "<pattern>.{0,200}" <path>`. The CSS selectors use `data-component=<name>`.
- Settings-dialog rules found there, and how the code works around them:
  - `select-v2-root` and `button-v2` get `width: fit-content`.
  - `Button` drops an inline `style` but merges `class`. That's why
    `src/settings-page.tsx` injects a stylesheet with `!important`.
  - `[data-component=settings-row][data-align=start]` pins a row's title to the top.

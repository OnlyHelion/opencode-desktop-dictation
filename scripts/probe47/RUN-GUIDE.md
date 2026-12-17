# probe47 run-guide — host-capability probes for the dictation Psychoscript rewrite

Ticket #47 (spec #45). Throwaway probe plugin: it answers the spec's
verify-on-machine list on Windows. It is NOT the product plugin and lives
outside the product folder.

- **Runnable probe folder**: `C:\Users\tonyc\AppData\Local\Temp\opencode\dictation-26-notes\probe47\`
- **Evidence file**: `...\probe47\findings\evidence.log` (the probe appends to it; you do not edit it)
- **Repo copy** (run-guide + reusable pure pieces): `scripts/probe47/` in `OnlyHelion/opencode-desktop-dictation`
- **Host**: OpenCode Desktop at `C:\Users\tonyc\AppData\Local\Programs\ai.opencode.desktop\opencode-desktop.exe`
  (shell 1.1.1, bundled OpenCode platform 2.6.1 — the probe reports the runtime contract version itself).

## Before you start

1. **The probe needs a Desktop restart.** Quit Desktop completely (window close is
   not enough — quit from the tray/menu). Any agent session running inside Desktop
   dies with it, so finish ongoing agent work first.
2. No config changes: `--plugin-dir` loads the probe for one launch without asking
   for trust approval. Your global `opencode.jsonc` plugin entry stays as-is.
3. Optional extra check (Desktop **closed**): run

   ```powershell
   & "C:\Users\tonyc\AppData\Local\Programs\ai.opencode.desktop\opencode-desktop.exe" --write-plugin-types "$env:TEMP\probe47-types"
   ```

   It prints `contract <ver>` (the contract this app implements) and exits. If the
   flag is unrecognized and the app launches instead, close it and carry on — the
   probe reports the same version at startup anyway.

## Launch

```powershell
& "C:\Users\tonyc\AppData\Local\Programs\ai.opencode.desktop\opencode-desktop.exe" --plugin-dir "C:\Users\tonyc\AppData\Local\Temp\opencode\dictation-26-notes\probe47"
```

Open any session in any workspace. The probe's window half then auto-runs three
things and logs them to `evidence.log`:

- **[P0]** environment banner: host contract version, app version, log dirs
- **[P4]** Contracts probe: window -> app function liveness (`ping`, `asyncPing`)
- **[P3]** WebSocket loopback: the app half spawns `echo-server.js` (plain Node)
  on a free loopback port and round-trips binary frames (100 B / 300 B / 70 000 B)
  plus a text frame

Wait ~10 seconds, then open `findings\evidence.log` and confirm those three
blocks are there before doing the steps below.

## Command sequence

Open the command palette (or type `/` in the composer for the slash forms) and run
these in order. After each step, glance at `evidence.log` (run
`Probe47: flush pending findings` to force a flush — otherwise lines flush on
quit and after the ws-loopback test).

### P1 — keybinds while the composer has focus

1. Palette: `Probe47: log effective keybinds` — `toggle="mod+d"` (or similar)
   means the bind string parsed; `null` means it did not.
2. Click into the composer, type `abc`, press **Ctrl+D**. Observe two things:
   - does the `d` reach the composer (composer text grows to `abcd`) or is it
     swallowed by the chord?
   - `evidence.log` gains a `[P1] toggle #1: composerFocused=...` line.
3. With the composer focused, press **F8** — it should NOT fire (unmodified
   chords fire only unfocused unless `editable`). Click outside any field
   (e.g. the session timeline), press **F8** — it SHOULD fire. Both outcomes
   land in `evidence.log`.

### P1b — bare Enter/Escape binds (ticket #48's stop/cancel form)

The product stops with a bare `Enter` bind and cancels with a bare `Escape`
bind (`editable: true`, `hidden: true`, declining the key when no session is
active). The 2026-12-17 real-host round never saw either fire — consistent
with the lowercase spellings not parsing (the contract's key tables spell
special keys capitalized). The probe registers BOTH spellings (`enter`,
`Enter`, `escape`, `Escape`) as hidden commands at once and answers four
questions in one run: does each spelling parse, does it fire with the
composer focused, does it fire unfocused, and what does the host do with a
declined key.

1. Palette: `Probe47: log effective keybinds` — the four bare binds show
   `effective="..."` or `null` (null = the bind string did not parse).
2. Click into the composer, type `abc`, press **Enter**. Which spellings
   fire lands in `evidence.log` (`[P1b] enter-lower ... fired` /
   `enter-cap ... fired` — both firing means a case-insensitive parser).
   Unarmed (the default), the declined key should still reach the composer
   (the text grows or the line breaks — whatever the host default is).
3. Press **Escape**: the same two questions.
4. `Probe47: arm bare-key test (toggle)` (now armed), repeat 2–3: the binds
   handle the key — the composer must NOT receive it.
5. Click outside any field (e.g. the session timeline), repeat 2–3: the
   unfocused firing (plain chords fire unfocused even without `editable`).
6. Report: which spellings parsed, fired focused, fired unfocused, and
   declined/handled correctly. The product adopts whichever spelling the
   evidence picks.

### P2 — microphone capture (the human-click part)

1. Palette: `Probe47: start mic capture` (slash: `/p47start`). **Watch for a
   permission prompt**: Windows may show a mic-consent dialog, or the capture may
   just fail. Note in your own words (or just observe) which happened and when.
   - If a prompt appears: allow it, keep speaking, continue.
   - To test the **decline** path later: Settings > Privacy & security >
     Microphone > turn OFF "Let desktop apps access your microphone", re-run
     `/p47start`, and watch what `evidence.log` says (null handle? throw? hang?).
     Turn it back on afterwards.
2. Speak for ~5 seconds. The pill above the composer shows `probe47: recording`
   and `evidence.log` gains `[P2] level(...)` lines every ~500 ms — these are the
   `Level` signal values (the spec's live-meter question).
3. Palette: `Probe47: stop mic capture and analyze the buffer` (slash: `/p47stop`).
   `evidence.log` gains the delivered WAV facts: RIFF header fields (sample rate,
   channels, bit depth, data size) plus peak/RMS/duration of the PCM payload.
4. Repeat with raw PCM: `/p47start fmt=pcm16`, speak, `/p47stop`.
5. Cancel path: `/p47start`, speak briefly, `Probe47: cancel mic capture`
   (slash: `/p47cancel`).
6. Auto-stop semantics: `Probe47: capture with maxSeconds=<n> (input, default 2)`
   — input `2` in the palette prompt if asked. Do not stop it; after ~3.5 s the
   log says whether `Recording()` went false on its own and whether `StopAsync`
   still returns the buffer.
7. Sample-rate clamping: `Probe47: sample-rate clamp probe (requests
   1000/44100/99999 Hz, 1s each - speak nothing)` — three short captures; the
   delivered sample rates show the clamp bounds (expected 8000/44100/48000).

### P5 — session-change detection

1. `/p47start`, say a few words (capture active).
2. Click another session tab (or open a new one). `evidence.log` gains
   `[P5] RoutedChanged: from=... to=...` — that signal is the detection mechanism.
3. `/p47stop`. The capture survived the switch; the stop analysis still runs.
   (Switch back and forth once more to watch `Sessions.Changed` noise.)

### P3/P4 extras

- `Probe47: Contracts liveness probe (window -> app)` — re-runs the ping probe.
- `Probe47: WebSocket loopback binary round-trip` — re-runs the ws test; the
  result object arrives through a shared `Store.Memory` (cross-half store fact).
- `Probe47: spawn a 120s sleeper (auto-kill check...)` — spawns a sleeper tied to
  this window. When you close the window/quit at the end, the host should kill it
  (verify in the teardown check below).

### P4c — ticket #48 round 5 (one command, one launch)

Ticket #48's record-then-transcribe path now runs on a shared-Store handoff
instead of the async Contracts hop, and its chunked passes must survive the
host's 250 ms guard ("The program ran longer than 250 ms without awaiting.").
P4c answers all four open questions in one sequence:

1. Palette: `Probe47: P4c sequence (ticket #48 round 5: globals, guard,
   handoff)` (slash: `/p4c`). It runs, in order:
   - **(a) globals**: the window half's own `setTimeout`/`task.*`/`console`
     facts, then the app half's — read through the sync contract hop. This
     settles which yield rung the app half's chunked passes can use.
   - **(d) Store handoff**: a small ping and then a ~1 MB payload through
     `p4c-req`/`p4c-res` with `Changed` watchers on both sides — delivery
     latency and checksum integrity. This is the transport the product runs
     on; the megabyte case is its recording scale.
   - **(b) guard semantics**: the app half runs a ~300 ms **busy** stretch
     (no await), then a **macrotask-yield** loop, then a **microtask-yield**
     loop (10 chunks of ~30 ms each). Between variants the window pings the
     app half, so a kill localizes to the variant that caused it.
   - **(c) contract liveness**: sync + async pings after the guard probes.
2. Wait ~30 s (the guard variants bound at 6 s each), then read
   `evidence.log`. The readings:
   - busy dies + macro survives + micro survives → the guard is
     per-stretch ("without awaiting" = one synchronous block).
   - busy dies + macro survives + micro dies → cumulative: microtask awaits
     do NOT reset it; macrotasks do. (The product's yield ladder already
     prefers macrotasks; this confirms the microtask rung is only a last
     resort.)
   - busy survives → this pattern does not trigger the guard in this half.
3. Optional, **last**: `Probe47: P4c window-side busy stretch (RUN LAST -
   may end the session)` — the WINDOW half's own reading of the guard. If
   the guard kills the window, the session ends; everything before it is
   already flushed, and the missing `SURVIVED` line is the evidence.

### P6 — set-model-then-prompt (posts a REAL prompt)

1. Open (or create) a **throwaway session** — the agent will answer it.
2. Palette: `Probe47: set composer model (input: providerId/modelId, empty =
   first catalog entry)` — run it with empty input to take the first catalog
   entry, or type e.g. `anthropic/claude-...`. `evidence.log` shows
   `Composer.Model()` before/after.
3. Palette: `Probe47: POST a real prompt` — posts
   `{ prompt: { text: "probe47 model check - reply with exactly: ok" } }` to
   `/api/session/<routed>/prompt` and logs the HTTP answer, then re-reads the
   session's `providerId`/`modelId` 2 s later: if they match the SetModel target,
   the set-model-then-prompt route works.

## Where the evidence lives

| What                           | Where                                                                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Probe evidence (all questions) | `C:\Users\tonyc\AppData\Local\Temp\opencode\dictation-26-notes\probe47\findings\evidence.log`                                                  |
| Plugin console lines           | the probe also `console.log`s every line (visible in the app's plugin console / log dir reported by the `[P0] env:` banner)                    |
| OpenCode server log            | `%USERPROFILE%\.local\share\opencode\log\opencode.log`                                                                                         |
| App log dir (this build)       | reported by the `[P0] env:` banner (`App.LogsDir()`); the old `%APPDATA%\ai.opencode.desktop\logs` tree is from the previous Electron-era host |

## Teardown

1. Run `Probe47: flush pending findings`, then quit Desktop completely.
2. Orphan check (the echo server and the sleeper must be gone):

   ```powershell
   Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match "echo-server|Start-Sleep 120" } | Select-Object ProcessId, CommandLine
   ```

   Empty output = both died (echo server: killed by the probe; sleeper: killed by
   the host when its half went away — the spec's auto-cleanup guarantee).

3. Tell the agent the run is done; it reads `evidence.log` from disk.

## If something fails to load

- Plugin not in the palette / nothing logged: check the server log
  (`opencode.log`) for `probe47` lines; a contract mismatch or capability error
  shows there. The manifest targets contract `1.21`; a host older than that
  (same major) still loads with one console warning.
- `--plugin-dir` seems ignored: make sure Desktop was fully quit first (the flag
  applies to one launch only).
- Mic commands do nothing: check the Windows privacy setting (see P2 step 1).
  `--plugin-dir` launches "without asking" per the docs (no trust/capability
  prompt); if capture still fails, the privacy setting is the first thing to
  check, then the server log for capability errors.

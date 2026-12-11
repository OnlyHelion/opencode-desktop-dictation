# AGENTS.md - opencode-dictation

OpenCode Desktop GUI plugin, Windows-only, Parakeet TDT 0.6b v3 via sherpa-onnx. No TUI part, no LLM.

## Key invariants

- `src/gui.tsx` is bundled by Vite into `dist/gui-experimental.cjs`, which is
  committed: OpenCode installs the plugin from Git without building it. Rebuild
  and commit it with every source change.
- No `build`, `prepare`, `prepack` or install scripts: they break OpenCode's Git
  install (anomalyco/opencode#49704).
- `setup` runs in each window: recording (`getUserMedia`, WAV encoding) lives
  there. `main` runs in the Electron main process: file, network and
  `sherpa-onnx` engine work lives there.
- The Ipc id must start with the package name: `opencode-dictation.parakeet`.
- Windows-only: `Plugin.define` gates on `os: ["windows"]`; there are no macOS
  code paths. Desktop's PATH is minimal, so the engine binary
  (`sherpa-onnx-offline.exe`) is looked up in the managed runtime dir
  (`%LOCALAPPDATA%\opencode-dictation\sherpa`, auto-downloaded from the pinned
  sherpa-onnx release and checksum-verified) first, then PATH. The fixed
  Parakeet model bundle lives in `%LOCALAPPDATA%\opencode-dictation\models` -
  deliberately NOT the legacy whisper runtime dir (`...\bin`).
- Settings live in plugin storage (`Store.global`) and are edited in Settings →
  Dictation. `opencode.jsonc` options are not read. The engine is one fixed
  bundle: the window passes only the recording on each Ipc call - there is no
  model or language to pass.

## Scripts

```bash
npm install
npm run test       # node --test
npm run bundle     # vite build -> dist/gui-experimental.cjs
npm run check      # lint (oxlint) + fmt check (oxfmt) + typecheck
npm run fmt:fix    # format with oxfmt
```

`.githooks/pre-commit` runs check, test and bundle, and fails when `dist/` is out
of date. Enable it once per clone: `git config core.hooksPath .githooks`. CI
(`.github/workflows/ci.yml`) runs the same checks on every push and PR.

The hook checks the working tree, not the index. For a partial commit, stash the
rest first: `git stash push --keep-index`.

## Try it locally

Put the repo's absolute path in the `plugins` list of
`~/.config/opencode/opencode.jsonc`. Desktop loads the working tree: run
`npm run bundle`, then restart Desktop after each change.

When something fails in Desktop (a toast, no transcript, a layout bug), read
`docs/debugging.md` first: log locations, reload behaviour and host CSS.

## Agent skills

### Issue tracker

GitHub Issues on `OnlyHelion/opencode-voice-dictation` (the project's own repo; migrated from the fork 2026-12-10, spec = issue #1). `origin` is the new repo, but bare `gh` here still resolves to the old fork, so always pass `--repo OnlyHelion/opencode-voice-dictation` explicitly. See `docs/agents/issue-tracker.md`. Active work: v0.6.1 - issue #28 (live words stop mid-session; tick-decision diagnostics shipped in v0.6.0, renderer.log is the evidence); context: `docs/ledgers/live-dictation-remake.md` (released 2026-12-11).

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

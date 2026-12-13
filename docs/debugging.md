# Debugging the plugin in OpenCode Desktop

Where each half of the plugin logs, how reloads work, and how to read the host's UI code.
Learned on Desktop 2.4.5 on Windows: every path below is a Windows one; the macOS
Desktop log and bundle locations are unverified.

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

## Reloads

- Writing `dist/gui-experimental.cjs` hot-reloads the window side.
- The server-side plugin reloads separately when its watcher sees a git change, such as
  a commit. Until then a new Ipc method fails with "no method '<name>'". Commit, or
  restart Desktop, before testing a new method.

## Reading the host's UI

- The Desktop bundle is
  `%LOCALAPPDATA%\Programs\ai.opencode.desktop\resources\app.asar`. Search it with
  `rg -ao "<pattern>.{0,200}" <path>`. The CSS selectors use `data-component=<name>`.
- The bundle embeds the host's UNMINIFIED Solid.js source (readable,
  `\r\n`-escaped): component behaviour can be read directly, not inferred
  from minified output (verified on Desktop 2.4.5). The plugin-facing API
  surface is `node_modules/@opencode/plugin/dist/gui/host-apis.d.ts`.
- The settings page REPLICATES the host's settings markup (class names and
  `data-component` attributes; see `src/settings-page.tsx`) instead of
  overriding its CSS - the stylesheet-injection precedent was removed with
  the whisper-era port (fea223f). Element-level DOM access now exists too
  (`src/composer-follow.ts`, issue #29): the host's `data-component`
  selectors via querySelector, a ResizeObserver and scroll/wheel/touchmove
  listeners - all behind null guards that degrade to a silent no-op on
  drift. `src/gui.tsx` touches the host only through the plugin API and
  window-level key listeners.

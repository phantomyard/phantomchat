# PhantomChat Desktop (Electron)

> **Retired.** The desktop app now ships from the phantombot repository. The
> Electron workflows were removed from this one and PR checks no longer cover
> this code, so the release and signing steps below are history. The last
> release, `phantomchat-v1.1.158`, stays published to move old installs over.
> See [RELEASE.md](RELEASE.md).

Reference for the Electron desktop app — development, packaging, releases,
channels and installation. Part of issue #150; the web/PWA build is
unaffected and continues to deploy via GitHub Pages (`docs/RELEASE.md`).

## Architecture

- `electron/main.ts` — main process. Serves the packaged frontend through a
  private `app://` protocol (standard + secure, so the renderer gets a real
  origin). Its files come from the pinned live PWA origin, with a local copy for
  offline launches: see "Thin shell" below.
- `electron/preload.ts` — contextIsolation preload exposing exactly one
  narrow typed API, `window.phantomchatDesktop` (version, platform,
  https-only `openExternal`). No other IPC surface exists.
- `electron/desktopIntegration.ts` — AppImage menu integration
  (`phantomchat --install` / `--uninstall`).
- `electron/build.mjs` — esbuild bundling of main/preload + strict CSP
  generation (inline boot-splash scripts are pinned by sha256 hash at build
  time; no `unsafe-inline` for scripts).
- `electron-builder.yml` — Linux x64 AppImage/`.deb`, separate macOS Apple
  Silicon and Intel DMGs, and separate Windows x64 and ARM64 installers.

Security posture: `contextIsolation: true`, `nodeIntegration: false`,
`sandbox: true`, permissions default-deny (only microphone, camera and
notifications are granted, and only to the app's own `app://` pages; see
`electron/permissions.ts`), navigation away from `app://`
blocked, window creation denied, https links handed to the OS browser, CSP
enforced on every `app://` response.

## Development

```bash
pnpm install
pnpm run app:dev          # vite dev server + electron window (hot reload)
pnpm run app:start        # shell built and run unpackaged; it loads the live PWA
pnpm run typecheck:electron
```

## Packaging

### Linux

```bash
pnpm run app:build        # electron bundle + phantombot host + AppImage/.deb/.rpm into release/<version>/
pnpm run app:pack         # same but unpacked dir only (faster iteration)
```

Targets: x64 **AppImage**, **.deb** and **.rpm** (Snap and Flatpak stay out
of scope). The rpm build needs `rpmbuild` on the machine: `sudo apt install
rpm` (Ubuntu/Debian). Artifacts are unsigned (acceptable on Linux) and
always ship with `SHA256SUMS.txt`.

The app ships no frontend, so there is no build number to bake into a local
package: the version shown in the app is the live PWA's. `APP_VERSION` is not
read by any desktop build.

## Thin shell

The desktop app ships no frontend. `electron/frontendProxy.ts` serves
`app://localhost` from `https://chat.phantomyard.ai`, so a PWA deploy reaches
desktop with no build, signature or notarization, and the update pill works as it
does on the web. Rebuild the app only for changes to `electron/`, the builder
config, phantombot or Chromium. New frontends must feature-check the desktop bridge,
because they can land on an older app.

The first launch opens the bootstrap in `electron/splash.ts`, which stores the
entry document and hands over. Later launches skip the splash only when the
entry document AND the scripts and stylesheets it loads are on disk, so an
interrupted first load returns to the splash offline instead of booting blank.
Offline `HEAD` and `Range` requests answer from a stored copy; media whose
only fetch so far was ranged has no copy and still fails offline. An install arriving from a bundled release takes
the same path: its identity, phantoms, history and settings already sit on this
origin and carry over untouched, so nobody reconfigures anything.
`scripts/channels/electron-upgrade-smoke.mjs` proves that with a profile made by
v1.1.86, the last bundled release, so keep that release published.

## phantombot engine

The app ships the phantombot engine (`phantombot/engine`) as one compiled Bun
binary, `resources/phantombot/phantombot-host[.exe]`, with Pi embedded. The PWA
reaches it through one general bridge, so a new PWA feature that uses the engine
or its local PC tools needs no desktop build. Only a phantombot update does.

- **Pinned to the last TypeScript engine.** `electron/phantombot/pin.json` names
  phantombot v1.1.560 and its commit. Later releases are Rust and have no source
  this build could compile, so `{"channel": "latest"}` no longer works here.
  `electron/phantombot/build-host.mjs` checks phantombot out at that commit,
  installs with its own lockfile, and compiles `host.ts` with
  `bun build --compile` for the job's OS and arch. The tag and commit ship as
  `resources/phantombot/pin.json` and in the release notes.
  `PHANTOMBOT_HOST_REF` (plus `PHANTOMBOT_HOST_COMMIT`) forces a tag. Builds need
  Bun `1.x` on PATH; `PHANTOMBOT_HOST=skip node electron/build.mjs` builds
  main/preload only.
- **One binary, two roles.** `phantombot-host __pi …` is the embedded Pi (the
  engine's native harness re-executes the binary as Pi, as it does the CLI),
  and `--root <dir>` serves the engine.
- **Protocol.** JSON lines on stdin/stdout: `{id, method, params}` in,
  `{id, result}` or `{id, error: {code, message}}` out, and
  `{event: "turn", turnId, data}` while a `persona.turn` streams. Requests run
  concurrently, so a caller awaits each one it depends on. Closing stdin cancels
  turns and releases the root. Methods are in `electron/phantombot/methods.ts`
  and map one to one onto the engine API.
- **Bridge.** `window.phantomchatDesktop.phantombot.call(method, params)` resolves
  `{ok, value}` or `{ok: false, error}` and never rejects; `onEvent` receives
  turn events. Main answers only the app's own top frame (`app://localhost`,
  or the dev server in development), and checks the method and request size
  before the host checks them again. The PWA finds it with
  `getDesktopPhantombot()` from `src/lib/phantomchat/desktop-api.ts`, which is
  null on the web and on older installs.
- **Trust.** Turns default to `source: "principal"`: the only caller is the
  principal's own app. Pass `"untrusted"` for text someone else wrote, and the
  engine's threat judge screens it. The app's own frame is the live site
  (`app://localhost` proxies `https://chat.phantomyard.ai`), so **a PWA deploy,
  with no desktop release, signature or in-app prompt, can run principal turns
  with `tools: "full"` (local PC execution) and write vault secrets on every
  installed app.** The principal signed off on this explicitly
  ([#411 sign-off](https://github.com/phantomyard/phantomchat/pull/411#issuecomment-6600474821)): the site is trusted as the principal. The
  top-frame check, method/size checks, the model-call cap and secrets never
  leaving the bridge stay in place, and `"untrusted"` remains judge-screened.
  A gate, if one is wanted later, belongs in the PWA over this bridge.
- **Concurrency.** At most `MAX_RUNNING_TURNS` (4) model calls (`persona.turn`,
  `persona.askJson`, `persona.decide`) run at once; the next is refused with
  `code: "busy"`. Wait for one to finish or `turn.cancel` it.
- **Data.** The engine's root is `<userData>/phantombot`: personas, encrypted
  vaults and memory, separate from any phantombot installed on the machine.
  Provider keys go into the vault (`persona.configure` or `persona.secrets.set`)
  and never come back over the bridge.
- **Decision Model (issue #449).** Settings > Specialized Models > Decision Model sets one decision
  model (OpenRouter or TypeSafe, default `typesafe/jev-1.13`) for every engine
  persona. Main owns it (`electron/decisionModel.ts`): `<userData>/decision-model.json`
  holds `{enabled, provider, model, key}`, with the key encrypted by
  `safeStorage`. The page sends a typed key once and afterwards learns only
  `hasKey`. Save checks a new key with `decisionModels.check` (a rejected key
  saves nothing), then runs `persona.configure({decisionModel})` on each persona
  one after another. Each one restarts that persona's channel. On sends
  `{provider, model, apiKey, judge: true, router: true}`. Off sends
  `{judge: false, router: false}`, which keeps the provider, model and key, so
  On needs no key again. After every successful `personas.create` over the
  bridge, main applies the same setting, so new personas inherit it. Where
  `safeStorage` has no real encryption (Linux `basic_text`, no keyring), the key
  is not kept. Existing personas still get it, but a persona added later is
  skipped until the key is entered again.
- **Probe.** `--phantombot-probe` starts the packaged host on a temp root and
  runs info, a persona, a vault write and read-back, and a memory search. The
  release jobs run it on every package. No model is called.

The UI is served from `app://localhost`. That scheme is registered
with `allowServiceWorkers` (see `electron/scheme.ts`), and the Cache API
store keys use a synthetic `https://phantomchat.invalid/` base there,
because Chromium's Cache API rejects `app://` request URLs.

### .deb install

```bash
sudo apt install ./phantomchat_<version>_amd64.deb
phantomchat
```

The package installs to `/opt/PhantomChat/` and uses electron-builder's
stock maintainer scripts, which put `phantomchat` on PATH
(`/usr/bin/phantomchat` via update-alternatives), set the `chrome-sandbox`
permissions, install and load the bundled AppArmor profile on Ubuntu 24+,
and undo all of it on `sudo apt remove phantomchat`. Do not add a custom
`afterInstall`/`afterRemove` in `electron-builder.yml`: it replaces the
stock scripts entirely (1.0.1 shipped with no command on PATH and a FATAL
sandbox abort on launch). CI installs the built `.deb` and checks all of
this via `scripts/check-deb-install.sh`.

If an already-installed 1.0.1 aborts on launch, either upgrade to a fixed
release or run once:
`sudo chmod 4755 /opt/PhantomChat/chrome-sandbox && sudo ln -sf /opt/PhantomChat/phantomchat /usr/bin/phantomchat`.

### .rpm install

```bash
sudo dnf install ./phantomchat_<version>_x86_64.rpm
phantomchat
```

Same `/opt/PhantomChat/` layout as the deb; fpm's rpm packaging carries the
same stock PATH symlink and desktop entry. In-app updates install through
`zypper`/`dnf`/`yum` (RpmUpdater picks whichever is present). CI checks the
rpm structurally (`rpm -qlp`, package-type + feed assertions) rather than
installing it — the runners are Ubuntu, so there is no dnf to drive.

### AppImage menu integration

The AppImage runs without installation. To create an application-menu entry
(installs the icon to `~/.local/share/icons/hicolor/512x512/apps/` and a
launcher to `~/.local/share/applications/phantomchat.desktop`):

```bash
./PhantomChat-<version>.AppImage --install
```

`--uninstall` removes both files again. The `.deb` needs none of this — it
installs its own menu entry and is removed cleanly with
`sudo apt remove phantomchat`.

### macOS

Build on macOS so Electron Builder can create the DMG:

```bash
pnpm run app:build:mac
pnpm run app:pack:mac  # unpacked app, faster iteration
```

CI builds `PhantomChat-<version>-arm64.dmg` natively on Apple Silicon and
`PhantomChat-<version>-x64.dmg` natively on Intel. Each job mounts its DMG,
checks the bundle metadata and resources, and runs the packaged Electron
executable on the matching architecture before publication.

To install, open the DMG and drag **PhantomChat** to **Applications**. Remove
it by quitting the app and moving `/Applications/PhantomChat.app` to Trash;
user data remains under `~/Library/Application Support/PhantomChat` unless
removed separately.

Both DMGs are Developer ID signed, notarized by Apple and stapled, so a
quarantined download opens normally — no `xattr` dance. The CI package check
requires notarization and stapling to succeed, then verifies the shipped bytes
locally with `codesign --verify` and `spctl --assess`.

### Windows

Build on Windows so Electron Builder can create the NSIS installers:

```powershell
pnpm run app:build:win
pnpm run app:pack:win  # unpacked app, faster iteration
```

CI builds `PhantomChat-<version>-windows-x64.exe` on native x64 Windows and
`PhantomChat-<version>-windows-arm64.exe` on native Windows ARM64. On a fresh
host, each job silently installs its matching package, verifies the Start Menu
shortcut, launches the installed Electron runtime natively, and uninstalls it
cleanly before publication.

Run the matching installer and start **PhantomChat** from the Start Menu.
Uninstall it from **Settings → Apps → Installed apps**. User data remains under
`%APPDATA%\PhantomChat` unless removed separately.

These installers are Authenticode signed as **Andrew Hodges** (SSL.com
code-signing certificate, cloud HSM). Check it with
`Get-AuthenticodeSignature .\PhantomChat-<version>-windows-x64.exe`.
SmartScreen may still warn until the certificate accumulates reputation;
verify the published SHA-256 checksum before choosing **More info → Run
anyway**.

## Tray presence: start at login and close to tray

`electron/presence.ts` owns this, `electron/tray.ts` is the thin Tray wiring,
and Settings → Desktop is a view over main's state. Two preferences, both on
by default:

| Preference | What it does |
|---|---|
| **Start at login** | Writes a login entry that launches the app with `--hidden`, so it arrives in the tray instead of on screen. |
| **Close to tray** | Closing the window hides it; PhantomChat keeps receiving. **Quit PhantomChat** in the tray menu is the real quit. |

### Effective state is `flag && capability`

A preference is only in force where the desktop can deliver it. The stored
flag is never thrown away (hidden is not deleted), so a choice made under one
desktop comes back with it.

| Capability | macOS | Windows | Linux |
|---|---|---|---|
| Tray | always (menu bar) | always (notification area) | session-bus probe: `org.kde.StatusNotifierWatcher` must have an owner |
| Login entry | `app.setLoginItemSettings` | `app.setLoginItemSettings({args: ['--hidden']})` | `~/.config/autostart/phantomchat.desktop` |

On Linux the probe asks `GetNameOwner` over DBus with the first tool that
exists — `dbus-send`, then `gdbus`, then `busctl`. Plasma has a watcher, stock
Ubuntu Desktop has one because the AppIndicator extension ships enabled, bare
GNOME has none: no watcher means no tray icon, so the app falls back to the
status quo (a visible window, close quits) rather than to a window that can
disappear. Wayland is irrelevant — StatusNotifier is DBus, not X11.

A missing capability also **hides** its Settings row (not greyed) — the same
gate hides both rows in the PWA, which has no capability at all. A packaged
build that cannot write `~/.config/autostart` (a snap; we ship rpm, deb and
AppImage only) hides the login row for the same reason.

macOS login items take no arguments, so a login launch is recognised through
`getLoginItemSettings().wasOpenedAtLogin` instead of `--hidden`.

The tray image is the packaged `resources/icon.png`, resized per platform
(22 px Linux, 18 px macOS, 16 px Windows). If it cannot be loaded, no tray is
created and close-to-tray stays off: a tray with no icon would hide the
window with nothing to click.

## Diagnostics: freezes and crashes (issue #243)

Everything needed to diagnose a freeze is in one plain-text file, readable
over SSH with `cat`. No DevTools, no debug port, nothing sent anywhere.

| Platform | Log file |
|---|---|
| Linux | `~/.config/phantomchat/logs/phantomchat.log` |
| macOS | `~/Library/Logs/phantomchat/phantomchat.log` |
| Windows | `%APPDATA%\phantomchat\logs\phantomchat.log` |

`phantomchat --log-path` prints the exact path. The file rotates at 5 MiB
(`phantomchat.log.1` … `.3`). One event per line:
`<UTC time> <LEVEL> <event> key=value …`; a JS stack follows on `  | ` lines.

```bash
cat ~/.config/phantomchat/logs/phantomchat.log
grep -E 'ERROR|WARN' ~/.config/phantomchat/logs/phantomchat.log
tail -f ~/.config/phantomchat/logs/phantomchat.log
```

What each event means — first the ones that matter for a freeze, then the rest:

| Event | Meaning |
|---|---|
| `app-start` | Version, Electron/Chrome, OS, PID, log path |
| `gpu-feature-status` | Chromium's own report, taken on `gpu-info-update` (`source=` says which): which rendering paths are hardware-accelerated |
| `page-loaded` | `rendererPid` / `mainPid` — inspect a live freeze with `top -p <pid>` |
| `renderer-heartbeat-missed` | The window's JS thread stopped (beats every 5 s; logged after ~20 s visible, ~150 s hidden). Followed by `renderer-js-stack` (the stuck function) or `renderer-js-stack-unavailable` |
| `renderer-heartbeat-recovered` | It came back; `stalledForMs` is how long it was frozen |
| `renderer-frames-stalled` / `renderer-frames-recovered` | JS is running but no frame got painted for 10 s while visible: a compositor/paint wedge, not a JS hang |
| `window-unresponsive` | Chromium's hang monitor (needs pending input, so it fires when you click a frozen window) |
| `main-event-loop-stalled` / `main-event-loop-recovered` | The main process itself was blocked. One pair per run of late 5 s checks; the recovery carries `lateChecks` and `worstLateByMs` |
| `renderer-gone` / `child-process-gone` | A renderer, GPU or utility process died, with `reason` and `exitCode` |
| `renderer-console-error` | `console.error` from the page (max 20/min) |
| `power-suspend` / `power-resume`, `screen-locked` / `screen-unlocked` | Sleep and lock, to line freezes up against idle |
| `alive` | Every 5 min: beats, worst gaps, stalls, window state, per-process CPU/RAM |
| `previous-session-unclean` | At startup: the last session never quit cleanly (killed, crashed, power loss). Its final lines are just above |
| `app-quit-clean` | A normal quit |
| `signal-quit` | SIGTERM/SIGINT turned into a normal quit by the app's own handler (early in startup, or wherever Chromium's handler is not in charge). Later on Linux, Chromium quits gracefully on its own and this line is absent |
| `signal-quit-timeout` / `signal-repeat-exit` | The graceful quit hung for 10 s, or a second signal arrived: hard exit, marker kept |

Everything else the code logs:

| Event | Meaning |
|---|---|
| `renderer-js-stack` / `renderer-js-stack-unavailable` | The frozen renderer's JS stack (after `renderer-heartbeat-missed` or `window-unresponsive`), or why there isn't one |
| `window-responsive-again` | Chromium's hang monitor cleared |
| `main-uncaught-exception` | The main process threw; message and stack |
| `load-failed` / `preload-error` | The page or the preload script failed to load |
| `renderer-console-errors-dropped` | How many console errors the 20/min cap discarded |
| `window-created` / `window-closed`, `window-show` / `window-hide` / `window-minimize` / `window-restore` | Window lifecycle and visibility |
| `power-ac` / `power-battery`, `os-shutdown` | Power source changes; the OS is shutting down |
| `app-before-quit`, `process-exit` | Quit sequence around `app-quit-clean` |
| `gpu-feature-status-unavailable` | Chromium gave no GPU report |
| `crash-dumps` / `crash-dumps-unavailable` | Where local crash dumps go, or why they are off |

Crash dumps are written locally only (`uploadToServer: false`) to the path in
the `crash-dumps` line.

**GPU is left at Electron's defaults.** The diagnostics only observe; they
do not change rendering. `gpu-feature-status` records what Chromium chose.

## Diagnostics: web + desktop persistent log (issue #246)

The desktop log above only sees the renderer. The white-screen hang in #246
lives in the **SharedWorker**, and it reproduces in the Chrome PWA too, so the
web code keeps its own log that covers both windows and the worker.

- **Where:** the Origin Private File System (OPFS) of the app's origin —
  `phantomchat-diag.log`, plus one older generation `phantomchat-diag.1.log`
  (1 MB each). Not IndexedDB (that is what wedges) and not localStorage (the
  worker cannot reach it). Survives a white screen, a renderer crash and a
  restart. Never leaves the device on its own.
- **What:** every `console.warn`/`console.error` from each window and the
  worker (so every logger error, every `invoke TIMEOUT … <manager.method>` and
  every IDB `transaction not finished`), uncaught errors, a boot line, and a
  30 s heartbeat per context: `heartbeat lag=<ms> mp{awaiting=N [...] handling=M [...]}`.
  `awaiting` = invokes this side is waiting on; `handling` = invokes it is
  still executing, oldest first, by `manager.method` label (never args).
  Invokes or handlers slower than 5 s get a `slow invoke` / `slow handler` line.
- **Reading the heartbeat:** worker heartbeats that stop, or show a huge `lag`,
  mean the worker's event loop is blocked (CPU). Normal `lag` with `handling`
  growing means it is idle, awaiting a promise that never settles (e.g. IDB).
- **Line format:** `<ISO time> <context> <E|W|I> <text>`; context is `worker`
  or `win:<tab id>`. Back-to-back duplicates collapse into
  `(previous line repeated Nx)`; a 1200 lines/min cap per context reports what
  it dropped.
- **Export:** Report a Bug → **Download diagnostics log**; or press
  **Ctrl+Alt+Shift+D** (works on a white screen — the window's JS still runs);
  or call `__phantomchatExportDiagnostics()` in the window's DevTools console.
  The export reads OPFS directly, so it works while the worker is hung.
- **Privacy:** console lines can include chat names, peer IDs or pubkeys.
  Review the file before attaching it publicly; the private report route is
  end-to-end encrypted.

## Release channels (preview / stable)

Desktop builds and publication are independent of PWA publication. Desktop Preview
and Stable promotion are manual; pushes/merges never build the desktop app.

1. **Build and publish Preview manually.** Run **Electron 1. Build + deploy to Preview — manual**
   (`app-release.yml`) from `main`; other branches skip every job. It publishes
   `phantomchat-v1.1.<N>`, where `<N>` is this workflow's own run number.
   The minor bump avoids downgrade from the former shared PWA counter.
   No PWA run is required. Native runtime/package/signing checks precede the
   GitHub prerelease and its checksummed assets. Stable users see no update.
2. **Promote to stable** via the **Electron 2. Promote Preview to Stable — manual** workflow (tag optional —
   defaults to the newest prerelease; pressing the button is the human act
   that makes it stable). Promotion:
   - verifies every required artifact is present on the release,
   - re-verifies every checksum (`sha256sum --strict`) and cross-checks that
     no artifact ships without a checksum,
   - then flips release metadata only: prerelease flag cleared, marked
     latest. **Nothing is rebuilt, re-signed, retagged or re-uploaded** — the
     exact artifacts tested on preview become stable.
   - Fails closed on any missing artifact or checksum mismatch.
3. **Rollback** = promote an older known-good tag by name (e.g.
   `phantomchat-v1.0.40`). Same metadata-only contract.

Required artifacts for promotion live in `scripts/promote-release.sh`
(`REQUIRED_ARTIFACTS`). Both macOS architectures (DMG *and* update zip) and
both Windows architectures are required, as are all three update feeds; promotion fails closed until the
full matrix exists, and also if a feed does not declare the tag's version.

## In-app updates (issue #164)

The rings above are only half the story: a ring the client cannot see is just
a label on a GitHub page. The desktop app picks a ring in
**Settings → Updates**, checks every **24 hours**, and installs in the
background where the platform allows it.

### Choosing a ring

| Ring | Resolves to | Who it is for |
|---|---|---|
| **Stable** (default) | `/releases/latest` — the release a human promoted | everyone |
| **Preview** | newest release including prereleases | dogfooding |

The ring lives in `update-settings.json` under the Electron `userData`
directory, **not** in the renderer: the first check runs before a window
exists, so `localStorage` could never be the source of truth.

Switching **Preview → Stable** is a *downgrade* in version terms (an installed
`1.0.50` preview against a `1.0.45` stable). electron-updater refuses to move
backwards unless told to, so the stable ring sets `allowDowngrade`. Without it
choosing Stable looks like it worked and then quietly keeps serving preview
builds until stable's counter overtakes. See `channelUpdaterFlags()` in
`electron/updateSettings.ts`.

### What each platform can actually do

| Platform | Behaviour |
|---|---|
| Windows (NSIS) | downloads and installs on quit |
| Linux (AppImage) | downloads and replaces the AppImage |
| Linux (.deb) | downloads, installs via `dpkg`/`apt` with a password prompt |
| Linux (.deb), no executable pkexec on PATH | **notify only** — cannot prompt for root |
| Linux (.rpm) | downloads, installs via `zypper`/`dnf`/`yum` with a password prompt |
| macOS | downloads and installs on quit (Squirrel.Mac) |
| macOS, run from the DMG | **notify only** — read-only volume |

Package installs go auto through electron-updater 6.8's DebUpdater/RpmUpdater:
they never overwrite dpkg/rpm-owned files, they install the downloaded
package with the real package manager (one pkexec password prompt, then
relaunch). The switch is `resources/package-type`, which electron-builder
writes into the packaged app — `electron/updateCapability.ts` reads it and
also requires a graphical privilege agent (pkexec and friends) EXECUTABLE on
PATH — a non-executable file with the right name does not count, because
electron-updater's `command -v` check would reject it and fall through to
bare sudo. One residual risk is accepted deliberately: an executable pkexec
still does not prove a polkit authentication agent is registered in the
session (electron-updater passes `--disable-internal-agent`), so a desktop
without one fails at the install prompt with a surfaced error — never a
half-applied update, since dpkg/dnf never ran. The one hard edge: an install made BEFORE the deb/rpm target
shipped needs one manual update hop — auto-update only engages once a build
carrying this resolver is installed. macOS went auto in #169: the
app is Developer ID signed and notarized (Squirrel.Mac's hard precondition),
the release carries a `zip` for each architecture, and `latest-mac.yml` is
merged and published alongside the other feeds. The one macOS install that
stays notify-only is an app still running out of its mounted DMG — that volume
is read-only, so the bundle cannot be replaced in place (and the update would
be ejected with the image); the UI tells the user to drag the app to
Applications. On the notify-only path the app queries the GitHub
Releases API against the same ring and offers to open the release page.
`electron/updateCapability.ts` makes the decision; an unpackaged dev run is
always notify-only.

### The feed

`electron-builder.yml` carries a `publish:` provider. That is what makes
electron-builder write:

- `latest.yml` (Windows), `latest-mac.yml` (macOS) and `latest-linux.yml`
  (Linux) next to the artifacts — the feed clients read. They are produced during packaging, so `--publish
  never` in CI still yields them; CI *asserts* their presence on every PR
  rather than assuming it.
- `app-update.yml` inside the packaged resources — how an installed app knows
  where to look.

**macOS ships a zip as well as a DMG.** The DMG is what a human downloads;
the zip is what Squirrel.Mac installs. `MacUpdater` picks the payload with
`findFile(files, 'zip', ...)` and throws `ERR_UPDATER_ZIP_FILE_NOT_FOUND` when
the feed lists only a DMG, so a DMG-only release is a release nobody can
update from. Both come out of one `electron-builder --mac zip dmg` run, from
the same signed `.app`. After notarization the DMG is stapled, the `.app` is
stapled, and the zip is **rebuilt** from the stapled app with `ditto -c -k
--sequesterRsrc --keepParent` — notarization is per-cdhash so one submission
covers both containers, but a ticket is stapled to a container, and the
original zip was written before the ticket existed. Both rewrites change the
bytes, so `latest-mac.yml` is re-stamped on the runner before it is uploaded.

**Windows *and macOS* feeds must be merged.** `getUpdateInfoFileName()` in app-builder-lib
appends an architecture suffix **only on Linux**, so both Windows runners emit
a file literally called `latest.yml`, each describing only its own
architecture. macOS has the identical problem: both runners write
`latest-mac.yml`. Uploaded as-is, the second clobbers the first and every user
is offered the wrong architecture's build on their next update.
`scripts/merge-update-feed.mjs` combines them into one feed listing both, which
electron-updater resolves per-architecture by matching `process.arch` against
the file name. x64 is passed first because it is the fallback entry when no
architecture matches.

Differential ("delta") downloads are **disabled**: we publish the installers
and the feeds but not the `.blockmap` sidecars a delta needs, so leaving it on
would mean every update tries a 404'd delta before falling back.

### Provenance

On Windows the installer carries an Authenticode signature, so the OS itself
checks the publisher before anything runs. Everywhere else the only thing
binding a downloaded update to us is the `sha512` in the feed, fetched over TLS
from GitHub, which electron-updater verifies before installing — strictly
weaker than code signing. macOS closes that gap at download time instead: the
DMG is Developer ID signed and carries a stapled notarization ticket, so
Gatekeeper checks the publisher before the app ever runs — and the app inside
the update zip carries its own stapled ticket, so an auto-updated install
validates offline too.

Note that Authenticode rewrites the installer, so the feed has to be
re-stamped against the signed bytes (`scripts/restamp-update-feed.mjs`); a feed
carrying pre-signing hashes fails every Windows update on checksum
verification.

## Signing

All signing and notarization CI secrets live in the `release-signing` GitHub
Environment, whose deployment branch policy restricts deployments to `main`.
Repository-scope copies must not exist: a repository-level secret is readable
by a workflow run from any branch, which is exactly the gap issue #272 closes.
The `if: github.ref == 'refs/heads/main'` guards stay as defense in depth.

### Windows — done

The two published NSIS installers are Authenticode signed with the SSL.com
eSigner cloud HSM, in the `publish` job of `app-release.yml`. CI secrets:

| Secret | Purpose |
|---|---|
| `ES_USERNAME` / `ES_PASSWORD` | SSL.com account |
| `ES_CREDENTIAL_ID` | which credential on that account signs — the account also holds a document-sealing "eSeal" credential that is marked *default*, so this is not optional |
| `ES_TOTP_SECRET` | seed CodeSignTool uses to mint the one-time code |

Design notes, because each one is a trap:

- **Signing runs on the Linux publish runner**, not on the Windows build
  runners. The private key is not downloadable — CodeSignTool only sends a
  digest — so the host OS is irrelevant, and this keeps `windows-11-arm` out of
  the JDK-plus-vendor-tool business.
- **At build, not at promote.** `app-promote.yml` never rebuilds; it flips an
  existing release to stable so the artifacts that soaked on preview are the
  ones stable installs. Signing at promote would mutate published assets and
  regenerate the feed on every promotion.
- **Installers only.** electron-builder's `sign` hook would also sign the app
  executable and the uninstaller inside each package, and cloud signing is
  metered per signing operation. The installer is what the browser hands to
  SmartScreen.
- **The feed must be re-stamped after signing** — see Provenance above.
- The vendor action is pinned to a **commit sha**, not a moving tag: it
  receives the signing credentials.

No private key or credential is ever committed to the repository.

### macOS — done

Each DMG is signed on its native runner with the Developer ID Application
certificate, then notarized and stapled before it is uploaded as an artifact.
The update zip built from the same `.app` gets the same treatment and is
verified separately by `scripts/check-macos-update-zip.sh`.

| Secret | Purpose |
|---|---|
| `APPLE_CSC_LINK` | Developer ID Application certificate, base64 `.p12` |
| `APPLE_CSC_KEY_PASSWORD` | `.p12` password |
| `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` | notarytool credentials |

The `macos` job asserts all five are present before packaging, so a missing
secret fails the release instead of quietly shipping an unsigned DMG. The
identity is pinned by name in `electron-builder.yml`, so a stray Keychain
certificate on a runner cannot be used by accident.

Three separate things have to hold, and the package check verifies each one:

1. **Signing** — `codesign --verify --deep --strict`, plus the expected
   `Authority=` line and the hardened-runtime flag.
2. **Notarization** — Apple scans the DMG (`notarytool submit --wait`). Since
   Catalina a signed-but-unnotarized app is still blocked.
3. **Stapling** — `stapler staple` attaches the ticket to the DMG so first
   launch works offline. The staple operation fails closed; later package
   checks stay local so a redundant CloudKit lookup cannot reject an artifact
   that Apple already accepted and stapled.

The hardened runtime is required for notarization, and Electron needs the JIT,
unsigned-executable-memory and library-validation exceptions in
`electron/build/entitlements.mac.plist` to start under it.

### Specialized Models

Settings → Specialized Models holds the models an assistant uses besides its
main one: Decision Model, Voice Models and Embeddings. Each row exists only
when the desktop exposes that screen's API, and the menu only when one does
(`hasDesktopSpecializedModels`). All three screens are built from one kit
(`src/components/sidebarLeft/tabs/phantomchatModelKit.ts`) and follow the rules
in AGENTS.md, "Settings screens: one design".

### Embeddings

Settings → Specialized Models → Embeddings sets one embeddings provider for every
engine persona, so memory search is hybrid (keywords + meaning), like a CLI
persona set up with `phantombot embedding`. Providers are Gemini
(`gemini-embedding-001`) and OpenAI Compatible (a `/v1` base URL; the key is
optional for llama-server or Ollama; models come from the endpoint's Models API,
or are typed when it lists none).

Main owns it (`electron/embeddings.ts`): `<userData>/embeddings.json` holds
`{enabled, provider, baseUrl, model, dims, key}`, with the key encrypted by
`safeStorage` under the Decision Model's rules. A stored key is reused only for
the same provider and endpoint. On runs `embeddings.check` with the model (a
live one-token embed; anything but `verified` saves nothing), stores the
returned `dims`, then `persona.configure({embeddings})` on each persona in turn.
Off sends `{provider: "none"}`, which keeps the provider blocks and key. New
personas inherit it after `personas.create`.

The engine runs no heartbeat, so main embeds the notes itself:
`persona.memory.refresh` for every persona after a save, a minute after start,
and every 30 minutes (incremental; a no-op while Embeddings is off). Needs an
engine pin with `engine.embeddings` and `persona.memory.refresh`
(phantombot #778); an older engine answers `not_supported`.

### Voice Models

Settings → Specialized Models → Voice Models appears on desktop builds exposing the voice-settings
preload API. ONE Enabled switch covers TTS and STT together (both on or both
off), with ONE provider, ONE masked key, a TTS model and an STT model. Only
providers that serve both directions are listed. There is no voice picker
here: each Provider contact picks its own voice. Discovery uses the phantombot
TUI's provider/model helpers through the host bridge; endpoints without audio
catalogue metadata offer the same typed model fallback as the TUI.

**Test and Save** checks the key and both models live and saves only when that
works, keeping the TTS model's voice list. It pushes nothing to any persona or
Phantom. Electron main owns `voice-models.enc`, encrypted with `safeStorage`;
unavailable or plaintext fallback backends refuse persistence. Saved keys never
return to the renderer or contact prefs. A blank key keeps the saved credential
only for the same provider/endpoint.

Provider contacts (personas of this app's engine) get a **Voice ID** picker in
their Edit pane, shown only while Voice Models is on, listing the saved TTS
model's voices plus "No voice". Picking one configures that persona with TTS
and STT on (Settings models and key, the picked voice); "No voice" turns both
off. Later Settings saves update only personas with a Voice ID (new key or
models, or off). A save whose TTS model does not offer a contact's Voice ID
clears that pick, turns that persona's voice off and names it in the result.
npub Phantoms and human contacts get no voice controls, and
Settings never sends them anything. A new persona starts without a voice.

### Provider contact Edit pane

Name at the top, read-only (it is the persona's name on the engine, so the two
cannot drift). Then Provider, Token, Model and the gated Voice ID under ONE
Save; a new token is tested before it is written. Notifications and Delete
Contact are at the bottom. Creating a Provider contact needs a name, and a name
that maps to an existing Provider contact's persona (case and punctuation
aside) is refused.

The desktop engine pin must carry `voiceModels.providers/check` and independent
`persona.configure({voice})` before this feature is merge-ready. The prerequisite
engine PR is linked in the Voice Models application PR; no release or deployment
is implied by preparing these changes.

## Moving to the new Phantomyard Desktop

This app's last job is to hand over to the new Phantomyard Desktop, which ships
in the phantombot releases. Both apps show the same page, but each has its own
browser storage, so nothing moves by itself.

1. The new app is downloaded in the background from the chosen update ring and
   checked against the signing key it uses for its own updates
   (`electron/switchDownload.ts`). Releases before `FIRST_VERSION` cannot take
   over and are never offered.
2. The user is asked, once a day at most. "Switch now" installs the new app next
   to this one (`switchInstall.ts`), then the page writes its sign-in, chats and
   preferences (`src/lib/phantomchat/desktop-switch.ts`), the engine stops, and
   the settings with keys are opened (`switchBundle.ts`). `ready.json` is written
   last. Any earlier failure drops the bundle, this app goes on as before and
   asks again a day later. A bundle without `ready.json` is deleted when this app
   quits and when it starts.
3. The new app copies the in-app phantoms and settings, imports the page's file
   and signs in. Only then it deletes the bundle, moves this profile to the
   migration backups and removes this program (phantombot, `desktop/switch.rs`).

The bundle holds the account key in the clear: only this app can open it, only
the new one can lock it again. The folder is 0700, its files 0600, and it exists
only during the move. Opening this app after the hand-over asks whether to open
the new app or go on with this one.

Not offered to an account behind a PIN or passphrase (Settings > Key Protection):
this app cannot open its key. It is offered at the next start after the user
turns that off.

Not offered on `.rpm` installs: the new app has no rpm. A `.deb` install stays
until the user uninstalls it, because removing it needs the administrator.

**Release order.** The page code has to be on PWA Stable first (a new install
opens Stable), then a phantombot release with the take-over, and only then a new
Electron build. Check `FIRST_VERSION` against that phantombot release.

To try it from a checkout: `PHANTOMYARD_SWITCH_APP=<program>` skips the download
and moves to that program. Packaged builds ignore it.

/*
 * PhantomChat desktop — update orchestration (issue #164).
 *
 * Two paths, chosen by platform fact rather than preference
 * (see updateCapability.ts):
 *
 *   'auto'   — electron-updater against the GitHub feed electron-builder
 *              publishes (latest.yml / latest-mac.yml / latest-linux.yml).
 *              Downloads in the
 *              background and installs on quit.
 *   'notify' — a plain Releases API query against the same ring; the user is
 *              told, and clicking through opens the release page.
 *
 * The ring preference lives in the main process (updateSettings.ts) because
 * the first check runs before any renderer exists.
 *
 * PROVENANCE: Windows installers are Authenticode signed and the macOS app is
 * Developer ID signed, notarized and stapled (#168). Linux is unsigned, so
 * there the only thing binding a downloaded update to us is the sha512 in the
 * feed, fetched over TLS from GitHub and verified before install.
 */
import {app, ipcMain, shell, net, type BrowserWindow} from 'electron';
import {readFileSync, writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import type {AppUpdater} from 'electron-updater';
import {
  readUpdateSettings,
  writeUpdateSettings,
  updateSettingsPath,
  isUpdateChannel,
  isCheckDue,
  channelUpdaterFlags,
  CHECK_INTERVAL_MS,
  type UpdateChannel,
  type UpdateSettings
} from './updateSettings';
import {
  resolveUpdateCapability,
  describeNotifyReason,
  findExecutableOnPath,
  PRIVILEGE_AGENTS,
  type CapabilityInput,
  type PackageType,
  type UpdateCapability
} from './updateCapability';
import {
  hasDecidedResult,
  nextRemindLaterUntil,
  shouldNotifyUpdate,
  snoozeReAskDelayMs,
  planSnoozeReAsk,
  snoozeClosedBefore
} from './updateNotify';
import {
  pickReleaseForChannel,
  isNotifiableUpdate,
  isReleasePageUrl,
  collectReleasesForChannel,
  RELEASES_PER_PAGE,
  REPO_SLUG,
  type ReleaseSummary,
  type ResolvedRelease
} from './updateFeed';
import {
  createInstallNowHandler,
  helperArgs,
  helperScript,
  installShellCommand,
  resolvePrivilegeAgent
} from './updateRestart';

const RELEASES_API = `https://api.github.com/repos/${REPO_SLUG}/releases`;

/** Delay before the first check so it never competes with window startup. */
const FIRST_CHECK_DELAY_MS = 60_000;

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'error';

export interface UpdateState {
  channel: UpdateChannel;
  capability: UpdateCapability;
  /** Why auto-install is unavailable, when capability is 'notify'. */
  capabilityReason: string | null;
  currentVersion: string;
  lastCheckedAt: number | null;
  status: UpdateStatus;
  availableVersion: string | null;
  /** Release page, for the notify path and the "what's new" link. */
  releaseUrl: string | null;
  /** 0-100 while downloading. */
  progressPercent: number | null;
  error: string | null;
  /**
   * True when the renderer should raise the update notification now: an
   * update the user can act on, not snoozed by "Remind me later" and not
   * already acted on in this session. Decided here, not in the renderer —
   * the snooze is persisted next to the ring, and the preload is a
   * convenience rather than a boundary. See updateNotify.ts for the rules.
   */
  notifyPending: boolean;
}

let settings: UpdateSettings;
let settingsFile: string;
let capability: UpdateCapability;
let capabilityReason: string | null;
let getWindow: () => BrowserWindow | null = () => null;
let timer: NodeJS.Timeout | null = null;
let checkInFlight = false;

/**
 * Newest version the user already acted on in this session ("Update now").
 * Session-scoped on purpose: it suppresses the modal for a version they have
 * already clicked through on the notify ring, where the app keeps running
 * after the browser opens, and a relaunch is allowed to ask again.
 */
let handledVersion: string | null = null;

let state: UpdateState;

// --- Linux install detection (deb/rpm auto-update) --------------------------

/**
 * Contents of resources/package-type on a packaged Linux install — the file
 * electron-builder writes ('deb' / 'rpm' / 'pacman') and electron-updater
 * reads to pick DebUpdater/RpmUpdater. Absent on AppImages, unpacked dirs,
 * dev runs and pre-6.6-era packages, which is exactly what distinguishes
 * them here.
 */
export function readPackageType(): PackageType | null {
  try {
    const raw = readFileSync(join(process.resourcesPath, 'package-type'), 'utf8').trim();
    return raw === 'deb' || raw === 'rpm' || raw === 'pacman' ? raw : null;
  } catch {
    return null;
  }
}

/** True when an installed update can actually get root: we are root, or one
 * of electron-updater's graphical sudo agents is EXECUTABLE on PATH — see
 * findExecutableOnPath for why mere existence does not count, and for the
 * residual polkit-agent risk the gate deliberately accepts. Plain `sudo`
 * needs a terminal, which a desktop app cannot offer, so it does not count. */
function detectPrivilegeAgent(): boolean {
  if(process.platform !== 'linux') return false;
  if(typeof process.getuid === 'function' && process.getuid() === 0) return true;
  return PRIVILEGE_AGENTS.some((agent) => findExecutableOnPath(agent, process.env.PATH) !== null);
}

function capabilityInput(): CapabilityInput {
  // 'exe' is the real executable path, so on macOS it is inside the .app —
  // which is what tells us whether we are running from a mounted DMG.
  const input: CapabilityInput = {
    platform: process.platform,
    env: process.env,
    isPackaged: app.isPackaged,
    appPath: app.getPath('exe')
  };
  if(process.platform === 'linux') {
    input.packageType = readPackageType();
    input.privilegeAgentPresent = detectPrivilegeAgent();
  }
  return input;
}

function publish(patch: Partial<UpdateState>): void {
  state = {...state, ...patch};
  const window = getWindow();
  // The renderer may not exist yet (first check can beat a slow window) or
  // may be tearing down; both are normal, so never let a send throw into the
  // updater's event handlers.
  if(window && !window.isDestroyed()) {
    try {
      window.webContents.send('desktop:update-state', state);
    } catch {
      // ignore
    }
  }
}

/** Does this (status, version) pair deserve a notification right now? */
function notifyPendingFor(status: UpdateStatus, availableVersion: string | null): boolean {
  return shouldNotifyUpdate(
    {status, availableVersion},
    {remindLaterUntil: settings.remindLaterUntil, handledVersion}
  );
}

/**
 * Pending re-ask for an open "Remind me later" window. The check cadence
 * cannot keep the 24h promise on its own (the modal is answered minutes or
 * hours after the check that raised it, so the following check is still
 * suppressed), so the window itself arms a timer that re-publishes
 * notifyPending the moment it closes. See snoozeReAskDelayMs.
 */
let snoozeTimer: NodeJS.Timeout | null = null;

function clearSnoozeReAsk(): void {
  if(snoozeTimer) {
    clearTimeout(snoozeTimer);
    snoozeTimer = null;
  }
}

function armSnoozeReAsk(): void {
  clearSnoozeReAsk();
  const delay = snoozeReAskDelayMs(settings.remindLaterUntil);
  if(delay === null) return;
  snoozeTimer = setTimeout(onSnoozeReAskFired, delay);
  snoozeTimer.unref?.();
}

/**
 * Spend the window once the re-ask has actually been delivered. A closed
 * window is otherwise persisted in the past for good, and since
 * snoozeClosedBefore() is then true at every launch, the launch check would
 * bypass the 24h throttle and re-raise a modal the user already saw. Only
 * clear it when a decided answer carried the reminder (see runCheckOwningSnooze)
 * so a failed check still retries on the next launch instead of dropping it.
 */
function consumeSnoozeWindow(): void {
  if(settings.remindLaterUntil === null) return;
  settings = {...settings, remindLaterUntil: null};
  writeUpdateSettings(settingsFile, settings);
}

/**
 * A check run for its own sake (the launch catch-up and the 'check' branch of
 * the re-ask). Its result carries the reminder, so a decided answer spends the
 * window; an 'error' leaves it persisted and the next launch retries.
 */
async function runCheckOwningSnooze(): Promise<void> {
  await runCheck();
  if(hasDecidedResult(state.status)) consumeSnoozeWindow();
}

/**
 * The window closed (or the timer got there early). Decided by a pure function
 * so each branch is testable: a fire that lands inside the window re-arms, a
 * fire with no decided result behind it fetches one, and only a decided answer
 * publishes.
 */
function onSnoozeReAskFired(): void {
  snoozeTimer = null;
  const step = planSnoozeReAsk(
    {status: state.status, availableVersion: state.availableVersion},
    {remindLaterUntil: settings.remindLaterUntil, handledVersion}
  );
  if(step === 'wait') {
    armSnoozeReAsk();
    return;
  }
  if(step === 'check') {
    // Nothing decided in this process to notify from — a fresh check publishes
    // notifyPending itself, so the reminder is not dropped until the next tick.
    void runCheckOwningSnooze();
    return;
  }
  // Delivered: the window is spent, so no later launch re-asks for it.
  consumeSnoozeWindow();
  // Re-evaluated, not assumed: a newer version, a dismiss or a ring switch in
  // the meantime must still win.
  publish({notifyPending: notifyPendingFor(state.status, state.availableVersion)});
}

function markChecked(): void {
  settings = {...settings, lastCheckedAt: Date.now()};
  writeUpdateSettings(settingsFile, settings);
  publish({lastCheckedAt: settings.lastCheckedAt});
}

// --- electron-updater (capability 'auto') ------------------------------------

let updaterInstance: AppUpdater | null = null;

/** The downloaded installer path from the last 'update-downloaded' event —
 * what the clean-quit helper installs. Null until a download completes. */
let downloadedUpdateFile: string | null = null;

/**
 * Loaded lazily and ONLY on the auto path. Importing it eagerly would
 * construct a platform updater (including MacUpdater) on installs that can
 * never use one.
 */
function getUpdater(): AppUpdater {
  if(updaterInstance) return updaterInstance;

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const {autoUpdater} = require('electron-updater') as typeof import('electron-updater');
  updaterInstance = autoUpdater;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  // We publish the installers and the feed, but not the .blockmap files a
  // differential download needs. Leaving it enabled means every update tries
  // a 404'd delta first and falls back — slower, and noisy in the log.
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.logger = null;

  applyChannelToUpdater(autoUpdater);

  autoUpdater.on('checking-for-update', () => publish({status: 'checking', error: null}));

  autoUpdater.on('update-available', (info) => {
    // Marked here, not after checkForUpdates() resolves: with autoDownload on,
    // that promise settles only once the DOWNLOAD finishes, so a slow transfer
    // would leave 'Last checked' reporting a stale time for its duration.
    markChecked();
    // A new download invalidates whatever the previous one left behind.
    downloadedUpdateFile = null;
    publish({
      status: 'downloading',
      availableVersion: info.version,
      progressPercent: 0,
      error: null,
      // Not yet: the download is not finished, so there is nothing to install.
      // The modal appears on 'update-downloaded' below.
      notifyPending: notifyPendingFor('downloading', info.version)
    });
  });

  autoUpdater.on('update-not-available', () => {
    markChecked();
    publish({
      status: 'up-to-date',
      availableVersion: null,
      progressPercent: null,
      error: null,
      notifyPending: false
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    publish({status: 'downloading', progressPercent: Math.round(progress.percent)});
  });

  autoUpdater.on('update-downloaded', (info) => {
    downloadedUpdateFile = info.downloadedFile ?? null;
    publish({
      status: 'ready',
      availableVersion: info.version,
      progressPercent: 100,
      error: null,
      notifyPending: notifyPendingFor('ready', info.version)
    });
  });

  autoUpdater.on('error', (err: Error) => {
    // A failed check is not fatal and must not surface as a crash: the user
    // keeps running the version they have.
    publish({
      status: 'error',
      progressPercent: null,
      error: err?.message || 'update failed',
      notifyPending: false
    });
  });

  return autoUpdater;
}

function applyChannelToUpdater(updater: AppUpdater): void {
  const flags = channelUpdaterFlags(settings.channel);
  updater.allowPrerelease = flags.allowPrerelease;
  updater.allowDowngrade = flags.allowDowngrade;
}

// --- GitHub Releases API (capability 'notify') -------------------------------

async function fetchReleasePage(page: number): Promise<ReleaseSummary[]> {
  const response = await net.fetch(`${RELEASES_API}?per_page=${RELEASES_PER_PAGE}&page=${page}`, {
    headers: {
      'Accept': 'application/vnd.github+json',
      'User-Agent': `PhantomChat/${app.getVersion()}`
    }
  });
  if(!response.ok) throw new Error(`GitHub returned ${response.status}`);
  const body: unknown = await response.json();
  if(!Array.isArray(body)) throw new Error('unexpected releases payload');
  return body as ReleaseSummary[];
}

async function checkViaReleasesApi(): Promise<void> {
  publish({status: 'checking', error: null});

  let releases: ReleaseSummary[];
  try {
    releases = await collectReleasesForChannel(settings.channel, fetchReleasePage);
  } catch(err) {
    publish({status: 'error', error: err instanceof Error ? err.message : 'update check failed'});
    return;
  }

  // The API response is untrusted input: pickReleaseForChannel accepts only
  // well-formed phantomchat-v<x.y.z> tags and ignores everything else.
  const picked: ResolvedRelease | null = pickReleaseForChannel(releases, settings.channel);
  markChecked();

  if(isNotifiableUpdate(app.getVersion(), picked)) {
    publish({
      status: 'available',
      availableVersion: picked!.version,
      releaseUrl: picked!.url,
      error: null,
      notifyPending: notifyPendingFor('available', picked!.version)
    });
  } else {
    publish({
      status: 'up-to-date',
      availableVersion: null,
      releaseUrl: null,
      error: null,
      notifyPending: false
    });
  }
}

// --- Linux clean-quit install (issue #244) -----------------------------------

/**
 * Install path for Linux deb/rpm that puts the app's CLEAN QUIT first.
 *
 * electron-updater's quitAndInstall runs the whole privileged install
 * (pkexec … dpkg -i …) synchronously on the main thread BEFORE quitting: the
 * window freezes behind the polkit prompt, GNOME offers Force Quit/Wait, and
 * force-quitting kills the app mid IndexedDB write — the corruption vector
 * behind issue #244. Here the app writes a tiny detached helper and quits
 * immediately; the helper waits for the exit, installs, and relaunches —
 * the same experience the macOS and Windows builds already give.
 *
 * Returns false when this install cannot use the helper (AppImage, no
 * downloaded file path, unknown package type or privilege agent), and the
 * caller falls back to electron-updater's stock quitAndInstall.
 */
function tryCleanQuitInstall(): boolean {
  if(process.platform !== 'linux') return false;
  const packageType = readPackageType();
  if(packageType !== 'deb' && packageType !== 'rpm') return false;
  if(!downloadedUpdateFile) return false;

  const findExecutable = (name: string) => findExecutableOnPath(name, process.env.PATH);
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const agent = resolvePrivilegeAgent(isRoot, findExecutable);
  if(!agent) return false;
  const command = installShellCommand(packageType, downloadedUpdateFile, findExecutable);
  if(!command) return false;

  try {
    const helperPath = join(app.getPath('userData'), 'linux-update-helper.sh');
    writeFileSync(helperPath, helperScript(), {mode: 0o755});
    const logPath = join(app.getPath('userData'), 'linux-update-helper.log');
    // Detached + unref: the helper must outlive the app it is about to
    // install over. stdio goes to the log file from inside the script.
    const child = spawn('/bin/bash', [
      helperPath,
      ...helperArgs({
        pid: process.pid,
        agent,
        exePath: app.getPath('exe'),
        logPath,
        installCommand: command
      })
    ], {detached: true, stdio: 'ignore'});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// --- shared entry points -----------------------------------------------------

async function runCheck(): Promise<void> {
  // Two checks at once (the launch check racing a user's "Check now") would
  // interleave their state transitions and leave a stale status behind.
  if(checkInFlight) return;
  checkInFlight = true;
  try {
    if(capability === 'auto') {
      const updater = getUpdater();
      applyChannelToUpdater(updater);
      // markChecked() is driven by the updater's own result events.
      await updater.checkForUpdates();
    } else {
      await checkViaReleasesApi();
    }
  } catch(err) {
    publish({status: 'error', error: err instanceof Error ? err.message : 'update check failed'});
  } finally {
    checkInFlight = false;
  }
}

function scheduleChecks(): void {
  if(timer) clearInterval(timer);
  // Persisted lastCheckedAt is what makes this survive sleep: a laptop that
  // is shut at hour 12 and opened at hour 40 checks on open, instead of
  // waiting for an interval tick that never fired.
  const dueNow = isCheckDue(settings.lastCheckedAt, Date.now());
  setTimeout(() => {
    if(dueNow) void runCheck();
  }, FIRST_CHECK_DELAY_MS).unref?.();

  timer = setInterval(() => {
    if(isCheckDue(settings.lastCheckedAt, Date.now())) void runCheck();
  }, 60 * 60 * 1000);
  timer.unref?.();
}

export function initUpdater(resolveWindow: () => BrowserWindow | null): void {
  getWindow = resolveWindow;
  settingsFile = updateSettingsPath(app.getPath('userData'));
  settings = readUpdateSettings(settingsFile);
  // Probed once: capabilityInput() reads a file and scans PATH on Linux.
  const input = capabilityInput();
  capability = resolveUpdateCapability(input);
  capabilityReason = capability === 'notify' ? describeNotifyReason(input) : null;

  state = {
    channel: settings.channel,
    capability,
    capabilityReason,
    currentVersion: app.getVersion(),
    lastCheckedAt: settings.lastCheckedAt,
    status: 'idle',
    availableVersion: null,
    releaseUrl: null,
    progressPercent: null,
    error: null,
    // Nothing has been checked yet in this process; a snooze is only ever
    // evaluated against a real result.
    notifyPending: false
  };

  // A relaunch in the middle of a snooze still owes the re-ask: the window
  // is persisted, so arm the timer from it here too.
  armSnoozeReAsk();

  // ...and a window that closed while the app was not running owes it now. The
  // launch check can still be suppressed by the persisted lastCheckedAt, so the
  // reminder cannot be left to the check cadence. Delivering it spends the
  // window, so a later launch is back under the normal throttle.
  if(snoozeClosedBefore(settings.remindLaterUntil)) void runCheckOwningSnooze();

  ipcMain.handle('desktop:update-get-state', () => state);

  ipcMain.handle('desktop:update-set-channel', async(_event, channel: unknown) => {
    // Renderer input is validated here, not trusted: the preload is a
    // convenience, not a security boundary.
    if(!isUpdateChannel(channel)) return state;
    if(channel === settings.channel) return state;

    // A different ring is a different question: a snooze or an "already
    // acted on" marker recorded against the old ring must not follow the
    // user to the new one.
    handledVersion = null;
    clearSnoozeReAsk();
    settings = {...settings, channel, lastCheckedAt: null, remindLaterUntil: null};
    writeUpdateSettings(settingsFile, settings);
    publish({
      channel,
      lastCheckedAt: null,
      status: 'idle',
      availableVersion: null,
      releaseUrl: null,
      progressPercent: null,
      error: null,
      notifyPending: false
    });
    // Switching ring is an explicit act — check immediately rather than
    // leaving the user on the other ring for up to a day.
    await runCheck();
    return state;
  });

  ipcMain.handle('desktop:update-check-now', async() => {
    await runCheck();
    return state;
  });

  // "Remind me later" — silence the notification for one interval. Persisted
  // next to the ring so relaunching in the middle of the snooze stays quiet.
  ipcMain.handle('desktop:update-remind-later', () => {
    settings = {...settings, remindLaterUntil: nextRemindLaterUntil()};
    writeUpdateSettings(settingsFile, settings);
    publish({notifyPending: false});
    // The window, not the next check, decides when to ask again.
    armSnoozeReAsk();
    return state;
  });

  // "Update now" (or any other way the user answers the notification): this
  // version has been dealt with. Session-scoped — see handledVersion.
  ipcMain.handle('desktop:update-dismiss', () => {
    clearSnoozeReAsk();
    if(state.availableVersion !== null) handledVersion = state.availableVersion;
    publish({notifyPending: false});
    return state;
  });

  // Latch semantics live in createInstallNowHandler (unit-tested in
  // updateRestart.test.ts): the helper path latches, the stock fallback
  // stays retryable after a failed install (#248 review).
  const handleInstallNow = createInstallNowHandler({
    tryCleanQuitInstall,
    quitApp: () => app.quit(),
    // isSilent=true, isForceRunAfter=true — relaunch into the new version.
    stockQuitAndInstall: () => getUpdater().quitAndInstall(true, true),
    setAutoInstallOnAppQuit: (value) => {
      getUpdater().autoInstallOnAppQuit = value;
    }
  });

  ipcMain.handle('desktop:update-install-now', () => {
    if(capability === 'auto' && state.status === 'ready') {
      handleInstallNow();
      return true;
    }
    // Re-validated at the boundary, not just at parse time: this is the one
    // place a release URL leaves the app for the OS browser.
    if(state.releaseUrl && isReleasePageUrl(state.releaseUrl)) {
      shell.openExternal(state.releaseUrl);
      return true;
    }
    return false;
  });

  scheduleChecks();
}

/** Test/debug seam: the current state without going through IPC. */
export function getUpdateState(): UpdateState {
  return state;
}

export {CHECK_INTERVAL_MS};

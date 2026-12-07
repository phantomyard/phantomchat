// Evidence for the Electron smoke scripts when a launch never shows a window.
//
// firstWindow() times out only while the app is still ALIVE (an exit rejects with
// TargetClosedError instead), so "no window after 120s" means a running main
// process that never built one, or one Playwright never heard about. The bare
// timeout says neither. This asks the live main process directly — the Node
// handle works without any window — and prints what the app itself logged, so
// the next failure names its cause instead of being rerun.
import {execFileSync} from 'node:child_process';
import {mkdirSync, readdirSync, readlinkSync} from 'node:fs';
import {join} from 'node:path';

const MAX_LINES = 400;
const ARTIFACTS_DIR = join('.channel-build', 'smoke-artifacts');

// Keeps the tail of everything the Electron process writes, per launch.
export function captureOutput(desktop) {
  const lines = [];
  const push = (stream) => (chunk) => {
    for(const line of String(chunk).split('\n')) {
      if(!line) continue;
      lines.push(`[${stream}] ${line}`);
      if(lines.length > MAX_LINES) lines.shift();
    }
  };
  const proc = desktop.process();
  proc.stdout?.on('data', push('out'));
  proc.stderr?.on('data', push('err'));
  return lines;
}

function within(promise, ms) {
  let handle;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      handle = setTimeout(() => resolve({timedOut: ms}), ms);
    })
  ]).finally(() => clearTimeout(handle));
}

// What the main process says about itself. Bounded: a wedged main thread must
// not turn a diagnosable timeout into a hung job.
export async function mainProcessState(desktop, timeoutMs = 10000) {
  try {
    return await within(desktop.evaluate(({app, BrowserWindow, session}) => ({
      pid: process.pid,
      ready: app.isReady(),
      hasInstanceLock: app.hasSingleInstanceLock(),
      userData: app.getPath('userData'),
      windows: BrowserWindow.getAllWindows().map((w) => ({
        id: w.id,
        destroyed: w.isDestroyed(),
        visible: !w.isDestroyed() && w.isVisible(),
        url: w.isDestroyed() ? '' : w.webContents.getURL(),
        loading: !w.isDestroyed() && w.webContents.isLoading(),
        waitingForResponse: !w.isDestroyed() && w.webContents.isWaitingForResponse(),
        rendererPid: w.isDestroyed() ? 0 : w.webContents.getOSProcessId()
      })),
      serviceWorkers: Object.values(session.defaultSession.serviceWorkers.getAllRunning()).map((sw) => sw.scriptUrl)
    })), timeoutMs);
  } catch(err) {
    return {error: err?.message ?? String(err)};
  }
}

// The Chromium singleton files decide whether a relaunch gets the profile.
export function profileLockState(profile) {
  try {
    return readdirSync(profile).filter((name) => name.startsWith('Singleton')).map((name) => {
      try {
        return `${name} -> ${readlinkSync(join(profile, name))}`;
      } catch{
        return name;
      }
    });
  } catch(err) {
    return [`unreadable: ${err?.message ?? err}`];
  }
}

function electronProcesses() {
  if(process.platform === 'win32') return '(process list not collected on win32)';
  try {
    return execFileSync('ps', ['-eo', 'pid,ppid,pgid,etime,stat,args'], {encoding: 'utf8'})
    .split('\n').filter((line, i) => i === 0 || /electron|PhantomChat|chrome_crashpad/i.test(line))
    .map((line) => line.slice(0, 240)).join('\n');
  } catch(err) {
    return `ps failed: ${err?.message ?? err}`;
  }
}

export async function explainMissingWindow(desktop, {label, profile, output}) {
  const report = [
    `--- no window: ${label} ---`,
    `main process: ${JSON.stringify(await mainProcessState(desktop))}`,
    `playwright windows: ${desktop.windows().length}`,
    profile ? `profile locks: ${JSON.stringify(profileLockState(profile))}` : '',
    `electron processes:\n${electronProcesses()}`,
    `app output (last ${output?.length ?? 0} lines):\n${(output ?? []).join('\n')}`,
    '--- end ---'
  ].filter(Boolean).join('\n');
  console.error(report);
  return report;
}

const NAVIGATION_TIMEOUT_MS = 30000;

// Electron 45 reports a new BrowserWindow to Playwright before its first
// loadURL commits, so page.url() can still be '' (or about:blank) when
// firstWindow() resolves. Callers assert on the first URL, so wait for it.
export async function waitForFirstUrl(page, timeoutMs = NAVIGATION_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while(!page.url() || page.url() === 'about:blank') {
    if(Date.now() > deadline) throw new Error(`window never navigated within ${timeoutMs}ms (url '${page.url()}')`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return page;
}

// firstWindow with the evidence attached when it times out, resolved only once
// the window has a real URL.
export async function firstWindowOrExplain(desktop, {timeout, label, profile, output}) {
  // Callers pass their own window wait; Playwright's 30s default is too short
  // for a cold runner (src/tests/electronSmokeFirstWindowTimeout.test.ts).
  if(!(timeout >= 45000)) throw new Error(`firstWindowOrExplain needs a timeout of at least 45000ms, got ${timeout}`);
  let page;
  try {
    page = await desktop.firstWindow({timeout: timeout});
  } catch(err) {
    if(err?.name === 'TimeoutError') await explainMissingWindow(desktop, {label, profile, output});
    throw err;
  }
  return waitForFirstUrl(page);
}

// ─── Stuck-UI evidence (#settings-smoke) ─────────────────────────────────────
// A locator timeout says only "not visible after 30s". These record what the
// renderer actually showed and said, so a macOS-only failure we cannot
// reproduce on Linux names its cause on the first occurrence instead of being
// rerun. The Playwright Page object survives navigations, so one console
// capture spans the Stable → Preview → Stable switch.
const consoleTails = new WeakMap();

export function captureConsole(page) {
  const lines = [];
  consoleTails.set(page, lines);
  const push = (line) => {
    lines.push(`${new Date().toISOString()} ${line}`);
    if(lines.length > MAX_LINES) lines.shift();
  };
  page.on('console', (msg) => push(`[${msg.type()}] ${msg.text()}`));
  page.on('pageerror', (err) => push(`[pageerror] ${err?.stack || err}`));
  page.on('framenavigated', (frame) => frame === page.mainFrame() && push(`[navigated] ${frame.url()}`));
  return lines;
}

// What the renderer is showing: boot splash, overlays, which sidebar tabs are
// open, and whether each control the settings path clicks is present/visible.
export async function uiState(page, timeoutMs = 10000) {
  try {
    return await within(page.evaluate(() => {
      const vis = (el) => !!el && el.isConnected && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) &&
        getComputedStyle(el).visibility !== 'hidden';
      const all = (sel) => [...document.querySelectorAll(sel)];
      const text = (el) => (el?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      const splash = document.getElementById('phantomchat-boot-splash');
      return {
        url: location.href,
        readyState: document.readyState,
        bodyClass: document.body.className,
        splash: splash ? {className: splash.className, message: text(splash.querySelector('.nbs-msg'))} : null,
        sidebarToolsButtons: all('.sidebar-tools-button').map(vis),
        visibleMenuItems: all('.btn-menu-item').filter(vis).map(text),
        sliderTabs: all('.sidebar-slider-item').map((el) => ({className: el.className, visible: vis(el), title: text(el.querySelector('.sidebar-header__title'))})),
        updatesRows: all('.row').filter((row) => text(row.querySelector('.row-title')) === 'Updates').map(vis),
        releaseChannelForms: all('form[aria-label="Release channel"]').map(vis),
        visiblePopups: all('.popup').filter(vis).map((el) => el.className),
        activeElement: document.activeElement ? `${document.activeElement.tagName}.${document.activeElement.className}` : null
      };
    }), timeoutMs);
  } catch(err) {
    return {error: String(err?.message || err)};
  }
}

// Print everything above and save a screenshot under
// .channel-build/smoke-artifacts/ (CI uploads that folder on failure).
export async function explainStuckUi(page, label) {
  console.error(`\n── ${label}: UI evidence ──`);
  console.error(JSON.stringify(await uiState(page), null, 2));
  try {
    mkdirSync(ARTIFACTS_DIR, {recursive: true});
    const file = join(ARTIFACTS_DIR, `${label}-${Date.now()}.png`);
    await within(page.screenshot({path: file}), 10000);
    console.error(`screenshot: ${file}`);
  } catch(err) {
    console.error(`screenshot failed: ${err?.message || err}`);
  }
  const lines = consoleTails.get(page);
  if(lines) {
    console.error(`── renderer console (last ${lines.length}) ──`);
    for(const line of lines) console.error(line);
  }
}

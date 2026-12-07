// Evidence for the Electron smoke scripts when a launch never shows a window.
//
// firstWindow() times out only while the app is still ALIVE (an exit rejects with
// TargetClosedError instead), so "no window after 120s" means a running main
// process that never built one, or one Playwright never heard about. The bare
// timeout says neither. This asks the live main process directly — the Node
// handle works without any window — and prints what the app itself logged, so
// the next failure names its cause instead of being rerun.
import {execFileSync} from 'node:child_process';
import {readdirSync, readlinkSync} from 'node:fs';
import {join} from 'node:path';

const MAX_LINES = 400;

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

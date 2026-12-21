// @ts-nocheck
/**
 * Cold-start benchmark for a returning user.
 *
 * For every run: copy the seeded golden profile, boot the build twice to warm
 * the HTTP cache (like earlier sessions did on a phone), then boot it again
 * and measure. The relay replays the seeded relay contents with
 * the chosen network shape; the app is a production build served from
 * localhost. Only DOM-observable signals and the splash hooks in index.html
 * are used, so any two builds are measured the same way.
 *
 * Metrics (ms from navigation start):
 *   splash      splash starts fading out (the UI is visible behind it)
 *   list        chat list painted: >= 5 rows (or all) with a message preview
 *   usable      max(splash, list) — the user can read and tap the list
 *   openChat    tap a chat row → first message bubble painted
 *   tbtBoot     total blocking time (main-thread long tasks) until usable
 *   tbtAfter    total blocking time in the 5 s after usable
 *
 * Usage:
 *   node_modules/.bin/tsx scripts/perf/startup-bench.ts --dist <dir> --label <name>
 *     [--runs 5] [--scenarios mobile-4g,mobile-3g,mobile-dead,desktop-lan]
 *     [--golden .perf/golden] [--out .perf/results] [--warmups 2]
 *     [--tap-delay 300] [--switch-stress 1]
 *     [--trace 1] [--cpuprofile <dir>] [--chrometrace <dir>]
 */
import {chromium} from 'playwright';
import {cpSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, appendFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {BenchRelay, NETWORK_PROFILES} from './lib/bench-relay';
import {startStaticServer} from './lib/static-server';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if(cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, [] as [string, string][]));

const DIST = resolve(args.dist || 'dist');
const LABEL = args.label || 'build';
const RUNS = +(args.runs || 5);
const GOLDEN = resolve(args.golden || '.perf/golden');
const OUT = resolve(args.out || '.perf/results');
const CHROME = process.env.CHROMIUM_PATH || '/usr/bin/google-chrome-stable';
const SCENARIOS = (args.scenarios || 'mobile-4g,mobile-3g,mobile-dead,desktop-lan').split(',');
const TIMEOUT_MS = 90_000;
// Boots before the measured one: they warm the HTTP cache, as for a user who
// opened the app before. They do not bring V8's code cache into play: traces
// of measured boots show every module compiled from scratch (a Playwright
// context does not consume it, and the PWA's service worker, which caches
// code eagerly, is blocked here for every build alike). Absolute times run
// high on script compile; compare builds, not absolutes.
const WARMUPS = Math.max(1, +(args.warmups || 2));
// --tap-delay <ms>: how long after usable the interaction probe taps a chat.
// The default lands as the splash finishes fading, while the relays are still
// syncing behind the list (the fading splash already lets taps through: 0
// is the earliest one); a few seconds measures the same tap once the launch
// has settled.
const TAP_DELAY_MS = Math.max(0, +(args['tap-delay'] ?? 300));
// --switch-stress 1: after the probe, hammer the chat list with row clicks 0
// to 64 ms apart (desktop: the list stays on screen) and count the page errors
// that raises (`switchErrors`). Opening a chat cancels the load in flight, and
// that cancellation must never surface as an error.
const SWITCH_STRESS = args['switch-stress'] === '1' || args['switch-stress'] === 'true';
// --trace: record the console timeline of every measured boot (perturbs timing
// slightly — use for diagnosis, not for the numbers).
const TRACE = args.trace === 'true' || args.trace === '1';
// --cpuprofile <dir>: write a V8 CPU profile of every measured boot (from
// navigation to usable + 3 s) for diagnosis.
const CPUPROFILE_DIR = args.cpuprofile ? resolve(args.cpuprofile) : null;
// --chrometrace <dir>: write a Chrome performance trace (main-thread native
// work: style, layout, paint, script compile) of every measured boot.
const CHROMETRACE_DIR = args.chrometrace ? resolve(args.chrometrace) : null;
const TRACE_CATEGORIES = [
  'devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8', 'v8.execute',
  'disabled-by-default-v8.compile', 'blink', 'blink.user_timing', 'loading', 'toplevel'
];

const DEVICES = {
  mobile: {
    viewport: {width: 412, height: 915},
    deviceScaleFactor: 2.625,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
    // Mid-range phone vs this desktop, Lighthouse's standard mobile factor.
    cpu: 4
  },
  desktop: {
    viewport: {width: 1280, height: 860},
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent: undefined,
    cpu: 1
  }
};

const log = (...m: any[]) => console.log(`[bench ${LABEL}]`, ...m);

const INSTRUMENT = (trace: boolean) => {
  const B: any = (window as any).__bench = {marks: {}, progress: [], longtasks: [], unread: null, rows: 0, logs: []};
  const now = () => performance.now();
  if(trace) {
    // Boot timeline: every console line, stamped with page time.
    for(const k of ['log', 'info', 'warn', 'error', 'debug']) {
      const orig = (console as any)[k];
      (console as any)[k] = function(...a: any[]) {
        if(B.logs.length < 6000) {
          B.logs.push([Math.round(now()), k, a.map((x) => typeof x === 'string' ? x : (x?.message ?? (typeof x === 'number' ? String(x) : ''))).join(' ').slice(0, 240)]);
        }
        return orig.apply(this, a);
      };
    }
  }
  const mark = (k: string) => {
    if(B.marks[k] === undefined) B.marks[k] = now();
  };
  let bootProgress: any;
  let hideSplash: any;
  Object.defineProperty(window, '__bootProgress', {
    configurable: true,
    get: () => bootProgress,
    set: (fn) => {
      bootProgress = function(step: number, total: number, label?: string) {
        B.progress.push({step, total, label, t: Math.round(now())});
        return fn.apply(this, arguments as any);
      };
    }
  });
  Object.defineProperty(window, '__hideBootSplash', {
    configurable: true,
    get: () => hideSplash,
    set: (fn) => {
      hideSplash = function() {
        mark('hideCalled');
        return fn.apply(this, arguments as any);
      };
    }
  });
  if(trace) {
    // Every call into the virtual MTProto server: [start, duration, method].
    B.vmt = [];
    let server: any;
    Object.defineProperty(window, '__phantomchatMTProtoServer', {
      configurable: true,
      get: () => server,
      set: (s) => {
        server = s;
        const orig = s?.handleMethod;
        if(typeof orig !== 'function') return;
        s.handleMethod = function(method: string) {
          const t0 = now();
          const done = () => B.vmt.length < 4000 && B.vmt.push([Math.round(t0), Math.round(now() - t0), method]);
          const res = orig.apply(this, arguments as any);
          Promise.resolve(res).then(done, done);
          return res;
        };
      }
    });
  }
  try {
    new PerformanceObserver((list) => {
      for(const e of list.getEntries()) B.longtasks.push([Math.round(e.startTime), Math.round(e.duration)]);
    }).observe({type: 'longtask', buffered: true} as any);
  } catch{}
  let seenSplash = false;
  const snapshot = () => {
    const rows = document.querySelectorAll('#folders-container .chatlist-chat');
    let withPreview = 0;
    rows.forEach((row) => {
      if((row.querySelector('.dialog-subtitle')?.textContent || '').trim()) withPreview++;
    });
    const badges = document.querySelectorAll('#folders-container .chatlist-chat .dialog-subtitle-badge-unread:not(.hide)').length;
    return {rows: rows.length, withPreview, badges};
  };
  // What the user sees the moment the splash starts to go away.
  const markSplash = () => {
    if(B.marks.splash !== undefined) return;
    mark('splash');
    B.atSplash = snapshot();
  };
  const check = () => {
    const splash = document.getElementById('phantomchat-boot-splash');
    if(splash) seenSplash = true;
    if(splash?.classList.contains('fade-out')) markSplash();
    if(seenSplash && !splash) {
      markSplash();
      mark('splashRemoved');
    }
    const {rows: rowCount, withPreview} = snapshot();
    if(rowCount) mark('firstRow');
    B.rows = rowCount;
    B.rowsWithPreview = withPreview;
    if(rowCount && withPreview >= Math.min(5, rowCount)) mark('list');
    if(B.marks.splash !== undefined && B.marks.list !== undefined) mark('usable');
  };
  const tick = () => {
    check();
    if(B.marks.usable === undefined) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // rAF stalls while hidden/throttled; a timer keeps sampling regardless.
  const timer = setInterval(() => {
    check();
    if(B.marks.usable !== undefined) clearInterval(timer);
  }, 50);
};

function tbt(longtasks: [number, number][], from: number, to: number) {
  let total = 0;
  for(const [start, duration] of longtasks) {
    const end = start + duration;
    const s = Math.max(start, from);
    const e = Math.min(end, to);
    if(e <= s) continue;
    // Blocking portion of a long task = beyond 50 ms, prorated to the window.
    const blocking = Math.max(0, duration - 50) * ((e - s) / duration);
    total += blocking;
  }
  return Math.round(total);
}

async function launch(profileDir: string, device: any, relayUrl: string) {
  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: CHROME,
    headless: !process.env.E2E_HEADED,
    viewport: device.viewport,
    deviceScaleFactor: device.deviceScaleFactor,
    isMobile: device.isMobile,
    hasTouch: device.hasTouch,
    ...(device.userAgent ? {userAgent: device.userAgent} : {}),
    serviceWorkers: 'block',
    args: ['--disable-renderer-backgrounding', '--disable-background-timer-throttling']
  });
  await context.addInitScript(`window.__phantomchatTestRelays = [{url: '${relayUrl}', read: true, write: true}];`);
  // tsx compiles with keepNames: serialized functions call esbuild's __name
  // helper, which does not exist in the page.
  await context.addInitScript('window.__name = window.__name || ((f) => f);');
  // The PWA install modal auto-opens once per session on Chromium and sits
  // over the chat list; a returning user has long dismissed it.
  await context.addInitScript('try { sessionStorage.setItem(\'install-prompt-shown\', \'1\'); } catch(e) {}');
  await context.addInitScript(INSTRUMENT, TRACE);
  const page = context.pages()[0] || await context.newPage();
  return {context, page};
}

async function runOnce(scenario: string, run: number, appUrl: string) {
  const [deviceName, networkName] = scenario.split('-');
  const device = DEVICES[deviceName];
  const network = NETWORK_PROFILES[networkName];
  if(!device || !network) throw new Error(`unknown scenario ${scenario}`);

  const profileDir = join(tmpdir(), `phantomchat-bench-${process.pid}-${Date.now()}`);
  cpSync(join(GOLDEN, 'profile'), profileDir, {recursive: true});
  const relay = new BenchRelay(NETWORK_PROFILES.lan);
  relay.load(join(GOLDEN, 'relay-events.json'));
  const meta = JSON.parse(readFileSync(join(GOLDEN, 'meta.json'), 'utf8'));
  await relay.start(meta.relayPort || 7788);

  try {
    // Warm-up boots: fill the HTTP cache for this build (see WARMUPS).
    for(let i = 0; i < WARMUPS; i++) {
      const {context, page} = await launch(profileDir, device, relay.url);
      await page.goto(appUrl, {waitUntil: 'commit'});
      await page.waitForFunction(() => (window as any).__bench?.marks?.usable !== undefined, null, {timeout: TIMEOUT_MS}).catch(() => {});
      await page.waitForTimeout(4000);
      await context.close();
    }

    relay.setProfile(network);
    const {context, page} = await launch(profileDir, device, relay.url);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const cdp = await context.newCDPSession(page);
    if(device.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', {rate: device.cpu});
    if(CPUPROFILE_DIR) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', {interval: 250});
      await cdp.send('Profiler.start');
    }
    const traceEvents: any[] = [];
    if(CHROMETRACE_DIR) {
      cdp.on('Tracing.dataCollected', (e: any) => traceEvents.push(...e.value));
      await cdp.send('Tracing.start', {
        transferMode: 'ReportEvents',
        traceConfig: {includedCategories: TRACE_CATEGORIES}
      } as any);
    }

    await page.goto(appUrl, {waitUntil: 'commit'});
    let timedOut = false;
    await page.waitForFunction(() => (window as any).__bench?.marks?.usable !== undefined, null, {timeout: TIMEOUT_MS})
    .catch(() => { timedOut = true; });

    if(CPUPROFILE_DIR) {
      await page.waitForTimeout(3000);
      const {profile} = await cdp.send('Profiler.stop');
      const navStart = await page.evaluate(() => performance.timeOrigin);
      mkdirSync(CPUPROFILE_DIR, {recursive: true});
      writeFileSync(join(CPUPROFILE_DIR, `${LABEL}-${scenario}-${run}.cpuprofile`), JSON.stringify(profile));
      writeFileSync(join(CPUPROFILE_DIR, `${LABEL}-${scenario}-${run}.meta.json`), JSON.stringify({
        navStart,
        marks: await page.evaluate(() => (window as any).__bench?.marks),
        progress: await page.evaluate(() => (window as any).__bench?.progress)
      }));
    }

    if(CHROMETRACE_DIR) {
      if(!CPUPROFILE_DIR) await page.waitForTimeout(3000);
      const complete = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
      await cdp.send('Tracing.end');
      await complete;
      mkdirSync(CHROMETRACE_DIR, {recursive: true});
      writeFileSync(join(CHROMETRACE_DIR, `${LABEL}-${scenario}-${run}.trace.json`), JSON.stringify({
        traceEvents,
        metadata: {
          navStart: await page.evaluate(() => performance.timeOrigin),
          marks: await page.evaluate(() => (window as any).__bench?.marks)
        }
      }));
    }

    // Canvas inventory at usable (diagnosis): every canvas the boot created.
    const canvases = TRACE ? await page.evaluate(() => [...document.querySelectorAll('canvas')].map((c) => {
      const r = c.getBoundingClientRect();
      const owner = c.closest('[class]')?.className?.toString().slice(0, 80);
      return {w: c.width, h: c.height, css: [Math.round(r.width), Math.round(r.height), Math.round(r.left), Math.round(r.top)], owner,
        visible: !!(c.offsetParent || c.getClientRects().length)};
    })) : undefined;

    // Interaction probe: open the 3rd chat (the desktop build auto-opens the
    // top one) and time the first painted bubble.
    let openChat: number | null = null;
    let wallpaper: boolean | null = null;
    let wallpaperMs: number | null = null;
    if(!timedOut) {
      await page.waitForTimeout(TAP_DELAY_MS);
      const row = page.locator('#folders-container .chatlist-chat').nth(2);
      if(await row.count()) {
        const peerId = await row.getAttribute('data-peer-id');
        const t0 = Date.now();
        // tweb listens for touch on touch devices: a synthetic mouse click
        // never opens the chat there.
        if(device.hasTouch) await row.tap({timeout: 10000}).catch(() => {});
        else await row.click({timeout: 10000}).catch(() => {});
        const ok = await page.waitForFunction((pid) => {
          const bubbles = document.querySelectorAll('.bubbles .bubble[data-mid]');
          const chat = (window as any).appImManager?.chat;
          return bubbles.length > 0 && (!chat || String(chat.peerId) === pid);
        }, peerId, {timeout: 15000}).then(() => true, () => false);
        openChat = ok ? Date.now() - t0 : null;
        // The opened chat must show its wallpaper (a background item with a
        // canvas or image) within 2 s — guards the deferred boot wallpaper.
        // `wallpaperMs` is how long after the chat opened it showed (0 = it
        // was already there), null if it never did within 15 s.
        if(ok) {
          const w0 = Date.now();
          const shown = await page.waitForFunction(() => {
            const chat = (window as any).appImManager?.chat;
            const item = chat?.container?.querySelector('.chat-background .chat-background-item');
            return !!item && !!item.querySelector('canvas, img');
          }, null, {timeout: 15000, polling: 50}).then(() => true, () => false);
          wallpaperMs = shown ? Date.now() - w0 : null;
          wallpaper = shown && wallpaperMs <= 2000;
        }
      }
    }
    let switchErrors: number | null = null;
    if(SWITCH_STRESS && !device.hasTouch && !timedOut) {
      await page.waitForTimeout(1500);
      const before = errors.length;
      await page.evaluate(async() => {
        const rows = [...document.querySelectorAll('#folders-container .chatlist-chat')].slice(0, 8) as HTMLElement[];
        let n = 0;
        for(let round = 0; round < 4; round++) {
          for(const gap of [0, 0, 1, 2, 4, 8, 16, 32, 64]) {
            const row = rows[1 + (n++ % (rows.length - 1))];
            const rect = row.getBoundingClientRect();
            const init = {bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 10, button: 0, view: window};
            for(const type of ['mousedown', 'mouseup', 'click']) row.dispatchEvent(new MouseEvent(type, init));
            if(gap) await new Promise((resolve) => setTimeout(resolve, gap));
          }
        }
      });
      await page.waitForTimeout(3000);
      switchErrors = errors.length - before;
    }
    await page.waitForTimeout(5200);
    const B = await page.evaluate(() => {
      const b = (window as any).__bench;
      b.unread = document.querySelectorAll('#folders-container .chatlist-chat .dialog-subtitle-badge-unread:not(.hide)').length;
      return b;
    });
    await context.close();

    const m = B.marks;
    const usable = m.usable ?? null;
    const result = {
      label: LABEL,
      scenario,
      run,
      timedOut,
      splash: m.splash != null ? Math.round(m.splash) : null,
      hideCalled: m.hideCalled != null ? Math.round(m.hideCalled) : null,
      firstRow: m.firstRow != null ? Math.round(m.firstRow) : null,
      list: m.list != null ? Math.round(m.list) : null,
      usable: usable != null ? Math.round(usable) : null,
      openChat,
      wallpaper,
      wallpaperMs,
      tbtBoot: usable != null ? tbt(B.longtasks, 0, usable) : null,
      tbtAfter: usable != null ? tbt(B.longtasks, usable, usable + 5000) : null,
      rows: B.rows,
      rowsWithPreview: B.rowsWithPreview,
      unreadBadges: B.unread,
      atSplash: B.atSplash ?? null,
      ...(TRACE ? {logs: B.logs, longtasks: B.longtasks, vmt: B.vmt, canvases} : {}),
      progress: B.progress,
      ...(switchErrors != null ? {switchErrors} : {}),
      errors: errors.slice(0, 5)
    };
    return result;
  } finally {
    await relay.stop();
    rmSync(profileDir, {recursive: true, force: true});
  }
}

function median(values: number[]) {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if(!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
}

async function main() {
  if(!existsSync(join(GOLDEN, 'profile'))) throw new Error(`no golden profile at ${GOLDEN} — run seed-startup-profile.ts first`);
  mkdirSync(OUT, {recursive: true});
  const server = await startStaticServer(DIST, 8080);
  const all = [];
  try {
    for(const scenario of SCENARIOS) {
      for(let run = 1; run <= RUNS; run++) {
        const r = await runOnce(scenario, run, server.url + '/');
        all.push(r);
        // Incremental record: a crash or kill keeps every finished run.
        appendFileSync(join(OUT, `${LABEL}-runs.jsonl`), JSON.stringify({...r, logs: undefined, longtasks: undefined, vmt: undefined}) + '\n');
        log(scenario, `#${run}`, `splash=${r.splash} list=${r.list} usable=${r.usable} openChat=${r.openChat} wp=${r.wallpaper}${r.wallpaper === false ? '(' + r.wallpaperMs + 'ms)' : ''} tbtBoot=${r.tbtBoot} tbtAfter=${r.tbtAfter} rows=${r.rows}/${r.rowsWithPreview} unread=${r.unreadBadges} atSplash=${r.atSplash ? `${r.atSplash.rows}/${r.atSplash.withPreview}/${r.atSplash.badges}` : '-'}${r.timedOut ? ' TIMEOUT' : ''}${r.switchErrors != null ? ' switchErrors=' + r.switchErrors : ''}${r.errors.length ? ' errors=' + r.errors.length : ''}`);
      }
    }
  } finally {
    await server.close();
  }
  const summary = SCENARIOS.map((scenario) => {
    const rs = all.filter((r) => r.scenario === scenario);
    const med = (k: string) => median(rs.map((r) => r[k]));
    return {
      scenario,
      runs: rs.length,
      timeouts: rs.filter((r) => r.timedOut).length,
      splash: med('splash'),
      list: med('list'),
      usable: med('usable'),
      openChat: med('openChat'),
      tbtBoot: med('tbtBoot'),
      tbtAfter: med('tbtAfter'),
      unreadBadges: med('unreadBadges')
    };
  });
  const file = join(OUT, `${LABEL}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({label: LABEL, dist: DIST, golden: GOLDEN, summary, runs: all}, null, 2));
  console.table(summary);
  log('results →', file);
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});

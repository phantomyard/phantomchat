import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';

// The upgrade smoke's relaunch hung on firstWindow() for 120s in roughly half
// of Linux runs (phantomchat-v1.1.148, .149, .150). The relaunched shell's first
// navigation is controlled by the service worker the old release registered.
// Playwright's page session buffers every child-target attach until
// Page.getFrameTree answers, Chromium does not answer that until the
// navigation commits, and the navigation waits on the service worker that the
// buffered attach keeps paused (waitForDebuggerOnStart): a deadlock. Still
// present in playwright-core 1.65.2. patches/playwright-core@*.patch buffers
// only iframes and workers, which need the frame tree; anything else is
// released at once. This pins that patch, so a Playwright bump that drops it
// fails here instead of bringing the flake back.
const require = createRequire(import.meta.url);
const playwrightDir = dirname(require.resolve('playwright/package.json'));
const coreDir = dirname(require.resolve('playwright-core', {paths: [playwrightDir]}));
const source = readFileSync(join(coreDir, 'lib/server/chromium/crPage.js'), 'utf8');

// The method body, run against a stub FrameSession: no browser needed.
function onAttachedToTarget(): (this: any, event: any) => void {
  const start = source.indexOf('  _onAttachedToTarget(event) {');
  expect(start, 'FrameSession._onAttachedToTarget moved; re-check the patch').toBeGreaterThan(-1);
  const end = source.indexOf('\n  }\n', start);
  const body = source.slice(source.indexOf('{', start) + 1, end);
  return new Function('event', 'import_page', body) as any;
}

function stubSession() {
  const detached: string[] = [];
  return {
    detached,
    _client: {createChildSession: (id: string) => ({detach: async(): Promise<void> => void detached.push(id), _sendMayFail(): void {}})},
    _bufferedAttachedToTargetEvents: [] as any[]
  };
}

const attach = (type: string, sessionId: string) => ({sessionId, waitingForDebugger: true, targetInfo: {type, targetId: sessionId, url: 'app://localhost/sw.js'}});

describe('Playwright service-worker attach during page init', () => {
  test('releases a service worker at once instead of buffering it', () => {
    const fn = onAttachedToTarget();
    const frame = stubSession();
    fn.call(frame, attach('service_worker', 'sw'));
    expect(frame._bufferedAttachedToTargetEvents).toEqual([]);
    expect(frame.detached).toEqual(['sw']);
  });

  test('still buffers iframes and workers, which need the frame tree', () => {
    const fn = onAttachedToTarget();
    const frame = stubSession();
    fn.call(frame, attach('iframe', 'f'));
    fn.call(frame, attach('worker', 'w'));
    expect(frame._bufferedAttachedToTargetEvents.map((e: any) => e.sessionId)).toEqual(['f', 'w']);
    expect(frame.detached).toEqual([]);
  });
});

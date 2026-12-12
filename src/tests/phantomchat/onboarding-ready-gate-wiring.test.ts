/**
 * Regression pins for the cold-start ready gate on the REAL PhantomChat.chat
 * identity flow (#217 / PR #218, then the local-first startup rework).
 *
 * #217: `whenChatListReady` was awaited only in index.ts's fallback
 * Telegram-signed-in branches, while the identity flow in
 * phantomchat-onboarding-integration.ts dismissed the boot splash right
 * after `pageIm.mount()` — so the splash lifted on an empty chat list.
 *
 * Local-first rework: the gate then also waited for the cross-device
 * read-state settle and the boot flow awaited the relays before the chat page
 * mounted, so every launch sat on the splash for a relay round trip plus a
 * full reconcile (seconds on a phone, the whole bound on a dead network).
 * The splash now lifts as soon as the cached chat list is on screen; the
 * network converges behind it.
 *
 * CI runs unit tests only (no Playwright), so these source-contract tests pin
 * the wiring.
 */
import {describe, it, expect} from 'vitest';
import {readFileSync} from 'fs';
import {join} from 'path';

const SRC = join(__dirname, '../..');
const flowSrc = readFileSync(join(SRC, 'pages/phantomchat-onboarding-integration.ts'), 'utf8');
const gateSrc = readFileSync(join(SRC, 'lib/phantomchat/phantomchat-ready-gate.ts'), 'utf8');
const bridgeSrc = readFileSync(join(SRC, 'lib/phantomchat/phantomchat-bridge.ts'), 'utf8');

/** The identity flow from the bridge init up to the chat page mount. */
function bootPathToMount(): string {
  const start = flowSrc.indexOf('await bridge.init(');
  const end = flowSrc.indexOf('await pageIm.default.mount()');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return flowSrc.slice(start, end);
}

/** Drop the bodies of background tasks (`void (async() => { … })()`): an
 * await inside one does not hold the boot. */
function stripBackgroundTasks(src: string): string {
  const marker = 'void (async() => {';
  let out = '';
  let i = 0;
  for(;;) {
    const at = src.indexOf(marker, i);
    if(at === -1) return out + src.slice(i);
    out += src.slice(i, at);
    let depth = 0;
    let j = at + marker.length - 1;
    for(; j < src.length; j++) {
      if(src[j] === '{') depth++;
      else if(src[j] === '}' && --depth === 0) break;
    }
    i = j + 1;
  }
}

describe('cold-start ready gate — PhantomChat identity flow', () => {
  it('dismisses the boot splash ONLY through the ready gate', () => {
    // Exactly one dismissal in the identity flow, and it lives inside the
    // gate's then-callback — no bare early hide.
    const hides = flowSrc.match(/__hideBootSplash/g);
    expect(hides).toHaveLength(1);
    const gate = flowSrc.match(/void\s+whenChatListReady\(\)\s*\.\s*then\(([\s\S]*?)\}\s*\)\s*;/);
    expect(gate).toBeTruthy();
    expect(gate![1]).toContain('__hideBootSplash');
    // The dismissal is scheduled (void, not awaited) so the init below it
    // keeps flowing while the rows paint.
    expect(flowSrc).not.toMatch(/await\s+whenChatListReady/);
  });

  it('imports the marker and the waiter from the ready-gate module', () => {
    expect(flowSrc).toMatch(
      /import\s*\{\s*markChatListReady,\s*whenChatListReady\s*\}\s*from\s*'@lib\/phantomchat\/phantomchat-ready-gate'/
    );
  });

  it('marks the local signal from the chat-list paint AND the preview refresh', () => {
    // Paint watcher: the cached list on screen with its previews (warm boot).
    expect(flowSrc).toMatch(/watchChatListPaint\(\s*\(\)\s*=>\s*markChatListReady\('previews'\)\s*\)/);
    // Refresh: completes previews the cached list was missing (cold profile).
    expect(flowSrc).toMatch(/previewsReady\s*\.then\(\(\)\s*=>\s*markChatListReady\('previews'\)\)/);
    // The watcher starts after the mount (no rows exist before it) and stops
    // when the gate resolves.
    const mount = flowSrc.indexOf('await pageIm.default.mount()');
    const watch = flowSrc.indexOf('watchChatListPaint(');
    expect(watch).toBeGreaterThan(mount);
    const gate = flowSrc.match(/void\s+whenChatListReady\(\)\s*\.\s*then\(([\s\S]*?)\}\s*\)\s*;/);
    expect(gate![1]).toContain('stopChatListPaintWatch()');
  });

  it('never holds the splash on the network', () => {
    // No network-bound readiness signal is produced or waited on.
    expect(flowSrc).not.toContain("markChatListReady('read-state')");
    expect(gateSrc).not.toMatch(/'read-state'/);
    // Nothing between the bridge init and the chat page mount awaits a relay.
    const boot = bootPathToMount();
    const blocking = stripBackgroundTasks(boot);
    expect(blocking).not.toMatch(/await\s+[\w?.()]*whenSubscribed/);
    expect(blocking).not.toMatch(/await\s+[\w?.()]*loadCanonicalRelays/);
    // NIP-65 is still requested here: the pool keeps it and sends it at the
    // end of its own initialize(), with no wait on this path.
    expect(blocking).toContain('bridge.publishNip65(');
  });

  it('boots on the cached relay list instead of fetching /relays.json first', () => {
    const init = bridgeSrc.slice(bridgeSrc.indexOf('async init('), bridgeSrc.indexOf('private async revalidateCanonicalRelays('));
    expect(init).toContain('readCachedCanonicalRelays()');
    expect(init).not.toMatch(/await\s+loadCanonicalRelays/);
    expect(init).toMatch(/void this\.revalidateCanonicalRelays\(/);
  });

  it('gate still resolves bounded — stuck local work can never wedge the splash', () => {
    // Timeout escape hatch must stay in the gate module.
    expect(gateSrc).toMatch(/setTimeout\s*\(\s*finish\s*,\s*timeoutMs\s*\)/);
    expect(gateSrc).toMatch(/READY_TIMEOUT_MS\s*=\s*4_000/);
  });

  it('normalizes the unread counters after every read-state reconcile (#218 review)', () => {
    // reconcileUnreadFromStore is awaited inside the reconcile, so the counter
    // normalization is ordered after the read-state settle, not racing it.
    const reconcile = flowSrc.slice(flowSrc.indexOf('const reconcileOnce = async() =>'));
    const settle = reconcile.indexOf('readStateSync.reconcile()');
    const normalize = reconcile.indexOf('await reconcileUnreadFromStore()');
    expect(settle).toBeGreaterThan(-1);
    expect(normalize).toBeGreaterThan(settle);
    expect(flowSrc).not.toMatch(/void\s+reconcileUnreadFromStore\(\)\.then/);
  });

  it('offline cold start normalizes the unread counters from local cursors (#218 review)', () => {
    // navigator.onLine === false: no reconcile can run until the network is
    // back, and local cursors are all there is.
    expect(flowSrc).toMatch(/navigator\.onLine === false[\s\S]{0,300}reconcileUnreadFromStore\(\)/);
  });

  it('read-state no-remote does not hold the retry loop hostage (#218 review)', () => {
    // 'no-remote-nothing-local' is the NORMAL read-state steady state on an
    // account that has read nothing yet — only a hard failure keeps retrying.
    expect(flowSrc).toContain('rBlocking');
    expect(flowSrc).toMatch(/!rBlocking\(r\)/);
  });

  it('the reconcile loop waits for the relay pool to exist before asking it', () => {
    // whenSubscribed() answers false at once before the pool's relay entries
    // exist, which burned the first attempt on a 3s backoff.
    const loop = flowSrc.slice(flowSrc.indexOf('const MAX_ATTEMPTS = 5;'));
    const init = loop.indexOf('whenInitialized');
    const subscribed = loop.indexOf('whenSubscribed(10000)');
    expect(init).toBeGreaterThan(-1);
    expect(subscribed).toBeGreaterThan(init);
  });
});

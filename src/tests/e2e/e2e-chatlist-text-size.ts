// @ts-nocheck
/**
 * Local Chromium regression: chat-list and top-bar type follow Message Text Size.
 *
 * Owner request (2026-11-29): the chat-list title is 1px smaller than the message
 * text size, the preview line 2px smaller, and the chat top bar's title/subtitle
 * use the same two sizes, so the Settings > Text Size slider (12-20px) resizes
 * them. Both are clamped (12px floor, a ceiling that fits the fixed boxes) because
 * the dialog row is a fixed 56px (virtual-list itemSize) and the top-bar info box
 * a fixed 46px.
 *
 * What is pinned here, at every slider value on a desktop AND a handheld
 * viewport: the computed sizes, and that the title/preview/top-bar lines sit
 * inside their fixed boxes (no overflow, no clipped line box).
 *
 * Start Vite separately, then run:
 * FUZZ_APP_URL=http://127.0.0.1:8080 pnpm exec tsx src/tests/e2e/e2e-chatlist-text-size.ts
 * Uses disposable identities and its own in-process relay; no Docker required.
 * CHROMIUM_PATH overrides the browser when Playwright's pinned build is absent.
 * SHOT_DIR=<dir> saves a screenshot per viewport and size.
 */
import assert from 'node:assert/strict';
import {WebSocketServer} from 'ws';
import {chromium} from 'playwright';
import {matchFilters} from 'nostr-tools';
import {bootHarness} from '../fuzz/harness';
import {LocalRelay} from './helpers/local-relay';

// An isolated NIP-01 relay avoids Docker permissions and shared test containers.
let relayServer: WebSocketServer;
LocalRelay.prototype.start = async function() {
  relayServer = new WebSocketServer({host: '127.0.0.1', port: 0});
  await new Promise<void>((resolve) => relayServer.once('listening', resolve));
  this.url = `ws://127.0.0.1:${relayServer.address().port}`;
  const events = new Map();
  const subscriptions = new Map();
  relayServer.on('connection', (socket) => {
    subscriptions.set(socket, new Map());
    socket.on('close', () => subscriptions.delete(socket));
    socket.on('message', (raw) => {
      const [kind, id, ...rest] = JSON.parse(String(raw));
      const send = (s, msg) => s.readyState === 1 && s.send(JSON.stringify(msg));
      if(kind === 'EVENT') {
        const event = id;
        events.set(event.id, event);
        send(socket, ['OK', event.id, true, '']);
        for(const [client, subs] of subscriptions) {
          for(const [sub, filters] of subs) {
            if(matchFilters(filters, event)) send(client, ['EVENT', sub, event]);
          }
        }
      } else if(kind === 'REQ') {
        subscriptions.get(socket).set(id, rest);
        for(const event of events.values()) {
          if(matchFilters(rest, event)) send(socket, ['EVENT', id, event]);
        }
        send(socket, ['EOSE', id]);
      } else if(kind === 'CLOSE') subscriptions.get(socket).delete(id);
    });
  });
};
LocalRelay.prototype.stop = async function() {
  for(const client of relayServer.clients) client.terminate();
  await new Promise<void>((resolve) => relayServer.close(() => resolve()));
};

// Keep onboarding independent of public profile/asset services. The actual
// messaging transport is the local relay above; all app assets come from Vite.
const launch = chromium.launch.bind(chromium);
chromium.launch = async(options) => {
  const browser = await launch({...options, ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {})});
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async(contextOptions) => {
    const context = await newContext(contextOptions);
    context.on('page', (page) => {
      page.on('domcontentloaded', () => console.log('browser DOM loaded'));
      page.on('pageerror', (error) => console.error('browser pageerror:', error.message));
    });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return ['127.0.0.1', 'localhost'].includes(url.hostname) ? route.continue() : route.abort();
    });
    return context;
  };
  return browser;
};

const SIZES = [12, 13, 14, 15, 16, 17, 18, 19, 20];
const VIEWPORTS = [
  {name: 'desktop', width: 1280, height: 800},
  {name: 'handheld', width: 390, height: 844}
];
// Must match the clamp() ceilings of --chatlist-{title,subtitle}-text-size in
// style.scss. Uncapped, 20px overflows the 46px top-bar info box.
const TITLE_MAX = 18;
const SUBTITLE_MAX = 16;
const clampPx = (min, value, max) => Math.min(max, Math.max(min, value));

async function main() {
  const {ctx, teardown} = await bootHarness({consoleBufferMax: 1500});
  const A = ctx.users.userA;
  const B = ctx.users.userB;
  const ready = async(page) => page.waitForFunction(() =>
    window.appImManager?.setPeer && window.__phantomchatChatAPI && window.__phantomchatGroupAPI,
  undefined, {timeout: 60000});
  const failures = [];
  try {
    await Promise.all([ready(A.page), ready(B.page)]);
    // tsx (esbuild keepNames) wraps named inner functions in __name(); the page
    // has no such global, so give it an identity shim before measure() runs.
    await A.page.evaluate('globalThis.__name = (fn) => fn');
    // A long name and preview so ellipsis + the longest line boxes are exercised.
    const group = await B.page.evaluate(async(other) => {
      const {getGroupAPI} = await import('/src/lib/phantomchat/group-api.ts');
      return getGroupAPI().createGroup('Text size regression with a fairly long group name', [other]);
    }, A.pubkeyHex);
    let groupPeer;
    const deadline = Date.now() + 30000;
    while(!groupPeer && Date.now() < deadline) {
      groupPeer = await A.page.evaluate(async(gid) => {
        const {getGroupStore} = await import('/src/lib/phantomchat/group-store.ts');
        return (await getGroupStore().get(gid))?.peerId;
      }, group).catch(() => undefined);
      if(!groupPeer) await A.page.waitForTimeout(500);
    }
    assert.ok(groupPeer, 'group reached user A');
    const text = 'Preview line, gjpqy descenders and a long tail so it ellipsises nicely';
    await B.page.evaluate(async({gid, content}) => {
      const {getGroupAPI} = await import('/src/lib/phantomchat/group-api.ts');
      await getGroupAPI().sendMessage(gid, content);
    }, {gid: group, content: text});

    const rowSelector = `.chatlist-chat[data-peer-id="${groupPeer}"]`;
    await A.page.locator('[data-filter-id="3"]').first().click();
    await A.page.locator(rowSelector).first().waitFor({timeout: 30000});
    await A.page.waitForFunction(({selector, text}) =>
      document.querySelector(selector)?.querySelector('.row-subtitle')?.textContent?.includes(text.slice(0, 12)),
    {selector: rowSelector, text}, {timeout: 30000});

    const setSize = (size) => A.page.evaluate(async(value) => {
      const {setAppSettings} = await import('/src/stores/appSettings.ts');
      setAppSettings('messagesTextSize', value);
    }, size);

    const measure = (selector) => A.page.evaluate((selector) => {
      const box = (el) => el && el.getBoundingClientRect();
      const css = (el) => el && getComputedStyle(el);
      const row = document.querySelector(selector);
      const title = row?.querySelector('.row-title:not(.row-title-right)');
      const subtitle = row?.querySelector('.row-subtitle:not(.row-subtitle-right)');
      const time = row?.querySelector('.row-title-right');
      const topbar = document.querySelector('.chat.active .topbar') || document.querySelector('.topbar');
      const info = topbar?.querySelector('.chat-info');
      const userTitle = topbar?.querySelector('.user-title');
      const bottom = topbar?.querySelector('.person .bottom');
      const pick = (el) => el && {fontSize: parseFloat(css(el).fontSize), lineHeight: css(el).lineHeight, top: box(el).top, bottom: box(el).bottom, height: box(el).height, visible: box(el).height > 0};
      return {
        row: row && {top: box(row).top, bottom: box(row).bottom, height: box(row).height, visible: box(row).height > 0},
        title: pick(title), subtitle: pick(subtitle), time: pick(time),
        info: info && {top: box(info).top, bottom: box(info).bottom, height: box(info).height, visible: box(info).height > 0},
        userTitle: pick(userTitle), bottom: pick(bottom)
      };
    }, selector);

    const check = (label, cond) => { if(!cond) failures.push(label); };

    for(const viewport of VIEWPORTS) {
      await A.page.setViewportSize({width: viewport.width, height: viewport.height});
      // Chat list first (on handhelds the list is hidden once a chat is open).
      if(viewport.name === 'handheld') {
        await A.page.evaluate(() => window.appImManager.setPeer({peerId: NaN})).catch(() => {});
        await A.page.waitForTimeout(800);
      }
      let timeSizeAt16;
      for(const size of SIZES) {
        await setSize(size);
        await A.page.waitForTimeout(250);
        const m = await measure(rowSelector);
        const wantTitle = clampPx(12, size - 1, TITLE_MAX);
        const wantSub = clampPx(12, size - 2, SUBTITLE_MAX);
        console.log('LIST', viewport.name, size, JSON.stringify(m.row), 'title', JSON.stringify(m.title), 'sub', JSON.stringify(m.subtitle), 'time', m.time?.fontSize);
        const tag = `${viewport.name} list @${size}`;
        check(`${tag}: row visible`, m.row?.visible);
        check(`${tag}: title ${m.title?.fontSize} != ${wantTitle}`, m.title?.fontSize === wantTitle);
        check(`${tag}: preview ${m.subtitle?.fontSize} != ${wantSub}`, m.subtitle?.fontSize === wantSub);
        check(`${tag}: title overflows row`, m.title.top >= m.row.top - 0.5 && m.title.bottom <= m.row.bottom + 0.5);
        check(`${tag}: preview overflows row`, m.subtitle.top >= m.row.top - 0.5 && m.subtitle.bottom <= m.row.bottom + 0.5);
        check(`${tag}: title/preview overlap`, m.title.bottom <= m.subtitle.top + 0.5);
        if(size === 16) timeSizeAt16 = m.time?.fontSize;
        else check(`${tag}: timestamp moved with slider`, timeSizeAt16 === undefined || m.time?.fontSize === timeSizeAt16);
        if(process.env.SHOT_DIR) await A.page.screenshot({path: `${process.env.SHOT_DIR}/${viewport.name}-list-${size}.png`});
      }

      await A.page.evaluate((peerId) => window.appImManager.setPeer({peerId}), groupPeer);
      await A.page.waitForFunction(() => {
        const t = document.querySelector('.chat.active .topbar .user-title') || document.querySelector('.topbar .user-title');
        return t && t.getBoundingClientRect().height > 0 && t.textContent.length > 0;
      }, undefined, {timeout: 15000});
      await A.page.waitForTimeout(600);
      for(const size of SIZES) {
        await setSize(size);
        await A.page.waitForTimeout(250);
        const m = await measure(rowSelector);
        const wantTitle = clampPx(12, size - 1, TITLE_MAX);
        const wantSub = clampPx(12, size - 2, SUBTITLE_MAX);
        console.log('TOPBAR', viewport.name, size, JSON.stringify(m.info), 'title', JSON.stringify(m.userTitle), 'sub', JSON.stringify(m.bottom));
        const tag = `${viewport.name} topbar @${size}`;
        check(`${tag}: title ${m.userTitle?.fontSize} != ${wantTitle}`, m.userTitle?.fontSize === wantTitle);
        check(`${tag}: subtitle ${m.bottom?.fontSize} != ${wantSub}`, m.bottom?.fontSize === wantSub);
        check(`${tag}: title overflows info box`, m.userTitle.top >= m.info.top - 0.5 && m.userTitle.bottom <= m.info.bottom + 0.5);
        check(`${tag}: subtitle overflows info box`, m.bottom.top >= m.info.top - 0.5 && m.bottom.bottom <= m.info.bottom + 0.5);
        if(process.env.SHOT_DIR) await A.page.screenshot({path: `${process.env.SHOT_DIR}/${viewport.name}-topbar-${size}.png`});
      }
    }
    await setSize(16);
    assert.deepEqual(failures, [], 'text-size failures:\n' + failures.join('\n'));
    console.log('PASS chat-list + top-bar type follows Message Text Size and fits at 12-20px');
  } catch(error) {
    console.error('USER A console', A.consoleLog.slice(-30).join('\n'));
    throw error;
  } finally {
    await teardown();
  }
}

main().then(() => process.exit(0)).catch((error) => {console.error(error); process.exit(1);});

// @ts-nocheck
/**
 * Local Chromium regression: in Graphite Corporate, the SENT bubble takes the
 * selected chat-list row's colour in both Day and Night; Boring Corporate's
 * sent bubbles keep their original palette in both modes.
 *
 * Start Vite separately, then run:
 * FUZZ_APP_URL=http://127.0.0.1:8080 pnpm exec tsx src/tests/e2e/e2e-graphite-out-bubble.ts
 * Uses disposable identities and its own in-process relay; no Docker required.
 * CHROMIUM_PATH overrides the browser when Playwright's pinned build is absent.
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
  await new Promise<void>((resolve) => relayServer.close(() => resolve));
};

const launch = chromium.launch.bind(chromium);
chromium.launch = async(options) => {
  const browser = await launch({...options, ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {})});
  return browser;
};

const toRGB = (computed) => {
  const match = /rgba?\(([^)]+)\)/.exec(computed);
  assert.ok(match, `unparsable colour: ${computed}`);
  return match[1].split(',').slice(0, 3).map((part) => parseFloat(part)).map(Math.round);
};

async function main() {
  const {ctx, teardown} = await bootHarness({consoleBufferMax: 1500});
  const A = ctx.users.userA;
  const B = ctx.users.userB;
  const ready = async(page) => page.waitForFunction(() =>
    window.appImManager?.setPeer && window.__phantomchatChatAPI && window.__phantomchatGroupAPI,
  undefined, {timeout: 60000});
  try {
    await Promise.all([ready(A.page), ready(B.page)]);
    const group = await B.page.evaluate(async(other) => {
      const {getGroupAPI} = await import('/src/lib/phantomchat/group-api.ts');
      return getGroupAPI().createGroup('Out bubble colour regression', [other]);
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

    // A sends, so A's chat view carries a real .bubble.is-out.
    await A.page.evaluate(async({gid, content}) => {
      const {getGroupAPI} = await import('/src/lib/phantomchat/group-api.ts');
      await getGroupAPI().sendMessage(gid, content);
    }, {gid: group, content: 'out-bubble-colour-baseline'});
    const sent = async() => A.page.evaluate(async({gid, content}) => {
      const {getMessageStore} = await import('/src/lib/phantomchat/message-store.ts');
      const rows = await getMessageStore().getMessages(`group:${gid}`, 100);
      return rows.some((row) => row.content === content);
    }, {gid: group, content: 'out-bubble-colour-baseline'});
    const limit = Date.now() + 30000;
    while(Date.now() < limit && !(await sent().catch(() => false))) await A.page.waitForTimeout(300);
    assert.ok(await sent(), 'baseline message stored');

    await A.page.evaluate((peerId) => window.appImManager.setPeer({peerId}), groupPeer);
    const bubbleSelector = '.bubbles .bubble.is-out .bubble-content';
    await A.page.locator(bubbleSelector).first().waitFor({timeout: 30000});

    const rowSelector = `.chatlist-chat[data-peer-id="${groupPeer}"]`;
    // The chatlist lives behind a folder tab; click it the way the other e2e does.
    await A.page.locator('[data-filter-id="3"]').first().click().catch(() => {});
    await A.page.waitForTimeout(500);
    await A.page.locator(rowSelector).first().waitFor({timeout: 30000});
    await A.page.waitForFunction((selector) =>
      document.querySelector(selector)?.classList.contains('active'), rowSelector, {timeout: 15000});

    /** Applies a theme on <html> exactly the way the boot script and the day/night toggle do. */
    const applyTheme = async({uiTheme, uiVariant = null, night}) => A.page.evaluate(({uiTheme, uiVariant, night}) => {
      if(uiTheme) document.documentElement.setAttribute('data-ui-theme', uiTheme);
      else document.documentElement.removeAttribute('data-ui-theme');
      if(uiVariant) document.documentElement.setAttribute('data-ui-variant', uiVariant);
      else document.documentElement.removeAttribute('data-ui-variant');
      document.documentElement.classList.toggle('night', night);
    }, {uiTheme, uiVariant, night});

    const measure = async() => A.page.evaluate(({bubbleSelector, rowSelector}) => {
      const bubble = document.querySelector(bubbleSelector);
      const row = document.querySelector(rowSelector);
      if(!bubble || !row) return null;
      return {
        bubble: getComputedStyle(bubble).backgroundColor,
        row: getComputedStyle(row).backgroundColor
      };
    }, {bubbleSelector, rowSelector});

    const themes = [
      {name: 'graphite day', uiTheme: 'boring-corporate', uiVariant: 'graphite', night: false,
        expectedRow: 'rgb(230, 236, 250)'},
      {name: 'graphite night', uiTheme: 'boring-corporate', uiVariant: 'graphite', night: true,
        expectedRow: 'rgb(29, 39, 66)'},
      {name: 'boring-corporate day', uiTheme: 'boring-corporate', night: false,
        expectedBubble: 'rgb(235, 235, 237)'},
      {name: 'boring-corporate night', uiTheme: 'boring-corporate', night: true,
        expectedBubble: 'rgb(30, 30, 30)'}
    ];

    for(const theme of themes) {
      await applyTheme(theme);
      await A.page.waitForTimeout(200);
      const state = await measure();
      assert.ok(state, `${theme.name}: bubble and row must stay mounted`);
      if(theme.expectedBubble) {
        assert.deepEqual(toRGB(state.bubble), toRGB(theme.expectedBubble),
          `${theme.name}: Boring Corporate's own bubble colour must be untouched, got ${state.bubble}`);
      } else {
        assert.deepEqual(toRGB(state.bubble), toRGB(theme.expectedRow),
          `${theme.name}: sent bubble must equal the selected row's colour, bubble ${state.bubble} vs row ${state.row}`);
        assert.deepEqual(toRGB(state.row), toRGB(theme.expectedRow),
          `${theme.name}: selected row must carry the Graphite wash, got ${state.row}`);
      }
      console.log('BUBBLE', theme.name, JSON.stringify(state));
      if(process.env.SHOT_DIR) await A.page.screenshot({path: `${process.env.SHOT_DIR}/${theme.name.replace(/\W+/g, '-')}.png`});
    }

    console.log('PASS Graphite sent bubbles match the selected row in Day and Night; Boring Corporate untouched');
  } catch(error) {
    console.error('TEST FAILED:', error && error.stack || error);
    console.error('USER A console', A.consoleLog.slice(-30).join('\n'));
    throw error;
  } finally {
    try { await teardown(); } catch { /* teardown must not mask the failure above */ }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

// @ts-nocheck
/**
 * Direct chat with a phantom (kind-0 `bot`), on screen:
 *   1. `/secret NAME value` paints only the placeholder, on both sides, and the
 *      value is in no store, mirror or bubble of the sender;
 *   2. the delete popup offers "Also delete for <phantom>", ticked, and the
 *      message leaves the receiver's store too;
 *   3. with no relay the user is told, and the value is stored nowhere.
 *
 * Run against Vite with FUZZ_APP_URL; disposable identities and an isolated
 * relay. SHOT_DIR=<dir> saves screenshots.
 */
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {nip19} from 'nostr-tools';
import {useIsolatedNetwork} from './helpers/isolated-network';
import {LocalRelay} from './helpers/local-relay';
import {launchOptions} from './helpers/launch-options';
import {createUser, linkContacts, sendTextViaUI} from '../fuzz/harness';

useIsolatedNetwork();

const VALUE = 'ghp_only_a__test*value_0000';

const shot = (page, name) => process.env.SHOT_DIR ?
  page.screenshot({path: `${process.env.SHOT_DIR}/${name}.png`}) :
  Promise.resolve();

const bubble = (page, text) => page.locator('.bubbles .bubble', {hasText: text});

async function waitCount(page, text, count, label) {
  const deadline = Date.now() + 15000;
  let n = -1;
  while(Date.now() < deadline) {
    n = await bubble(page, text).count();
    if(n === count) return;
    await page.waitForTimeout(200);
  }
  assert.fail(`${label}: expected ${count} bubble(s) with "${text}", got ${n}`);
}

/** Every place on the device that holds the value: IndexedDB, web storage, the page. */
const placesHolding = (page, value) => page.evaluate(async(value) => {
  const hits = [];
  const has = (x) => {
    try {
      return (typeof x === 'string' ? x : JSON.stringify(x) ?? '').includes(value);
    } catch{
      return false;
    }
  };
  for(const {name} of await indexedDB.databases()) {
    const db = await new Promise((resolve) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = req.onblocked = () => resolve(null);
    });
    if(!db) continue;
    for(const store of Array.from(db.objectStoreNames)) {
      const rows = await new Promise((resolve) => {
        const req = db.transaction(store).objectStore(store).getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve([]);
      });
      if(rows.some(has)) hits.push(`idb:${name}/${store}`);
    }
    db.close();
  }
  for(const key of Object.keys(localStorage)) if(has(localStorage.getItem(key))) hits.push(`localStorage:${key}`);
  if(has(document.body.textContent)) hits.push('page');
  if(has(window.apiManagerProxy?.mirrors?.messages)) hits.push('mirror');
  return hits;
}, value);

async function main() {
  const relay = new LocalRelay();
  await relay.start();
  const browser = await chromium.launch(launchOptions);
  try {
    const A = await createUser(browser, 'userA', 'Alice', relay, {});
    const B = await createUser(browser, 'userB', 'Miles', relay, {});

    // tsx wraps named functions in __name(), which the page does not have.
    await A.page.evaluate('window.__name = (fn) => fn');
    await A.page.addInitScript('window.__name = (fn) => fn');

    // Alice knows the other side as a phantom: the profile its kind-0 would give.
    await A.page.evaluate((pubkey) => {
      localStorage.setItem('phantomchat-peer-profile-cache:' + pubkey, JSON.stringify({
        profile: {name: 'Miles', bot: true},
        created_at: Math.floor(Date.now() / 1000) + 86400
      }));
    }, nip19.decode(B.npub).data);
    await linkContacts(A, B);
    await B.page.evaluate((peerId) => window.appImManager.setPeer({peerId}), B.remotePeerId);

    // 1. The secret.
    await sendTextViaUI(A, `/secret GITHUB_TOKEN ${VALUE}`);
    await waitCount(A.page, '[secret GITHUB_TOKEN for the vault]', 1, 'sender');
    await waitCount(B.page, '[secret GITHUB_TOKEN for the vault]', 1, 'receiver');
    await A.page.waitForTimeout(3000);
    assert.deepEqual(await placesHolding(A.page, VALUE), [], 'the value rests on the sender device');
    await shot(A.page, '1-secret-placeholder');

    // 2. Delete for both sides.
    const text = `delete-me-${Date.now()}`;
    await sendTextViaUI(A, text);
    await waitCount(A.page, text, 1, 'sender');
    await waitCount(B.page, text, 1, 'receiver');
    await A.page.waitForTimeout(1500);
    const control = await placesHolding(A.page, text);
    assert.ok(control.some((place) => place.startsWith('idb:')), `the scan must find an ordinary message, got ${control}`);
    await bubble(A.page, text).locator('.message').first().click({button: 'right'});
    await A.page.locator('#bubble-contextmenu .btn-menu-item', {hasText: 'Delete'}).first().click();
    const popup = A.page.locator('.popup.active');
    await popup.waitFor({state: 'visible'});
    await A.page.waitForTimeout(500);
    await shot(A.page, '2-delete-popup');
    assert.match(await popup.textContent(), /Also delete for\s*Miles/);
    assert.equal(await popup.locator('input[type="checkbox"]').isChecked(), true, 'ticked for a phantom');
    await popup.locator('.popup-button', {hasText: 'Delete'}).first().click();
    await waitCount(A.page, text, 0, 'sender after delete');
    // The other side's store, which is what the notification clears. (A phantom
    // runs phantombot; this app only stands in for it as the receiver.)
    await B.page.waitForFunction(async(text) => {
      const {getMessageStore} = await import('/src/lib/phantomchat/message-store.ts');
      const store = getMessageStore();
      for(const id of await store.getAllConversationIds()) {
        if((await store.getMessages(id, 50)).some((m) => m.content.includes(text))) return false;
      }
      return true;
    }, text, {timeout: 15000, polling: 500});
    await shot(A.page, '3-after-delete-sender');

    await A.page.evaluate((peerId) => window.appImManager.setPeer({peerId}), A.remotePeerId);
    await A.page.waitForTimeout(1500);
    assert.equal(await bubble(A.page, text).count(), 0, 'deleted message came back on the next render');

    // 3. No relay: the user is told, and nothing is queued.
    await A.page.evaluate(() => {
      const pool = window.__phantomchatChatAPI.relayPool;
      pool.isConnected = () => false;
    });
    await sendTextViaUI(A, `/secret OFFLINE_KEY ${VALUE}`);
    await A.page.locator('.toast.is-visible', {hasText: 'Secret OFFLINE_KEY was not sent'}).waitFor({timeout: 10000});
    await A.page.waitForTimeout(250);
    await shot(A.page, '4-secret-not-sent');
    assert.equal(await bubble(A.page, text).count(), 0, 'deleted message came back after another send');
    await waitCount(A.page, '[secret OFFLINE_KEY for the vault]', 0, 'unsent secret');
    // The unsent secret stays gone after a reload. (Not asserted for the deleted
    // message: relay replay can store it again, see e2e-delete-persist.ts.)
    await A.page.reload();
    await A.page.waitForFunction(() => !!window.appImManager?.setPeer && !!window.__phantomchatChatAPI, null, {timeout: 60000});
    await A.page.evaluate((peerId) => window.appImManager.setPeer({peerId}), A.remotePeerId);
    await waitCount(A.page, '[secret GITHUB_TOKEN for the vault]', 1, 'after reload');
    assert.equal(await bubble(A.page, 'OFFLINE_KEY').count(), 0, 'unsent secret came back after reload');
    assert.deepEqual(await placesHolding(A.page, VALUE), [], 'the unsent value rests on the sender device');

    console.log('PASS: phantom delete and /secret');
  } catch(err) {
    for(const [i, ctx] of browser.contexts().entries()) await shot(ctx.pages()[0], `fail-${i}`).catch(() => {});
    throw err;
  } finally {
    await browser.close();
    await relay.stop();
  }
}

main().then(() => process.exit(0), (err) => {
  console.error('FAIL:', err.message);
  process.exit(1);
});

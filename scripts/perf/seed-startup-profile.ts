// @ts-nocheck
/**
 * Seed a realistic returning-user browser profile for the startup benchmark.
 *
 * Everything goes through the app's real code paths against a dev server
 * (APP_URL, default http://localhost:8080 — `pnpm start` in this checkout):
 *
 *   1. onboarding through the UI (Create New Identity),
 *   2. contacts added with the same helper the Add Contact pane uses,
 *   3. message history delivered as real NIP-17 gift wraps (built with the
 *      app's own nostr-crypto) through an in-process relay, so the receive
 *      pipeline persists them exactly as it would on a phone,
 *   4. groups created with GroupAPI, plus messages sent into them,
 *   5. some chats opened (read), the rest left with unread badges,
 *   6. a reload so tweb persists its own dialog state.
 *
 * Output (OUT_DIR, default ./.perf/golden):
 *   profile/            Chrome user-data-dir, reused read-only by the benchmark
 *   relay-events.json   relay contents to replay in every benchmark run
 *   meta.json           identity + dataset shape
 *
 * Usage:
 *   pnpm start &                     # dev server on :8080
 *   node_modules/.bin/tsx scripts/perf/seed-startup-profile.ts \
 *     [--contacts 40] [--messages 6000] [--groups 6] [--out .perf/golden]
 */
import {chromium} from 'playwright';
import {mkdirSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {generateSecretKey, getPublicKey, getEventHash, finalizeEvent} from 'nostr-tools/pure';
import {nip19} from 'nostr-tools';
import {bytesToHex, hexToBytes} from '@noble/hashes/utils.js';
import {createSeal, createGiftWrap} from '../../src/lib/phantomchat/nostr-crypto';
import {BenchRelay} from './lib/bench-relay';
import {dismissOverlays} from '../../src/tests/e2e/helpers/dismiss-overlays';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if(cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, [] as [string, string][]));

const APP_URL = process.env.APP_URL || 'http://localhost:8080';
const OUT_DIR = resolve(args.out || '.perf/golden');
const CONTACTS = +(args.contacts || 40);
const MESSAGES = +(args.messages || 6000);
const GROUPS = +(args.groups || 6);
const RELAY_PORT = 7788;
const CHROME = process.env.CHROMIUM_PATH || '/usr/bin/google-chrome-stable';

const log = (...m: any[]) => console.log(`[seed ${new Date().toISOString().slice(11, 19)}]`, ...m);

// Deterministic PRNG so two seed runs build the same-shaped dataset.
let rngState = 0x2545f491;
function rnd() {
  rngState ^= rngState << 13; rngState ^= rngState >>> 17; rngState ^= rngState << 5;
  return ((rngState >>> 0) % 1_000_000) / 1_000_000;
}
const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];

const FIRST = ['Anna', 'Bruno', 'Carla', 'David', 'Elena', 'Frank', 'Gabriela', 'Hugo', 'Irene', 'James', 'Karen', 'Louis',
  'Maria', 'Nicolas', 'Olga', 'Paul', 'Quinn', 'Rosa', 'Sergio', 'Tamara', 'Ulysses', 'Valerie', 'Walter', 'Ximena',
  'Yolanda', 'Zoe', 'Andrew', 'Beatrice', 'Camille', 'Daniela', 'Stephen', 'Florence', 'Gordon', 'Helena', 'Ivan',
  'Julia', 'Kevin', 'Lucy', 'Martin', 'Natalie', 'Oscar', 'Paula', 'Raymond', 'Sophia', 'Thomas', 'Ursula', 'Vincent'];
const LAST = ['Garcia', 'Robinson', 'Lopez', 'Martin', 'Perez', 'Gomez', 'Sanders', 'Diaz', 'Torres', 'Ramsey',
  'Flores', 'Rivera', 'Morales', 'Ortiz', 'Castro', 'Vargas', 'Rogers', 'Medina', 'Herrera', 'Silva'];
const LINES = [
  'hey! how are you?', 'all good over here 🙂', 'see you tomorrow at 10', 'sure, perfect',
  'I will send you the document shortly', 'just reviewed it, looks good', 'did you see what I sent you?',
  'hahaha yes 😂', 'heading out now', 'there in 15', 'ok 👍', 'thanks!!', 'no problem',
  'how was the weekend?', 'great match yesterday ⚽', 'I have an early meeting tomorrow',
  'let me know when you arrive', 'done, all set', 'sorry, just saw the message',
  'can you send me the link again?', 'sure, here it is: see the thread above', 'sounds good',
  'let me check and get back to you', 'meeting moved to 3pm', 'on my way 🚗',
  'Just so you know, we finally closed the deal with the supplier: the price came out better than we expected and delivery is next week.',
  'I was trying the new version yesterday and it runs much faster, although there are still a couple of details in the menu to polish.',
  'Remember that Saturday is grandma\'s birthday, shall we bring something to share? I can bake the cake 🎂',
  'I pushed the fix to the branch, CI is green now. Could you take a look when you have a minute?',
  'It is raining really hard here, better leave it for Thursday', 'Do you have the technician\'s number?',
  'awesome', 'phew, what a day', 'almost done', 'confirmed ✅', 'sure, talk later'
];

function message(): string {
  const line = pick(LINES);
  return rnd() < 0.15 ? `${line} ${pick(LINES)}` : line;
}

function wrapRumor(opts: {senderSk: Uint8Array; senderPk: string; recipientPk: string; text: string; createdAtMs: number}) {
  const rumorBase = {
    kind: 14,
    created_at: Math.floor(opts.createdAtMs / 1000),
    tags: [['p', opts.recipientPk], ['ms', String(opts.createdAtMs % 1000)]],
    content: opts.text,
    pubkey: opts.senderPk
  };
  const rumor = {...rumorBase, id: getEventHash(rumorBase)};
  // Seal + wrap for the recipient AND the sender's own inbox (what the app
  // does on send: the self copy is how other devices learn about outgoing).
  const toRecipient = createGiftWrap(createSeal(rumor, opts.senderSk, opts.recipientPk), opts.recipientPk);
  const toSelf = createGiftWrap(createSeal(rumor, opts.senderSk, opts.senderPk), opts.senderPk);
  return {toRecipient, toSelf};
}

async function main() {
  if(existsSync(OUT_DIR)) rmSync(OUT_DIR, {recursive: true, force: true});
  mkdirSync(OUT_DIR, {recursive: true});
  const profileDir = join(OUT_DIR, 'profile');

  const relay = new BenchRelay();
  await relay.start(RELAY_PORT);
  log('relay', relay.url);

  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: CHROME,
    headless: !process.env.E2E_HEADED,
    viewport: {width: 1280, height: 860},
    serviceWorkers: 'block'
  });
  await context.addInitScript(`window.__phantomchatTestRelays = [{url: '${relay.url}', read: true, write: true}];`);
  const page = context.pages()[0] || await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // Vite dev: first headless load can fail module fetches — load, reload.
  await page.goto(APP_URL, {waitUntil: 'load', timeout: 120000});
  await page.waitForTimeout(5000);
  await page.reload({waitUntil: 'load', timeout: 120000});
  const create = page.getByRole('button', {name: 'Create New Identity'});
  await create.waitFor({state: 'visible', timeout: 120000});
  await dismissOverlays(page);
  await create.click({force: true});
  await page.getByRole('button', {name: 'Continue'}).click({force: true, timeout: 30000});
  const nameInput = page.getByRole('textbox');
  await nameInput.waitFor({state: 'visible', timeout: 30000});
  await nameInput.fill('Bench User');
  await dismissOverlays(page);
  await page.getByRole('button', {name: 'Get Started'}).click({force: true});
  await page.waitForFunction(() => !!(window as any).__phantomchatChatAPI && !!(window as any).__phantomchatOwnPubkey, null, {timeout: 120000});
  log('onboarded');

  const user = await page.evaluate(async() => {
    const ks = await import('/src/lib/phantomchat/key-storage.ts');
    const ni = await import('/src/lib/phantomchat/nostr-identity.ts');
    const rec = await ks.loadEncryptedIdentity();
    const bk = await ks.loadBrowserKey();
    const {seed, nsec} = await ks.decryptKeys(rec.iv, rec.encryptedKeys, bk);
    const id = ni.importFromStored({seed, nsec});
    return {publicKey: id.publicKey, privateKey: id.privateKey};
  });
  const userSk = hexToBytes(user.privateKey);
  log('user', user.publicKey.slice(0, 12));

  // ── Contacts ──────────────────────────────────────────────────────────
  const contacts = Array.from({length: CONTACTS}, (_, i) => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const name = `${FIRST[i % FIRST.length]} ${LAST[(i * 7) % LAST.length]}`;
    return {sk, pk, npub: nip19.npubEncode(pk), name};
  });
  // Contact profiles on the relay (kind 0), like real accounts have.
  relay.inject(contacts.map((c) => finalizeEvent({
    kind: 0,
    created_at: Math.floor(Date.now() / 1000) - 86400,
    tags: [],
    content: JSON.stringify({name: c.name, display_name: c.name, about: 'bench contact'})
  }, c.sk)));

  for(const [i, c] of contacts.entries()) {
    await page.evaluate(async({npub, name}) => {
      const {addP2PContact} = await import('/src/lib/phantomchat/add-p2p-contact.ts');
      await addP2PContact({pubkey: npub, nickname: name, openChat: false, source: 'perf-seed', deliberate: true});
    }, {npub: c.npub, name: c.name});
    if(i % 10 === 9) log(`contacts ${i + 1}/${CONTACTS}`);
  }

  // ── Message history ───────────────────────────────────────────────────
  // Zipf-ish: a few very active chats, a long tail of quiet ones.
  const weights = contacts.map((_, i) => 1 / Math.pow(i + 1, 0.9));
  const wsum = weights.reduce((a, b) => a + b, 0);
  const counts = weights.map((w) => Math.max(4, Math.round(MESSAGES * w / wsum)));
  const now = Date.now();
  const DAY = 86400_000;
  // One entry per message: the wraps to publish and when it was "sent".
  const messages: {at: number; wraps: any[]}[] = [];
  let incoming = 0;
  let outgoing = 0;
  // The receive path drops any rumor whose created_at is more than 3 days from
  // the wall clock (MAX_CREATED_AT_SKEW_SECONDS), so a history delivered
  // through the real pipeline has to fit inside that window. What the
  // benchmark depends on is the SHAPE (rows, conversations, unread) — not how
  // old the messages are — so the whole history is compressed into ~60 h.
  const HISTORY_MS = 60 * 3600_000;
  for(const [i, c] of contacts.entries()) {
    const n = counts[i];
    // Most active chats were active recently; the tail went quiet earlier.
    const lastAt = now - (i / contacts.length) * HISTORY_MS * (0.4 + 0.3 * rnd()) - 60_000 * (i + 1);
    const span = Math.min(lastAt - (now - HISTORY_MS), n * 4 * 60_000);
    let t = lastAt - span;
    const step = span / n;
    for(let k = 0; k < n; k++) {
      t += step * (0.3 + 1.4 * rnd());
      const at = Math.min(Math.round(t), Math.round(lastAt));
      // Conversations alternate in short bursts; the last messages of some
      // chats are incoming so they can stay unread.
      const fromContact = k >= n - 3 ? (i % 3 !== 0) : rnd() < 0.55;
      if(fromContact) {
        const {toRecipient} = wrapRumor({senderSk: c.sk, senderPk: c.pk, recipientPk: user.publicKey, text: message(), createdAtMs: at});
        messages.push({at, wraps: [toRecipient]});
        incoming++;
      } else {
        const {toRecipient, toSelf} = wrapRumor({senderSk: userSk, senderPk: user.publicKey, recipientPk: c.pk, text: message(), createdAtMs: at});
        messages.push({at, wraps: [toRecipient, toSelf]});
        outgoing++;
      }
    }
  }
  messages.sort((a, b) => a.at - b.at);
  log(`built ${messages.length} messages: ${incoming} incoming, ${outgoing} outgoing`);

  const countRows = () => page.evaluate(() => new Promise<number>((resolve) => {
    const req = indexedDB.open('phantomchat-messages');
    req.onsuccess = () => {
      const db = req.result;
      try {
        const r = db.transaction('messages', 'readonly').objectStore('messages').count();
        r.onsuccess = () => { db.close(); resolve(r.result); };
        r.onerror = () => { db.close(); resolve(-1); };
      } catch{ db.close(); resolve(-1); }
    };
    req.onerror = () => resolve(-1);
  }));

  // Deliver chronologically with backpressure. A live burst of thousands of
  // wraps overruns the unwrap worker's per-wrap round-trip budget, and a wrap
  // that times out on the LIVE path is only replayed inside the short catch-up
  // window — so pace delivery to what the app actually ingests.
  const baseRows = await countRows();
  const BATCH = 60;
  let delivered = 0;
  let last = baseRows;
  for(let i = 0; i < messages.length; i += BATCH) {
    const batch = messages.slice(i, i + BATCH);
    relay.inject(batch.flatMap((m) => m.wraps));
    delivered += batch.length;
    const target = baseRows + delivered - Math.ceil(delivered * 0.01);
    const batchDeadline = Date.now() + 30_000;
    while(Date.now() < batchDeadline) {
      last = await countRows();
      if(last >= target) break;
      await page.waitForTimeout(250);
    }
    if(i % (BATCH * 10) === 0) log(`ingested rows ${last - baseRows}/${delivered} delivered (${messages.length} total)`);
  }
  const settleDeadline = Date.now() + 60_000;
  while(Date.now() < settleDeadline && last < baseRows + messages.length) {
    await page.waitForTimeout(1000);
    last = await countRows();
  }
  log(`ingestion done: ${last - baseRows}/${messages.length} message rows`);

  // ── Groups ────────────────────────────────────────────────────────────
  const groupNames = ['Family 👨‍👩‍👧', 'Work — team', 'Thursday football', 'Trip 2027 ✈️', 'Neighbours', 'Book club', 'Project X', 'Gym'];
  for(let g = 0; g < GROUPS; g++) {
    const members = contacts.slice(g * 3, g * 3 + 3 + (g % 4)).map((c) => c.pk);
    const groupId = await page.evaluate(async({name, members}) => {
      const {getGroupAPI} = await import('/src/lib/phantomchat/group-api.ts');
      return getGroupAPI().createGroup(name, members);
    }, {name: groupNames[g % groupNames.length], members});
    for(let m = 0; m < 6; m++) {
      await page.evaluate(async({groupId, text}) => {
        const {getGroupAPI} = await import('/src/lib/phantomchat/group-api.ts');
        await getGroupAPI().sendMessage(groupId, text);
      }, {groupId, text: message()});
    }
    log(`group ${g + 1}/${GROUPS} created`);
  }

  // ── Read state: open the 60% most active chats; the rest stay unread ──
  const peerIds = await page.evaluate(async(pubkeys) => {
    const {getMapping} = await import('/src/lib/phantomchat/virtual-peers-db.ts');
    const out = [];
    for(const pk of pubkeys) out.push((await getMapping(pk))?.peerId);
    return out;
  }, contacts.map((c) => c.pk));
  const toRead = peerIds.slice(0, Math.round(peerIds.length * 0.6)).filter(Boolean);
  for(const peerId of toRead) {
    await page.evaluate((peerId) => (window as any).appImManager?.setPeer?.({peerId}), peerId);
    await page.waitForTimeout(700);
  }
  log(`opened ${toRead.length} chats`);
  await page.evaluate(() => (window as any).appImManager?.setPeer?.({peerId: 0}));

  // Let debounced sync publishers (contacts / groups / read-state) land.
  await page.waitForTimeout(15000);

  // One reload so tweb persists its dialog state the way a daily user's does.
  await page.reload({waitUntil: 'load', timeout: 120000});
  await page.waitForFunction(() => !document.getElementById('phantomchat-boot-splash'), null, {timeout: 120000});
  await page.waitForTimeout(20000);
  const dialogsVisible = await page.locator('.chatlist-chat').count();
  log(`after reload: ${dialogsVisible} chat rows rendered`);

  await context.close();
  relay.save(join(OUT_DIR, 'relay-events.json'));
  writeFileSync(join(OUT_DIR, 'meta.json'), JSON.stringify({
    createdAt: new Date().toISOString(),
    appUrl: APP_URL,
    relayPort: RELAY_PORT,
    user: {publicKey: user.publicKey},
    contacts: CONTACTS,
    groups: GROUPS,
    incoming,
    outgoing,
    messageRows: last,
    relayEvents: relay.size,
    chatRowsAfterReload: dialogsVisible,
    pageErrors: errors.slice(0, 20)
  }, null, 2));
  // Test-only keys of this throwaway dataset: the sync scenario of
  // startup-bench.ts signs new messages from these contacts.
  writeFileSync(join(OUT_DIR, 'keys.json'), JSON.stringify({
    user: user.privateKey,
    contacts: contacts.map((c) => ({pk: c.pk, sk: bytesToHex(c.sk), name: c.name}))
  }));
  await relay.stop();
  log('done →', OUT_DIR, `(${relay.size} relay events, ${last} message rows)`);
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});

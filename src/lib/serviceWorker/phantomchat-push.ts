/**
 * phantomchat-push.ts (Service Worker)
 *
 * Handles incoming Web Push events shaped for PhantomChat. Discriminator: payload
 * has `app === 'phantomchat-webpush-relay'`. Per preview level:
 *   A — show generic notification, never read privkey.
 *   B — read privkey, decrypt NIP-44 gift-wrap, render sender name + body.
 *   C — read privkey, decrypt, render sender name + "[encrypted]".
 *
 * Aggregation: rate-limit per peerId in a 5-minute window.
 */

declare const self: ServiceWorkerGlobalScope;

import {summaryText} from '@lib/phantomchat/openui/wire';
import {vaultSecretPlaceholderForWire} from '@lib/phantomchat/vault-secret';
import {
  AGGREGATION_WINDOW_MS,
  AggregationEntry,
  clearAggregationFor,
  getAggregationState,
  getPreviewLevel,
  setAggregationState
} from '@lib/phantomchat/phantomchat-push-storage';
import {loadIdentitySW} from '@lib/phantomchat/phantomchat-identity-sw';
import {hexToBytes} from '@noble/hashes/utils.js';

interface PhantomChatPushPayload {
  app: 'phantomchat-webpush-relay';
  version: 1;
  event_id: string;
  recipient_pubkey: string;
  phantomchat_event: string; // serialized full kind 1059 event
}

const DEFAULT_TITLE = 'PhantomChat';
const DEFAULT_BODY = 'New message';

export async function onPhantomChatPush(event: ExtendableEvent & {data: PushMessageData}): Promise<void> {
  let payload: PhantomChatPushPayload;
  try {
    payload = event.data.json() as PhantomChatPushPayload;
  } catch{
    return;
  }
  if(payload.app !== 'phantomchat-webpush-relay') return;

  const previewLevel = await getPreviewLevel();

  let peerKey = payload.event_id;
  let title = DEFAULT_TITLE;
  let body = DEFAULT_BODY;

  if(previewLevel !== 'A') {
    try {
      const decrypted = await tryDecrypt(payload);
      if(decrypted) {
        peerKey = decrypted.senderPubkey;
        title = decrypted.senderName;
        body = previewLevel === 'C' ? '[encrypted]' : truncate(decrypted.text, 80);
      }
    } catch(e: any) {
      console.warn('[PhantomChatPushSW] decrypt failed:', e?.message);
    }
  }

  await showAggregated({peerKey, title, body, payload});
}

interface DecryptedRumor {
  senderPubkey: string;
  senderName: string;
  text: string;
}

async function tryDecrypt(payload: PhantomChatPushPayload): Promise<DecryptedRumor | null> {
  const identity = await loadIdentitySW();
  if(!identity) return null;
  if(!payload.phantomchat_event) return null;
  const evt = JSON.parse(payload.phantomchat_event);
  const {unwrapNip17Message} = await import('@lib/phantomchat/nostr-crypto');
  const privkeyBytes = hexToBytes(identity.privateKey);
  const rumor = unwrapNip17Message(evt, privkeyBytes);
  if(!rumor) return null;
  const senderName = await resolveSenderName(rumor.pubkey);
  // A card reads as its summary; a card action as its readable line.
  const raw = typeof rumor.content === 'string' ? rumor.content : '';
  // A vault secret never reaches a notification (vault-secret.ts).
  const text = vaultSecretPlaceholderForWire(raw) ?? summaryText(raw);
  return {
    senderPubkey: rumor.pubkey,
    senderName: senderName || shortenPubkey(rumor.pubkey),
    text
  };
}

async function resolveSenderName(pubkey: string): Promise<string | null> {
  let db: IDBDatabase | null = null;
  try {
    db = await openVirtualPeersDB();
    const database = db;
    return await new Promise<string | null>((resolve) => {
      try {
        // Store name MUST match STORE_NAME in @lib/phantomchat/virtual-peers-db
        // ('mappings'). Kept hardcoded to avoid pulling the whole DB module
        // (and its sync/publish deps) into the service-worker bundle.
        const tx = database.transaction('mappings', 'readonly');
        const req = tx.objectStore('mappings').get(pubkey);
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const r = req.result;
          if(r && typeof r.displayName === 'string' && r.displayName.length) {
            resolve(r.displayName);
          } else { resolve(null); }
        };
      } catch{ resolve(null); }
    });
  } catch{
    return null;
  } finally {
    // Don't leak the connection — an open handle blocks later
    // deleteDatabase / version upgrades (e.g. contacts-sync migrations).
    if(db) db.close();
  }
}

function openVirtualPeersDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('phantomchat-virtual-peers');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
}

interface ShowAggregatedArgs {
  peerKey: string;
  title: string;
  body: string;
  payload: PhantomChatPushPayload;
}

async function showAggregated(args: ShowAggregatedArgs): Promise<void> {
  const state = await getAggregationState();
  const now = Date.now();
  const tag = 'phantomchat-' + args.peerKey;
  const entry: AggregationEntry = state[args.peerKey] || {ts: 0, count: 0, tag};
  let body = args.body;
  if(now - entry.ts < AGGREGATION_WINDOW_MS) {
    entry.count += 1;
    body = `${entry.count} new messages from ${args.title}`;
  } else {
    entry.count = 1;
  }
  entry.ts = now;
  entry.tag = tag;
  state[args.peerKey] = entry;
  await setAggregationState(state);

  await self.registration.showNotification(args.title, {
    body,
    tag: entry.tag,
    icon: '/assets/img/logo_filled_rounded.png',
    badge: '/assets/img/logo_filled_rounded.png',
    data: {
      app: 'phantomchat',
      peerKey: args.peerKey,
      eventId: args.payload.event_id
    }
  });
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

function shortenPubkey(pk: string): string {
  return pk.length > 16 ? `${pk.slice(0, 8)}…${pk.slice(-4)}` : pk;
}

/** Notification click handler — opens or focuses PhantomChat to the right peer. */
export async function onPhantomChatNotificationClick(event: NotificationEvent): Promise<void> {
  const data = event.notification.data;
  if(!data || data.app !== 'phantomchat') return;
  event.notification.close();
  if(typeof data.peerKey === 'string') {
    await clearAggregationFor(data.peerKey).catch(() => { /* ignore */ });
  }
  const url = `/?p=${encodeURIComponent(data.peerKey)}&m=${encodeURIComponent(data.eventId)}`;
  const all = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
  for(const client of all) {
    try {
      await (client as WindowClient).focus();
      (client as WindowClient).postMessage({type: 'phantomchat-push-open', url});
      return;
    } catch{ /* ignore */ }
  }
  await self.clients.openWindow(url);
}

import {isConversationSelected} from '@lib/phantomchat/selected-conversation';
/**
 * PhantomChat.chat Onboarding Integration for tweb
 *
 * Mounts PhantomChatOnboarding inside tweb's auth-pages container when
 * `?phantomchat=1` is set, replacing the phone/SMS auth flow.
 *
 * Flow:
 * 1. User lands on / (no identity) → sees PhantomChatOnboarding UI
 * 2. User generates identity → onIdentityCreated callback fires
 * 3. Callback: init PhantomChatBridge → store own mapping → enable flag → mount chat → init Virtual MTProto Server
 * 4. User reloads (identity exists) → init() → showExistingIdentity → callback fires → mount chat → init Virtual MTProto Server
 */

import App from '../config/app';
import {loadEncryptedIdentity, loadBrowserKey, decryptKeys} from '../lib/phantomchat/key-storage';
import {importFromStored} from '../lib/phantomchat/nostr-identity';
import {PhantomChatBridge} from '../lib/phantomchat/phantomchat-bridge';
import {PhantomChatOnboarding} from './phantomchat/onboarding';
import {ChatAPI} from '../lib/phantomchat/chat-api';
import {PhantomChatMTProtoServer} from '../lib/phantomchat/virtual-mtproto-server';
import {PhantomChatSync} from '../lib/phantomchat/phantomchat-sync';
import {MOUNT_CLASS_TO} from '@config/debug';
import rootScope from '../lib/rootScope';
import {handleIncomingMessage, handleIncomingEdit, resetUnreadForPeer, applyRemoteReadState, reconcileUnreadFromStore} from '@lib/phantomchat/phantomchat-message-handler';
import {createIncomingScheduler} from '@lib/phantomchat/phantomchat-incoming-scheduler';
import {createPendingFlush} from '@lib/phantomchat/phantomchat-pending-flush';
import {createReadReceiptSender} from '@lib/phantomchat/phantomchat-read-receipts';
import {createDeliveryUI} from '@lib/phantomchat/phantomchat-delivery-ui';
import {AccountCatalogSync} from '@lib/phantomchat/account-catalog-sync';
import {reconcileCatalogDialogs} from '@lib/phantomchat/catalog-dialog-projection';
import {isValidSnapshot, FOLDERS_SYNC_D_TAG, FOLDERS_SYNC_KIND, FOLDER_SYNC_TRIGGER_EVENTS} from '@lib/phantomchat/folders-sync-types';
import {getConversationKey, nip44Encrypt, nip44Decrypt} from '@lib/phantomchat/nostr-crypto';
import {CrdtSync, isInconclusiveReconcile} from '@lib/phantomchat/crdt-sync';
import {createContactsAdapter, CONTACTS_SYNC_D_TAG, CONTACTS_SYNC_VERSION, CONTACTS_SYNC_ACCEPTED_VERSIONS} from '@lib/phantomchat/contacts-sync-adapter';
import {createGroupsAdapter, mergeGroupsMaps, needsGroupMaterialization, GROUPS_SYNC_D_TAG, GROUPS_SYNC_VERSION, GROUPS_SYNC_ACCEPTED_VERSIONS, type GroupsLocalAdapter} from '@lib/phantomchat/groups-sync-adapter';
import {createReadStateAdapter, mergeReadStateMaps, READ_STATE_SYNC_D_TAG, READ_STATE_SYNC_VERSION, READ_STATE_SYNC_ACCEPTED_VERSIONS} from '@lib/phantomchat/read-state-sync-adapter';
import {markChatListReady, whenChatListReady} from '@lib/phantomchat/phantomchat-ready-gate';
import {enableSessionSync, createGroupsReconciler, setGroupsSyncStatus, settleGroupsSyncPeers, onSessionSyncCleanup, markGroupsSyncStale, markChatSyncStale, setChatSyncStatus} from '@lib/phantomchat/session-sync-state';
import {withStableSessionList} from '@lib/phantomchat/session-sync-ui';
import {registerSyncPublisher, registerSyncNudgeHandler} from '@lib/phantomchat/phantomchat-sync-triggers';
import {sendSyncNudge} from '@lib/phantomchat/sync-nudge';
import {getAllMappings, getMapping, setMappingDisplayName, setMappingUpdatedAt, setDeliberateAddAt, removeMapping, listDeletedPeers, recordDeletedPeer, clearDeletedPeer} from '@lib/phantomchat/virtual-peers-db';
import {getMessageStore} from '@lib/phantomchat/message-store';
import {startReceiveAfterCursorWarm} from '@lib/phantomchat/read-cursor-boot';
import {getGroupStore} from '@lib/phantomchat/group-store';
import {differs} from '@lib/phantomchat/sync-crdt';
import {groupIdToPeerId, type GroupRecord} from '@lib/phantomchat/group-types';
import {createConversationResidueWipe} from '@lib/phantomchat/contacts-residue-wipe';
import {addP2PContact} from '@lib/phantomchat/add-p2p-contact';
import {writeGroupCreateServiceMessage} from '@lib/phantomchat/group-service-messages';
import {injectGroupCreateDialog, ensureGroupChatInjected, cleanupGroupChatInjection, applyGroupDialogFolder, moveSyncedGroupToPeer, applyGroupDialogFlags} from '@lib/phantomchat/phantomchat-groups-sync';
// tweb-contained CSS no longer needed — onboarding uses native tweb styles

declare global {
  interface Window {
    __phantomchatChatAPI?: ChatAPI;
  }
}

export interface OnboardingMount {
  onboarding: PhantomChatOnboarding;
  destroy: () => void;
}

/**
 * Mount PhantomChatOnboarding into a container element.
 */
export async function mountPhantomChatOnboarding(container: HTMLElement): Promise<OnboardingMount> {
  // Captured before the chat page mounts and its hash handler rewrites the URL:
  // a launch that targets a specific chat must not be overridden by the desktop
  // "open the top chat" default.
  const launchHash = typeof location !== 'undefined' ? location.hash : '';
  const onboarding = new PhantomChatOnboarding();
  container.appendChild(onboarding.container);

  let identityHandled = false;

  // Boot splash progress reporter — src/index.ts installs window.__bootProgress
  // and reports phases 1-4 (workspace, account, settings, data); this handler
  // owns phases 5-8 (identity, relays, chat mount, ready) so the bar keeps
  // moving through the heavy init instead of parking at 100%.
  const bootProgress = (window as any).__bootProgress as undefined | ((step: number, total: number, label?: string) => void);

  const handleIdentity = async() => {
    if(identityHandled) return;
    identityHandled = true;
    enableSessionSync(async() => { setGroupsSyncStatus('failed'); return false; });
    window.removeEventListener('phantomchat-identity-created', handleIdentityFallback);
    console.log('[PhantomChatOnboardingIntegration] onIdentityCreated fired');
    bootProgress?.(5, 8, 'Decrypting identity');

    try {
      // --- Load & decrypt identity ---
      const record = await loadEncryptedIdentity();
      if(!record) {
        console.error('[PhantomChatOnboardingIntegration] no identity in callback');
        return;
      }
      const browserKey = await loadBrowserKey();
      if(!browserKey) {
        console.error('[PhantomChatOnboardingIntegration] browser key missing');
        return;
      }
      const {seed, nsec} = await decryptKeys(record.iv, record.encryptedKeys, browserKey);
      const identity = importFromStored({seed, nsec});

      // Populate phantomchatIdentity store
      rootScope.dispatchEvent('phantomchat_identity_loaded', {
        npub: identity.npub,
        displayName: record.displayName || null,
        nip05: undefined,
        protectionType: 'none'
      });

      // --- Initialize bridge ---
      bootProgress?.(6, 8, 'Connecting to relays');
      const bridge = PhantomChatBridge.getInstance();
      // The decrypted keys ride along so the shared transport's one identity
      // load skips the redundant PBKDF2 (#262 — the bridge acquires the pool
      // first, so ChatAPI's own preloadedIdentity never fires here).
      await bridge.init(identity.publicKey, identity.privateKey);

      // Give the relay pool a short, capped window to actually subscribe so
      // the progress bar reflects real relay connectivity. whenSubscribed has
      // its own hard ceiling and never rejects, but the try/catch keeps the
      // boot path immune even if that guarantee ever changes — worst case we
      // lose at most 5s of splash time on a dead network.
      try {
        await bridge.getRelayPool()?.whenSubscribed(5000);
      } catch(err) {
        console.warn('[PhantomChatOnboardingIntegration] relay subscribe wait skipped:', err);
      }

      // Publish NIP-65 relay list
      try {
        const privKeyBytes = new Uint8Array(identity.privateKey.match(/.{2}/g)!.map(b => parseInt(b, 16)));
        bridge.publishNip65(privKeyBytes);
      } catch(err) {
        console.warn('[PhantomChatOnboardingIntegration] NIP-65 publish failed:', err);
      }

      // Store own-pubkey → own-peerId mapping
      const ownPeerId = await bridge.mapPubkeyToPeerId(identity.publicKey);
      await bridge.storePeerMapping(identity.publicKey, ownPeerId, record.displayName || 'Me');
      console.log('[PhantomChatOnboardingIntegration] own mapping stored: peerId', ownPeerId);

      // Heal peer mappings missing from IndexedDB (e.g. peers we only ever
      // received from on a previous session, or after an identity reload).
      // Without this the send path drops silently at the `!peerPubkey` guard
      // ("VMT returned no phantomchatMid") until a fresh inbound message
      // happens to re-persist the mapping. Best-effort — never blocks load.
      try {
        await bridge.backfillPeerMappingsFromHistory(identity.publicKey);
      } catch(err) {
        console.warn('[PhantomChatOnboardingIntegration] peer-mapping backfill failed (non-fatal):', err);
      }

      // --- Initialize Virtual MTProto Server ---
      const server = new PhantomChatMTProtoServer();
      server.setOwnPubkey(identity.publicKey);
      // FIND-0ed3a22c: seed the pts high-water-mark from persisted state
      // BEFORE registering the proxy, so the first VMT response that emits
      // an update event allocates a pts strictly greater than the value
      // apiUpdatesManager will restore from disk. Without this, returning
      // users hit the dedup gate on every deleteMessages until VMT's
      // counter climbs past the persisted ceiling — silently regressing
      // the original bug.
      try {
        const persisted = await rootScope.managers.appStateManager.getState();
        if(persisted?.updates?.pts) {
          server.seedPts(persisted.updates.pts);
        }
      } catch(err) {
        console.warn('[PhantomChatOnboardingIntegration] seedPts read failed (non-fatal):', err);
      }
      const proxy = MOUNT_CLASS_TO.apiManagerProxy;
      if(proxy) {
        proxy.setPhantomChatMTProtoServer(server);
      }
      (window as any).__phantomchatMTProtoServer = server;
      (window as any).__phantomchatOwnPubkey = identity.publicKey;
      console.log('[PhantomChatOnboardingIntegration] Virtual MTProto Server registered');

      // --- Import chat page (loads the module graph incl. phantomchatIdentity store) ---
      // NOTE: phase 7/8 'Loading chats' is deliberately NOT emitted here. The
      // bar holds on phase 6 'Connecting to relays' until the ChatAPI relay
      // subscription has actually gone live (or given up within its own
      // 8s timeout) — see startChatAPI below. Emitting it before the mount
      // would let the bar run past 'Connecting to relays' with no connection
      // existing (review round 1, kaieriksen). The pageIm import/mount is
      // fast module-graph work and happens under the relay label.
      const pageIm = await import('./pageIm');

      // Re-dispatch identity_loaded so stores registered inside pageIm module graph
      // (e.g. phantomchatIdentity.ts) pick up the npub after their module is loaded.
      rootScope.dispatchEventSingle('phantomchat_identity_loaded', {
        npub: identity.npub,
        displayName: record.displayName || null,
        nip05: undefined,
        protectionType: 'none'
      });

      // Hydrate own profile from the local cache BEFORE mounting so the
      // sidebar menu (avatar, name, bio) renders with the correct values on
      // the very first read — otherwise the hamburger profile entry would
      // show a dicebear placeholder until the background relay fetch lands.
      let refreshOwnProfileFromRelaysFn: ((pk: string) => Promise<unknown>) | null = null;
      try {
        const {hydrateOwnProfileFromCache, refreshOwnProfileFromRelays} =
          await import('@lib/phantomchat/own-profile-sync');
        hydrateOwnProfileFromCache();
        refreshOwnProfileFromRelaysFn = refreshOwnProfileFromRelays;
      } catch(err) {
        console.warn('[PhantomChatOnboardingIntegration] own profile sync init failed:', err);
      }

      // --- Mount chat page ---
      // Await the mount: Page.mount() awaits onFirstMount (module imports,
      // font loading, pagesManager.setPage), so the chat UI is genuinely
      // rendered before we dismiss the splash — otherwise the rAF below can
      // fire first and recreate the black gap this fix eliminates.
      await pageIm.default.mount();

      // Cold-start ready gate (#217) — the authoritative dismissal for the
      // identity flow. The chat UI is rendered here, but its DATA is not yet
      // wired: ChatAPI, read-state sync and the preview populate all start
      // further down this function, and they are exactly what the gate waits
      // on ('read-state' marks on the first read-state reconcile settle,
      // 'previews' marks when the launch-dialogs preview populate finishes).
      // So the dismissal is SCHEDULED here — not fired — and runs once both
      // signals land (or READY_TIMEOUT_MS lifts it, so a dead relay or a
      // mid-boot failure can never wedge the splash). Scheduling instead of
      // awaiting keeps the init below flowing while the splash holds; the
      // chat list then paints ready-loaded and synced instead of
      // empty-then-populate. (Review round 1, kaieriksen: the gate originally
      // lived only in index.ts's fallback branches — unreachable here.)
      // The 8/8 'Ready' progress update lives INSIDE this gate callback too
      // (review round 1, kaieriksen, splash rework): the bar reaches 100% at
      // the same moment the splash lifts, never before.
      void whenChatListReady().then(() => {
        bootProgress?.(8, 8, 'Ready');
        requestAnimationFrame(() => (window as any).__hideBootSplash?.());
      });

      // Kick off background relay fetch to pick up edits made from other devices.
      refreshOwnProfileFromRelaysFn?.(identity.publicKey).catch((err) => {
        console.warn('[PhantomChatOnboardingIntegration] own profile relay refresh failed:', err);
      });

      // --- Initialize ChatAPI ---
      const chatAPI = new ChatAPI(identity.publicKey, identity.privateKey);
      window.__phantomchatChatAPI = chatAPI;
      server.setChatAPI(chatAPI);
      console.log('[PhantomChatOnboardingIntegration] ChatAPI initialized');

      // --- Initialize GroupAPI ---
      //
      // GroupAPI internally calls handleGroupIncoming/handleGroupOutgoing
      // (phantomchat-groups-sync) for the render pipeline. We pass a dispatch
      // function that forwards phantomchat_new_message onto rootScope so
      // downstream listeners (mesh signaling, etc) see group messages the
      // same way they see DMs. Closes FIND-dbe8fdd2.
      try {
        const {initGroupAPI} = await import('@lib/phantomchat/group-api');
        const privKeyBytes = new Uint8Array(identity.privateKey.match(/.{2}/g)!.map(b => parseInt(b, 16)));
        const pool = bridge.getRelayPool();
        const publishFn = async(events: any[]) => {
          if(!pool) return;
          for(const event of events) {
            await pool.publishRawEvent(event);
          }
        };
        const groupDispatch = (event: string, data: any) => {
          rootScope.dispatchEvent(event as any, data);
        };
        initGroupAPI(identity.publicKey, privKeyBytes, publishFn, groupDispatch);
        console.log('[PhantomChatOnboardingIntegration] GroupAPI initialized with render pipeline');
      } catch(err) {
        console.warn('[PhantomChatOnboardingIntegration] GroupAPI init failed:', err);
      }

      // ChatAPI owns its own NostrRelayPool. Start its global subscription
      // immediately over direct WebSocket — there is no Tor layer to wait for.
      // This is the REAL relay-connect readiness signal the splash phase 6
      // waits on: initGlobalSubscription() calls subscribeMessages() and
      // internally awaits the pool's whenSubscribed(8000) (EOSE), so its
      // settlement — resolved or failed — is the honest end of the
      // 'Connecting to relays' phase. The advance is fire-and-forget: boot
      // keeps flowing, no second serial wait (review round 1, kaieriksen).
      const startChatAPI = () => {
        chatAPI.initGlobalSubscription()
        .catch((err) => {
          console.warn('[PhantomChatOnboardingIntegration] global subscription failed:', err);
        })
        .finally(() => {
          // Fail-open: advance the bar even if the subscription failed —
          // the ready gate below still bounds the splash, so a dead relay
          // can only cost the phase label accuracy, never the dismissal.
          bootProgress?.(7, 8, 'Loading chats');
        });
      };

      // --- Receive boot (#218) ---
      // The in-memory read-cursor view must be seeded BEFORE any receive source
      // starts and before the projection path below is installed: the receive
      // hot path is synchronous by design (no IndexedDB per message), so a
      // relay backfill racing an un-warmed cache would re-badge and re-notify
      // messages the persisted cursor already covers. startReceiveAfterCursorWarm
      // awaits the warm (explicit fail-open on error — see the module) and only
      // then starts the subscription.
      //
      // Receive sources on this path (#222): the global subscription started
      // here AND ChatAPI.connect(), which calls relayPool.subscribeMessages()
      // itself (chat-api.ts) — a connect() arriving during the warm is a live
      // second source. The onMessage/onEditMessage wiring therefore sits BELOW
      // the gate: during the warm such a delivery is persisted by the receive
      // pipeline but not dispatched into projection, matching the pre-#218
      // boot semantics where backfill surfaces via the ready-loaded paint.
      // Wiring it above the gate would dispatch phantomchat_new_message while
      // the projection listener is not yet installed — stored but never
      // projected until the next load. GroupAPI is publish/local-dispatch and
      // receives through the same pipeline.
      await startReceiveAfterCursorWarm(startChatAPI);

      // Desktop only (phantombot #747): Local tools for Phantom contacts. Tell
      // main who is signed in and the allowed phantoms that this PC is back.
      // Fire-and-forget: this must never hold up boot.
      void import('@lib/phantomchat/local-tools')
      .then(({initLocalTools}) => initLocalTools(identity.publicKey, bridge.getRelayPool()))
      .catch((err) => console.warn('[PhantomChatOnboardingIntegration] local tools init failed:', err));

      // Desktop only: the embedded engine's phantoms belong to this PC, not to
      // one account — adopt them into whoever is signed in (local-phantoms.ts).
      // Fire-and-forget; it waits for contacts sync on its own.
      void import('@lib/phantomchat/local-phantoms')
      .then(({adoptLocalPhantomsAtBoot}) => adoptLocalPhantomsAtBoot(identity.publicKey))
      .catch((err) => console.warn('[PhantomChatOnboardingIntegration] local phantoms adopt failed:', err));

      // --- Initialize PhantomChatSync ---
      // Wired after the gate (see the receive-boot note above) so no delivery
      // can reach the sync/projection pipeline before it exists.
      const sync = new PhantomChatSync(identity.publicKey, (event: string, data: any) => {
        rootScope.dispatchEvent(event as any, data);
      });
      chatAPI.onMessage = (msg: any) => {
        sync.onIncomingMessage(msg, msg.from);
      };
      chatAPI.onEditMessage = (edit: any) => {
        sync.onIncomingEdit(edit);
      };
      console.log('[PhantomChatOnboardingIntegration] PhantomChatSync wired to ChatAPI');

      // --- Wire extracted modules ---
      const pendingFlush = createPendingFlush();
      const readReceipts = createReadReceiptSender();
      const deliveryUI = createDeliveryUI();

      // Incoming message projection is deliberately bounded. Relay catch-up can
      // persist hundreds of rows in a burst; those rows are already safe in
      // IndexedDB, so projecting them into tweb in batches keeps reconnect work
      // from freezing input/scroll. Messages for the open chat jump the queue.
      const incomingScheduler = createIncomingScheduler<any>({
        isPriority: (data) => +(MOUNT_CLASS_TO as any).appImManager?.chat?.peerId === +data?.peerId,
        handle: async(data) => {
          const result = await handleIncomingMessage(data, identity.publicKey);
          if(result) {
            pendingFlush.enqueue(result.peerId, result.msg);
          }
        },
        onError: (err) => {
          console.warn('[PhantomChatOnboardingIntegration] phantomchat_new_message handler error:', err);
        }
      });
      rootScope.addEventListener('phantomchat_new_message', (data) => {
        incomingScheduler.enqueue(data);
      });

      // Incoming edit handler — updates existing bubble in place
      rootScope.addEventListener('phantomchat_message_edit', async(data) => {
        try {
          await handleIncomingEdit(data, identity.publicKey);
        } catch(err) {
          console.warn('[PhantomChatOnboardingIntegration] phantomchat_message_edit handler error:', err);
        }
      });

      // Conversation-deleted handler — drop the dialog from the chat list.
      // Fired by ChatAPI.deleteConversation and the VMT contacts.deleteContacts
      // handler after the underlying messages are wiped + tombstoned. We route
      // through the same flushHistory path the native "delete chat" UI uses so
      // the dialog, unread badge and message storages are cleared coherently.
      // flushHistory re-invokes messages.deleteHistory (idempotent: re-wipe +
      // re-tombstone, no further dispatch) so there is no event loop.
      rootScope.addEventListener('phantomchat_conversation_deleted', async({peerPubkey}) => {
        try {
          const peerId = await PhantomChatBridge.getInstance().mapPubkeyToPeerId(peerPubkey);
          await rootScope.managers.appMessagesManager.flushHistory({peerId, justClear: false, revoke: false});
        } catch(err) {
          console.warn('[PhantomChatOnboardingIntegration] phantomchat_conversation_deleted handler error:', err);
        }
      });

      // Pending flush with read receipts on peer open
      pendingFlush.attachListener((peerId) => {
        readReceipts.sendForPeer(peerId).catch((err) => {
          console.warn('[PhantomChatOnboardingIntegration] markRead batch failed:', err);
        });
      });
      pendingFlush.startPeriodicFlush();

      // --- Background push notifications ---
      // Auto-subscribe when notification permission is already granted at boot.
      // VAPID public key is fetched (and localStorage-cached) via resolveVapidKey.
      (async() => {
        try {
          // Push is gated off until a relay is deployed (App.pushEnabled). Without
          // this guard, resolveVapidKey() hits the non-existent push relay on every
          // boot and spams "/info fetch failed". Keep the code; flip the flag later.
          if(!App.pushEnabled) return;
          if(typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
          const {subscribePush, getRegistration} = await import('@lib/phantomchat/phantomchat-push-client');
          const {resolveVapidKey} = await import('@lib/phantomchat/phantomchat-push-helpers');
          const pubkeyHex = identity.publicKey;
          const existing = await getRegistration();
          if(existing && existing.pubkey === pubkeyHex) return;

          // Direct WebSocket transport — no Tor fetch wrapper.
          const fetchFn: typeof fetch | undefined = undefined;

          const vapidKey = await resolveVapidKey();
          if(!vapidKey) return;

          const privkeyHex = identity.privateKey;
          const rec = await subscribePush({
            pubkeyHex,
            privkeyHex,
            vapidPublicKey: vapidKey,
            fetchFn
          });
          if(rec) {
            rootScope.dispatchEvent('phantomchat_push_subscription_changed' as any, {
              state: 'registered',
              pubkey: rec.pubkey
            });
          }
        } catch(err) {
          console.warn('[PhantomChatOnboardingIntegration] push subscribe failed:', err);
        }
      })();

      // Clear the main-thread unread counter as soon as a P2P peer's chat
      // is opened — the standard readHistory path can't decrement synthetic
      // dialogs, so the badge would otherwise stay visible.
      const attachUnreadReset = () => {
        const im = (MOUNT_CLASS_TO as any).appImManager;
        if(!im?.addEventListener) {
          setTimeout(attachUnreadReset, 500);
          return;
        }
        const resetSelectedUnread = (chat: any) => {
          const pid = +chat?.peerId;
          if(isConversationSelected(pid)) {
            resetUnreadForPeer(pid).catch((err) => {
              console.warn('[PhantomChatOnboardingIntegration] resetUnread error:', err);
            });
          }
        };
        im.addEventListener('peer_changed', resetSelectedUnread);
        im.addEventListener('tab_changing', () => {
          // selectTab publishes the event before assigning tabId. Re-entering
          // a retained mobile chat must clear messages received on the list.
          queueMicrotask(() => resetSelectedUnread(im.chat));
        });
      };
      attachUnreadReset();

      // Delivery status UI
      deliveryUI.attach();

      let accountCatalog: AccountCatalogSync | undefined;
      let catalogRoster: GroupsLocalAdapter;
      // --- Contacts + Groups sync (kind 30078) — cross-device address book +
      // group roster reconcile. Like the account catalog,
      // these use the union-merge-with-tombstones CRDT so two devices adding
      // different contacts/groups offline never lose either. Pairing a new
      // device (seed-phrase QR) restores keys but NOT contacts/groups; this is
      // what makes those come across too. ---
      const CONTACTS_GROUPS_SYNC_ENABLED = true;
      if(CONTACTS_GROUPS_SYNC_ENABLED) {
        try {
          const privKeyBytes = new Uint8Array(
            identity.privateKey.match(/.{2}/g)!.map((b) => parseInt(b, 16))
          );
          const convKey = getConversationKey(privKeyBytes, identity.publicKey);
          const store = getMessageStore();
          const ownPubkey = identity.publicKey;

          const crdtChatAPI = {
            publishEvent: async(event: any) => { await chatAPI.publishEvent(event); },
            // queryLatestEvent resolves an event / `null` (confirmed absent) and
            // THROWS on transport failure (see chat-api.ts contract). The throw
            // propagates unchanged into CrdtSync.fetchRemote(), which maps it to
            // `unavailable` and aborts — so a transient relay outage never gets
            // cast into an authoritative "absent" that republishes stale local.
            // `opts` (fast read, CrdtSync.reconcile only) passes straight through.
            queryLatestEvent: (filter: any, opts?: any) => chatAPI.queryLatestEvent(filter, opts) as any,
            // Read side of a sharded domain (read-state only: see the `shard`
            // flag below). Throws when no relay answered, so a cold socket can
            // never be mistaken for "nothing published yet".
            queryTaggedEvents: (kind: number, tag: string, limit?: number, opts?: any) =>
              chatAPI.queryTaggedEvents(kind, tag, limit, opts)
          };
          const crdtCrypto = {
            encrypt: (plain: string) => nip44Encrypt(plain, convKey),
            decrypt: (cipher: string) => nip44Decrypt(cipher, convKey),
            nowSeconds: () => Math.floor(Date.now() / 1000)
          };

          const contactsAdapter = createContactsAdapter({
            getOwnPubkey: () => (window as any).__phantomchatOwnPubkey || ownPubkey,
            listMappings: () => getAllMappings(),
            listTombstones: () => store.getAllTombstones(),
            // Durable contact-deletion log (#173) — the positive fact a
            // delete is published from, independent of watermarks/own pubkey.
            listDeletedPeers: () => listDeletedPeers(),
            recordDeletedPeer: (pubkey, deletedAtSeconds) => recordDeletedPeer(pubkey, deletedAtSeconds),
            clearDeletedPeer: (pubkey) => clearDeletedPeer(pubkey),
            conversationId: (a, b) => store.getConversationId(a, b),
            addContact: async(pubkey, displayName) => {
              await addP2PContact({pubkey, nickname: displayName, openChat: false, source: 'contacts-sync'});
            },
            setDisplayName: (pubkey, displayName) => setMappingDisplayName(pubkey, displayName),
            setUpdatedAt: (pubkey, ms) => setMappingUpdatedAt(pubkey, ms),
            // #180: persist a remote entry's deliberate-add stamp (seconds on
            // the wire → millis in the mapping store). Monotonic at the store layer.
            setDeliberateAddAt: (pubkey, sec) => setDeliberateAddAt(pubkey, sec * 1000),
            // A delete learned from sync (another of my devices deleted it):
            // the mapping goes, then this PC's own leftovers -- Local tools
            // grant, a Provider persona and the prefs -- and the cached
            // contact list, so it leaves the screen now, not on reload.
            removeContact: async(pubkey) => {
              const mapping = await getMapping(pubkey).catch((): undefined => undefined);
              await removeMapping(pubkey);
              const {forgetSyncedDelete} = await import('@lib/phantomchat/delete-contact');
              await forgetSyncedDelete(pubkey, mapping?.peerId);
            },
            setTombstone: (convId, sec) => store.setTombstone(convId, sec),
            // (#198) read() self-heal: a delete learned from sync used to
            // tear down the mapping but leave the message-store rows (incl.
            // the contact-init seed) that DERIVE the contact + dialog, so
            // the deleted chat stayed on screen forever. Idempotent; the
            // dialog-drop dispatch fires even when the store is empty
            // (Kai review 2026-10-04 — implementation + tests live in
            // contacts-residue-wipe.ts).
            wipeConversationResidue: createConversationResidueWipe({
              ownPubkey,
              getConversationId: (a, b) => store.getConversationId(a, b),
              getMessages: (convId, limit) => store.getMessages(convId, limit),
              deleteMessages: (convId) => store.deleteMessages(convId),
              loadRootScope: async() => (await import('@lib/rootScope')).default,
              log: console.log
            })
          });

          const groupsAdapter = createGroupsAdapter({
            listGroups: () => getGroupStore().getAll(),
            listTombstones: () => store.getAllTombstones(),
            listDeletedGroups: () => getGroupStore().listDeletedGroups(),
            recordDeletedGroup: (groupId, deletedAtSeconds) => getGroupStore().recordDeletedGroup(groupId, deletedAtSeconds),
            getLegacyDeleteCutoff: () => getGroupStore().getLegacyDeleteCutoff(),
            clearDeletedGroup: (groupId) => getGroupStore().clearDeletedGroup(groupId),
            raiseInfoWatermark: async(groupId, field, tsSec) => {
              const {raiseInfoWatermark} = await import('@lib/phantomchat/group-api');
              raiseInfoWatermark(groupId, field, tsSec);
            },
            upsertGroup: async(record: GroupRecord) => {
              // Class first: the peerId is derived FROM it, and a session that
              // resolved to a classic group peerId would be a different chat.
              const peerId = await groupIdToPeerId(record.groupId, record.kind);
              const rec: GroupRecord = {...record, peerId};
              const existing = await getGroupStore().get(record.groupId);
              if(existing && existing.peerId !== peerId) {
                await moveSyncedGroupToPeer(rec, existing, () => getGroupStore().save(rec));
              } else {
                await getGroupStore().save(rec);
              }
              const createdAtSec = Math.floor((rec.createdAt || Date.now()) / 1000);
              if(!existing) {
                // Fresh restore: clear any stale deletion watermark AND the
                // durable deleted-groups row, or read() would tear the
                // deliberately re-created group back down on the next pass.
                try { await store.clearTombstone(`group:${rec.groupId}`); } catch{ /* none */ }
                try { await getGroupStore().clearDeletedGroup(rec.groupId); } catch{ /* none */ }
                const service = await writeGroupCreateServiceMessage({
                  groupId: rec.groupId,
                  peerId,
                  timestamp: createdAtSec,
                  adminPubkey: rec.adminPubkey,
                  title: rec.name,
                  isOutgoing: rec.adminPubkey === ownPubkey
                });
                await injectGroupCreateDialog(rec.groupId, service.mid, createdAtSec, rec);
              } else {
                // Update (rename / membership / archive): refresh the mirror +
                // title, and re-apply the archive state when it changed —
                // `ensureGroupChatInjected` only re-mirrors title/avatar, so a
                // remote archive would otherwise be stored but never shown
                // (the row would sit in Sessions with a live composer until a
                // reload rebuilt every dialog from its record).
                await ensureGroupChatInjected(rec.groupId, peerId);
                if((existing.archivedAt ?? 0) !== (rec.archivedAt ?? 0)) {
                  try { await applyGroupDialogFolder(rec); } catch(e) { console.warn('[groups-sync] live archive move failed', e); }
                }
                if((existing.pinnedAt ?? 0) !== (rec.pinnedAt ?? 0) ||
                  (existing.unreadMarkAt ?? 0) !== (rec.unreadMarkAt ?? 0)) {
                  try { await applyGroupDialogFlags(rec); } catch(e) { console.warn('[groups-sync] live flags update failed', e); }
                }
              }
              // A group_history_backfill can reach a newcomer BEFORE this record
              // does (the CRDT publish follows the membership control), so it is
              // staged on arrival. The record now exists — drain it. No-op when
              // nothing is staged.
              try {
                const {getGroupAPI} = await import('@lib/phantomchat/group-api');
                await getGroupAPI().drainPendingHistoryBackfill(rec.groupId);
              } catch(e) { console.warn('[groups-sync] pending backfill drain failed', e); }
              // Same for a rename that beat its record here (staged in
              // handleInfoUpdate). No-op when nothing is staged.
              try {
                const {getGroupAPI} = await import('@lib/phantomchat/group-api');
                await getGroupAPI().drainPendingInfoUpdates(rec.groupId);
              } catch(e) { console.warn('[groups-sync] pending info drain failed', e); }
            },
            removeGroup: async(groupId) => {
              // Read the class before the delete — it is what the peerId (and
              // therefore the mirror teardown) is derived from.
              const peerId = (await getGroupStore().get(groupId))?.peerId ?? await groupIdToPeerId(groupId);
              markChatSyncStale(peerId);
              setChatSyncStatus(peerId, 'failed');
              await getGroupStore().delete(groupId);
              try { await cleanupGroupChatInjection(peerId); } catch{ /* mirror already gone */ }
              // Mirrors alone leave the persisted row rendering until the next sweep.
              try { await rootScope.managers.dialogsStorage.dropDialogOnDeletion(peerId.toPeerId(true)); } catch{ /* no row */ }
            },
            setTombstone: (convId, sec) => store.setTombstone(convId, sec)
          });

          const contactsSync = new CrdtSync({
            dTag: CONTACTS_SYNC_D_TAG, version: CONTACTS_SYNC_VERSION,
            acceptedVersions: CONTACTS_SYNC_ACCEPTED_VERSIONS,
            chatAPI: crdtChatAPI, adapter: contactsAdapter, ...crdtCrypto
          });
          const guardedGroupsAdapter: GroupsLocalAdapter = {
            read: () => groupsAdapter.read(),
            apply: async(merged, before, signal) => {
              // A delta affects these peers only. A nudge or an unavailable
              // account snapshot must never lock every other conversation.
              const changed = Object.keys(merged).filter((id) => needsGroupMaterialization(merged[id], before[id]));
              if(!changed.length) return groupsAdapter.apply(merged, before, signal);
              // Guard existing cached peers before hashing a changed class.
              markGroupsSyncStale(changed.flatMap((id) => before[id]?.data?.peerId ? [before[id].data.peerId] : []));
              const peers = await Promise.all(changed.flatMap((id) => {
                const records = [before[id]?.data, merged[id]?.data].filter(Boolean);
                return records.map((record) => groupIdToPeerId(id, record.kind));
              }));
              signal?.throwIfAborted();
              markGroupsSyncStale(peers);
              return withStableSessionList(() => groupsAdapter.apply(merged, before, signal));
            }
          };
          const groupsSync = new CrdtSync({
            dTag: GROUPS_SYNC_D_TAG, version: GROUPS_SYNC_VERSION,
            acceptedVersions: GROUPS_SYNC_ACCEPTED_VERSIONS,
            // Per-field name/description/avatar merge on top of record LWW:
            // a newer copy must not carry an older name (see mergeGroupsMaps).
            merge: mergeGroupsMaps,
            chatAPI: crdtChatAPI,
            adapter: guardedGroupsAdapter, ...crdtCrypto
          });

          // --- Read-state sync (#217): the per-conversation read cursors ride
          // the same self-addressed CRDT channel so "read up to here" is a fact
          // shared by every device on the account. Custom merge (max-wins on the
          // cursor) — see read-state-sync-adapter.ts for why LWW would drag
          // siblings' cursors backwards. ---
          const conversationToPeerId = async(convId: string): Promise<number | null> => {
            if(convId.startsWith('group:')) {
              const rec = await getGroupStore().get(convId.slice('group:'.length));
              if(!rec) return null;
              return rec.peerId ?? groupIdToPeerId(rec.groupId, rec.kind);
            }
            const parts = convId.split(':');
            if(parts.length !== 2) return null;
            const other = parts[0] === ownPubkey ? parts[1] : parts[0];
            if(!other || other === ownPubkey) return null;
            const mapping = await getMapping(other);
            return mapping?.peerId ?? null;
          };
          const readStateAdapter = createReadStateAdapter({
            listReadCursors: () => store.getAllReadCursors(),
            setReadCursor: (convId, mid) => store.setReadCursor(convId, mid),
            // A cursor learned from another device shrinks/clears the stale
            // unread badge here without the user clicking the chat open.
            onCursorAdvanced: async(convId) => {
              try {
                const peerId = await conversationToPeerId(convId);
                if(peerId != null) await applyRemoteReadState(peerId);
              } catch(e) {
                console.warn('[read-state-sync] badge refresh failed', e);
              }
            },
            logPrefix: '[read-state-sync]'
          });
          const readStateSync = new CrdtSync({
            dTag: READ_STATE_SYNC_D_TAG, version: READ_STATE_SYNC_VERSION,
            acceptedVersions: READ_STATE_SYNC_ACCEPTED_VERSIONS,
            // One entry PER CONVERSATION, so a busy account's snapshot passes
            // nip44's 65535-byte plaintext cap and every publish throws
            // "invalid plaintext size" — read state then silently stops syncing
            // across devices. Safe to shard: this domain's merge is max-wins on
            // a monotonic cursor and it has no tombstones.
            shard: true,
            merge: mergeReadStateMaps,
            chatAPI: crdtChatAPI, adapter: readStateAdapter, ...crdtCrypto
          });

          // Receive-side self-heal. A per-relay queryRawEvents returns [] the
          // instant the socket isn't 'connected' (nostr-relay.ts), so on a
          // freshly-paired (cold) device — relays still handshaking when this
          // fires — an un-gated reconcile sees "no remote", finds nothing
          // local, and gives up FOREVER. The contacts/groups blob is on the
          // relay; the device just queried too early. So: run non-blocking (so
          // onboarding never waits on relay latency), gate each pass on a read
          // relay actually going live, and retry across the cold-boot window so
          // a slow start self-heals into a full address book / group roster
          // instead of coming up blank.
          const crdtRelayPool = (chatAPI as any).relayPool;
          // Contacts reconcile, shared by the boot/periodic loop and a
          // sibling's sync nudge. One pass at a time; a nudge landing during a
          // pass queues exactly one more, so a burst costs two passes at most.
          let contactsPass: Promise<string> | null = null;
          let contactsAgain = false;
          const reconcileContactsOnce = async(): Promise<string> => {
            const outcome = await contactsSync.reconcile().catch((e): 'failed' => { console.warn('[contacts-sync] reconcile failed', e); return 'failed'; });
            // Retry a deleted contact's local cleanup that failed earlier
            // (e.g. the engine running a Provider persona was not up yet).
            try {
              const [{sweepDeletedContactLeftovers}, {forgetContact}, {getContactPrefs}] = await Promise.all([
                import('@lib/phantomchat/delete-contact'),
                import('@lib/phantomchat/provider-contacts'),
                import('@lib/phantomchat/contact-prefs')
              ]);
              await sweepDeletedContactLeftovers({
                listDeletedPeers: () => listDeletedPeers(),
                hasMapping: async(pubkey) => !!(await getMapping(pubkey)),
                getPrefs: (pubkey) => getContactPrefs(pubkey),
                forget: (pubkey) => forgetContact(pubkey, (window as any).phantomchatDesktop?.phantombot?.call)
              });
            } catch(e) {
              console.warn('[contacts-sync] deleted-contact sweep failed', e);
            }
            return outcome;
          };
          const reconcileContacts = (): Promise<string> => {
            if(contactsPass) {
              contactsAgain = true;
              return contactsPass;
            }
            contactsPass = (async() => {
              try {
                let outcome = await reconcileContactsOnce();
                while(contactsAgain) {
                  contactsAgain = false;
                  outcome = await reconcileContactsOnce();
                }
                return outcome;
              } finally {
                contactsPass = null;
              }
            })();
            return contactsPass;
          };
          registerSyncNudgeHandler('contacts', () => {
            void reconcileContacts();
          });

          // All group sync writers share a queue; an in-flight publish must
          // not apply an older snapshot over a newer reconcile (or vice versa).
          let groupsQueue = Promise.resolve();
          const groupOperation = <T>(run: () => Promise<T>): Promise<T> => {
            const next = groupsQueue.then(run, run);
            groupsQueue = next.then(() => {}, () => {});
            return next;
          };
          catalogRoster = {
            read: () => groupOperation(() => groupsAdapter.read()),
            apply: (incoming, _before, signal) => groupOperation(async() => {
              signal?.throwIfAborted();
              const fresh = await groupsAdapter.read();
              const merged = mergeGroupsMaps(fresh, incoming);
              if(differs(merged, fresh)) await guardedGroupsAdapter.apply(merged, fresh, signal);
              const stored = await getGroupStore().getAll();
              settleGroupsSyncPeers(stored.filter((group) => merged[group.groupId] && !merged[group.groupId].deleted).map((group) => group.peerId));
            })
          };
          const reconcileGroups = createGroupsReconciler((signal, force) => groupOperation(async() => {
            if(signal.aborted) return false;
            if(force) crdtRelayPool?.recoverSyncTransport?.();
            const g = await groupsSync.reconcile(signal);
            if(signal.aborted || g === 'failed') return false;
            // Post-apply convergence (duplicate-groups regression 2026-10-04,
            // round 2): boot-only convergence (#196) misses a rival successor
            // that first ARRIVES via sync after the boot sweep — the init
            // sweep is fire-and-forget at GroupAPI construction, while the
            // first reconcileOnce waits on `whenSubscribed`, and the 30-min
            // interval can pull a rival in later. That duplicate then sits
            // until the next restart. Re-running the GroupAPI convergence
            // after each groups reconcile closes that window to seconds.
            // (The CRDT merge itself needs no help: a stale sibling blob
            // cannot beat our teardown tombstone — #180 rule 2 requires
            // deliberateAddAt > tombstone.updatedAt, and a loser's stamp is
            // its mint time, so the tombstone always wins.)
            try {
              const {getGroupAPI} = await import('@lib/phantomchat/group-api');
              signal.throwIfAborted();
              await getGroupAPI().reconcileSupersededGroups();
              signal.throwIfAborted();
              // Class reconcile BEFORE the orphan sweep: a pre-class record
              // ingested in the batch-10 tag era keeps a group-range peerId, so
              // its session renders in Groups and Sessions stays empty (the
              // PWA/desktop split). Records are the definitive merged state by
              // now, so the repair runs on settled data — and it must precede
              // the sweep, which reads live peer ids to decide what is orphaned.
              await getGroupAPI().repairGroupPeerClasses();
              signal.throwIfAborted();
              // (#198) Post-convergence chat-list heal: records are now the
              // definitive merged CRDT state, so any remaining group-range
              // dialog without a live record is an orphan left by an older
              // teardown — drop its persisted row. Only after a DEFINITIVE read:
              // a failed or cold-miss pass says nothing about which groups exist,
              // and sweeping on it deletes rows the next pass brings back.
              if(!isInconclusiveReconcile(g)) await getGroupAPI().dropOrphanGroupDialogs();
            } catch(e) {
              console.warn('[groups-sync] post-reconcile convergence failed', e);
              return false;
            }
            return true;
          }));
          enableSessionSync(reconcileGroups);
          registerSyncNudgeHandler('groups', () => { void reconcileGroups().finally(() => accountCatalog?.schedule(0)); });
          const resumeGroups = () => {
            if(document.visibilityState !== 'hidden') void reconcileGroups();
          };
          document.addEventListener('visibilitychange', resumeGroups);
          window.addEventListener('online', resumeGroups);
          const groupsOffline = () => setGroupsSyncStatus('offline');
          window.addEventListener('offline', groupsOffline);
          let groupsConnected = false;
          const groupsRelayChanged = (connected: number) => {
            const online = connected > 0;
            if(online && !groupsConnected) void reconcileGroups();
            else if(!online) setGroupsSyncStatus('offline');
            groupsConnected = online;
          };
          crdtRelayPool?.addStateChangeListener(groupsRelayChanged);
          onSessionSyncCleanup(() => {
            document.removeEventListener('visibilitychange', resumeGroups);
            window.removeEventListener('online', resumeGroups);
            window.removeEventListener('offline', groupsOffline);
            crdtRelayPool?.removeStateChangeListener(groupsRelayChanged);
          });
          const reconcileOnce = async() => {
            const [c, g, r] = await Promise.all([
              reconcileContacts(),
              reconcileGroups().then((ok) => ok ? 'in-sync' : 'failed'),
              readStateSync.reconcile().catch((e) => { console.warn('[read-state-sync] reconcile failed', e); return 'failed'; })
            ]);
            console.log('[contacts-groups-sync] reconcile outcome — contacts:', c, 'groups:', g, 'read-state:', r);
            // Read state has had its first settle (#217): badges are
            // account-true (or the relay said nothing — the ready gate's own
            // bound covers a dead relay). Normalize the device-local unread
            // counters against the store BEFORE the gate lifts (#218 review),
            // so the ordering is explicit rather than accidental.
            await reconcileUnreadFromStore();
            markChatListReady('read-state');
            return {c, g, r};
          };
          // 'failed' = relay hiccup; 'no-remote-nothing-local' = we queried but
          // saw nothing (could be a genuinely empty relay, or a cold miss). Any
          // other outcome means we got a definitive read — stop retrying.
          const inconclusive = isInconclusiveReconcile;
          // Read-state is a PASSENGER in this loop (#218 review): its own
          // cold-miss self-heal rides the contacts/groups retries and the 30-min
          // interval, while 'no-remote-nothing-local' is its NORMAL steady state
          // on an account that has read nothing yet. Letting it hold the loop
          // burned all 5 attempts (~30s of backoff + repeated contacts/groups
          // convergence) on every boot of such an account. Only a hard failure
          // keeps the loop alive for it.
          const rBlocking = (o: string) => o === 'failed';
          const markContactsSettledLazy = () => {
            void import('@lib/phantomchat/sender-gate')
            .then(({markContactsSettled}) => markContactsSettled())
            .catch((e) => console.warn('[sender-gate] settle failed', e));
          };
          void (async() => {
            const MAX_ATTEMPTS = 5;
            for(let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
              const ready = crdtRelayPool && typeof crdtRelayPool.whenSubscribed === 'function' ?
                await crdtRelayPool.whenSubscribed(10000) :
                true;
              if(ready) {
                const {c, g, r} = await reconcileOnce();
                // Contacts list is as complete as it gets: the sender gate may
                // now drop unknown senders (and replays the ones it held).
                if(!inconclusive(c)) markContactsSettledLazy();
                // Stop only once BOTH domains got a definitive read. Using OR
                // here would abandon a still-inconclusive domain the moment the
                // other resolved — e.g. groups 'in-sync' but contacts
                // 'no-remote-nothing-local' on a cold relay would leave
                // contacts blank forever. Keep retrying while either is
                // inconclusive; re-running a settled domain is idempotent.
                if(!inconclusive(c) && !inconclusive(g) && !rBlocking(r)) break;
              }
              // No relay live yet, or both sides inconclusive: back off and
              // retry so a cold boot self-heals rather than giving up.
              if(attempt < MAX_ATTEMPTS - 1) {
                await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
              }
            }
            // Retries exhausted: an empty relay is a real answer by now.
            markContactsSettledLazy();
          })();

          // Offline cold start (#218 review): no relay can answer and no remote
          // read-state is coming — local cursors are all there is. Mark the gate
          // immediately (after the same store normalization) instead of holding
          // the splash for the full ready-gate bound on every offline boot.
          if(typeof navigator !== 'undefined' && navigator.onLine === false) {
            void (async() => {
              await reconcileUnreadFromStore();
              markChatListReady('read-state');
            })();
          }

          // Debounced publishers, triggered from mutation sites via the
          // trigger registry (addP2PContact, deleteContacts, GroupAPI).
          // They ride publishWithRetry — a fire-once publish whose relay query
          // hiccuped is how a delete's tombstone silently never reached the
          // relay and the contact resurrected everywhere (#155).
          const mkDebounced = (fn: () => Promise<boolean>, tag: string) => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            return () => {
              if(timer) clearTimeout(timer);
              timer = setTimeout(() => {
                fn().catch((e) => console.warn(tag, 'publish failed', e));
              }, 2000);
            };
          };
          // Once a contacts publish is on the relay, nudge my other devices
          // to reconcile now (sync-nudge.ts) instead of on their 30-minute
          // timer: a delete, add or rename shows up everywhere in seconds.
          registerSyncPublisher('contacts', mkDebounced(async() => {
            const landed = await contactsSync.publishWithRetry();
            if(landed) {
              void sendSyncNudge(PhantomChatBridge.getInstance().getRelayPool(), ownPubkey, 'contacts')
              .catch((e) => console.warn('[contacts-sync] nudge failed', e));
            }
            return landed;
          }, '[contacts-sync]'));
          registerSyncPublisher('groups', mkDebounced(async() => {
            const landed = await groupOperation(() => groupsSync.publishWithRetry());
            // Publish can discover and apply sibling changes too. Reconcile
            // after releasing the write queue so any partial apply is retried
            // and readiness reflects the local view, not just relay storage.
            await reconcileGroups();
            accountCatalog?.schedule(0);
            if(landed) {
              void sendSyncNudge(PhantomChatBridge.getInstance().getRelayPool(), ownPubkey, 'groups')
              .catch((e) => console.warn('[groups-sync] nudge failed', e));
            }
            return landed;
          }, '[groups-sync]'));
          // Read cursors advance constantly (every readHistory) — the debounce
          // collapses a scrolling session into one publish.
          registerSyncPublisher('read-state', mkDebounced(() => readStateSync.publishWithRetry(), '[read-state-sync]'));

          // PERIODIC reconcile — reconcile is not only a boot concern. A
          // device that stays open for days must still see deletes and adds
          // published by siblings: boot-only reconcile is why a tombstone
          // published on one device never reached the long-running others
          // (#155). Gated on a live read relay (cold device = no-op), and
          // reconcile itself is idempotent when nothing changed.
          const RECONCILE_INTERVAL_MS = 30 * 60 * 1000;
          setInterval(() => {
            void (async() => {
              try {
                const ready = crdtRelayPool && typeof crdtRelayPool.whenSubscribed === 'function' ?
                  await crdtRelayPool.whenSubscribed(5000) :
                  true;
                if(ready) await reconcileOnce();
              } catch{ /* logged inside reconcile */ }
            })();
          }, RECONCILE_INTERVAL_MS);
          console.log('[PhantomChatOnboardingIntegration] Contacts+Groups sync wired');
        } catch(err) {
          console.warn('[PhantomChatOnboardingIntegration] Contacts+Groups sync init failed:', err);
        }
      }

      // One encrypted account catalog: independent folder, membership and
      // archive registers, cached locally and unioned across device addresses.
      try {
        const privateKey = new Uint8Array(identity.privateKey.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
        const key = getConversationKey(privateKey, identity.publicKey);
        accountCatalog = new AccountCatalogSync({
          account: identity.publicKey,
          roster: catalogRoster,
          getFilters: async() => Object.values(await rootScope.managers.filtersStorage.getFilters()),
          setFilters: (expected, next) => rootScope.managers.filtersStorage.replaceCatalogFilters(expected, next),
          legacyFolders: async() => {
            const event = await chatAPI.queryLatestEvent({'kinds': [FOLDERS_SYNC_KIND], '#d': [FOLDERS_SYNC_D_TAG]});
            if(!event) return null;
            const snapshot = JSON.parse(nip44Decrypt(event.content, key));
            if(!isValidSnapshot(snapshot) || snapshot.version !== 1) throw new Error('Unreadable legacy folders');
            return {snapshot, createdAt: event.created_at};
          },
          getGroups: () => getGroupStore().getAll(),
          projectDialogs: (signal) => reconcileCatalogDialogs({
            groups: () => getGroupStore().getAll(),
            dialogs: () => rootScope.managers.dialogsStorage.getAllPersistedDialogs(),
            reload: (peerId) => rootScope.managers.appMessagesManager.reloadConversation(peerId.toPeerId()),
            sweep: async(signal) => {
              const {getGroupAPI} = await import('@lib/phantomchat/group-api');
              signal.throwIfAborted();
              await getGroupAPI().dropOrphanGroupDialogs(signal);
            }
          }, signal),
          applyArchive: async(record) => {
            const applied = await getGroupStore().applyCatalogArchive(record);
            if(applied) await applyGroupDialogFolder(applied);
          },
          query: () => chatAPI.queryCatalogEvents(),
          publish: async(event) => { await chatAPI.publishEvent(event); },
          encrypt: (plain) => nip44Encrypt(plain, key),
          decrypt: (cipher) => nip44Decrypt(cipher, key)
        });
        await accountCatalog.start();
        const filtersChanged = () => { void accountCatalog.filtersChanged().catch((e) => console.warn('[account-catalog] local capture failed', e)); };
        for(const event of FOLDER_SYNC_TRIGGER_EVENTS) rootScope.addEventListener(event, filtersChanged);
        const resumeCatalog = () => { if(document.visibilityState !== 'hidden') accountCatalog.schedule(0); };
        document.addEventListener('visibilitychange', resumeCatalog);
        window.addEventListener('online', resumeCatalog);
        onSessionSyncCleanup(() => {
          accountCatalog.stop();
          for(const event of FOLDER_SYNC_TRIGGER_EVENTS) rootScope.removeEventListener(event, filtersChanged);
          document.removeEventListener('visibilitychange', resumeCatalog);
          window.removeEventListener('online', resumeCatalog);
        });
      } catch(error) { console.warn('[account-catalog] init failed', error); }

      // Trigger initial dialog refresh
      setTimeout(() => {
        rootScope.dispatchEvent('dialogs_multiupdate', new Map());
      }, 1000);

      // Launch dialog hygiene: refresh every chat-list preview once from the
      // local store, open the top chat on desktop, and catch up a chat from the
      // relays when it's opened. Background work — never blocks boot.
      void (async() => {
        try {
          const [{installLaunchDialogs, isChatDeepLink}, {default: mediaSizes, ScreenSize}] = await Promise.all([
            import('@lib/phantomchat/phantomchat-launch-dialogs'),
            import('@helpers/mediaSizes')
          ]);
          // appImManager can land a beat after mount (see attachUnreadReset).
          let appImManager = (MOUNT_CLASS_TO as any).appImManager;
          for(let i = 0; !appImManager?.addEventListener && i < 20; i++) {
            await new Promise((r) => setTimeout(r, 500));
            appImManager = (MOUNT_CLASS_TO as any).appImManager;
          }
          if(!appImManager?.addEventListener) {
            console.warn('[PhantomChatOnboardingIntegration] launch dialogs: appImManager never mounted');
            return;
          }
          installLaunchDialogs({
            rootScope,
            appImManager,
            chatAPI,
            launchedWithDeepLink: isChatDeepLink(launchHash),
            isMobile: () => mediaSizes.activeScreen === ScreenSize.mobile
          }).previewsReady
          .then(() => markChatListReady('previews'))
          .catch(() => markChatListReady('previews'));
        } catch(err) {
          console.warn('[PhantomChatOnboardingIntegration] launch dialogs init failed:', err);
        }
      })();

      // --- Desktop: New Update Notification. The 24h update check runs in the
      // Electron main process; here we only follow its verdict and raise the
      // "Update now / Remind me later" modal. A no-op in the PWA and on desktop
      // builds whose preload cannot snooze or dismiss it. ---
      void (async() => {
        try {
          const {mountUpdateNotification} = await import('@lib/phantomchat/desktop-update-modal');
          mountUpdateNotification();
        } catch(err) {
          console.warn('[PhantomChatOnboardingIntegration] update notification mount failed:', err);
        }
      })();

      // --- Initialize presence (#52): honest online / last-seen via the
      // gift-wrapped ping/pong handshake. ---
      try {
        const {initPresence} = await import('@lib/phantomchat/phantomchat-presence');
        await initPresence(identity.publicKey, identity.privateKey);
        console.log('[PhantomChatOnboardingIntegration] presence initialized');
      } catch(err) {
        console.warn('[PhantomChatOnboardingIntegration] presence init failed:', err);
      }

      // --- Initialize device-sync (Increment 1): self-addressed digest heartbeat
      // for the open chat so the user's own devices can detect + (later) fill
      // history gaps between each other. ---
      try {
        const {initDeviceSync} = await import('@lib/phantomchat/phantomchat-device-sync');
        await initDeviceSync(identity.publicKey);
        console.log('[PhantomChatOnboardingIntegration] device-sync initialized');
      } catch(err) {
        console.warn('[PhantomChatOnboardingIntegration] device-sync init failed:', err);
      }

      // --- Publish kind 0 metadata (first boot only) ---
      // Historically this republished on every boot with only display_name,
      // which silently wiped picture/about/website/lud16/nip05 from the
      // relay. Now we only publish if the relay has no kind 0 yet OR the
      // cached profile is strictly newer than the relay (cross-device push).
      if(record.displayName) {
        setTimeout(async() => {
          try {
            const pool = (chatAPI as any).relayPool;
            if(!pool || !pool.isConnected()) {
              await new Promise((r) => setTimeout(r, 3000));
            }
            const {fetchOwnKind0} = await import('../lib/phantomchat/nostr-profile');
            const {loadCachedProfile} = await import('../lib/phantomchat/profile-cache');

            const relayResult = await fetchOwnKind0(identity.publicKey).catch((): null => null);
            const cached = loadCachedProfile();

            // If the relay already has a kind 0 and the cache is not newer,
            // there is nothing to publish — the relay is already current.
            if(relayResult && (!cached || cached.created_at <= relayResult.created_at)) {
              console.log('[PhantomChatOnboardingIntegration] kind 0 already on relay, skipping republish');
              return;
            }

            const {finalizeEvent} = await import('nostr-tools/pure');
            const {loadEncryptedIdentity: loadEI, loadBrowserKey: loadBK, decryptKeys: dK} = await import('../lib/phantomchat/key-storage');
            const {importFromStored: iFS} = await import('../lib/phantomchat/nostr-identity');
            const {hexToBytes} = await import('nostr-tools/utils');

            const encRecord = await loadEI();
            const bk = await loadBK();
            if(!encRecord || !bk) throw new Error('No encrypted identity');
            const {seed: s, nsec: ns} = await dK(encRecord.iv, encRecord.encryptedKeys, bk);
            const id = iFS({seed: s, nsec: ns});
            const sk = hexToBytes(id.privateKey);

            // Merge cached profile fields so we don't clobber picture/about/
            // website/lud16/nip05 when republishing.
            const cachedProfile = cached?.profile ?? {};
            const content = JSON.stringify({
              display_name: cachedProfile.display_name || record.displayName,
              name: cachedProfile.name || cachedProfile.display_name || record.displayName,
              picture: cachedProfile.picture || undefined,
              about: cachedProfile.about || undefined,
              nip05: cachedProfile.nip05 || undefined,
              website: cachedProfile.website || undefined,
              lud16: cachedProfile.lud16 || undefined,
              banner: cachedProfile.banner || undefined
            });

            const event = finalizeEvent({
              kind: 0,
              created_at: Math.floor(Date.now() / 1000),
              tags: [],
              content
            }, sk);

            await pool.publishRawEvent(event);
            console.log('[PhantomChatOnboardingIntegration] kind 0 metadata published:', record.displayName);
          } catch(err) {
            console.warn('[PhantomChatOnboardingIntegration] kind 0 publish failed:', err);
          }
        }, 3000);
      }
    } catch(err) {
      console.error('[PhantomChatOnboardingIntegration] error during identity post-processing:', err);
    }
  };

  onboarding.onIdentityCreated = handleIdentity;

  const handleIdentityFallback = () => handleIdentity();
  window.addEventListener('phantomchat-identity-created', handleIdentityFallback);

  await onboarding.init();

  return {
    onboarding,
    destroy: () => onboarding.destroy()
  };
}

import {createSyncRecovery, syncStep} from './session-sync-recovery';
/**
 * Launch-time chat-list hygiene and chat-open relay catch-up.
 *
 * 1. refreshDialogPreviews — once after launch, reload every cached dialog from
 *    the local store via tweb's own `reloadConversation` (→ messages.getPeerDialogs
 *    → applyDialogs). Once tweb has marked the dialog list fully loaded it boots
 *    from its persisted copy and never calls getDialogs again, so any top message
 *    missing from worker storage left that chat-list preview blank until the
 *    chat was opened.
 *
 * 2. openTopChatOnDesktop — on desktop only, open the first chat in the list so
 *    the user doesn't land on an empty message pane. Never on mobile (it would
 *    hide the chat list), never over a deep link, never over a chat the user
 *    already opened.
 *
 * 3. installChatOpenCatchUp — when a 1:1 chat is opened, ask the relays for
 *    anything missed in it (ChatAPI.catchUpConversation, throttled to once a
 *    minute per chat).
 *
 * Everything here is fire-and-forget background work except the returned
 * `previewsReady` promise (#217): the cold-start ready gate waits on it so the
 * chat list paints with real summaries instead of the empty-then-populate
 * flash. Failures are swallowed to a debug line either way.
 *
 * On a COLD profile the one boot-time refresh is not enough (#234-class bug):
 * the local message store is still empty when it runs, so every preview
 * renders blank, and the #159 background backfill fills the store only
 * afterwards — largely during the receive gate, whose deliveries are stored
 * but deliberately not projected (see the receive-boot note in the onboarding
 * integration). Nothing re-ran the refresh, so previews stayed blank until a
 * new live message landed in each chat. `wirePreviewRefreshReruns` closes
 * that gap: the refresh re-runs when the cold drain delivers rows (the pool's
 * per-page 'phantomchat_backfill_progress' event — a deep drain resumes
 * across 15s catch-up ticks, which the pass-level backfill-complete event
 * never covers) plus a couple of bounded-timer backstops, so the sidebar
 * converges without waiting for user activity.
 */

import {registerChatSyncRetry, reconcileSessionGroups, setChatSyncStatus, sessionSyncGeneration, onSessionSyncCleanup, markChatSyncStale} from './session-sync-state';
import {isGroupPeer} from './group-types';
import {FOLDER_ID_ARCHIVE, FOLDER_ID_GROUPS, FOLDER_ID_SESSION} from '@appManagers/constants';
import type {ChatCatchUpOutcome} from './chat-api';

const LOG_PREFIX = '[PhantomChatLaunchDialogs]';

/** How long openTopChatOnDesktop waits for a first-ever dialog list to load. */
export const TOP_CHAT_WAIT_ATTEMPTS = 10;
export const TOP_CHAT_WAIT_INTERVAL_MS = 500;

/**
 * Post-install re-runs of the preview refresh — a BACKSTOP only. The real
 * convergence signal is the pool's per-page 'phantomchat_backfill_progress'
 * event (fired every time a cold-drain tick delivers new rows), which keeps
 * re-running the refresh no matter how long a deep drain takes. These two
 * fixed timers cover a drain that has not delivered anything yet (slow relay
 * connects, long first page) so the schedule stays bounded.
 */
export const PREVIEW_RERUN_DELAYS_MS = [20_000, 60_000];

/**
 * Re-run the preview refresh when the backfill settles and on a bounded
 * post-install schedule. Runs are coalesced: a backfill burst plus the timed
 * re-runs must never stack concurrent refreshes — one runs at a time and a
 * request that arrives mid-run gets one trailing re-run, not one per event.
 */
export function wirePreviewRefreshReruns(opts: {
  run: () => Promise<number>;
  /** Subscribe to ChatAPI backfill completion ('phantomchat_backfill_complete'). */
  onBackfillComplete?: (fn: () => void) => void;
  /** Subscribe to pool cold-drain progress ('phantomchat_backfill_progress'). */
  onBackfillProgress?: (fn: () => void) => void;
  /** Injectable timer (defaults to setTimeout) so tests don't wait real time. */
  schedule?: (fn: () => void, ms: number) => void;
  delaysMs?: number[];
}): void {
  const schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  let inFlight = false;
  let requested = false;
  const runOnce = () => {
    if(inFlight) {
      requested = true;
      return;
    }
    inFlight = true;
    Promise.resolve()
    .then(opts.run)
    .catch((err) => console.debug(LOG_PREFIX, 'preview re-run failed', (err as Error)?.message))
    .finally(() => {
      inFlight = false;
      if(requested) {
        requested = false;
        runOnce();
      }
    });
  };

  opts.onBackfillComplete?.(runOnce);
  opts.onBackfillProgress?.(runOnce);
  for(const ms of (opts.delaysMs ?? PREVIEW_RERUN_DELAYS_MS)) {
    schedule(runOnce, ms);
  }
}

export interface DialogRef {
  peerId: number;
}

export interface RefreshPreviewDeps {
  /** Cached dialogs of the main (All chats) folder, in list order. */
  getDialogs(): Promise<DialogRef[]>;
  reloadConversation(peerId: number): Promise<unknown>;
}

/**
 * Reload every cached dialog once. Returns how many were requested. All calls
 * are issued together so the worker batches them into one getPeerDialogs.
 */
export async function refreshDialogPreviews(deps: RefreshPreviewDeps): Promise<number> {
  let dialogs: DialogRef[];
  try {
    dialogs = await deps.getDialogs();
  } catch(err) {
    console.debug(LOG_PREFIX, 'preview refresh: dialog read failed', (err as Error)?.message);
    return 0;
  }

  const peerIds = [...new Set((dialogs || []).map((d) => d?.peerId).filter((p): p is number => typeof p === 'number' && p !== 0))];
  if(!peerIds.length) return 0;

  await Promise.all(peerIds.map((peerId) =>
    Promise.resolve()
    .then(() => deps.reloadConversation(peerId))
    .catch((err) => console.debug(LOG_PREFIX, 'preview refresh failed for', peerId, (err as Error)?.message))
  ));
  console.debug(LOG_PREFIX, 'preview refresh requested for', peerIds.length, 'dialog(s)');
  return peerIds.length;
}

export interface ReconcileDeps {
  /** Cached dialogs (Chats + Groups + Sessions), as the list shows them. */
  getDialogs(): Promise<DialogRef[]>;
  /**
   * Every chat the local message store holds, read through the virtual
   * server's messages.getDialogs (deleted contacts already excluded there).
   * null when the read failed: then nothing is added or removed.
   */
  listStoredPeerIds(): Promise<number[] | null>;
  reloadConversation(peerId: number): Promise<unknown>;
  /** True when this 1:1 peer is a contact the principal deleted. */
  isDeletedPeer(peerId: number): Promise<boolean>;
  /** Remove the row from memory, folders AND the persisted dialogs store. */
  dropDialog(peerId: number): Promise<unknown>;
}

export interface ReconcileResult {
  added: number[];
  removed: number[];
}

/**
 * Chat-list reconcile (chats-vanish fix). Once tweb latches the list as fully
 * loaded it boots from its persisted copy and never asks for the whole list
 * again, and the preview refresh above only reloads peers ALREADY in that
 * copy. So a chat that drops out of the copy stayed hidden until a new message
 * arrived, and a deleted chat that lingered in it came back on every boot.
 *
 * The list still paints instantly from the cache; this runs afterwards in the
 * background and makes the cache match the store: chats the store has but the
 * list lacks are loaded back in (same getPeerDialogs path as the preview
 * refresh), and 1:1 chats with a deleted contact are dropped. Removal is
 * decided ONLY by the durable delete row, never by absence from the store
 * read, so a partial or failed read can never hide a chat.
 */
export async function reconcileDialogList(deps: ReconcileDeps): Promise<ReconcileResult> {
  const result: ReconcileResult = {added: [], removed: []};
  let cached: DialogRef[];
  let stored: number[] | null;
  try {
    [cached, stored] = await Promise.all([deps.getDialogs(), deps.listStoredPeerIds()]);
  } catch(err) {
    console.debug(LOG_PREFIX, 'reconcile: read failed', (err as Error)?.message);
    return result;
  }

  const cachedIds = new Set((cached || []).map((d) => Number(d?.peerId)).filter((p) => Number.isFinite(p) && p !== 0));

  for(const peerId of cachedIds) {
    if(peerId <= 0) continue; // groups/sessions have their own teardown path
    let deleted = false;
    try {
      deleted = await deps.isDeletedPeer(peerId);
    } catch(err) {
      console.debug(LOG_PREFIX, 'reconcile: delete check failed for', peerId, (err as Error)?.message);
    }
    if(!deleted) continue;
    try {
      await deps.dropDialog(peerId);
      result.removed.push(peerId);
    } catch(err) {
      console.debug(LOG_PREFIX, 'reconcile: drop failed for', peerId, (err as Error)?.message);
    }
  }

  if(stored) {
    const removed = new Set(result.removed);
    const missing = [...new Set(stored.map(Number))].filter((p) => Number.isFinite(p) && p !== 0 && !cachedIds.has(p) && !removed.has(p));
    await Promise.all(missing.map((peerId) =>
      Promise.resolve()
      .then(() => deps.reloadConversation(peerId))
      .then(() => { result.added.push(peerId); })
      .catch((err) => console.debug(LOG_PREFIX, 'reconcile: reload failed for', peerId, (err as Error)?.message))
    ));
  }

  if(result.added.length || result.removed.length) {
    // Breadcrumb on purpose (not debug): every hit here means the cached list
    // had drifted from the store, which is the bug we still need a trigger for.
    console.warn(LOG_PREFIX, 'chat list drifted from the store: restored', result.added.length, 'removed', result.removed.length, {added: result.added, removed: result.removed});
  }
  return result;
}

export interface OpenTopChatDeps {
  getDialogs(): Promise<DialogRef[]>;
  isMobile(): boolean;
  /** Peer of the chat currently open, if any. */
  currentPeerId(): number | undefined;
  /** True when the app was launched with a link that opens a specific chat. */
  launchedWithDeepLink: boolean;
  openPeer(peerId: number): void;
  sleep?(ms: number): Promise<void>;
  attempts?: number;
  intervalMs?: number;
}

/**
 * Open the top dialog on desktop. Waits briefly for a first-ever dialog list to
 * arrive. Returns the opened peerId, or null when it (correctly) did nothing.
 */
export async function openTopChatOnDesktop(deps: OpenTopChatDeps): Promise<number | null> {
  if(deps.launchedWithDeepLink) return null;

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = deps.attempts ?? TOP_CHAT_WAIT_ATTEMPTS;
  const intervalMs = deps.intervalMs ?? TOP_CHAT_WAIT_INTERVAL_MS;

  for(let i = 0; i < attempts; i++) {
    // Re-checked every round: the user may resize to mobile or pick a chat
    // while we wait, and their choice always wins.
    if(deps.isMobile() || deps.currentPeerId()) return null;

    let dialogs: DialogRef[] = [];
    try {
      dialogs = await deps.getDialogs();
    } catch(err) {
      console.debug(LOG_PREFIX, 'top chat: dialog read failed', (err as Error)?.message);
    }
    const top = (dialogs || []).find((d) => typeof d?.peerId === 'number' && d.peerId !== 0);

    if(top) {
      if(deps.isMobile() || deps.currentPeerId()) return null;
      deps.openPeer(top.peerId);
      return top.peerId;
    }

    if(i < attempts - 1) await sleep(intervalMs);
  }
  return null;
}

export interface ChatOpenCatchUpDeps {
  resolvePubkey(peerId: number): Promise<string | null>;
  catchUp(pubkey: string): Promise<ChatCatchUpOutcome>;
}

/**
 * Handle one `peer_changed` payload. Groups and unknown peers are ignored.
 * Resolves to the catch-up outcome, or null when nothing was attempted.
 */
export async function onChatOpenedCatchUp(payload: unknown, deps: ChatOpenCatchUpDeps): Promise<ChatCatchUpOutcome | null> {
  const raw = typeof payload === 'number' ? payload : (payload as any)?.peerId;
  const peerId = Number(raw);
  // Group peers are negative; their wraps aren't addressed per chat either, and
  // the launch/reconnect backfill covers them.
  if(!Number.isFinite(peerId) || peerId <= 0) return null;

  try {
    const pubkey = await deps.resolvePubkey(peerId);
    if(!pubkey) return null;
    return await deps.catchUp(pubkey);
  } catch(err) {
    console.debug(LOG_PREFIX, 'chat-open catch-up failed', (err as Error)?.message);
    return null;
  }
}

/** True when the launch URL carries a non-trivial hash — a chat deep link
 *  (#@user, #<peerId>, tgaddr) but also any other routed view (#/settings,
 *  #/addstickers/…). Consumers only use it to mean "a deep link decides the
 *  initial view", so every hash launch counts. */
export function isChatDeepLink(hash: string | undefined | null): boolean {
  if(!hash) return false;
  const h = hash.trim();
  if(h === '' || h === '#' || h === '#/im' || h === '#/') return false;
  return true;
}

/**
 * Peer ids of every durably deleted contact. Built from the delete log, not
 * the live mapping: a normal delete (and contacts-sync) removes the mapping,
 * so getPubkey(peerId) is null afterwards and a mapping lookup could never
 * recognise a stale row left by an earlier delete. The pubkey -> peerId hash
 * is deterministic, so the log alone is enough. A deliberate re-add clears the
 * log row, so a re-added contact is never in this set.
 */
export async function loadDeletedPeerIds(deps: {
  listDeletedPubkeys(): Promise<string[]>;
  mapPubkey(pubkey: string): Promise<number>;
}): Promise<Set<number>> {
  const ids = new Set<number>();
  for(const pubkey of await deps.listDeletedPubkeys()) {
    if(typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) continue;
    try {
      ids.add(Number(await deps.mapPubkey(pubkey)));
    } catch(err) {
      console.debug(LOG_PREFIX, 'reconcile: map deleted pubkey failed', (err as Error)?.message);
    }
  }
  return ids;
}

/**
 * Production wiring. Called once from the onboarding integration after the chat
 * page is mounted and ChatAPI exists.
 */
export function installLaunchDialogs(opts: {
  rootScope: any;
  appImManager: any;
  chatAPI: {catchUpConversation(pubkey: string, force?: boolean): Promise<ChatCatchUpOutcome>};
  launchedWithDeepLink: boolean;
  isMobile(): boolean;
}): {previewsReady: Promise<number>} {
  const {rootScope, appImManager, chatAPI} = opts;
  const getDialogs = async(): Promise<DialogRef[]> => {
    // Groups (3) as well: Chats (0) excludes group chats by presentation rule,
    // so reading folder 0 alone would skip every group conversation's previews.
    const [chats, groups, sessions] = await Promise.all([
      rootScope.managers.dialogsStorage.getFolderDialogs(0),
      rootScope.managers.dialogsStorage.getFolderDialogs(FOLDER_ID_GROUPS),
      rootScope.managers.dialogsStorage.getFolderDialogs(FOLDER_ID_SESSION)
    ]);
    return ((chats || []) as DialogRef[]).concat((groups || []) as DialogRef[], (sessions || []) as DialogRef[]);
  };

  const epoch = sessionSyncGeneration();
  const recoveries = new Map<number, (force?: boolean) => Promise<boolean>>();
  const syncSelected = (peerId: number, force = false): Promise<void> => {
    if(epoch !== sessionSyncGeneration()) return Promise.resolve();
    if(!peerId) return Promise.resolve();
    let recover = recoveries.get(peerId);
    if(!recover) {
      recover = createSyncRecovery({
        current: () => epoch === sessionSyncGeneration(),
        cleanup: onSessionSyncCleanup,
        status: (status) => setChatSyncStatus(peerId, status),
        run: async(signal, forced) => {
          const step = <T>(work: Promise<T>) => syncStep(work, signal);
          let key: string;
          if(isGroupPeer(peerId)) {
            void reconcileSessionGroups();
            const {getGroupStore} = await step(import('./group-store'));
            const group = await step(getGroupStore().getByPeerId(peerId));
            if(!group) { markChatSyncStale(peerId); return false; }
            key = `group:${group.groupId}`;
          } else {
            const {getPubkey} = await step(import('./virtual-peers-db'));
            key = await step(getPubkey(peerId));
          }
          if(!key) return true;
          const outcome = await step(chatAPI.catchUpConversation(key, forced));
          if(epoch !== sessionSyncGeneration()) return false;
          if(outcome !== 'ran' && outcome !== 'skipped') return false;
          await step(Promise.resolve(rootScope.managers.appMessagesManager.invalidateHistoryCache?.(peerId)));
          if(epoch !== sessionSyncGeneration()) return false;
          await step(rootScope.managers.appMessagesManager.reloadConversation(peerId));
          if(epoch !== sessionSyncGeneration()) return false;
          rootScope.dispatchEvent?.('history_reload', peerId);
          return true;
        }
      });
      recoveries.set(peerId, recover);
    }
    return recover(force).then(() => {});
  };

  registerChatSyncRetry((peerId) => syncSelected(peerId, true));
  if(appImManager?.addEventListener) {
    const peerChanged = (payload: unknown) => {
      const peerId = Number(typeof payload === 'number' ? payload : (payload as any)?.peerId);
      if(Number.isFinite(peerId)) void syncSelected(peerId);
    };
    appImManager.addEventListener('peer_changed', peerChanged);
    onSessionSyncCleanup(() => appImManager.removeEventListener?.('peer_changed', peerChanged));
  }
  const resumeSelected = () => {
    if(document.visibilityState !== 'hidden' && appImManager?.chat?.peerId) {
      void syncSelected(Number(appImManager.chat.peerId), true);
    }
  };
  if(typeof document !== 'undefined') document.addEventListener('visibilitychange', resumeSelected);
  if(typeof window !== 'undefined') window.addEventListener('online', resumeSelected);
  const offlineSelected = () => {
    if(appImManager?.chat?.peerId) setChatSyncStatus(Number(appImManager.chat.peerId), 'offline');
  };
  if(typeof window !== 'undefined') window.addEventListener('offline', offlineSelected);
  onSessionSyncCleanup(() => {
    document.removeEventListener('visibilitychange', resumeSelected);
    window.removeEventListener('online', resumeSelected);
    window.removeEventListener('offline', offlineSelected);
  });
  if(appImManager?.chat?.peerId) void syncSelected(Number(appImManager.chat.peerId));

  const refreshOnce = () => refreshDialogPreviews({
    getDialogs,
    reloadConversation: (peerId) => rootScope.managers.appMessagesManager.reloadConversation(peerId)
  });
  const previewsReady = refreshOnce();

  // Chats-vanish fix: after the cached list has painted, make it match the
  // store (restore dropped chats, drop deleted contacts). Never on the ready
  // gate: the list must stay instant. Re-run when a backfill pass completes,
  // since a cold profile's store is still filling at launch.
  // Membership snapshot = every folder a DM can live in. Archive (1) is in it:
  // messages.getDialogs lists stored DMs whatever their folder, so leaving it
  // out made every archived DM look "missing" and the reload moved it back
  // into Chats (the reloaded dialog carries folder_id 0).
  const getMembershipDialogs = async(): Promise<DialogRef[]> => {
    const [live, archived] = await Promise.all([
      getDialogs(),
      rootScope.managers.dialogsStorage.getFolderDialogs(FOLDER_ID_ARCHIVE)
    ]);
    return live.concat((archived || []) as DialogRef[]);
  };
  const reconcileOnce = () => {
    let deletedIds: Promise<Set<number>> | undefined;
    // One delete-log read per pass. The bridge (the pubkey -> peerId hash) is
    // only loaded when the log has rows, so a profile with no deletions pays
    // nothing extra.
    const getDeletedIds = () => deletedIds ??= (async() => {
      const {listDeletedPeers} = await import('./virtual-peers-db');
      const pubkeys = (await listDeletedPeers()).map((r) => r.pubkey);
      if(!pubkeys.length) return new Set<number>();
      const {PhantomChatBridge} = await import('./phantomchat-bridge');
      const bridge = PhantomChatBridge.getInstance();
      return loadDeletedPeerIds({
        listDeletedPubkeys: async() => pubkeys,
        mapPubkey: (pubkey) => bridge.mapPubkeyToPeerId(pubkey)
      });
    })();
    return reconcileDialogList({
      getDialogs: getMembershipDialogs,
      listStoredPeerIds: async() => {
        try {
          const res = await rootScope.managers.apiManager.invokeApi('messages.getDialogs', {
            folder_id: 0,
            offset_date: 0,
            offset_id: 0,
            offset_peer: {_: 'inputPeerEmpty'},
            limit: 0,
            hash: '0'
          });
          return ((res?.dialogs || []) as any[]).map((d) => Number(d?.peerId)).filter((p) => Number.isFinite(p) && p !== 0);
        } catch(err) {
          console.debug(LOG_PREFIX, 'reconcile: store read failed', (err as Error)?.message);
          return null;
        }
      },
      reloadConversation: (peerId) => rootScope.managers.appMessagesManager.reloadConversation(peerId),
      isDeletedPeer: async(peerId) => (await getDeletedIds()).has(peerId),
      dropDialog: (peerId) => rootScope.managers.dialogsStorage.dropDialogOnDeletion(peerId.toPeerId(false))
    });
  };
  const reconcileAfterPaint = previewsReady.then(() => reconcileOnce(), () => reconcileOnce());
  void reconcileAfterPaint.catch(() => {});

  // Cold-profile convergence: the boot refresh above ran against a store the
  // background backfill hadn't filled yet. Re-run when a backfill pass
  // completes and on the bounded post-install schedule (see the header note).
  wirePreviewRefreshReruns({
    // Each re-run refreshes previews, then reconciles membership: a backfill
    // pass can add whole conversations the cached list never had.
    run: () => reconcileAfterPaint.then(refreshOnce).then(async(n) => {
      await reconcileOnce();
      return n;
    }),
    onBackfillComplete: typeof rootScope.addEventListener === 'function' ?
      (fn) => { rootScope.addEventListener('phantomchat_backfill_complete', fn); } :
      undefined,
    onBackfillProgress: typeof rootScope.addEventListener === 'function' ?
      (fn) => { rootScope.addEventListener('phantomchat_backfill_progress', fn); } :
      undefined
  });

  void openTopChatOnDesktop({
    getDialogs,
    isMobile: opts.isMobile,
    currentPeerId: () => appImManager?.chat?.peerId || undefined,
    launchedWithDeepLink: opts.launchedWithDeepLink,
    openPeer: (peerId) => appImManager.setInnerPeer({peerId})
  }).catch((err) => console.debug(LOG_PREFIX, 'top chat open failed', (err as Error)?.message));

  return {previewsReady};
}

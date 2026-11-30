/**
 * MessageStore - IndexedDB message cache per conversation
 *
 * Provides persistent storage for decrypted messages, enabling instant
 * chat load without relay queries. Messages are stored per conversation
 * with indexes for efficient retrieval and pagination.
 *
 * DB: phantomchat-messages, version 5
 * Store: messages (auto-increment key, indexes: conversationId, timestamp, eventId,
 *        conversationTimestamp [v4, composite — drives retention pruning],
 *        conversationMid [v5, composite — drives anchor paging])
 *
 * Retention: UNCAPPED by default — the device keeps every message it has ever
 * stored, so local history never depends on what the relays still hold. Every
 * hot read is index-bounded (paging, unread count, digest), so a large chat
 * does not slow chat open. An optional per-store `messageCap` still prunes the
 * oldest rows by timestamp on INSERT (not upsert-update); insert + count +
 * prune then run in ONE readwrite transaction, so retention is failure-atomic.
 */

// Read-state sync trigger (#217) — tiny no-import module, safe in every
// context this store runs in (main thread, worker, tests).
import {schedulePublish} from './phantomchat-sync-triggers';

/**
 * Stored message interface for IndexedDB.
 *
 * IDENTITY-TRIPLE CONTRACT (Phase 2b.1 — see docs/fuzz-reports/FIND-e49755c1/):
 *   - `eventId`, `mid`, `twebPeerId`, `timestamp` are the authoritative identity
 *     of a message row. They MUST be computed ONCE at message creation and are
 *     IMMUTABLE afterwards.
 *   - All write paths supply the full triple. The store never fills identity
 *     fields from fallbacks.
 *   - Read paths consume `row.mid` / `row.timestamp` directly and NEVER recompute
 *     identity from `(eventId, timestamp)`. Legacy rows without a mid are skipped
 *     by indexed history reads and reported loudly instead of taking down the
 *     whole conversation.
 *
 * `PartialStoredMessage` exists ONLY as a narrow escape hatch for the rare
 * in-place update case where a caller spreads an existing row through
 * `saveMessage`. The message-store merges missing fields from the prior row on
 * upsert (see `saveMessage` body). No new write path may introduce rows without
 * `mid` / `twebPeerId`.
 */
export interface StoredMessage {
  /** Nostr event ID (unique) */
  eventId: string;
  /** Deterministic conversation ID (sorted pubkeys joined with ':') */
  conversationId: string;
  /** Sender's hex public key */
  senderPubkey: string;
  /** Message content (plaintext) */
  content: string;
  /** Message type */
  type: 'text' | 'file';
  /** Unix timestamp in seconds — authoritative creation time (immutable) */
  timestamp: number;
  /**
   * Millisecond-of-second (0-999) of creation, from the rumor's `ms` tag.
   * Feeds the sub-second half of `mid` so same-second messages sort
   * chronologically instead of by hash. Absent on legacy rows written before
   * the ms tag existed — those keep the legacy hash tiebreak, so any code that
   * RE-derives a mid from this row must pass this field through verbatim
   * (undefined included) or it will compute a different mid and fork the row.
   */
  msSlot?: number;
  /** Delivery state */
  deliveryState: 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
  /** File metadata (for type='file', used by Plan 02) */
  fileMetadata?: {
    url: string;
    sha256: string;
    mimeType: string;
    size: number;
    width?: number;
    height?: number;
    keyHex: string;
    ivHex: string;
    duration?: number;
    waveform?: string;
    /** Authoritative sender-tagged media class (image/video/voice/file). */
    mediaType?: 'image' | 'video' | 'voice' | 'file';
    /** Multi-mirror Blossom URLs (primary first). */
    servers?: string[];
  };
  /** tweb message ID (mid) — computed ONCE at creation via mapEventId(eventId, timestamp) */
  mid: number;
  /** tweb numeric peerId used in storageKey (e.g. the sender peerId) */
  twebPeerId: number;
  /** Whether this message was outgoing */
  isOutgoing?: boolean;
  /** Parsed application message ID (chat-XXX-N) — used so read receipts can key off the same ID that delivery receipts use */
  appMessageId?: string;
  /** Unix timestamp (seconds) of the most recent edit. Absent on never-edited messages. */
  editedAt?: number;
  /**
   * tweb mid of the message this row is a reply to, when the rumor carried a
   * NIP-10 `['e', <id>, '', 'reply']` tag. Sender stamps locally before save;
   * receiver resolves the original rumor's stored row to its mid on incoming.
   * Absent on non-reply messages. Surfaces as `messageReplyHeader.reply_to_msg_id`
   * when the row is converted to a tweb Message via phantomchat-peer-mapper.
   */
  replyToMid?: number;
  /**
   * Service message type (e.g. group creation). When set, VMT renders this row
   * as a tweb `messageService` with the corresponding action instead of a
   * regular text bubble. Synthesized locally — never transmitted over the wire.
   */
  serviceType?: 'chatCreate';
  /** Opaque payload for service messages (e.g. title/memberPeerIds for chatCreate). */
  servicePayload?: {
    title?: string;
    memberPeerIds?: number[];
  };
}

/**
 * Narrow escape hatch for writes that update an existing row without
 * supplying the full identity triple. `saveMessage` merges missing
 * `mid` / `twebPeerId` from the prior row. Callers using this type
 * MUST guarantee an existing row is present (i.e. they are patching
 * a row they previously wrote with the full triple).
 */
export type PartialStoredMessage = Omit<StoredMessage, 'mid' | 'twebPeerId'> & {
  mid?: number;
  twebPeerId?: number;
};

// ─── Constants ─────────────────────────────────────────────────────

const DB_NAME = 'phantomchat-messages';
const DB_VERSION = 6;
const STORE_NAME = 'messages';

/**
 * Default per-conversation retention cap: none. Local history is kept in full
 * on both Desktop and the PWA (was 500 until local-first history). Storage
 * management (quotas, user-chosen limits) is a separate, later change; until
 * then a store only prunes when constructed with an explicit `messageCap`.
 */
export const MESSAGE_CAP_PER_CHAT = Infinity;
const CURSOR_STORE = 'read-cursors';
const TOMBSTONE_STORE = 'conversation-tombstones';
/**
 * Max event ids remembered per deleted conversation. A replay of one of these
 * ids is dropped whatever `created_at` it carries, so a sender whose clock ran
 * ahead cannot push deleted history back past the watermark.
 */
export const TOMBSTONE_EVENT_CAP = 5000;
/** One-shot data migrations, keyed by name. See `migrateLegacyGroupConversationKeys`. */
export const MIGRATION_STORE = 'migrations';
const DEFAULT_LIMIT = 50;

/**
 * Marker name for the #207 group conversation-key migration. Persisted once the
 * bare→canonical group-key sweep has completed, so the seed-it-to-top-mid step
 * runs exactly once per install and a group created AFTER the fix is never
 * force-read on a later boot.
 */
export const GROUP_KEY_MIGRATION = 'group-207-canonical-key-v1';

/**
 * Companion records for GROUP_KEY_MIGRATION, so a partially-failed sweep can
 * resume without re-sweeping groups it already finished (#209).
 *
 * - COHORT: the group-id set captured on the FIRST attempt. Ids that only show
 *   up on a later boot (a group created after the fix) are never swept, so a
 *   retry cannot force-read them.
 * - DONE: group ids already migrated (rekeyed + cursor-seeded). A group is
 *   never swept twice, so messages that arrive during a retry window are not
 *   force-read by a second unconditional seed.
 * - CEILING: immutable per-group seed ceiling (`{groupId: topMid}`, captured
 *   before the group is touched). Persisted BEFORE the rekey/seed so a crash or
 *   a failed DONE write between the two cannot make a retry recompute a higher
 *   top and advance the cursor past messages that arrived in the window
 *   (review #211).
 */
export const GROUP_KEY_MIGRATION_COHORT = `${GROUP_KEY_MIGRATION}:cohort`;
export const GROUP_KEY_MIGRATION_DONE = `${GROUP_KEY_MIGRATION}:done`;
export const GROUP_KEY_MIGRATION_CEILING = `${GROUP_KEY_MIGRATION}:ceiling`;

/** A conversation-tombstones row. `eventIds` (optional, capped) arrived with
 * the brutal-delete fix; older rows only carry the watermark. */
interface TombstoneRecord {
  conversationId: string;
  deletedAt: number;
  eventIds?: string[];
}

/** Union of remembered deleted event ids, newest last, capped. */
function mergeTombstoneEventIds(existing: string[] | undefined, added: string[] | undefined): string[] {
  const merged = new Set<string>(existing ?? []);
  for(const id of added ?? []) if(id) merged.add(id);
  const all = [...merged];
  return all.length > TOMBSTONE_EVENT_CAP ? all.slice(all.length - TOMBSTONE_EVENT_CAP) : all;
}

// ─── Singleton ─────────────────────────────────────────────────────

let _instance: MessageStore | null = null;

/**
 * Get the singleton MessageStore instance.
 * Lazily opens the IndexedDB on first call.
 */
export function getMessageStore(): MessageStore {
  if(!_instance) {
    _instance = new MessageStore();
  }
  return _instance;
}

// ─── MessageStore ──────────────────────────────────────────────────

/**
 * IndexedDB message cache per conversation.
 */
export interface MessageStoreOptions {
  /**
   * Retention cap per conversation (default MESSAGE_CAP_PER_CHAT = Infinity,
   * i.e. no pruning). `Infinity` or <= 0 disables pruning. Exposed for tests
   * and the later storage-management settings.
   */
  messageCap?: number;
}

export class MessageStore {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly messageCap: number;

  constructor(options: MessageStoreOptions = {}) {
    this.messageCap = options.messageCap ?? MESSAGE_CAP_PER_CHAT;
  }

  // ─── Per-message read caches (perf, Phase 2) ────────────────────────
  // getTombstone + the getByEventId dedup run on EVERY incoming message. Both
  // are served from memory so a reply burst from one peer doesn't re-hit IDB
  // per message (the main-thread backlog the user's own send queues behind).

  // conversationId → deletion watermark. Written only by set/clearTombstone, so
  // it is owner-contained; a BroadcastChannel propagates deletes across tabs so
  // the "delete boomerang" suppression never goes stale (mirrors the
  // message-requests block cache; listener activated on the READ path).
  private tombstoneCache = new Map<string, number>();
  /** conversationId → event ids that were in it when it was deleted. */
  private tombstoneEventCache = new Map<string, Set<string>>();
  /**
   * Deleted conversations whose pre-watermark rows were already purged. A
   * read of a tombstoned conversation purges first (purgeTombstoned), so a row
   * that slipped in around a delete can never surface; this set keeps that
   * to one IndexedDB pass per conversation until something could have written
   * an old row again.
   */
  private tombstonePurged = new Set<string>();
  /**
   * In-memory mirror of the read-cursors store (#218). The incoming-message
   * hot path must ask "was this mid already read on another device?" WITHOUT
   * an IndexedDB round-trip per message, so it reads this view synchronously
   * (`peekReadCursor`). Hydrated at boot via `warmReadCursorCache` and
   * advanced on every cursor write — it never lags the store.
   */
  private readCursorCache = new Map<string, number>();
  private tsChannel: BroadcastChannel | null = null;
  private tsChannelInit = false;

  private getTsChannel(): BroadcastChannel | null {
    if(!this.tsChannelInit) {
      this.tsChannelInit = true;
      if(typeof BroadcastChannel !== 'undefined') {
        try {
          // Lives for the page lifetime; closed in destroy() (logout/cleanup).
          this.tsChannel = new BroadcastChannel('phantomchat-tombstones');
          this.tsChannel.onmessage = (e) => {
            const d = e.data as {conversationId?: string; deletedAt?: number; eventIds?: string[]};
            if(typeof d?.conversationId !== 'string' || typeof d.deletedAt !== 'number') return;
            this.tombstonePurged.delete(d.conversationId);
            if(d.deletedAt === 0) { // cross-tab clear
              this.tombstoneCache.delete(d.conversationId);
              this.tombstoneEventCache.delete(d.conversationId);
              return;
            }
            this.tombstoneCache.set(d.conversationId, Math.max(this.tombstoneCache.get(d.conversationId) ?? 0, d.deletedAt));
            if(Array.isArray(d.eventIds)) this.tombstoneEventCache.set(d.conversationId, new Set(d.eventIds));
          };
        } catch{
          this.tsChannel = null;
        }
      }
    }
    return this.tsChannel;
  }

  // Bounded set of eventIds known to be in IDB — a fast path for the receive
  // dedup so same-session relay replays skip the IDB read. Populated ONLY after
  // a confirmed write / read hit (never speculatively), so a hit always means
  // "definitely persisted" — no false-positive that could drop a real message.
  // Eviction is safe: an evicted id just falls back to the IDB dedup on replay.
  private static readonly SEEN_CAP = 10000;
  private seenEventIds = new Set<string>();

  private markSeen(eventId: string): void {
    if(!eventId || this.seenEventIds.has(eventId)) return;
    this.seenEventIds.add(eventId);
    if(this.seenEventIds.size > MessageStore.SEEN_CAP) {
      // Drop the oldest ~10% (Set preserves insertion order). Deleting during
      // for…of is safe — Set iterators skip entries removed after they're
      // visited (ECMAScript Set iteration spec).
      const drop = Math.floor(MessageStore.SEEN_CAP * 0.1);
      let i = 0;
      for(const k of this.seenEventIds) { this.seenEventIds.delete(k); if(++i >= drop) break; }
    }
  }

  /** Sync dedup fast path: true ⇒ this eventId is definitely already persisted. */
  hasSeenEventId(eventId: string): boolean {
    return this.seenEventIds.has(eventId);
  }

  /** Update the tombstone cache after a local write and tell other tabs.
   *  Monotonic: the watermark only ever moves forward. */
  private setTombstoneCache(conversationId: string, deletedAt: number, eventIds?: string[]): void {
    const next = Math.max(this.tombstoneCache.get(conversationId) ?? 0, deletedAt);
    this.tombstoneCache.set(conversationId, next);
    if(eventIds) this.tombstoneEventCache.set(conversationId, new Set(eventIds));
    this.tombstonePurged.delete(conversationId);
    this.getTsChannel()?.postMessage({conversationId, deletedAt: next, ...(eventIds ? {eventIds} : {})});
  }

  /**
   * Get or open the IndexedDB database.
   */
  private getDB(): Promise<IDBDatabase> {
    if(!this.dbPromise) {
      this.dbPromise = this.openDB();
    }
    return this.dbPromise;
  }

  /**
   * Open the IndexedDB database.
   */
  private openDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      // Guards against double-settling when `onblocked` fires and the request
      // later resolves anyway (the blocker eventually closes).
      let settled = false;

      request.onerror = () => {
        if(settled) return;
        settled = true;
        reject(request.error);
      };

      request.onsuccess = () => {
        const db = request.result;
        if(settled) { db.close(); return; } // blocked-then-resolved: discard the stale handle
        settled = true;
        // When another tab/context opens a HIGHER version (v5→v6 and future
        // bumps), close this connection so it does not block that upgrade —
        // otherwise the other context's getDB() waits on `onblocked` forever.
        db.onversionchange = () => {
          db.close();
          if(this.dbPromise) this.dbPromise = null; // reopen lazily at the new version
        };
        resolve(db);
      };

      // OUR upgrade is blocked by another open connection that has not closed
      // (typically a second tab running an older build with no
      // `onversionchange` handler). Surface it and reject rather than leave
      // getDB() pending forever; clearing the cached promise lets a later call
      // retry once the blocker releases (#209).
      request.onblocked = () => {
        if(settled) return;
        settled = true;
        console.warn('[message-store] IndexedDB upgrade blocked by another open connection; getDB() rejected, a later call retries once the blocker releases');
        if(this.dbPromise) this.dbPromise = null;
        reject(new Error('IndexedDB upgrade blocked by another open connection'));
      };

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if(!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, {autoIncrement: true});
          store.createIndex('conversationId', 'conversationId', {unique: false});
          store.createIndex('timestamp', 'timestamp', {unique: false});
          store.createIndex('eventId', 'eventId', {unique: true});
          store.createIndex('conversationTimestamp', ['conversationId', 'timestamp'], {unique: false});
          store.createIndex('conversationMid', ['conversationId', 'mid'], {unique: false});
        } else {
          // v4 upgrade path: add the composite index to existing databases.
          // Composite key sorts rows oldest-first per conversation, so the
          // retention prune can delete exactly the excess via one cursor walk.
          const store = (event.target as IDBOpenDBRequest).transaction!.objectStore(STORE_NAME);
          if(!store.indexNames.contains('conversationTimestamp')) {
            store.createIndex('conversationTimestamp', ['conversationId', 'timestamp'], {unique: false});
          }
          // v5: direct chronological paging. `mid` is immutable and encodes
          // timestamp + sub-second order, so this index can seek to an anchor
          // and stop at the requested limit instead of decoding + sorting up
          // to 500 rows on every chat open and scroll event.
          if(!store.indexNames.contains('conversationMid')) {
            store.createIndex('conversationMid', ['conversationId', 'mid'], {unique: false});
          }
        }
        if(!db.objectStoreNames.contains(CURSOR_STORE)) {
          db.createObjectStore(CURSOR_STORE, {keyPath: 'conversationId'});
        }
        // v3: per-conversation deletion watermark ("tombstone"). Keyed by
        // conversationId; value carries `deletedAt` (unix seconds). Used to
        // suppress relay-replayed messages at-or-before the deletion so a
        // deleted chat/contact does not boomerang back on reconnect.
        if(!db.objectStoreNames.contains(TOMBSTONE_STORE)) {
          db.createObjectStore(TOMBSTONE_STORE, {keyPath: 'conversationId'});
        }
        // v6: persisted one-shot migration markers (see GROUP_KEY_MIGRATION).
        if(!db.objectStoreNames.contains(MIGRATION_STORE)) {
          db.createObjectStore(MIGRATION_STORE, {keyPath: 'name'});
        }
      };
    });
  }

  /**
   * Save a message (upsert by eventId).
   * If a message with the same eventId exists, fields from the new write are
   * merged over the existing row with missing `mid`/`twebPeerId`/`isOutgoing`/
   * `editedAt` preserved from the prior row.
   *
   * Accepts `PartialStoredMessage` (mid/twebPeerId optional) so legitimate
   * in-place updates (edit, delivery-state mutations) can spread an existing
   * row and mutate only the fields they care about. For FIRST-time writes the
   * caller MUST supply the full identity triple (mid + twebPeerId + timestamp);
   * otherwise downstream readers will either observe a partial row or fall
   * through to the throw path in VMT.
   */
  async saveMessage(msg: PartialStoredMessage): Promise<void> {
    // Tombstone gate (defense-in-depth). A conversation the user deleted
    // carries a deletion watermark; any message at-or-before that watermark is
    // a relay replay of already-deleted history and must not be re-persisted.
    // Strictly-newer messages (timestamp > watermark) pass through and revive
    // the conversation — timestamp-gated "delete", Signal-style. The receive
    // path (chat-api-receive) applies the same gate earlier to also suppress
    // the UI dispatch; this store-level gate guarantees no write path (backfill,
    // sync, group) can silently re-hydrate a tombstoned conversation.
    // A replay of an event id that was in the conversation when it was
    // deleted is dropped too, whatever `created_at` it carries (sender clock
    // ahead of ours must not push deleted history back in).
    if(msg.conversationId && await this.isTombstoned(msg.conversationId, msg.eventId, msg.timestamp)) {
      return;
    }

    const db = await this.getDB();
    // Upsert + retention prune run in ONE readwrite transaction (#107, PR #113
    // review): if the prune step fails, the transaction aborts and the insert
    // rolls back with it — the store can never persist a row that breaches the
    // cap invariant, and readers never observe an over-cap conversation.
    let refused = false;
    await new Promise<void>((resolve, reject) => {
      // TOMBSTONE_STORE is in scope so the tombstone is re-read INSIDE the
      // write transaction. IndexedDB serialises overlapping readwrite
      // transactions across every connection (tabs included), so a delete
      // either committed before this check (we refuse) or after this write
      // (its wipe removes the row). The pre-check above is a cache fast path
      // only; this is the gate. Without it, a write that passed the cached
      // check before another tab's delete committed after that tab had
      // already purged, and the deleted row came back (PR #520 review, Kai).
      const tx = db.transaction([STORE_NAME, TOMBSTONE_STORE], 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('eventId');

      // Mark event as seen ONLY on full commit — if the transaction aborts
      // (e.g. pruneConversationInTx fails), the insert rolls back and the
      // event must remain retryable. marking in onsuccess (pre-commit) creates
      // a silent drop on retry — see review #113 by Kai.
      tx.oncomplete = () => {
        if(refused) { resolve(); return; }
        this.markSeen(msg.eventId);
        // A delete that landed while this write was in flight: the row may be
        // pre-watermark history. The next read purges it (purgeTombstoned).
        if(msg.conversationId && (this.tombstoneCache.get(msg.conversationId) ?? 0) > 0) {
          this.tombstonePurged.delete(msg.conversationId);
        }
        resolve();
      };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);

      const write = () => {
      // Check if exists
        const getReq = index.getKey(msg.eventId);
        getReq.onsuccess = () => {
          if(getReq.result !== undefined) {
          // Update existing — MERGE fields to preserve mid/twebPeerId/isOutgoing
          // that may have been set by a parallel save (send bridge vs ChatAPI race)
            const readReq = store.get(getReq.result);
            readReq.onsuccess = () => {
              const existing = readReq.result as StoredMessage | undefined;
              // A spread copies EXPLICITLY-undefined keys over the existing value,
              // so a partial writer that carries `senderPubkey: undefined` (e.g. a
              // device-sync row pulled from another device, where the field is
              // typed required but is wire data and absent on legacy rows) blanks
              // the sender of a row we already had. That loss is invisible until
              // the next reload: getGroupHistory can then emit no `from_id`, and
              // tweb's saveMessages falls back to `fromId = peerId` — the CHAT —
              // so the bubble renders the group's own title and avatar as the
              // sender. Strip undefined keys so an OMITTED field always falls back
              // to the existing row and can never erase it.
              const incoming = Object.fromEntries(
                Object.entries(msg).filter(([, v]) => v !== undefined)
              ) as PartialStoredMessage;
              const merged = {...(existing || {}), ...incoming};
              // Preserve non-null fields from existing record
              if(existing?.mid && !msg.mid) merged.mid = existing.mid;
              if(existing?.twebPeerId && !msg.twebPeerId) merged.twebPeerId = existing.twebPeerId;
              if(existing?.isOutgoing !== undefined && msg.isOutgoing === undefined) merged.isOutgoing = existing.isOutgoing;
              if(existing?.editedAt && !msg.editedAt) merged.editedAt = existing.editedAt;
              store.put(merged, getReq.result);
            };
          } else {
          // Insert new. Only INSERTs grow the row count — upsert-updates can
          // never push a conversation over the cap, so pruning is scheduled
          // only on this path, keeping zero work on the update path.
            const addReq = store.add(msg);
            addReq.onsuccess = () => {
              if(msg.conversationId) {
                this.pruneConversationInTx(store, msg.conversationId);
              }
            };
          }
        };
      };

      if(!msg.conversationId) { write(); return; }
      const tombReq = tx.objectStore(TOMBSTONE_STORE).get(msg.conversationId);
      tombReq.onsuccess = () => {
        const tomb = tombReq.result as TombstoneRecord | undefined;
        const dead = !!tomb && tomb.deletedAt > 0 && (
          (typeof msg.timestamp === 'number' && msg.timestamp <= tomb.deletedAt) ||
          (!!msg.eventId && !!tomb.eventIds?.includes(msg.eventId))
        );
        if(dead) {
          refused = true;
          // This instance's cache was stale: refresh it from the durable row.
          this.setTombstoneCache(msg.conversationId!, tomb!.deletedAt, tomb!.eventIds);
          return;
        }
        write();
      };
    });
  }

  /**
   * Enforce the per-conversation retention cap by deleting the oldest rows
   * (by authoritative `timestamp`, NOT insertion order — backfill legitimately
   * inserts old messages late, and those must be the first to fall off).
   *
   * Must be called from WITHIN the saveMessage write transaction: the count
   * request queues after the insert, so it sees the new row, and any request
   * failure aborts the whole transaction — insert included — making retention
   * failure-atomic. The composite index cursor walks oldest-first, so cost is
   * O(excess) — at steady state one delete per insert.
   */
  private pruneConversationInTx(store: IDBObjectStore, conversationId: string): void {
    const cap = this.messageCap;
    if(!Number.isFinite(cap) || cap <= 0) return; // pruning disabled

    const index = store.index('conversationTimestamp');
    // Timestamps are unix seconds (>= 0); bound covers the whole conversation.
    const range = IDBKeyRange.bound([conversationId, 0], [conversationId, Number.MAX_SAFE_INTEGER]);

    const countReq = index.count(range);
    countReq.onsuccess = () => {
      let remaining = countReq.result - cap;
      if(remaining <= 0) return; // within cap — nothing to do
      const cursorReq = index.openCursor(range);
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if(!cursor || remaining <= 0) return;
        cursor.delete();
        remaining--;
        cursor.continue();
      };
    };
  }

  /**
   * Get messages for a conversation, sorted by timestamp desc.
   *
   * A page always ends on a whole timestamp bucket, so `limit` is a floor and
   * only the newest `limit` rows are guaranteed: every row that shares the
   * last returned second comes with it. Callers page with a strict `<` cursor
   * (`before = rows[rows.length - 1].timestamp`), and a page that stopped
   * mid-bucket would lose the surplus rows of that second for good (#295).
   *
   * @param conversationId - Deterministic conversation ID
   * @param limit - Messages to return, rounded up to the next whole second (default 50)
   * @param before - Optional timestamp for pagination (return messages strictly before this time)
   */
  async getMessages(conversationId: string, limit: number = DEFAULT_LIMIT, before?: number): Promise<StoredMessage[]> {
    if(limit <= 0) return [];
    await this.purgeTombstoned(conversationId);
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('conversationTimestamp');
      const upper = before === undefined ? Number.MAX_SAFE_INTEGER : before;
      const range = IDBKeyRange.bound(
        [conversationId, 0],
        [conversationId, upper],
        false,
        before !== undefined
      );
      const request = index.openCursor(range, 'prev');
      const candidates: Array<{message: StoredMessage; key: IDBValidKey}> = [];
      let boundaryTimestamp: number | undefined;

      const finish = () => {
        candidates.sort((a, b) => {
          if(a.message.timestamp !== b.message.timestamp) return b.message.timestamp - a.message.timestamp;
          if(a.message.mid !== undefined && b.message.mid !== undefined) return b.message.mid - a.message.mid;
          return Number(b.key) - Number(a.key);
        });
        resolve(candidates.map(({message}) => message));
      };

      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if(!cursor) {
          finish();
          return;
        }
        const message = cursor.value as StoredMessage;
        if(boundaryTimestamp !== undefined && message.timestamp !== boundaryTimestamp) {
          finish();
          return;
        }
        candidates.push({message, key: cursor.primaryKey});
        if(candidates.length >= limit) boundaryTimestamp = message.timestamp;
        cursor.continue();
      };
    });
  }

  /**
   * Get messages for a conversation using offset_id/add_offset pagination.
   * Mirrors Telegram's getHistory semantics: `results` are sorted newest-first,
   * `offsetId` is the anchor message, `addOffset` shifts the window away from
   * that anchor, and `limit` caps the returned slice.
   *
   * @param conversationId - Deterministic conversation ID
   * @param limit - Max messages to return
   * @param offsetId - Anchor message id (0 = start from newest)
   * @param addOffset - Positional shift relative to anchor (negative = newer)
   */
  async getMessagesByOffsetId(
    conversationId: string,
    limit: number = DEFAULT_LIMIT,
    offsetId: number = 0,
    addOffset: number = 0
  ): Promise<StoredMessage[]> {
    const {messages} = await this.getMessagesPage(conversationId, limit, offsetId, addOffset);
    return messages;
  }

  /**
   * Paginated history read that ALSO reports the totals the client needs to
   * decide whether the top/bottom of history has been reached.
   *
   * Returns the same window `getMessagesByOffsetId` would, plus:
   *  - `total`          — total messages stored for the conversation.
   *  - `offsetIdOffset` — absolute position of `messages[0]` within the full
   *                       newest-first list (Telegram's `offset_id_offset`).
   *
   * The Virtual MTProto server maps these onto `messages.messagesSlice` so
   * tweb's `isHistoryResultEnd` knows the true total instead of assuming the
   * page length IS the total. Previously it reported `count = page length`,
   * so every first page looked like the whole history: the scroller marked
   * the top as reached and never paged older messages in — even though they
   * were sitting in IndexedDB. This is the scroll-back-is-dead fix.
   *
   * Ordering is mid-descending for BOTH the initial page and paginated pages,
   * so the two never disagree (mid = timestamp * 1e6 + slot, i.e. mid order is
   * chronological order, which is also the order tweb rebuilds the slice in).
   *
   * @param conversationId - Deterministic conversation ID
   * @param limit - Max messages to return
   * @param offsetId - Anchor message id (0 = start from newest)
   * @param addOffset - Positional shift relative to anchor (negative = newer)
   */
  async getMessagesPage(
    conversationId: string,
    limit: number = DEFAULT_LIMIT,
    offsetId: number = 0,
    addOffset: number = 0
  ): Promise<{messages: StoredMessage[]; total: number; offsetIdOffset: number}> {
    await this.purgeTombstoned(conversationId);
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('conversationMid');
      const conversationRange = IDBKeyRange.bound(
        [conversationId, 0],
        [conversationId, Number.MAX_SAFE_INTEGER]
      );
      const totalReq = index.count(conversationRange);
      const storedTotalReq = store.index('conversationId').count(IDBKeyRange.only(conversationId));
      let indexedTotal: number | undefined;
      let storedTotal: number | undefined;

      const continueWhenCounted = () => {
        if(indexedTotal === undefined || storedTotal === undefined) return;
        if(indexedTotal !== storedTotal) console.warn(
          `[MessageStore] Skipping ${storedTotal - indexedTotal} row(s) without mid in ${conversationId}`
        );
        readPage(indexedTotal);
      };

      totalReq.onerror = () => reject(totalReq.error);
      totalReq.onsuccess = () => {
        indexedTotal = totalReq.result;
        continueWhenCounted();
      };
      storedTotalReq.onerror = () => reject(storedTotalReq.error);
      storedTotalReq.onsuccess = () => {
        storedTotal = storedTotalReq.result;
        continueWhenCounted();
      };

      const readPage = (total: number) => {
        if(total === 0) {
          resolve({messages: [], total: 0, offsetIdOffset: 0});
          return;
        }

        const resolvePage = (anchorPosition: number | null, limitOverride?: number) => {
          // Unknown anchors are resolved by the caller below (see anchorReq
          // handler): an unknown-but-in-range anchor resolves to the rows next
          // to it (addOffset-shifted, like a known anchor), and an out-of-range
          // one falls back to the newest page (tweb stale-mid recovery). Only
          // the initial newest-first fetch (offsetId <= 0) uses anchorPosition
          // 0 directly.
          const start = Math.max(0, (anchorPosition ?? 0) + (anchorPosition === null ? 0 : addOffset));
          const pageLimit = limitOverride ?? limit;
          if(limit <= 0 || pageLimit <= 0 || start >= total) {
            resolve({messages: [], total, offsetIdOffset: start});
            return;
          }

          const messages: StoredMessage[] = [];
          const cursorReq = index.openCursor(conversationRange, 'prev');
          let advanced = start === 0;
          cursorReq.onerror = () => reject(cursorReq.error);
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if(!cursor || messages.length >= pageLimit) {
              resolve({messages, total, offsetIdOffset: start});
              return;
            }
            if(!advanced) {
              advanced = true;
              cursor.advance(start);
              return;
            }
            messages.push(cursor.value as StoredMessage);
            if(messages.length >= pageLimit) resolve({messages, total, offsetIdOffset: start});
            else cursor.continue();
          };
        };

        if(offsetId <= 0) {
          resolvePage(0);
          return;
        }

        const anchorReq = index.getKey([conversationId, offsetId]);
        anchorReq.onerror = () => reject(anchorReq.error);
        anchorReq.onsuccess = () => {
          if(anchorReq.result === undefined) {
            // Fix(#231): the anchor mid has no stored row. Resolve it by its
            // POSITION, not by falling back to the newest page: count the
            // rows at-or-beyond the anchor (mid >= offsetId — they are the
            // newest `atOrBeyond` rows), and return those, capped by the page
            // limit. This keeps tweb's stale-anchor recovery (a stale old mid
            // still yields the newest page) while no longer re-serving rows
            // BELOW the anchor to newer-direction fetchers — that is what
            // fed voice bubbles from ABOVE the clicked one into the
            // auto-advance queue and looped the chat.
            const atOrBeyondReq = index.count(IDBKeyRange.bound(
              [conversationId, offsetId],
              [conversationId, Number.MAX_SAFE_INTEGER]
            ));
            atOrBeyondReq.onerror = () => reject(atOrBeyondReq.error);
            atOrBeyondReq.onsuccess = () => {
              const atOrBeyond = atOrBeyondReq.result;
              if(atOrBeyond === 0 || atOrBeyond >= total) {
                // Anchor is OUT OF RANGE (newer than every stored row, or
                // older than all of them): the tweb stale/truncated-mid
                // recovery contract still applies — fall back to the newest
                // page, exactly as before.
                resolvePage(null);
                return;
              }
              // An unknown-but-in-range anchor has no row of its own, so the
              // count of rows at-or-beyond it (mid >= offsetId — none can sit
              // AT offsetId) IS its position in the newest-first list. Resolve
              // it like a known anchor: addOffset shifts from that position,
              // so `addOffset = -N` returns the N rows just newer than the
              // anchor and `addOffset = 0` the rows just older. Resolving from
              // position 0 instead re-served the newest page — in a long chat
              // that silently skipped every voice between the clicked one and
              // the bottom (the loop became a skip).
              resolvePage(atOrBeyond);
            };
            return;
          }
          // Count rows strictly newer than the anchor. That count is the
          // anchor's absolute position in the newest-first list.
          const newerRange = IDBKeyRange.bound(
            [conversationId, offsetId],
            [conversationId, Number.MAX_SAFE_INTEGER],
            true,
            false
          );
          const newerReq = index.count(newerRange);
          newerReq.onerror = () => reject(newerReq.error);
          newerReq.onsuccess = () => resolvePage(newerReq.result);
        };
      };
    });
  }

  /**
   * Get the latest message timestamp for a conversation.
   * Used as `since` filter for relay backfill.
   *
   * @param conversationId - Deterministic conversation ID
   * @returns Latest timestamp, or 0 if no messages
   */
  async getLatestTimestamp(conversationId: string): Promise<number> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('conversationTimestamp');
      const range = IDBKeyRange.bound(
        [conversationId, 0],
        [conversationId, Number.MAX_SAFE_INTEGER]
      );
      const request = index.openCursor(range, 'prev');

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve((request.result?.value as StoredMessage | undefined)?.timestamp ?? 0);
    });
  }

  /**
   * Delete messages from a conversation.
   *
   * @param conversationId - Conversation to delete from
   * @param eventIds - Optional specific event IDs to delete. If omitted, deletes all.
   */
  async deleteMessages(conversationId: string, eventIds?: string[]): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('conversationId');
      const request = index.openCursor(IDBKeyRange.only(conversationId));

      const eventIdSet = eventIds ? new Set(eventIds) : null;

      request.onerror = () => reject(request.error);
      request.onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue>).result;
        if(cursor) {
          const msg = cursor.value as StoredMessage;
          if(!eventIdSet || eventIdSet.has(msg.eventId)) {
            cursor.delete();
          }
          cursor.continue();
        } else {
          resolve();
        }
      };
    });
  }

  /**
   * Delete a single message by its tweb mid (numeric ID).
   */
  async deleteByMid(mid: number): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.openCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue>).result;
        if(cursor) {
          const msg = cursor.value as StoredMessage;
          if(msg.mid === mid) {
            cursor.delete();
            resolve();
            return;
          }
          cursor.continue();
        } else {
          resolve(); // Not found — OK
        }
      };
    });
  }

  /**
   * Look up a single message by its tweb numeric mid.
   * Returns null if no row carries this mid.
   *
   * Performs a full scan; intended for low-frequency lookups (edit, delete).
   */
  async getByMid(mid: number): Promise<StoredMessage | null> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.openCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue>).result;
        if(cursor) {
          const msg = cursor.value as StoredMessage;
          if(msg.mid === mid) {
            resolve(msg);
            return;
          }
          cursor.continue();
        } else {
          resolve(null);
        }
      };
    });
  }

  /**
   * Look up a single message by its app-level message ID (chat-XXX-N).
   *
   * The app id may live either in the `eventId` column (sender-side rows are
   * keyed by app id) or in the `appMessageId` column (receiver-side rows carry
   * it as a parsed field). This method tries both, eventId first.
   *
   * Used by the edit pipeline so a single lookup works on both sides.
   */
  async getByAppMessageId(appMessageId: string): Promise<StoredMessage | null> {
    const direct = await this.getByEventId(appMessageId);
    if(direct) return direct;

    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.openCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue>).result;
        if(cursor) {
          const msg = cursor.value as StoredMessage;
          if(msg.appMessageId === appMessageId) {
            resolve(msg);
            return;
          }
          cursor.continue();
        } else {
          resolve(null);
        }
      };
    });
  }

  /**
   * Look up a single message by its eventId.
   * Returns the stored message or null if not found.
   */
  async getByEventId(eventId: string): Promise<StoredMessage | null> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('eventId');
      const request = index.get(eventId);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const row = (request.result as StoredMessage | undefined) ?? null;
        if(row) this.markSeen(eventId); // confirmed in IDB → fast-path future dedups
        resolve(row);
      };
    });
  }

  /**
   * Re-key a stored row's `eventId` IN PLACE (same primary key), preserving the
   * identity triple (mid/twebPeerId/timestamp) and all other fields. Used after
   * an OFFLINE text send flushes: the row was written under the app message id
   * (`chat-…`) because no rumor id was known yet; once the queue publishes and
   * learns the canonical 64-hex rumor id, we migrate the key so the receiver's
   * delivery receipt (which references the rumor id) resolves to this row and
   * the self-wrap echo dedups against it. `appMessageId` is set to the OLD key
   * so app-level lookups still work. No-op (returns false) if the old row is
   * gone or the new key already exists.
   */
  async reKeyEventId(oldEventId: string, newEventId: string): Promise<boolean> {
    if(!oldEventId || !newEventId || oldEventId === newEventId) return false;
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('eventId');
      const keyReq = index.getKey(oldEventId);
      keyReq.onerror = () => reject(keyReq.error);
      keyReq.onsuccess = () => {
        const primaryKey = keyReq.result;
        if(primaryKey === undefined) {resolve(false); return;}
        // Bail if a row already exists under the new key (avoid a duplicate).
        const existsReq = index.getKey(newEventId);
        existsReq.onerror = () => reject(existsReq.error);
        existsReq.onsuccess = () => {
          if(existsReq.result !== undefined) {resolve(false); return;}
          const readReq = store.get(primaryKey);
          readReq.onerror = () => reject(readReq.error);
          readReq.onsuccess = () => {
            const row = readReq.result as StoredMessage | undefined;
            if(!row) {resolve(false); return;}
            const next: StoredMessage = {...row, eventId: newEventId, appMessageId: row.appMessageId ?? oldEventId};
            const putReq = store.put(next, primaryKey);
            putReq.onerror = () => reject(putReq.error);
            putReq.onsuccess = () => resolve(true);
          };
        };
      };
    });
  }

  /**
   * Re-key every stored row in `fromConversationId` onto `toConversationId`
   * (issue #207: legacy group rows were written under the bare groupId before
   * `group:<groupId>` was enforced as the canonical group conversation key).
   * Rows keep their primary key (eventId) and identity triple; only the
   * `conversationId` field changes, so edits, reactions and eventId dedup are
   * unaffected. Paginates the same way `GroupAPI.rekeyGroupMessages` does so a
   * long history is migrated in full, and moving rows out of the source key is
   * itself the pagination cursor. Returns the number of rows moved.
   */
  async rekeyConversation(fromConversationId: string, toConversationId: string, pageSize = 1000): Promise<number> {
    this.tombstonePurged.delete(toConversationId);
    if(!fromConversationId || !toConversationId || fromConversationId === toConversationId) return 0;
    const seen = new Set<string>();
    let before: number | undefined;
    let moved = 0;
    for(;;) {
      const rows = await this.getMessages(fromConversationId, pageSize, before);
      if(rows.length === 0) break;
      let newRows = 0;
      for(const row of rows) {
        if(seen.has(row.eventId)) continue;
        seen.add(row.eventId);
        newRows++;
        await this.saveMessage({...row, conversationId: toConversationId});
        moved++;
      }
      if(rows.length < pageSize) break;
      // Timestamp ties can straddle a page boundary; if a full page yielded
      // nothing new, nudge the strict `<` cursor to keep making progress.
      before = rows[rows.length - 1].timestamp;
      if(newRows === 0) before--;
    }
    return moved;
  }

  /**
   * Re-stamp every stored row in `conversationId` with a new tweb peer id.
   *
   * Used by the group/session CLASS reconcile. The conversation key is the
   * group id (`group:<groupId>`), so a class change never moves a row — but the
   * identity triple's `twebPeerId` is the peer the bubble renders under, and
   * every mount / read marker / mirror key downstream is derived from it. Rows
   * keep their eventId, `mid` and timestamp (both are derived from the event
   * id, not the peer), so edits, reactions and replay dedup all survive the
   * move. Paginates the same way `rekeyConversation` does so a long history is
   * re-stamped in full.
   */
  async setConversationTwebPeerId(conversationId: string, twebPeerId: number, pageSize = 1000): Promise<number> {
    if(!conversationId || typeof twebPeerId !== 'number') return 0;
    const seen = new Set<string>();
    let before: number | undefined;
    let updated = 0;
    for(;;) {
      const rows = await this.getMessages(conversationId, pageSize, before);
      if(rows.length === 0) break;
      let newRows = 0;
      for(const row of rows) {
        if(seen.has(row.eventId)) continue;
        seen.add(row.eventId);
        newRows++;
        if(row.twebPeerId === twebPeerId) continue;
        await this.saveMessage({...row, twebPeerId});
        updated++;
      }
      if(rows.length < pageSize) break;
      // Timestamp ties can straddle a page boundary; if a full page yielded
      // nothing new, nudge the strict `<` cursor to keep making progress.
      before = rows[rows.length - 1].timestamp;
      if(newRows === 0) before--;
    }
    return updated;
  }

  /**
   * Read a persisted one-shot migration marker. Returns false when the marker
   * has never been written.
   */
  async getMigration(name: string): Promise<boolean> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(MIGRATION_STORE, 'readonly');
      const req = tx.objectStore(MIGRATION_STORE).get(name);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(!!req.result);
    });
  }

  /** Record that a one-shot migration has completed. Idempotent. */
  async setMigration(name: string): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(MIGRATION_STORE, 'readwrite');
      // Resolve only on full commit, not on the put request's success: a
      // request can succeed and the transaction still abort afterwards, so a
      // pre-commit resolve would let callers proceed on an unpersisted marker
      // (review #211).
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
      tx.objectStore(MIGRATION_STORE).put({name, doneAt: Date.now()});
    });
  }

  /**
   * Read a migration marker's stored payload, or null when unwritten. Used by
   * migrations that need to persist progress (a set of ids), not just a
   * done/not-done flag.
   */
  async getMigrationValue<T = unknown>(name: string): Promise<T | null> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(MIGRATION_STORE, 'readonly');
      const req = tx.objectStore(MIGRATION_STORE).get(name);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const rec = req.result as {value?: T} | undefined;
        resolve(rec && 'value' in rec ? (rec.value as T) : null);
      };
    });
  }

  /**
   * Persist a migration marker's payload (idempotent overwrite).
   *
   * Resolves only on `tx.oncomplete`. `setMigrationValue` gates the #209/#207
   * migration's persisted-before-mutation boundary, so a pre-commit resolve is
   * not enough: the put request can fire `onsuccess` and the transaction still
   * abort afterwards (e.g. a quota error on commit), which would leave the
   * group rekeyed/seeded with no ceiling committed and let a retry recompute a
   * newer top — the force-read exposure #209 exists to close (review #211).
   */
  async setMigrationValue(name: string, value: unknown): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(MIGRATION_STORE, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
      tx.objectStore(MIGRATION_STORE).put({name, value, doneAt: Date.now()});
    });
  }

  /**
   * Clear a single migration marker. NOTE: clearing the global
   * GROUP_KEY_MIGRATION marker alone does NOT re-arm the #207 sweep — the
   * frozen cohort, per-group done set and per-group seed ceilings persist, so a
   * rerun would find nothing to sweep and immediately re-set the marker. A true
   * re-run must clear all four markers (see the #207 test's reset helper).
   */
  async clearMigration(name: string): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(MIGRATION_STORE, 'readwrite');
      // Commit-atomic like the other writers: a clear that only resolved on the
      // delete request could report success while the transaction aborts.
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
      tx.objectStore(MIGRATION_STORE).delete(name);
    });
  }

  /**
   * One-shot migration of legacy bare-keyed GROUP state onto the canonical
   * `group:<groupId>` key (#207, review #208).
   *
   * Pre-#207 builds wrote group rows and read cursors under BOTH the bare
   * `<groupId>` and `group:<groupId>`. `resetUnreadForPeer` resolved the bare
   * id, so a read group's cursor lived under the bare key while its inbound
   * rows already lived under the canonical key — the "normal" upgrade state.
   * The boot dialog therefore found canonical rows (non-empty), skipped any
   * legacy fallback, read a canonical cursor of 0 and reported the whole
   * retained history as unread.
   *
   * So the migration must NOT be gated on the canonical lookup being empty:
   * for every group we rekey any bare rows forward unconditionally and seed the
   * canonical read cursor to the current top mid — exactly what `main` asserted
   * at boot (it forced unread 0) — so history already read via the UI-only
   * localStorage path does not resurface.
   *
   * The seed is UNCONDITIONAL, not gated on "no cursor found": a released
   * build's only bare-cursor writer (`resetUnreadForPeer`) derived the value
   * from the bare `chatCreate` row — the OLDEST mid in the group — so a legacy
   * bare cursor is not a read position and must not be trusted (review #208
   * blocker). Every pre-#207 group therefore seeds to the current top and
   * reports unread 0, matching `main`.
   *
   * Guarded by a persisted marker (GROUP_KEY_MIGRATION): the seed step must run
   * once per install, otherwise a genuinely-unread group with no cursor yet
   * would be force-read on every boot. On any per-group failure the marker is
   * NOT written, so the sweep retries on the next boot rather than silently
   * skipping the failed group forever.
   *
   * A retry must not re-seed a group it already finished, nor sweep a group that
   * only appeared after the first attempt (#209) — either would force-read
   * messages that arrived in the retry window. The frozen COHORT and the
   * per-group DONE set make the sweep resumable without that exposure.
   *
   * The per-group seed ceiling is persisted BEFORE any group mutation (#211):
   * the seed and the DONE write are not atomic, so if the tab dies (or the DONE
   * write rejects) after the cursor advanced but before the group is marked
   * done, a retry must seed to the ORIGINAL ceiling — never recompute the
   * then-current top, which would force-read messages received in between.
   */
  async migrateLegacyGroupConversationKeys(groupIds: string[]): Promise<void> {
    if(await this.getMigration(GROUP_KEY_MIGRATION)) return;

    // Freeze the sweep cohort on the FIRST attempt (#209). Ids that appear on a
    // later boot — groups created after the fix — are never in the cohort, so a
    // retry cannot force-read them.
    let cohort = await this.getMigrationValue<string[]>(GROUP_KEY_MIGRATION_COHORT);
    if(!cohort) {
      cohort = [...new Set(groupIds.filter((id): id is string => !!id))];
      await this.setMigrationValue(GROUP_KEY_MIGRATION_COHORT, cohort);
    }

    const done = new Set(await this.getMigrationValue<string[]>(GROUP_KEY_MIGRATION_DONE) ?? []);
    // Immutable per-group seed ceilings, captured before the group is touched
    // and written down before the first mutation (#211).
    const ceilings = await this.getMigrationValue<Record<string, number>>(GROUP_KEY_MIGRATION_CEILING) ?? {};
    let failed = false;
    for(const groupId of cohort) {
      // Never re-sweep a group that already migrated: the seed is
      // unconditional, so re-running it after new messages arrived would
      // force-read them (review #208 semantics, hardened here).
      if(done.has(groupId)) continue;
      try {
        let ceiling = ceilings[groupId];
        if(typeof ceiling !== 'number') {
          ceiling = await this.getGroupSeedCeiling(groupId);
          // Persist the ceiling BEFORE mutating the group. If this write fails
          // we abort without having touched anything, so the group is simply
          // retried from the same ceiling.
          ceilings[groupId] = ceiling;
          await this.setMigrationValue(GROUP_KEY_MIGRATION_CEILING, ceilings);
        }
        await this.migrateLegacyGroupConversationKey(groupId, ceiling);
        // Persist each success immediately so a crash/retry between groups
        // cannot re-seed an already-migrated group. If this write fails the
        // group reruns, but the persisted ceiling keeps the seed idempotent.
        done.add(groupId);
        await this.setMigrationValue(GROUP_KEY_MIGRATION_DONE, [...done]);
      } catch(err) {
        failed = true;
        console.warn('[message-store] #207 group-key migration failed for', groupId, err);
      }
    }
    if(!failed) await this.setMigration(GROUP_KEY_MIGRATION);
  }

  /**
   * The immutable seed ceiling for one group: the highest mid across BOTH the
   * legacy bare-keyed rows and the canonical rows, captured before the group is
   * mutated. The bare top must be included — the rekey is what moves those rows
   * forward, so reading only the canonical key would under-report the ceiling
   * (review #211).
   */
  private async getGroupSeedCeiling(groupId: string): Promise<number> {
    if(!groupId) return 0;
    const canonical = `group:${groupId}`;
    const bareTop = (await this.getMessages(groupId, 1))[0]?.mid ?? 0;
    const canonicalTop = (await this.getMessages(canonical, 1))[0]?.mid ?? 0;
    return Math.max(bareTop, canonicalTop);
  }

  private async migrateLegacyGroupConversationKey(groupId: string, seedCeiling?: number): Promise<void> {
    if(!groupId) return;
    const canonical = `group:${groupId}`;
    // Rekey any legacy bare-keyed rows forward unconditionally: in the mixed
    // upgrade state canonical rows already exist, and the bare chatCreate /
    // service rows would otherwise be orphaned (rule 15). Must run BEFORE the
    // seed so the top mid below includes the rekeyed rows.
    await this.rekeyConversation(groupId, canonical);
    // Seed the canonical cursor to the FROZEN ceiling for EVERY existing group
    // in this one-shot sweep (review #208 blocker). Do not gate on "no cursor
    // found": a released build's only bare cursor pointed at the chatCreate row
    // (the oldest mid), so trusting it under-reports the top. `main` asserted
    // unread 0 at every boot; the persisted marker makes this one-shot, so a
    // group created after the fix is never force-read. The ceiling is passed in
    // so a retry never recomputes (and advances) it (#211).
    const ceiling = seedCeiling ?? await this.getGroupSeedCeiling(groupId);
    if(ceiling > 0) await this.setReadCursor(canonical, ceiling);
  }

  /**
   * Remove a stored read cursor so a conversation reads as never-opened.
   * `setReadCursor` is monotonic and cannot walk a cursor back to 0, so tests
   * and explicit resets need a real delete.
   */
  async deleteReadCursor(conversationId: string): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CURSOR_STORE, 'readwrite');
      const req = tx.objectStore(CURSOR_STORE).delete(conversationId);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        this.readCursorCache.delete(conversationId);
        resolve();
      };
    });
  }

  /**
   * Get a deterministic conversation ID from two public keys.
   * Sorts both hex pubkeys alphabetically and joins with ':'.
   */
  getConversationId(pubkeyA: string, pubkeyB: string): string {
    return [pubkeyA, pubkeyB].sort().join(':');
  }

  /**
   * Get all distinct conversation IDs from the store.
   * Needed by backfill to know which conversations to query.
   */
  async getAllConversationIds(): Promise<string[]> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('conversationId');
      const request = index.openKeyCursor(null, 'nextunique');

      const ids: string[] = [];

      request.onerror = () => reject(request.error);
      request.onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursor>).result;
        if(cursor) {
          ids.push(cursor.key as string);
          cursor.continue();
        } else {
          resolve(ids);
        }
      };
    });
  }

  /**
   * Compute a lightweight sync digest for one conversation: how many messages we
   * hold and the eventId of the newest (by timestamp, eventId as tiebreak). Used
   * by device-sync to let two of the user's devices detect that one is behind the
   * other for the open chat. A single conversationId-index cursor scan — no full
   * row decode beyond what the cursor already yields.
   *
   * NOTE: count + latestId catches the common "you're behind by N" case but not a
   * divergence where both sides hold the same count with different middle messages.
   * True set-union reconciliation (id-set exchange) is a later increment; this
   * digest is the cheap presence-style advertisement that triggers it.
   */
  async getConversationDigest(conversationId: string): Promise<{count: number; latestId: string; latestTimestamp: number}> {
    // Index-bounded: count() never decodes rows, and the newest second is read
    // with one reverse cursor over `conversationTimestamp`. Cost no longer
    // grows with the size of the conversation (local history is uncapped).
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const countReq = store.index('conversationId').count(IDBKeyRange.only(conversationId));
      const range = IDBKeyRange.bound([conversationId, 0], [conversationId, Number.MAX_SAFE_INTEGER]);
      const cursorReq = store.index('conversationTimestamp').openCursor(range, 'prev');

      let latestId = '';
      let latestTimestamp = -1;

      countReq.onerror = () => reject(countReq.error);
      cursorReq.onerror = () => reject(cursorReq.error);
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if(cursor) {
          const row = cursor.value as StoredMessage;
          const ts = typeof row.timestamp === 'number' ? row.timestamp : 0;
          // Walk only the newest second: ties are broken by the greatest eventId.
          if(latestTimestamp < 0 || ts === latestTimestamp) {
            latestTimestamp = ts;
            if((row.eventId || '') > latestId) latestId = row.eventId || '';
            cursor.continue();
            return;
          }
        }
        // Count request was issued first, so it has settled by now.
        resolve({count: countReq.result, latestId, latestTimestamp: latestTimestamp < 0 ? 0 : latestTimestamp});
      };
    });
  }

  /**
   * List every eventId we hold for a conversation. This is the "have-set" a
   * device sends in a device-sync request so the fuller device can compute the
   * exact rows it holds that we don't (strict set difference). A single
   * conversationId-index cursor scan; returns the raw eventId strings only.
   */
  async getConversationEventIds(conversationId: string): Promise<string[]> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const index = tx.objectStore(STORE_NAME).index('conversationId');
      const request = index.openCursor(IDBKeyRange.only(conversationId));

      const ids: string[] = [];

      request.onerror = () => reject(request.error);
      request.onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue>).result;
        if(cursor) {
          const row = cursor.value as StoredMessage;
          if(row.eventId) ids.push(row.eventId);
          cursor.continue();
        } else {
          resolve(ids);
        }
      };
    });
  }

  /**
   * Read the stored read-cursor for a conversation.
   * Returns 0 when no cursor has ever been written.
   */
  async getReadCursor(conversationId: string): Promise<number> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CURSOR_STORE, 'readonly');
      const store = tx.objectStore(CURSOR_STORE);
      const req = store.get(conversationId);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const row = req.result as {conversationId: string; lastReadMid: number} | undefined;
        const mid = row?.lastReadMid ?? 0;
        if(mid > (this.readCursorCache.get(conversationId) ?? 0)) this.readCursorCache.set(conversationId, mid);
        resolve(mid);
      };
    });
  }

  /**
   * Synchronous read-cursor lookup against the in-memory view (#218).
   * Returns 0 for unknown/never-read conversations. This is the ONLY cursor
   * accessor the receive hot path may use — no IndexedDB per message.
   */
  peekReadCursor(conversationId: string): number {
    return this.readCursorCache.get(conversationId) ?? 0;
  }

  /**
   * Seed the in-memory cursor view from the store at boot (#218), before the
   * first incoming message can arrive. Monotonic: never lowers a value a
   * write already advanced to.
   */
  async warmReadCursorCache(): Promise<void> {
    const rows = await this.getAllReadCursors();
    for(const row of rows) {
      if(!row || typeof row.conversationId !== 'string' || !row.conversationId) continue;
      if(row.lastReadMid > (this.readCursorCache.get(row.conversationId) ?? 0)) {
        this.readCursorCache.set(row.conversationId, row.lastReadMid);
      }
    }
  }

  /**
   * Upsert the read-cursor for a conversation.
   * Monotonic: a write with `mid` below the stored value is a silent no-op so
   * late-arriving `readHistory` calls from out-of-order bubble scrollers can't
   * walk the cursor backwards.
   */
  async setReadCursor(conversationId: string, mid: number): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CURSOR_STORE, 'readwrite');
      const store = tx.objectStore(CURSOR_STORE);
      const getReq = store.get(conversationId);
      getReq.onerror = () => reject(getReq.error);
      getReq.onsuccess = () => {
        const existing = getReq.result as {conversationId: string; lastReadMid: number} | undefined;
        if(existing && existing.lastReadMid >= mid) {
          // Keep the in-memory view in step even on a no-op write (#218).
          if(existing.lastReadMid > (this.readCursorCache.get(conversationId) ?? 0)) {
            this.readCursorCache.set(conversationId, existing.lastReadMid);
          }
          resolve();
          return;
        }
        const putReq = store.put({conversationId, lastReadMid: mid});
        putReq.onerror = () => reject(putReq.error);
        putReq.onsuccess = () => {
          this.readCursorCache.set(conversationId, mid);
          // The cursor genuinely advanced — schedule a cross-device read-state
          // publish (#217). No-op when no publisher is registered (pre-boot /
          // worker-only contexts); the registered publisher debounces, so a
          // burst of readHistory calls collapses into one publish.
          schedulePublish('read-state');
          resolve();
        };
      };
    });
  }

  /**
   * Enumerate every read cursor. Used by read-state-sync to export the local
   * read state as a CRDT map (#217). `lastReadMid` is the message `mid` unit
   * (chronological: timestamp * 1e6 + slot).
   */
  async getAllReadCursors(): Promise<Array<{conversationId: string; lastReadMid: number}>> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CURSOR_STORE, 'readonly');
      const req = tx.objectStore(CURSOR_STORE).getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () =>
        resolve((req.result as Array<{conversationId: string; lastReadMid: number}>) ?? []);
    });
  }

  /**
   * Read the deletion watermark for a conversation.
   * Returns the unix-seconds timestamp of the most recent deletion, or 0 if the
   * conversation has never been deleted.
   */
  async getTombstone(conversationId: string): Promise<number> {
    // Activate the cross-tab listener before the first cache read so a delete in
    // another tab is never missed (the #29 read-path lesson). Then serve from
    // memory — this runs on every incoming message (and every saveMessage).
    this.getTsChannel();
    const cached = this.tombstoneCache.get(conversationId);
    if(cached !== undefined) return cached;
    const db = await this.getDB();
    const record = await new Promise<TombstoneRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(TOMBSTONE_STORE, 'readonly');
      const req = tx.objectStore(TOMBSTONE_STORE).get(conversationId);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result as TombstoneRecord | undefined);
    });
    const deletedAt = record?.deletedAt ?? 0;
    // A write (or a cross-tab message) may have filled the cache while we read.
    if(this.tombstoneCache.has(conversationId)) return this.tombstoneCache.get(conversationId)!;
    this.tombstoneCache.set(conversationId, deletedAt);
    if(record?.eventIds?.length) this.tombstoneEventCache.set(conversationId, new Set(record.eventIds));
    return deletedAt;
  }

  /**
   * THE write/read gate for a deleted conversation: true when a row may never
   * (re)appear in it. A row is dead when it is at or before the deletion
   * watermark, or when its event id was in the conversation at delete time.
   * A genuinely new message (newer, unseen id) is alive and starts a fresh
   * chat — the principal's rule for "Delete chat".
   */
  async isTombstoned(conversationId: string, eventId: string | undefined, timestamp: number | undefined): Promise<boolean> {
    const deletedAt = await this.getTombstone(conversationId);
    if(!(deletedAt > 0)) return false;
    if(typeof timestamp === 'number' && timestamp <= deletedAt) return true;
    return !!eventId && !!this.tombstoneEventCache.get(conversationId)?.has(eventId);
  }

  /**
   * Purge-on-read: drop any row of a deleted conversation that is at or before
   * its watermark before the conversation is read. saveMessage already refuses
   * such rows, but a write that passed its gate just before the delete can
   * commit just after it; this makes the read path the final word, so a
   * deleted chat cannot reappear in the chat list or in history. One pass per
   * conversation until something marks it dirty again.
   */
  private async purgeTombstoned(conversationId: string): Promise<void> {
    if(this.tombstonePurged.has(conversationId)) return;
    const deletedAt = await this.getTombstone(conversationId);
    if(!(deletedAt > 0)) return;
    const dead = this.tombstoneEventCache.get(conversationId);
    const db = await this.getDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
      const req = tx.objectStore(STORE_NAME).index('conversationId').openCursor(IDBKeyRange.only(conversationId));
      req.onsuccess = () => {
        const cursor = req.result;
        if(!cursor) return;
        const row = cursor.value as StoredMessage;
        if(row.timestamp <= deletedAt || (dead && dead.has(row.eventId))) cursor.delete();
        cursor.continue();
      };
    });
    // Only mark clean if no newer delete landed during the purge.
    if((this.tombstoneCache.get(conversationId) ?? 0) === deletedAt) this.tombstonePurged.add(conversationId);
  }

  /**
   * Set (or extend) the deletion watermark for a conversation.
   * Monotonic: a write with a `deletedAt` below the stored value is a no-op so a
   * re-delete only ever moves the watermark forward. The watermark is a
   * permanent low-water mark — it is intentionally NOT cleared when a newer
   * message revives the conversation, so old replayed history stays suppressed
   * forever while genuinely new messages still get through.
   */
  async setTombstone(conversationId: string, deletedAt: number, eventIds?: string[]): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(TOMBSTONE_STORE, 'readwrite');
      const store = tx.objectStore(TOMBSTONE_STORE);
      const getReq = store.get(conversationId);
      getReq.onerror = () => reject(getReq.error);
      getReq.onsuccess = () => {
        const existing = getReq.result as TombstoneRecord | undefined;
        const ids = mergeTombstoneEventIds(existing?.eventIds, eventIds);
        const grows = !!eventIds?.length && ids.length !== (existing?.eventIds?.length ?? 0);
        if(existing && existing.deletedAt >= deletedAt && !grows) {
          this.setTombstoneCache(conversationId, existing.deletedAt, existing.eventIds); // keep cache fresh
          resolve();
          return;
        }
        const next: TombstoneRecord = {conversationId, deletedAt: Math.max(existing?.deletedAt ?? 0, deletedAt)};
        if(ids.length) next.eventIds = ids;
        const putReq = store.put(next);
        putReq.onerror = () => reject(putReq.error);
        putReq.onsuccess = () => { this.setTombstoneCache(conversationId, next.deletedAt, next.eventIds); resolve(); };
      };
    });
  }

  /**
   * Enumerate every deletion watermark. Used by contacts-sync / groups-sync to
   * DERIVE their CRDT tombstones from reality rather than maintaining a
   * parallel delete log: a DM conversation tombstone whose peer no longer has a
   * live mapping is a deleted contact; a `group:<id>` tombstone whose group is
   * gone is a deleted group. Returns unix-SECONDS deletedAt (the watermark
   * unit), not millis.
   */
  async getAllTombstones(): Promise<Array<{conversationId: string; deletedAt: number}>> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(TOMBSTONE_STORE, 'readonly');
      const req = tx.objectStore(TOMBSTONE_STORE).getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve((req.result as Array<{conversationId: string; deletedAt: number}>) ?? []);
    });
  }

  /**
   * Remove the deletion watermark for a conversation. Rarely needed — provided
   * for an explicit "re-add and resync full history" flow where the caller
   * deliberately wants old messages to flow back in.
   */
  async clearTombstone(conversationId: string): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(TOMBSTONE_STORE, 'readwrite');
      const store = tx.objectStore(TOMBSTONE_STORE);
      const req = store.delete(conversationId);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        this.tombstoneCache.delete(conversationId);
        this.tombstoneEventCache.delete(conversationId);
        this.tombstonePurged.delete(conversationId);
        this.getTsChannel()?.postMessage({conversationId, deletedAt: 0}); // cross-tab clear
        resolve();
      };
    });
  }

  /**
   * Count unread incoming messages in a conversation.
   *
   * Unread = `mid > cursor` AND message is incoming (not authored by `ownPubkey`)
   * AND not a synthetic `contact-init-` seed row. Walks only the rows ABOVE the
   * read cursor via the `conversationMid` index, so cost is O(unread), not
   * O(conversation) — local history is uncapped. Rows without a `mid` are not
   * in that index and never count (same as before).
   */
  async countUnread(conversationId: string, ownPubkey: string): Promise<number> {
    const cursor = await this.getReadCursor(conversationId);
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const index = tx.objectStore(STORE_NAME).index('conversationMid');
      const range = IDBKeyRange.bound(
        [conversationId, cursor],
        [conversationId, Number.MAX_SAFE_INTEGER],
        true,
        false
      );
      const request = index.openCursor(range);
      let n = 0;
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const c = request.result;
        if(!c) {
          resolve(n);
          return;
        }
        const m = c.value as StoredMessage;
        if(!m.eventId?.startsWith('contact-init-') && m.mid != null && m.mid > cursor) {
          const isOutgoing = m.isOutgoing ?? (m.senderPubkey === ownPubkey);
          if(!isOutgoing) n++;
        }
        c.continue();
      };
    });
  }

  async destroy(): Promise<void> {
    if(this.dbPromise) {
      const db = await this.dbPromise;
      db.close();
    }
    this.dbPromise = null;
    // Mirror the IDB close: drop the cross-tab channel + in-memory caches so a
    // post-logout singleton starts clean (review #30).
    try { this.tsChannel?.close(); } catch{ /* ignore */ }
    this.tsChannel = null;
    this.tsChannelInit = false;
    this.tombstoneCache.clear();
    this.tombstoneEventCache.clear();
    this.tombstonePurged.clear();
    this.readCursorCache.clear();
    this.seenEventIds.clear();
    _instance = null;
  }
}

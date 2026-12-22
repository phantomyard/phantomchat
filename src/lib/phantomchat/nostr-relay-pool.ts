/**
 * NostrRelayPool — manages connections to multiple Nostr relays simultaneously.
 *
 * Publishes events to all connected relays, subscribes to events from all
 * relays with automatic deduplication, handles per-relay reconnection,
 * pool-level recovery, and history backfill.
 */

import {Logger, logger} from '@lib/logger';
import {NostrRelay, DecryptedMessage, NostrEvent, type WalkOutcome} from './nostr-relay';
import {wrapNip17Message, wrapEditV2, wrapNip17Edit, rewrapNip17Message, rewrapV2,
  rewrapV2WithSelf, isLegacyWrap, deferSymmetricKeyWarm, UnsignedEvent} from './nostr-crypto';
import {getNostrWrapClient} from './nostr-wrap-client';
import {getNostrUnwrapClient} from './nostr-unwrap-client';
import {getMessageStore} from './message-store';
import {buildNip65Event} from './nip65';
import {loadEncryptedIdentity, loadBrowserKey, decryptKeys} from './key-storage';
import {importStoredAccount} from './nostr-identity';
import rootScope from '@lib/rootScope';
import {swallowHandler} from './log-swallow';
import {isNetworkOffline, OFFLINE_RETRY_PROBE_MS} from './network-status';
import {IdleTransportController, TransportMode} from './transport-idle-controller';
import {
  ReadBackHealth,
  emptyReadBackHealth,
  quarantineSpanMs,
  selectWriteTargets,
  MIN_WRITE_RELAYS,
  READBACK_QUARANTINE_JITTER,
  READBACK_STRIKE_THRESHOLD
} from './relay-ranking';
import {getGroupIdFromRumor} from './group-control-messages';
import {closeOnVersionChange} from './idb-close-on-versionchange';

// ─── Types ─────────────────────────────────────────────────────────

export interface RelayConfig {
  url: string;
  read: boolean;
  write: boolean;
}

export interface PublishResult {
  successes: string[];
  failures: {url: string; error: string}[];
  /**
   * 64-char hex rumor id of the NIP-17 payload that was published. Same value
   * on sender and receiver, so it is the authoritative key for cross-peer
   * lookups (kind-7 `e` tag, kind-5 deletion target, kind-25 receipt target).
   *
   * Present only for `publish()` / `publishEdit()`. Absent for `publishRawEvent()`
   * (generic pre-signed payloads without a rumor) and for the legacy
   * `storeMessage` fallback.
   *
   * Callers on the sender side should save the outgoing row with
   * `eventId = rumorId` and `appMessageId = <local chat-XXX-N id>` — see
   * Bug #3 (FIND-4e18d35d) for the divergence this aligns.
   */
  rumorId?: string;
  /**
   * The signed kind-1059 gift-wrap events that were published (recipient +
   * self wraps). Present only for `publish()`.
   *
   * NOTE: the delivery-retry layer no longer re-publishes these verbatim — a
   * relay will not re-forward a duplicate outer event id to an already-live
   * subscriber, so an identical resend can never rescue a ghosted message.
   * Retry re-wraps `rumor` (below) into a FRESH outer event instead.
   */
  wraps?: NostrEvent[];
  /**
   * The immutable inner rumor (kind 14) of the published payload. Returned so
   * the delivery-retry layer can re-wrap the SAME rumor — preserving its id so
   * the receiver dedups — in a fresh outer gift-wrap that the relay WILL
   * re-forward. Present only for `publish()`.
   */
  rumor?: UnsignedEvent;
}

export interface RelayPoolOptions {
  relays?: RelayConfig[];
  /**
   * Primary message consumer. OPTIONAL: the shared transport is created
   * before its consumers attach (see acquireSharedRelayPool), so a pool with
   * no handler yet is a real state — a message arriving in that window is
   * DEFERRED until a consumer registers, never delivered to a placeholder and
   * burned through the dedup gate (boot-order regression, #261 review).
   */
  onMessage?: (msg: DecryptedMessage) => void | Promise<void>;
  // eligibleCount = relays the pool is currently trying to keep connected
  // (active set). Benched relays (flap/connect-fail cooldown) are excluded so
  // consumers like the device-sync all-green hard rule aren't held hostage by
  // a relay we've deliberately benched.
  onStateChange?: (connectedCount: number, totalCount: number, eligibleCount: number) => void;
  /**
   * Pre-decrypted identity — when provided, initialize() skips the encrypted
   * store load + PBKDF2 decrypt (which onboarding already did ~100ms earlier).
   * publicKey is hex, privateKeyHex is 64-char hex string.
   */
  preloadedIdentity?: { publicKey: string; privateKeyHex: string };
  /**
   * Max number of relays to hold an open socket to simultaneously. Defaults to
   * Infinity — we connect to EVERY configured relay. A cap is only used by tests
   * that pin the active set to a specific size. (The old default of 3 caused a
   * mobile deadlock: flaky sockets flapped, all got benched, and the pool sat at
   * zero connections forever. We now connect all + stagger + a liveness floor.)
   */
  maxActiveRelays?: number;
  /**
   * Milliseconds to wait between opening each relay socket. Opening 5+ WebSocket
   * handshakes at once on a cold mobile radio trips an "insufficient resources"
   * ceiling and none survive. Staggering the dials ("one at a time") keeps us
   * under it. Defaults to 0 (open all immediately) so tests stay synchronous;
   * production passes RELAY_DIAL_STAGGER_MS.
   */
  dialStaggerMs?: number;
  /**
   * Phase 1 idle transport (issue #125). When true, the pool stops holding a
   * WebSocket open while idle: after a few seconds of inactivity (or on tab
   * background) it closes every socket and switches to a periodic one-shot REQ
   * "tick" (10s → 2min backoff), reopening for live streaming the moment there's
   * activity or a new message. Defaults to false so existing behaviour (and the
   * existing test suite) is unchanged; the app bootstrap opts in.
   */
  idleTransport?: boolean;
  /**
   * Phase 1 idle transport (issue #125). Fired on every ACTIVE⇄IDLE transition of
   * the idle controller — 'idle' when sockets are closed and the pool drops to
   * tick mode, 'active' when they reopen for live streaming. The idle controller
   * is the single source of truth for the transport's activity state, so higher
   * layers (e.g. the WebRTC mesh, which is a foreground-only optimisation over the
   * relay floor) subscribe to this instead of re-deriving activity themselves.
   * No-op when idleTransport is disabled or the callback is omitted.
   */
  onTransportMode?: (mode: TransportMode) => void;
}

// ─── Constants ─────────────────────────────────────────────────────

// E2E tests can override relays by setting window.__phantomchatTestRelays before
// the app loads (via Playwright addInitScript). Production uses the hardcoded list.
const _testRelays = typeof window !== 'undefined' && (window as any).__phantomchatTestRelays;
export const DEFAULT_RELAYS: RelayConfig[] = Array.isArray(_testRelays) ? _testRelays : [
  {url: 'wss://phantom.relaybc923fbeaebc.phantombot.bot', read: true, write: true},
  {url: 'wss://relay.nostr.com', read: true, write: true},
  {url: 'wss://relay.primal.net', read: true, write: true},
  {url: 'wss://relay.nostrhub.fr', read: true, write: true},
  {url: 'wss://relay.nostr.net', read: true, write: true}
];

/**
 * Canonical relay list, served as a static file at `/relays.json`. This is the
 * single source of truth shared with the phantombot server (which fetches the
 * same URL over HTTP on startup), so the relay set is maintained in exactly one
 * place. The hardcoded DEFAULT_RELAYS above is a build-time fallback used only
 * when the fetch fails (offline, 404, malformed) — it must stay in sync as a
 * disaster net but is not authoritative at runtime.
 *
 * Shape: `{ "relays": ["wss://...", ...] }`. Returns null on any failure so the
 * caller can fall back to DEFAULT_RELAYS.
 */
export async function loadCanonicalRelays(): Promise<RelayConfig[] | null> {
  // Tests pin relays via window.__phantomchatTestRelays — never fetch then.
  if(typeof window !== 'undefined' && Array.isArray((window as any).__phantomchatTestRelays)) {
    return null;
  }
  try {
    const res = await fetch('/relays.json', {cache: 'no-cache'});
    if(!res.ok) return null;
    const data = await res.json();
    const urls: unknown = data?.relays;
    if(!Array.isArray(urls)) return null;
    const valid = urls.filter((u): u is string => typeof u === 'string' && u.startsWith('wss://'));
    const configs: RelayConfig[] = valid.map((url) => ({url, read: true, write: true}));
    return configs.length > 0 ? configs : null;
  } catch{
    return null;
  }
}

const CANONICAL_RELAYS_CACHE_KEY = 'phantomchat-canonical-relays';

/** The list this build shipped. A cached copy taken under another list is not
 * trusted: a deploy that changed DEFAULT_RELAYS wins over the copy the
 * previous build fetched. */
function defaultRelaysFingerprint(): string {
  return DEFAULT_RELAYS.map((r) => r.url).join('\n');
}

/**
 * The /relays.json list this device fetched last, or null: nothing cached,
 * cached under a different DEFAULT_RELAYS, unreadable, or relays pinned by a
 * test (window.__phantomchatTestRelays). Synchronous, so boot reads it
 * instead of waiting on the network (stale-while-revalidate, see
 * PhantomChatBridge.init).
 */
export function readCachedCanonicalRelays(): RelayConfig[] | null {
  if(typeof window !== 'undefined' && Array.isArray((window as any).__phantomchatTestRelays)) {
    return null;
  }
  try {
    const raw = localStorage.getItem(CANONICAL_RELAYS_CACHE_KEY);
    if(!raw) return null;
    const data = JSON.parse(raw);
    if(data?.defaults !== defaultRelaysFingerprint() || !Array.isArray(data.relays)) return null;
    const valid = (data.relays as unknown[]).filter((u): u is string => typeof u === 'string' && u.startsWith('wss://'));
    return valid.length > 0 ? valid.map((url) => ({url, read: true, write: true})) : null;
  } catch{
    return null;
  }
}

/** Remember a freshly fetched /relays.json list for the next boot. */
export function writeCachedCanonicalRelays(relays: RelayConfig[]): void {
  try {
    localStorage.setItem(CANONICAL_RELAYS_CACHE_KEY, JSON.stringify({
      defaults: defaultRelaysFingerprint(),
      relays: relays.map((r) => r.url)
    }));
  } catch{
    // Storage unavailable or full: the next boot uses DEFAULT_RELAYS.
  }
}

const DEDUP_CACHE_MAX = 10_000;

// Cap for messages held for a consumer that has not attached yet (see
// deferUndelivered). The pre-attach window is boot/onboarding, so this is a
// runaway guard, not a working set. Evicting loses the message for THIS
// session only: the watermark is never advanced for an undelivered message,
// so the next session's replay re-fetches it.
const PENDING_DELIVERY_MAX = 2_000;

// Cap for raw events (kind-7 reactions, kind-5 deletes, ephemeral kinds)
// held for a raw consumer that has not attached yet (see deferUndeliveredRaw,
// #262). Same boot window as deferUndelivered, much lower volume; a runaway
// guard, not a working set.
const PENDING_RAW_EVENTS_MAX = 500;

// Consecutive unwrap failures tolerated for a single wrap before it is PARKED
// (claim kept, no further retries) until the next resume trigger. Caps the
// 15s-poll re-unwrap loop for a deterministically-bad wrap; see releaseWrapId.
const WRAP_RETRY_LIMIT = 3;
// NIP-59 gift wrap. Re-fetch queries are pinned to this kind so a stray id can
// never pull a non-wrap event into the unwrap path.
const GIFTWRAP_KIND = 1059;
// Safety valve on the targeted-re-fetch queue (see markWrapForRefetch). The set
// is drained every poll tick, so this only bites under something pathological.
const MAX_PENDING_WRAP_REFETCH = 500;
// Recovery sweep cadence. Tops the active set back up and re-dials any active
// relay whose socket died without self-reconnecting. Kept short-ish so a fully
// benched pool (all relays cooling down) is re-evaluated promptly — the liveness
// floor in superviseConnections guarantees ≥1 relay is always dialing, but this
// sweep is the backstop that revives the rest as their cooldowns expire.
const POOL_RECOVERY_INTERVAL_MS = 20_000;

/**
 * Minimum interval between reconnect backfills for a single relay. During a
 * flap storm a relay can re-connect repeatedly within seconds, and each
 * reconnect backfill re-queries the relay and re-runs every returned wrap
 * through the unwrap path (main-thread crypto). The watermark catch-up poll
 * covers short gaps, so a backfill that ran moments ago adds nothing.
 */
const RECONNECT_BACKFILL_MIN_INTERVAL_MS = 30_000;
// After a Palm-Pilot hard reset (see hardResetSockets) every relay redials, and
// each redial would normally fire its per-relay reconnect backfill — 7 paged
// walks landing at once on a just-woken device is exactly the main-thread burst
// that black-screened the PWA on wake (the wake-burst removal, see the
// visibilitychange handler). The reset does NOT need those walks: the live REQ
// re-arms with a `since` watermark on every fresh socket, and the 15s watermark
// poll drains any gap sequentially and resumably. So for a short window after
// the reset, reconnect backfills are suppressed; the window covers the dial
// stagger (~350ms × relay count) with margin, and an organic reconnect blip that
// lands inside it loses at most one backfill — the poll covers that gap.
const RESUME_BACKFILL_SUPPRESSION_MS = 10_000;
// If resumeFromIdle() ran within this window, a hardResetSockets() call for the
// SAME foreground transition is a no-op: the idle resume already opened fresh
// sockets, and killing them again is pure churn. Defensive — the pool's own
// visibilitychange listener is registered before the idle controller's, so the
// gated check normally catches this first; the timestamp makes the behavior
// order-independent.
const RESUME_RACE_GUARD_MS = 2_000;
// Breadcrumb staleness cap: a wake whose breadcrumb never resolves (no relay
// ever connects, no chat ever delivers) must not log a multi-hour "first X in
// Yms" value attributed to that long-gone resume (#206 review). Elapsed
// times beyond this window are dropped, not logged.
const RESUME_BREADCRUMB_MAX_AGE_MS = 120_000;
// Delay between opening each relay socket. We connect to EVERY relay, but not all
// at once: a burst of simultaneous WebSocket handshakes on a cold mobile radio
// trips an "insufficient resources" ceiling and none survive, leaving the app
// stuck at "reconnecting". Dialing one at a time (~350ms apart) stays under the
// ceiling. This is the production value; tests default to 0 for determinism.
export const RELAY_DIAL_STAGGER_MS = 350;
// Consecutive failed socket attempts (transitions into 'reconnecting' WITHOUT an
// intervening 'connected') before we bench an ACTIVE relay and promote a standby
// in its place. This is the "swap to another relay" failover: a relay the device
// simply can't reach (blocked, down, TLS-refused) stops hogging a slot so a
// reachable standby can take it. A relay that connects fine then blips clears
// this counter on 'connected', so a healthy relay is never benched for a blip.
const RELAY_FAILOVER_THRESHOLD = 3;
// Relay health / cooldown. A relay that keeps dropping shortly after it connects
// (a "flap") burns CPU + bandwidth: every reconnect re-arms the subscription and
// fires a since-backfill query, and the relay's own auto-reconnect loop keeps
// retrying forever. After RELAY_FLAP_THRESHOLD flaps we stop its self-reconnect
// and skip it in the pool recovery sweep for an exponentially growing cooldown,
// so a single sick relay can't churn the pool. The other relays carry delivery
// in the meantime (publish is fire-and-forget across connected relays).
const RELAY_FLAP_WINDOW_MS = 30_000;       // connected < this before dropping = a flap
const RELAY_FLAP_THRESHOLD = 3;            // consecutive flaps before cooldown kicks in
// Pool cooldown is a flat 60s — a long bench risks ALL relays sitting in
// cooldown at once (the all-red stall).
const RELAY_COOLDOWN_BASE_MS = 60_000;     // first cooldown span
const RELAY_COOLDOWN_MAX_MS = 60_000;      // flat cap — see above
const MAX_BENCHED_RELAYS = 3;              // hard cap on relays cooling down at once
// Hard cap on simultaneously benched relays. Benchings quarantine one sick
// relay so the others carry delivery — but with no cap, a sick network segment
// (or a hostile/flaky relay set) can bench the whole pool and leave only the
// liveness floor dialing one relay at a time. At most this many relays may be
// cooling down at once; further bench attempts are refused (the relay keeps
// its slot and its own retry loop instead).
// Network-event detection: when several relays drop out of 'connected' inside
// the same short window, that's the DEVICE's network blipping (radio sleep,
// WiFi↔cellular handoff), not N relays independently turning sick. Flap-
// benching exists to quarantine one sick relay; applying it to a correlated
// drop benches the whole pool for a local blip and manufactures the exact
// "all red → Reconnecting..." outage the liveness floor has to dig out of.
const NETWORK_DROP_WINDOW_MS = 10_000;  // drops inside this span are correlated
const NETWORK_DROP_THRESHOLD = 3;       // this many correlated drops = network event
// Gift-wrap (kind 1059) outer created_at is now the REAL send time — backdating
// was removed (see nostr-crypto.createGiftWrap) because it was the root cause of
// the "first message ghosts" bug: a relay applies a subscription's `since` to
// LIVE events too, and a wrap backdated up to 48h could never be recovered by a
// tight catch-up `since`. With truthful timestamps this only needs to absorb a
// little clock skew / out-of-order delivery, so it shrinks from 48h to minutes.
const GIFTWRAP_FUZZ_WINDOW_SEC = 5 * 60;
// The catch-up poll (the delivery backbone) re-queries connected read relays on
// this cadence and pulls the last RECENT_BACKFILL_WINDOW_SEC of wraps. A relay
// can silently fail to PUSH a freshly-published wrap to our live subscription,
// but the wrap still PERSISTS on the relay — so a periodic PULL recovers it.
// Dedup by rumor id makes the overlap with the live push free.
const BACKFILL_POLL_INTERVAL_MS = 15_000;
// Minimum spacing of on-demand deep-history pulls (requestOlderHistory): a
// scroll burst at the top of a chat costs one walk, not one per frame.
export const OLDER_HISTORY_PULL_MIN_INTERVAL_MS = 3_000;

/**
 * Options for NostrRelayPool.queryRawEventsWithMeta.
 *
 * `settleAfterFirstEventMs` — stop waiting for slow relays this long after the
 * first relay answered with at least one event. Relays still pending are then
 * dropped (not counted as responded). Only for READS whose result is merged
 * monotonically and never published back as-is (CrdtSync.reconcile's local
 * apply): a cut-short read may miss a newer copy on a slow relay. Never use it
 * for a last-write-wins read or a read that decides what to publish.
 */
export interface RawQueryOptions {
  settleAfterFirstEventMs?: number;
}
const RECENT_BACKFILL_WINDOW_SEC = 90;
const IDB_RELAY_CONFIG_KEY = 'phantomchat-relay-config';
const LS_LAST_SEEN_KEY = 'phantomchat-last-seen-timestamp';
// Resume state for an unfinished backfill walk ({cursor, open}). Persisted
// beside the watermark because the two are only safe TOGETHER: the watermark
// survives a reload, so a freeze that does not is a freeze that silently lifts
// over wraps nobody fetched (#154).
const LS_BACKFILL_GAP_KEY = 'phantomchat-backfill-gap';

// ─── Relay entry (internal) ────────────────────────────────────────

/** Watermark claims parked by ONE streamed walk (see holdWatermarkDuring). */
interface WalkClaim {
  max: number;
}

interface RelayEntry {
  config: RelayConfig;
  instance: NostrRelay;
}

// ─── NostrRelayPool ────────────────────────────────────────────────

export class NostrRelayPool {
  private log: Logger;
  private relayEntries: RelayEntry[] = [];
  private configs: RelayConfig[];
  private onMessageCb: (msg: DecryptedMessage) => void | Promise<void>;
  // Additional message consumers (#257 shared transport): fanned out in
  // enqueueLiveDelivery alongside the primary onMessageCb, so several
  // consumers can be served by ONE socket per relay URL.
  private _onMessageListeners: Array<(msg: DecryptedMessage) => void | Promise<void>> = [];
  // Whether a REAL primary consumer registered (constructor option or
  // setOnMessage). The shared pool is created before its consumers attach, so
  // "nobody is listening yet" is a real state — see hasMessageConsumers().
  private _primaryAttached = false;
  private onStateChangeCb?: (connectedCount: number, totalCount: number, eligibleCount: number) => void;
  // Single-flight memo for initialize() — see the method's doc comment.
  private _initializePromise: Promise<void> | null = null;

  // Dedup LRU — keyed by the DECRYPTED rumor/message id (post-unwrap).
  private seenIds: Set<string> = new Set();
  private seenOrder: string[] = [];

  // PRE-decrypt dedup LRU — keyed by the OUTER event id (the gift-wrap / raw
  // event id, before any crypto). Shared across all relay instances so the same
  // wrap from multiple relays or a reconnect replay is verified + decrypted
  // ONCE. This is the main snappiness lever (gift-wrap unwrap = secp256k1 on the
  // main thread). Separate set from `seenIds` because wrap ids and rumor ids are
  // different id spaces.
  private seenWrapIds: Set<string> = new Set();
  private seenWrapOrder: string[] = [];

  // Consecutive unwrap failures per wrap id. Bounds the retry loop for a wrap
  // that fails deterministically (see releaseWrapId) without making the drop
  // permanent — cleared on every resume trigger (resetWrapRetryBudget).
  private wrapFailures: Map<string, number> = new Map();

  // Wrap ids that were released (or un-parked) and therefore need a TARGETED
  // re-fetch, because the watermark may already have advanced past them and no
  // since-query will ever ask for them again. See refetchPendingWraps().
  private pendingWrapRefetch: Set<string> = new Set();
  private refetchInFlight = false;

  // Pool recovery
  private recoveryInterval: ReturnType<typeof setInterval> | null = null;

  // Catch-up poll (delivery backbone — recovers wraps the live push dropped)
  private backfillPollInterval: ReturnType<typeof setInterval> | null = null;
  private backfillPollInFlight = false;
  private catchUpPriority: string | null = null;

  setCatchUpPriority(conversation: string): void {
    this.catchUpPriority = conversation;
  }

  private prioritizeCatchUp(messages: DecryptedMessage[]): DecryptedMessage[] {
    const key = this.catchUpPriority;
    if(!key) return messages;
    const priority: DecryptedMessage[] = [];
    const rest: DecryptedMessage[] = [];
    for(const msg of messages) {
      const groupId = getGroupIdFromRumor(msg);
      const selected = key.startsWith('group:') ? groupId === key.slice(6) : !groupId && msg.from === key;
      (selected ? priority : rest).push(msg);
    }
    return priority.concat(rest);
  }

  // Wall-clock of the last completed catch-up (startup backfill or poll tick).
  // The visible-triggered dormancy catch-up keys off this: a backgrounded PWA
  // freezes the poll timer, so on wake a stale timestamp means "the poll could
  // not have covered the gap — run one now". A fresh timestamp means the poll
  // is alive and the visible transition was a flicker — don't double-fetch.
  private lastCatchUpAt = 0;

  // Resume state for a backfill that ran out of pages before exhausting the
  // range. `backfillCursor` is the `until` to continue from next tick;
  // `backfillGapOpen` freezes the watermark meanwhile, because "caught up" is
  // not true while wraps older than the cursor remain unfetched.
  private backfillCursor: number | undefined = undefined;
  private backfillGapOpen = false;
  // In-flight startup walk (see initialize()). The catch-up poll awaits it
  // rather than racing it — they share the resume cursor.
  private startupWalk: Promise<void> | null = null;
  // Set once ANY walk has reached the bottom of the range. Until then a client
  // with no watermark has never proven it saw history, so the poll walks
  // without a lower bound instead of settling for its 90s window (#154).
  private deepWalkCompleted = false;
  // Walk hold (streamed delivery): see holdWatermarkDuring(). Each walk parks
  // the claims of the messages IT delivered in its own WalkClaim and releases
  // them after its own evidence — never a pool-wide shared maximum, which
  // would let one walk land timestamps it never fetched (#522 review).
  // Throttle for on-demand deep history pulls (scroll to the top of a chat).
  private lastOlderHistoryPullAt = 0;

  // Identity
  private publicKey: string = '';

  // History backfill
  private lastSeenTimestamp: number = 0;

  // Serializes live socket deliveries: each message's handler (and its
  // awaited store put + watermark advance) must fully complete before the
  // next live delivery starts. Without this, concurrent live messages can
  // complete out of timestamp order — t=101 finishing while t=100's
  // IndexedDB save is still in flight advances lastSeenTimestamp past an
  // unsaved row, and a tab close in that window loses t=100 permanently
  // (every replay path floors at the persisted watermark). The first
  // message starts synchronously (up to its first await) so a lone live
  // delivery behaves exactly as it did before serialization; messages
  // arriving while one is in flight queue behind it in arrival order.
  // (Backfill paths are already serialized — they await
  // handleIncomingMessage in their loops.)
  private liveDeliveryQueue: DecryptedMessage[] = [];
  private liveDeliveryRunning = false;
  // Resolves when the current pump drains — tests await this to observe
  // the serialized end state without guessing at microtask counts.
  private liveDeliveryDone: Promise<void> = Promise.resolve();

  // Subscription state
  private isSubscribedFlag: boolean = false;

  // Per-relay "has connected at least once" set. Used to distinguish the FIRST
  // connect (startup — covered by initialize()'s global backfill) from a
  // RE-connect (recovers the idle gap via backfillRelay). Keyed by relay url.
  private relayHasConnected: Set<string> = new Set();
  // Per-relay throttle for reconnect backfills (see RECONNECT_BACKFILL_MIN_INTERVAL_MS).
  private lastReconnectBackfillAt: Map<string, number> = new Map();

  // Per-relay health for flap detection / cooldown. Keyed by url so it survives
  // RelayEntry recreation across connectAll(). `cooldownUntil` is a Date.now()
  // ms deadline; while it's in the future the pool recovery sweep skips the
  // relay and its self-reconnect has been stopped via disconnect().
  private relayHealth: Map<string, {connectedAt: number; flaps: number; cooldownUntil: number; lastState: string; failedConnects: number}> = new Map();
  /**
   * Per-relay READ-BACK health (issue #359) — deliberately SEPARATE from
   * `relayHealth` above, because the two describe different illnesses and have
   * different cures:
   *
   *   relayHealth  = can we hold a SOCKET to this relay? A sick one is benched,
   *                  which DISCONNECTS it to stop its retry loop.
   *   readBackHealth = does this relay actually STORE what we publish? Jeroen's
   *                  4 bad relays connect perfectly and ACK every publish —
   *                  they are invisible to the flap machinery above. A sick one
   *                  is quarantined from WRITES ONLY and keeps its socket and
   *                  its read subscription.
   *
   * Keeping the socket is the point, not an oversight: (a) a relay that drops
   * writes may still deliver reads, and the catch-up poll keeps using it, and
   * (b) a quarantined relay is therefore a WARM SPARE — promoting it back into
   * the write set is pure bookkeeping, with no reconnect and no wait.
   */
  private readBackHealth: Map<string, ReadBackHealth> = new Map();
  // Relays announced by the below-floor liveness revive during the CURRENT
  // below-floor episode. Cleared the moment we are back at the floor, so each
  // dip logs once per relay instead of once per supervision sweep.
  private floorRevived: Set<string> = new Set();
  // Timestamps of recent connected→dropped transitions across the whole pool,
  // for correlated-drop (network event) detection. Pruned to the window above.
  // Keyed by url: ONE relay dropping repeatedly is a sick relay, not a network
  // event — only DISTINCT relays dropping together qualify.
  private recentDrops: Array<{url: string; t: number}> = [];
  // Same idea for FAILED DIALS: a frozen-tab wake redials every relay into a
  // radio that isn't up yet, so all of them fail inside the same seconds.
  // Benching them as "individually unreachable" manufactures the all-red
  // "Reconnecting..." outage — DISTINCT relays failing together = network event.
  // `charged` marks failures that actually consumed a failover strike before
  // correlation was provable, so a later-established network event can refund
  // exactly those strikes (and no more) — see trackRelayHealth.
  private recentDialFailures: Array<{url: string; t: number; charged: boolean}> = [];
  // Failover benches handed out inside the current correlation window, with
  // the strike count as it stood AT bench time. A bench given to relay #1 or
  // #2 of what turns out to be a network event was earned on strikes that get
  // refunded, so the bench itself must be undone too.
  private recentFailoverBenches: Array<{url: string; t: number; prevFailedConnects: number}> = [];

  // Enable/disable per-relay (Phase 3)
  private enabled: Map<string, boolean> = new Map();

  // Connection supervisor. `activeUrls` is the set of relays we currently hold
  // (or are dialing) an open socket to — capped at `maxActiveRelays`. Everything
  // configured but not in this set is on standby (no socket). A relay is removed
  // from activeUrls when it's benched (flap cooldown or repeated connect
  // failure), which frees a slot for `superviseConnections()` to fill from
  // standby. This is the "connect to a few, swap on failure" model.
  private activeUrls: Set<string> = new Set();
  private maxActiveRelays: number;
  private dialStaggerMs: number;
  // Pending staggered-dial timers, cleared on disconnect so a deferred open
  // can't resurrect a socket after teardown.
  private dialTimers: Set<ReturnType<typeof setTimeout>> = new Set();

  // ─── Idle transport (Phase 1 / issue #125) ────────────────────
  // Opt-in (see RelayPoolOptions.idleTransport). When idle, we close every
  // socket and heartbeat with one-shot REQs instead of holding a socket open.
  private idleTransportEnabled = false;
  private idleController: IdleTransportController | null = null;
  // Notified on every ACTIVE⇄IDLE transition so higher layers (the WebRTC mesh)
  // can follow the transport's activity state instead of re-deriving it.
  private onTransportModeChange: ((mode: TransportMode) => void) | null = null;
  // While gated, superviseConnections() is a no-op: nothing auto-redials, so the
  // pool can sit at zero sockets without the supervisor fighting to reopen them.
  private idleGated = false;
  // Palm-Pilot resume bookkeeping (see hardResetSockets): reconnect backfills
  // are suppressed until this timestamp, and an idle resume that ran within
  // RESUME_RACE_GUARD_MS voids a hard reset for the same transition.
  private suppressReconnectBackfillUntil = 0;
  private lastResumeFromIdleAt = 0;
  // OFFLINE GATE (dial-storm fix). While the device is known-offline the
  // supervisor refuses to dial and ONE slow probe stands in for the whole
  // outage; the 'online' trigger coalesces a connectivity-flap cluster into a
  // single redial wave. Observed without this: 300+ failed dials/minute during
  // a hard outage, and stacked all-relay waves on every flap of the return
  // (each flap re-ran resetRelayCooldowns + a full re-supervise).
  private offlineProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private onlineWaveTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly ONLINE_WAVE_DEBOUNCE_MS = 5_000;
  // Wake-latency breadcrumbs (set by hardResetSockets / resumeFromIdle): elapsed
  // to the first relay socket coming back live, and to the first post-resume
  // chat message delivery. 0 means no resume in flight or already logged.
  private resumeConnectAt = 0;
  private resumeDeliverAt = 0;
  // True for the duration of an ATOMIC teardown (hardResetSockets, pool
  // .disconnect). The real NostrRelay.disconnect() synchronously fires
  // onStateChange('disconnected'), which re-enters superviseConnections()
  // while activeUrls still holds the relay being killed — scheduling dials
  // that outlive the teardown and duplicate the intended post-reset set
  // (duplicate identity decrypts, wake-time dial churn). superviseConnections()
  // is a no-op while this is set; each teardown dials exactly what it wants
  // once it is done.
  private teardownInFlight = false;
  // Guard + bookkeeping for the ephemeral sockets an idle tick opens.
  private idleTickInFlight = false;
  private idleTickUrls: Set<string> = new Set();
  // Monotonic count of NEW chat messages actually dispatched (post-dedup,
  // post-control-envelope). An idle tick compares this before/after to tell
  // whether it delivered anything, which is the "wake up" signal.
  private deliveredMessageCount = 0;
  private static readonly IDLE_TICK_RELAY_COUNT = 3;
  private static readonly IDLE_TICK_CONNECT_TIMEOUT_MS = 6_000;

  // Identity key for NIP-65 signing
  private privateKeyBytes: Uint8Array | null = null;
  private _preloadedIdentity?: { publicKey: string; privateKeyHex: string };

  // Debounced state notification — batches multiple relay state changes into
  // a single dispatch cycle so 5 relays reconnecting don't fire 5+ DOM updates
  // in quick succession.
  private notifyStateChangeTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly STATE_DEBOUNCE_MS = 200;

  // Resume-trigger handlers — named arrow fields so the reference is stable
  // across add/removeEventListener calls. Arrow fields bind `this` at
  // construction time, so no .bind() needed (and .bind() would create a new
  // function on each call, breaking removeEventListener).
  private onVisibilityChange = (): void => {
    if(typeof document !== 'undefined' && document.visibilityState === 'visible') {
      this.resetWrapRetryBudget();
      // PALM-PILOT RESUME. A page can only become visible by having been hidden,
      // and a hidden page's sockets are dead the moment the OS wants them dead —
      // a locked phone kills every WebSocket immediately, while the JS timers
      // that would have noticed (the idle controller's hidden-grace teardown)
      // are suspended and never fire. The page therefore resumes in ACTIVE mode
      // holding sockets the OS murdered silently: instances still report
      // 'connected', superviseConnections() trusts that state and redials
      // nothing, and the app sits behind a permanent "Reconnecting" banner until
      // the user kills it. So we do NOT try to resurrect anything: returning to
      // the foreground tears every socket down and dials fresh ones (see
      // hardResetSockets). Catch-up is incremental, exactly as designed — no
      // burst: fresh sockets re-arm the live REQ with a `since` watermark, the
      // 15s catch-up poll resumes on its own, and reset-redial backfills are
      // suppressed for a short window (RESUME_BACKFILL_SUPPRESSION_MS) so the
      // reset cannot re-create the wake black screen.
      this.hardResetSockets('visibility-resume');
    }
  };

  private onOnline = (): void => {
    this.resetWrapRetryBudget();
    // DEBOUNCED redial wave. A radio coming back flaps: the observed return
    // flipped CONNECTION_NONE → WIFI in 200µs alongside repeated IP churn and
    // IPv6 temp-address changes, and every 'online' used to fire an immediate
    // resetRelayCooldowns() + full re-supervise, stacking one all-relay dial
    // wave per flap. Trailing-edge the trigger 5s so a flap cluster collapses
    // into ONE coordinated wave, 5s after the last event.
    if(this.onlineWaveTimer !== null) {
      clearTimeout(this.onlineWaveTimer);
    }
    // The offline probe would only run this same recovery: cancel it so the
    // wave can't double-fire (probe + debounce) on a clean return.
    if(this.offlineProbeTimer !== null) {
      clearTimeout(this.offlineProbeTimer);
      this.offlineProbeTimer = null;
    }
    this.onlineWaveTimer = setTimeout(() => {
      this.onlineWaveTimer = null;
      this.resetRelayCooldowns();
    }, NostrRelayPool.ONLINE_WAVE_DEBOUNCE_MS);
  };

  /**
   * Single-flight slow probe standing in for the supervisor during an outage.
   * Re-arms every OFFLINE_RETRY_PROBE_MS while still offline, and once the
   * network is back runs the same fresh-network-context recovery the 'online'
   * trigger does; some platforms return to the network without firing
   * 'online', and the pool must not sit socket-less waiting for an event that
   * may never come.
   */
  private armOfflineProbe(): void {
    if(this.offlineProbeTimer !== null) return; // single-flight
    this.offlineProbeTimer = setTimeout(() => {
      this.offlineProbeTimer = null;
      if(isNetworkOffline()) {
        this.armOfflineProbe();
        return;
      }
      // Same recovery as the 'online' trigger — routed THROUGH it so a late
      // 'online' landing inside the debounce window coalesces into ONE wave
      // (probe + event can no longer double-fire) and the wrap-retry budget
      // resets on both paths alike (Lena, #212).
      this.onOnline();
    }, OFFLINE_RETRY_PROBE_MS);
  }

  /**
   * Fresh network context = clean slate for relay health. Called on the resume
   * triggers (visibilitychange -> visible, online): the environment that made
   * sockets flap (frozen tab, dead radio, captive portal) has plausibly healed,
   * so a cooling-down relay deserves immediate re-evaluation rather than
   * serving out a cooldown it earned on the PREVIOUS network. Clears cooldowns
   * and flap/failover streaks, then re-supervises right away so benched relays
   * rejoin the active set now instead of at the next recovery sweep.
   */
  private resetRelayCooldowns(): void {
    const now = Date.now();
    let cleared = 0;
    for(const health of this.relayHealth.values()) {
      if(health.cooldownUntil > now) cleared++;
      health.cooldownUntil = 0;
      health.flaps = 0;
      health.failedConnects = 0;
    }
    this.recentDrops = [];
    this.recentDialFailures = [];
    this.recentFailoverBenches = [];
    // Instance-level clean slate: a wake into a still-dead radio burns the
    // relay's 6-attempt budget in seconds and parks it in the 10-minute
    // bad-relay cooldown — earned on a network that no longer exists. Reset
    // each instance's backoff (cancelling any pending 10-min retry timer) and
    // re-dial the mid-reconnect ones now.
    for(const entry of this.relayEntries) {
      entry.instance.resetReconnectBackoff();
    }
    if(cleared > 0) {
      this.log('[NostrRelayPool] resume: cleared', cleared, 'relay cooldown(s)');
    }
    void this.superviseConnections();
  }

  constructor(options: RelayPoolOptions) {
    this.log = logger('NostrRelayPool');
    this.configs = options.relays ? [...options.relays] : [];
    // No-op primary unless a real consumer registered at construction; shared-
    // pool consumers attach later via setOnMessage / addOnMessageListener.
    this.onMessageCb = options.onMessage ?? (() => {});
    this._primaryAttached = options.onMessage != null;
    this.onStateChangeCb = options.onStateChange;
    this._preloadedIdentity = options.preloadedIdentity;
    // Default: connect to EVERY relay (Infinity). A finite cap is opt-in (tests).
    this.maxActiveRelays = options.maxActiveRelays != null ?
      Math.max(1, options.maxActiveRelays) :
      Number.POSITIVE_INFINITY;
    this.dialStaggerMs = Math.max(0, options.dialStaggerMs ?? 0);
    this.idleTransportEnabled = options.idleTransport === true;
    this.onTransportModeChange = options.onTransportMode ?? null;
  }

  // ─── Callback setters (for DI / test path) ─────────────────────

  setOnMessage(cb: ((msg: DecryptedMessage) => void | Promise<void>) | null): void {
    this.onMessageCb = cb ?? (() => {});
    this._primaryAttached = cb != null;
    if(cb) this.drainUndelivered();
  }

  setOnStateChange(cb: (connectedCount: number, totalCount: number) => void): void {
    this.onStateChangeCb = cb;
  }

  /**
   * Register an ADDITIONAL state-change listener without displacing the primary
   * `onStateChangeCb` (which chat-api owns). Used by device-sync to re-advertise
   * its digest the moment connectivity is restored. Fires on the same debounced
   * flush as the primary callback.
   */
  addStateChangeListener(cb: (connectedCount: number, totalCount: number, eligibleCount: number) => void): void {
    this._stateChangeListeners.push(cb);
  }

  /**
   * Drop a listener registered via `addStateChangeListener`. The pool outlives its
   * subscribers (device-sync is torn down and re-inited on every account switch),
   * so registration has to be reversible or stale callbacks accumulate here.
   */
  removeStateChangeListener(cb: (connectedCount: number, totalCount: number, eligibleCount: number) => void): void {
    const i = this._stateChangeListeners.indexOf(cb);
    if(i !== -1) this._stateChangeListeners.splice(i, 1);
  }
  private _stateChangeListeners: Array<(connectedCount: number, totalCount: number, eligibleCount: number) => void> = [];

  /**
   * Register an ADDITIONAL message listener (#257 shared transport). The
   * primary `onMessageCb` and every listener receive each decrypted message
   * exactly once per socket delivery. Reversible like the state listeners —
   * the shared pool outlives its consumers, so a consumer that tears down
   * (ChatAPI destroy) must detach or its callback keeps firing.
   */
  addOnMessageListener(cb: (msg: DecryptedMessage) => void | Promise<void>): void {
    this._onMessageListeners.push(cb);
    this.drainUndelivered();
  }

  removeOnMessageListener(cb: (msg: DecryptedMessage) => void | Promise<void>): void {
    const i = this._onMessageListeners.indexOf(cb);
    if(i !== -1) this._onMessageListeners.splice(i, 1);
  }

  /**
   * Register the receipt consumer. Pass `null` to UNWIRE — consumers whose
   * lifetime is shorter than the shared pool's detach here so a replayed
   * receipt cannot reach a stale handler (mirrors `setOnDigest`).
   */
  setOnReceipt(cb: ((receipt: {eventId: string; type: 'delivery' | 'read'; from: string}) => void) | null): void {
    this._onReceiptCb = cb ?? undefined;
  }

  /**
   * Register a callback for plaintext non-giftwrap events (kind-7 reactions,
   * kind-5 deletes). The pool dedupes by `event.id` just like gift-wrap
   * messages, so callers receive each event at most once across all relays.
   */
  /**
   * Register the plaintext non-giftwrap consumer (kind-7 reactions, kind-5
   * deletes). Pass `null` to UNWIRE (mirrors `setOnDigest`).
   */
  setOnRawEvent(cb: ((event: NostrEvent) => void) | null): void {
    this._onRawEventCb = cb ?? undefined;
    if(cb) {
      this.drainUndeliveredRaw();
    }
  }

  private _onReceiptCb?: (receipt: {eventId: string; type: 'delivery' | 'read'; from: string}) => void;
  private _onRawEventCb?: (event: NostrEvent) => void;
  private _onPresenceCb?: (presence: {type: 'ping' | 'pong'; from: string; nonce: string}) => void;
  private _onDigestCb?: (digest: {deviceId: string; conv: string; count: number; latestId: string; sentAt?: number}) => void;
  private _onSyncReqCb?: (req: {deviceId: string; targetId: string; conv: string; haveIds: string[]; recentOnly?: boolean; limit?: number; sentAt?: number}) => void;
  private _onSyncResCb?: (res: {deviceId: string; targetId: string; conv: string; rows: unknown[]; seq: number; last: boolean; sentAt?: number}) => void;

  /**
   * Register a callback for presence PING / PONG control envelopes. These ride
   * the SAME kind-1059 gift-wrap path as real messages (so a returned pong
   * proves the actual delivery path is alive, not a side-channel), but they are
   * intercepted in `handleIncomingMessage` and NEVER surfaced as chat bubbles.
   * The pool's normal rumor-id dedup applies, so each ping/pong fires once.
   */
  setOnPresence(cb: ((presence: {type: 'ping' | 'pong'; from: string; nonce: string}) => void) | null): void {
    this._onPresenceCb = cb ?? undefined;
    if(cb) this.drainUndelivered();
  }

  /**
   * Register the ACTIVE⇄IDLE transport-mode consumer (the WebRTC mesh follows
   * the transport's activity state). Pass `null` to UNWIRE. Setter exists so a
   * consumer of the SHARED pool can wire this after construction (#257).
   */
  setOnTransportMode(cb: ((mode: TransportMode) => void) | null): void {
    this.onTransportModeChange = cb ?? null;
  }

  /**
   * Register a callback for device-sync DIGEST control envelopes. Unlike presence
   * (which targets a peer), a digest is SELF-addressed: a device advertises "for
   * conversation X I hold `count` messages, newest is `latestId`" so our OWN other
   * devices can detect they're behind and pull the gap. Rides the kind-1059
   * gift-wrap path (private, repeats like the typing pulse so a late-connecting
   * device catches the next beat) and is intercepted before ever becoming a bubble.
   * Only fires for digests authored by us (our other device); our own echo is
   * filtered out by deviceId inside the device-sync module.
   *
   * `sentAt` is the AUTHORING device's wall-clock (ms) taken from the envelope
   * payload. Control envelopes are STORED gift-wraps, so a reconnecting device
   * replays the entire backlog of them — `sentAt` is what lets the device-sync
   * module tell a live pulse from a replayed one and drop the latter.
   *
   * Pass `null` to UNWIRE — device-sync does this on destroy, so a control envelope
   * replayed after logout has nothing to run instead of reaching a stale handler.
   */
  setOnDigest(cb: ((digest: {deviceId: string; conv: string; count: number; latestId: string; sentAt?: number}) => void) | null): void {
    this._onDigestCb = cb ?? undefined;
    if(cb) this.drainUndelivered();
  }

  /**
   * Register a callback for device-sync REQUEST envelopes (a behind device asking
   * a fuller device for the rows it's missing). Self-authored like the digest, so
   * only fires for msg.from === self; the device-sync module ignores requests not
   * targeted at its own deviceId. Pass `null` to unwire (see `setOnDigest`).
   */
  setOnSyncRequest(cb: ((req: {deviceId: string; targetId: string; conv: string; haveIds: string[]; recentOnly?: boolean; limit?: number; sentAt?: number}) => void) | null): void {
    this._onSyncReqCb = cb ?? undefined;
    if(cb) this.drainUndelivered();
  }

  /**
   * Register a callback for device-sync RESPONSE envelopes (the fuller device
   * returning the missing rows). Self-authored; the device-sync module ingests
   * only responses targeted at its own deviceId, strict-union. Pass `null` to unwire
   * (see `setOnDigest`).
   */
  setOnSyncResponse(cb: ((res: {deviceId: string; targetId: string; conv: string; rows: unknown[]; seq: number; last: boolean; sentAt?: number}) => void) | null): void {
    this._onSyncResCb = cb ?? undefined;
    if(cb) this.drainUndelivered();
  }

  /**
   * Publish a SELF-addressed device-sync digest for one conversation. Wraps the
   * envelope `{type:'device-digest', ...}` to our OWN pubkey so it reaches our
   * other devices' `#p == self` subscription (never the peer). Best-effort: a
   * digest is advisory — a dropped one is re-sent on the next pulse.
   */
  async publishSelfDigest(payload: {deviceId: string; conv: string; count: number; latestId: string}): Promise<void> {
    await this.publishSelfControl({
      type: 'device-digest',
      deviceId: payload.deviceId,
      conv: payload.conv,
      count: payload.count,
      latestId: payload.latestId
    });
  }

  /**
   * Device-sync REQUEST: "I'm behind on conversation `conv`; here are the eventIds
   * I already hold (`haveIds`). Whichever of my devices is `targetId`, send me the
   * rows I'm missing." Self-addressed like the digest, so only our own devices see
   * it. Best-effort — a dropped request is re-issued on the next digest/typing edge.
   */
  async publishSyncRequest(payload: {deviceId: string; targetId: string; conv: string; haveIds: string[]; recentOnly?: boolean; limit?: number}): Promise<void> {
    await this.publishSelfControl({
      type: 'device-sync-req',
      deviceId: payload.deviceId,
      targetId: payload.targetId,
      conv: payload.conv,
      haveIds: payload.haveIds,
      // Optional: bound the reconcile to the last `limit` rows of the conversation
      // (used by the sync-before-render barrier so an incoming message waits on a
      // cheap recent catch-up, never a full-history pull).
      ...(payload.recentOnly ? {recentOnly: true} : {}),
      ...(typeof payload.limit === 'number' ? {limit: payload.limit} : {})
    });
  }

  /**
   * Device-sync RESPONSE: the fuller device answers a request with the full rows
   * the requester was missing, chunked (`seq`/`last`) so a big backlog doesn't
   * exceed one gift-wrap. Self-addressed; `targetId` is the requesting device.
   */
  async publishSyncResponse(payload: {deviceId: string; targetId: string; conv: string; rows: unknown[]; seq: number; last: boolean}): Promise<void> {
    await this.publishSelfControl({
      type: 'device-sync-res',
      deviceId: payload.deviceId,
      targetId: payload.targetId,
      conv: payload.conv,
      rows: payload.rows,
      seq: payload.seq,
      last: payload.last
    });
  }

  /**
   * Wrap a control envelope to our OWN pubkey (both NIP-17 wraps are p-tagged to
   * us; we publish the self wrap) and fan it out to every enabled write relay.
   * Shared by all self-addressed device-sync envelopes (digest / request /
   * response). Best-effort per relay — these are advisory and re-sent on retry.
   */
  private async publishSelfControl(envelope: Record<string, unknown>): Promise<void> {
    if(!this.privateKeyBytes) return;
    const payload = JSON.stringify({...envelope, timestamp: Date.now()});

    let selfWrap: NostrEvent | undefined;
    try {
      const {wraps} = wrapNip17Message(this.privateKeyBytes, this.publicKey, payload);
      selfWrap = (wraps[1] ?? wraps[0]) as unknown as NostrEvent;
    } catch(err) {
      this.log.debug('[NostrRelayPool] self-control wrap failed:', err);
      return;
    }
    if(!selfWrap) return;

    // Write set minus read-back-quarantined relays, floor of 3 (issue #359).
    const writeEntries = this.writeEntries();
    for(const entry of writeEntries) {
      try {
        entry.instance.publishRawEvent(selfWrap);
      } catch{
        // best-effort per relay; device-sync control envelopes are advisory
      }
    }
  }

  /**
   * Get the private key bytes (for delivery tracker gift-wrap signing).
   * Returns null if not initialized.
   */
  getPrivateKey(): Uint8Array | null {
    return this.privateKeyBytes;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────

  /**
   * Resolve once a running initialize() has settled. Relay entries exist
   * only from then on, so whenSubscribed() asked any earlier answers false at
   * once instead of waiting for a relay. Never starts the initialization
   * itself (resolves at once when none is running) and never rejects.
   */
  whenInitialized(): Promise<void> {
    const running = this._initializePromise;
    return running ? running.then(() => {}, () => {}) : Promise.resolve();
  }

  /**
   * Single-flight (#257): initialize() is called from several "ensure the
   * transport is up" paths (connect, lazy publish, query). On a SHARED pool
   * those must not re-run startup — a second startBackfillPoll/startRecovery
   * would double the timers and walk history twice. The first caller runs the
   * startup; everyone else awaits the same promise. disconnect() clears the
   * memo so a disposed pool can be initialized again.
   */
  async initialize(): Promise<void> {
    if(!this._initializePromise) {
      this._initializePromise = this.runInitialize();
    }
    try {
      await this._initializePromise;
    } catch(err) {
      this._initializePromise = null;
      throw err;
    }
  }

  /**
   * Load the transport identity: pre-decrypted keys when provided (avoids
   * redundant PBKDF2 on cold start — onboarding already did this work ~100ms
   * earlier), otherwise decrypted from the encrypted store (key-storage).
   * Shared by runInitialize() and reloadIdentity() (#262). Permissive: a
   * partial or failed load leaves whatever state was already there (boot
   * behaviour). The STRICT staged variant is readIdentity(); reloadIdentity()
   * uses that so a switch can never half-apply.
   */
  private async loadIdentity(preloaded?: {publicKey: string; privateKeyHex: string}): Promise<void> {
    const staged = await this.readIdentity(preloaded);
    if(staged) {
      this.publicKey = staged.publicKey;
      if(staged.privateKeyBytes) {
        this.privateKeyBytes = staged.privateKeyBytes;
      }
    }
  }

  /**
   * STAGED identity read — resolves the replacement identity (or null when
   * there is none to be had) WITHOUT touching any live state. `privateKeyBytes`
   * is null for a partial identity (public key only). Errors are swallowed to
   * null: callers decide what a missing identity means.
   */
  private async readIdentity(preloaded?: {publicKey: string; privateKeyHex: string}): Promise<{publicKey: string, privateKeyBytes: Uint8Array | null} | null> {
    if(preloaded) {
      let bytes: Uint8Array | null = null;
      if(preloaded.privateKeyHex && preloaded.privateKeyHex.length === 64) {
        const {hexToBytes: h2b} = await import('@noble/secp256k1').then(m => m.etc);
        bytes = h2b(preloaded.privateKeyHex);
      }
      return {publicKey: preloaded.publicKey, privateKeyBytes: bytes};
    }
    // Load identity from encrypted store (key-storage)
    try {
      const record = await loadEncryptedIdentity();
      if(record) {
        const browserKey = await loadBrowserKey();
        if(browserKey) {
          const {seed, nsec} = await decryptKeys(record.iv, record.encryptedKeys, browserKey);
          const identity = importStoredAccount({seed, nsec}, record.npub);
          let bytes: Uint8Array | null = null;
          if(identity.privateKey && identity.privateKey.length === 64) {
            const {hexToBytes: h2b} = await import('@noble/secp256k1').then(m => m.etc);
            bytes = h2b(identity.privateKey);
          }
          return {publicKey: identity.publicKey, privateKeyBytes: bytes};
        } else {
          this.log.warn('[NostrRelayPool] no browser key — cannot decrypt identity');
        }
      }
    } catch(err) {
      this.log.warn('[NostrRelayPool] failed to load encrypted identity:', err);
    }
    return null;
  }

  /**
   * Replace the transport identity — the account-switch / logout reload path
   * (#262). The shared pool loads its identity ONCE per context and the bridge
   * never releases its handle, so an account switch MUST call this or the old
   * account's keys keep driving the transport (signing, AUTH, unwrap, '#p'
   * filters).
   *
   * The replacement is STAGED first and committed atomically only on complete
   * success (a usable key): the pool keys are swapped and every live relay
   * instance gets the new keys (setIdentity also re-arms its live '#p' REQ on
   * the new pubkey). On an empty or failed load nothing is half-applied:
   * clearIdentity() runs FIRST so pool and relay instances agree the
   * transport is identity-less, then the failure is thrown to the caller —
   * a failed switch is never silent.
   */
  async reloadIdentity(preloaded?: {publicKey: string; privateKeyHex: string}): Promise<void> {
    const staged = await this.readIdentity(preloaded);
    if(!staged || !staged.privateKeyBytes) {
      this.clearIdentity();
      throw new Error('reloadIdentity: no usable identity to load');
    }
    if(this.privateKeyBytes) {
      this.privateKeyBytes.fill(0);
    }
    this.privateKeyBytes = staged.privateKeyBytes;
    this.publicKey = staged.publicKey;
    for(const entry of this.relayEntries) {
      entry.instance.setIdentity?.({publicKey: this.publicKey, privateKey: this.privateKeyBytes});
    }
  }

  /**
   * Explicit identity teardown — the logout path (#262). Zeroes the pool's
   * key copies and clears EVERY live relay instance (its key copies go too,
   * and its live '#p' REQ is dropped). Safe to call in any state.
   */
  clearIdentity(): void {
    if(this.privateKeyBytes) {
      this.privateKeyBytes.fill(0);
      this.privateKeyBytes = null;
    }
    this.publicKey = '';
    for(const entry of this.relayEntries) {
      entry.instance.clearIdentity?.();
    }
  }

  private async runInitialize(): Promise<void> {
    this.log('[NostrRelayPool] initializing');

    this.registerResumeTriggers();

    await this.loadIdentity(this._preloadedIdentity);
    this._preloadedIdentity = undefined; // free the reference

    // Load relay config from IndexedDB if none provided
    if(this.configs.length === 0) {
      const stored = await this.loadRelayConfig();
      this.configs = stored.length > 0 ? stored : [...DEFAULT_RELAYS];
    }

    // Pre-warm the v2 symmetric key caches for every known peer. Ephemeral
    // envelope signing means event.pubkey is a throwaway key, so we cannot
    // derive the symmetric key from the event alone; the caches MUST be warmed
    // per-peer at startup. The unwrap worker (its own isolate, its own empty
    // cache) is told before any relay is dialed and queues every unwrap behind
    // its warm; the main thread's fallback copy is derived when first needed
    // (see warmV2KeyCache). Failures are swallowed so a store/identity
    // quirk never blocks connectivity.
    await this.warmV2KeyCache();

    // Load lastSeenTimestamp
    const storedTs = localStorage.getItem(LS_LAST_SEEN_KEY);
    if(storedTs) {
      this.lastSeenTimestamp = parseInt(storedTs, 10) || 0;
    }

    // Restore an unfinished walk. `backfillCursor` / `backfillGapOpen` used to
    // be memory-only while the watermark was persisted, so closing the tab
    // mid-drain (or a PWA the OS reaped while backgrounded) came back up
    // "caught up": the freeze was gone, the resume cursor was gone, and the
    // next live message dragged the watermark past the tail nobody had
    // fetched. Every replay path floors at that watermark, so the backlog
    // below it was then unreachable by all of them.
    this.restoreGapState();

    // Connect all relays
    await this.connectAll();

    // Flush any NIP-65 request that was queued before initialization
    // (happens on the Tor-first startup path, where publishNip65 is
    // called while we are still waiting for the circuit to settle).
    if(this._pendingNip65PrivateKey) {
      const pk = this._pendingNip65PrivateKey;
      this._pendingNip65PrivateKey = null;
      this._publishNip65Now(pk);
    }

    // History backfill — on EVERY boot, including a cold profile.
    //
    // This used to be gated on `lastSeenTimestamp > 0`, which skipped the deep
    // walk in exactly the case that needs it: a fresh device on a months-old
    // account has no watermark, so it never walked history at all. The live REQ
    // then set the watermark to TODAY, and since every replay path floors at the
    // watermark, everything older became unreachable — a client holding one day
    // of messages, reporting "caught up" (#154).
    //
    // Not awaited: on a cold profile this is a full-history paged walk, and
    // nothing above depends on it. Blocking initialize() would hold up the live
    // subscription behind a drain that is designed to run in the background and
    // resume across ticks.
    this.startupWalk = this.backfill().finally(() => {
      this.startupWalk = null;
    });

    // Start pool recovery
    this.startRecovery();

    // Start the catch-up poll — the delivery backbone that no longer relies on
    // relays pushing live events reliably.
    this.startBackfillPoll();

    // Phase 1 idle transport (#125): once connected (ACTIVE), hand socket
    // lifecycle to the idle controller so we stop holding a socket open while
    // idle. No-op unless opted in via options.idleTransport.
    this.startIdleTransport();
  }

  /**
   * Pre-derive + cache v2 AES-256-GCM symmetric keys for every known peer.
   *
   * Known peers are recovered from the message store's conversation IDs
   * (`<pkA>:<pkB>` sorted pairs) — each conversation's non-own pubkey is a
   * peer we may receive a v2 gift-wrap from. Best-effort: a store/identity
   * quirk never blocks connectivity (the cache also warms lazily on first
   * encrypt/decrypt per peer).
   */
  private async warmV2KeyCache(): Promise<void> {
    if(!this.privateKeyBytes || !this.publicKey) return;
    try {
      const conversationIds = await getMessageStore().getAllConversationIds();
      const peerPubkeys = new Set<string>();
      for(const convId of conversationIds) {
        const [a, b] = convId.split(':');
        if(a && a !== this.publicKey) peerPubkeys.add(a);
        if(b && b !== this.publicKey) peerPubkeys.add(b);
      }
      if(peerPubkeys.size === 0) return;
      const peers = [...peerPubkeys];
      // Warm BOTH caches: the unwrap worker's AND the main thread's (for the
      // sync-fallback path). The worker cache is the one that keeps cold-load
      // backfill crypto off the main thread — without it every v2 unwrap bounces
      // back to a synchronous main-thread unwrapV2 and freezes the UI. It goes
      // first: it derives off the main thread and the worker queues every
      // unwrap behind it.
      getNostrUnwrapClient().warm(this.privateKeyBytes, peers);
      // The main thread's copy backs only the fallback (worker timeout, no
      // worker): derived the first time a fallback unwrap needs it.
      deferSymmetricKeyWarm(this.privateKeyBytes, peers);
    } catch(err) {
      this.log.warn('[NostrRelayPool] warmV2KeyCache failed (non-fatal):', err);
    }
  }

  disconnect(): void {
    this.log('[NostrRelayPool] disconnecting all relays');

    // Clear the initialize() memo — a disposed pool must be able to start up
    // again if someone re-initializes it (test/DI paths).
    this._initializePromise = null;

    // Atomic teardown (see teardownInFlight): every instance.disconnect() in
    // the loop below synchronously fires onStateChange('disconnected'), which
    // re-enters superviseConnections() mid-loop and re-dials the relays being
    // destroyed. The pool is dead after this — the flag stays set.
    this.teardownInFlight = true;

    // Tear down the idle controller first so no pending tick/inactivity timer
    // fires a suspend/resume against a pool that's being destroyed.
    if(this.idleController) {
      this.idleController.destroy();
      this.idleController = null;
    }
    this.idleGated = false;

    // Zero + null the private key bytes FIRST, before any other cleanup.
    // A later step could suspend (indexedDB, fetch) and leave the key
    // material alive in memory for an attacker to scrape via debugger /
    // heap inspection. `Uint8Array.fill(0)` overwrites the underlying
    // ArrayBuffer in place; assigning null drops the reference so the
    // next GC reclaims the backing memory.
    if(this.privateKeyBytes) {
      this.privateKeyBytes.fill(0);
      this.privateKeyBytes = null;
    }
    // Also drop any pending NIP-65 replay key — same reason.
    if(this._pendingNip65PrivateKey) {
      this._pendingNip65PrivateKey.fill(0);
      this._pendingNip65PrivateKey = null;
    }

    if(this.recoveryInterval) {
      clearInterval(this.recoveryInterval);
      this.recoveryInterval = null;
    }

    if(this.backfillPollInterval) {
      clearInterval(this.backfillPollInterval);
      this.backfillPollInterval = null;
    }

    for(const timer of this.dialTimers) {
      clearTimeout(timer);
    }
    this.dialTimers.clear();

    if(this.offlineProbeTimer) {
      clearTimeout(this.offlineProbeTimer);
      this.offlineProbeTimer = null;
    }
    if(this.onlineWaveTimer) {
      clearTimeout(this.onlineWaveTimer);
      this.onlineWaveTimer = null;
    }

    for(const entry of this.relayEntries) {
      entry.instance.disconnect();
    }

    // Remove resume-trigger listeners so a disconnected pool stops
    // responding to tab-foreground / network-online events. Guarded by
    // the flag so double-disconnect or pre-register disconnect is a no-op.
    if(this.resumeTriggersRegistered) {
      if(typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
      }
      if(typeof window !== 'undefined') {
        window.removeEventListener('online', this.onOnline);
      }
      this.resumeTriggersRegistered = false;
    }

    this.relayEntries = [];
    this.activeUrls.clear();
    this.isSubscribedFlag = false;
  }

  // ─── Messaging ─────────────────────────────────────────────────

  async publish(
    recipientPubkey: string,
    plaintext: string,
    replyTo?: {eventId: string; relayUrl?: string},
    // `selfCopy: false` publishes the recipient wrap only. Set for a vault
    // secret (vault-secret.ts): our other devices must never receive the value,
    // because an older app there stores and shows an unknown envelope as text.
    opts: {selfCopy?: boolean} = {}
  ): Promise<PublishResult> {
    const successes: string[] = [];
    const failures: {url: string; error: string}[] = [];

    // Sending is activity: wake to ACTIVE if we were idle so sockets reopen for
    // this publish (and its live reply). Until they finish reconnecting, the
    // relay-level pendingPublishes buffer holds the wrap and flushes on open, so
    // a send that races the reconnect is not dropped.
    this.noteActivity();

    // Write set minus read-back-quarantined relays, floor of 3 (issue #359).
    const writeEntries = this.writeEntries();

    // Wrap once, publish to all relays (avoids wrapping N times for N relays)
    let wraps: NostrEvent[];
    let rumorId: string | undefined;
    let rumor: UnsignedEvent | undefined;
    try {
      if(!this.privateKeyBytes) {
        // Fallback: use storeMessage on individual relays (they wrap internally).
        // Note: this path predates the replyTo plumbing — relays' own wrap path
        // does not carry the reply e-tag. Modern code always has privateKeyBytes
        // set so we never hit this in production; keep it for legacy tests only.
        const promises = writeEntries.map(async(entry) => {
          try {
            const eventId = await entry.instance.storeMessage(recipientPubkey, plaintext);
            successes.push(eventId);
          } catch(err) {
            failures.push({
              url: entry.config.url,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        });
        await Promise.all(promises);
        return {successes, failures};
      }

      const wrapped = await this.wrapForSend(recipientPubkey, plaintext, replyTo);
      // wraps[0] is the recipient copy, wraps[1] the self copy (sealAndWrapRumor).
      wraps = opts.selfCopy === false ? wrapped.wraps.slice(0, 1) : wrapped.wraps;
      rumorId = wrapped.rumorId;
      rumor = wrapped.rumor;
    } catch(err) {
      return {
        successes: [],
        failures: [{url: 'wrap', error: err instanceof Error ? err.message : String(err)}]
      };
    }

    const fanOut = this.publishWraps(wraps, writeEntries);
    return {successes: fanOut.successes, failures: fanOut.failures, rumorId, wraps, rumor};
  }

  /**
   * Build the gift-wraps (recipient + self) for a message WITHOUT publishing
   * them. `publish()` is exactly `wrapForSend` + `publishWraps`; the split exists
   * so the P2P-first send path (phantomchat#143) can hand the recipient wrap to a
   * live data channel BEFORE any relay fan-out, and can still build the wrap when
   * no relay socket is up. Throws when there is no identity key or wrapping fails.
   */
  async wrapForSend(
    recipientPubkey: string,
    plaintext: string,
    replyTo?: {eventId: string; relayUrl?: string}
  ): Promise<{wraps: NostrEvent[]; rumorId: string; rumor: UnsignedEvent}> {
    if(!this.privateKeyBytes) throw new Error('no private key available for wrap');
    const wrapped = await getNostrWrapClient().wrap(this.privateKeyBytes, recipientPubkey, plaintext, replyTo);
    return {wraps: wrapped.wraps as unknown as NostrEvent[], rumorId: wrapped.rumorId, rumor: wrapped.rumor};
  }

  /**
   * Hand already-built wraps to every write relay (minus quarantined ones, floor
   * of 3). Synchronous hand-off: `publishRawEvent` buffers while a socket is not
   * open and does not await relay OKs, so a "success" means "handed to that relay".
   */
  publishWraps(wraps: NostrEvent[], writeEntries = this.writeEntries()): {successes: string[]; failures: {url: string; error: string}[]} {
    const successes: string[] = [];
    const failures: {url: string; error: string}[] = [];
    for(const entry of writeEntries) {
      try {
        for(const wrap of wraps) {
          entry.instance.publishRawEvent(wrap);
        }
        successes.push(wraps[0]?.id || '');
      } catch(err) {
        failures.push({
          url: entry.config.url,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
    return {successes, failures};
  }

  /**
   * Ingest a gift-wrap that arrived over a DIRECT P2P transport (issue #61)
   * rather than a relay socket. The frame is a standard `["EVENT", wrap]`; the
   * caller passes the raw wrap here and we run it through the identical ingest a
   * relay-delivered event takes — the shared pre-decrypt dedup gate, NIP-17
   * unwrap, and dispatch to the registered onMessage/onReceipt/onRawEvent
   * handlers. Because the pool's dedup is keyed by the OUTER wrap id and the
   * INNER rumor id — both identical to the relay copy — whichever copy (relay or
   * P2P) arrives second is dropped for free. Any initialised relay entry works:
   * they all share this pool's dedup gate, message handler and identity. No-ops
   * (and stays silent) if the pool has no initialised relay yet. Never throws.
   */
  async ingestP2PEvent(rawEvent: NostrEvent): Promise<void> {
    try {
      if(!rawEvent || typeof rawEvent !== 'object' || !rawEvent.id) return;
      // Pick any relay whose identity is loaded (non-empty pubkey) — it can
      // unwrap. All entries share the pool-wide dedup + onMessage handler, so
      // routing through one dispatches exactly once pool-wide.
      const entry = this.relayEntries.find(e => e.instance.getPublicKey?.());
      if(!entry) return;
      await entry.instance.ingestExternalEvent(rawEvent);
    } catch(err) {
      swallowHandler('NostrRelayPool.ingestP2PEvent')(err);
    }
  }

  /**
   * Re-wrap a previously-published rumor in a FRESH outer gift-wrap and publish
   * it to all write relays. Used by the delivery-retry layer: the rumor id is
   * preserved (receiver dedups → no double message) but the outer kind-1059
   * event id is new, so relays re-forward it to an already-live subscriber —
   * which a verbatim resend of the original wrap cannot do. Returns the freshly
   * minted wraps (mainly for tests/inspection). Best-effort per relay.
   *
   * `includeSelf` also mints the self-addressed copy for our own other devices.
   * A retry must NOT set it (the self copy went out with the first publish), but
   * the FIRST relay publish of a rumor that so far only travelled over a direct
   * P2P channel must (phantomchat#143, review on #144) — otherwise that message
   * never reaches our other devices.
   */
  async rewrapAndPublish(
    recipientPubkey: string,
    rumor: UnsignedEvent,
    opts: {includeSelf?: boolean} = {}
  ): Promise<PublishResult> {
    if(!this.privateKeyBytes) {
      return {successes: [], failures: [{url: 'wrap', error: 'no private key available for re-wrap'}]};
    }

    const successes: string[] = [];
    const failures: {url: string; error: string}[] = [];

    // Use v2 re-wrap (AES-256-GCM) with fallback to legacy NIP-17.
    // wraps[0] is always the recipient copy; wraps[1] (includeSelf) the self copy.
    let wraps: NostrEvent[];
    try {
      if(opts.includeSelf) {
        const {event, selfEvent} = await rewrapV2WithSelf(this.privateKeyBytes, recipientPubkey, rumor);
        wraps = [event, selfEvent] as unknown as NostrEvent[];
      } else {
        wraps = [await rewrapV2(this.privateKeyBytes, recipientPubkey, rumor) as unknown as NostrEvent];
      }
    } catch{
      // Fallback to legacy NIP-17 re-wrap: [recipientWrap, selfWrap]
      const legacy = rewrapNip17Message(this.privateKeyBytes, recipientPubkey, rumor) as unknown as NostrEvent[];
      wraps = opts.includeSelf ? legacy : [legacy[0]];
    }

    // Write set minus read-back-quarantined relays, floor of 3 (issue #359).
    const writeEntries = this.writeEntries();
    for(const entry of writeEntries) {
      try {
        for(const wrap of wraps) {
          entry.instance.publishRawEvent(wrap);
        }
        successes.push(wraps[0].id);
      } catch(err) {
        failures.push({
          url: entry.config.url,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
    return {successes, failures, rumorId: rumor.id, wraps, rumor};
  }

  /**
   * Publish an edit message: wraps a kind 14 rumor carrying the
   * `['phantomchat-edit', originalAppMessageId]` marker tag and publishes both
   * gift-wraps (recipient + self for multi-device echo) to all write relays.
   *
   * Returns the publish result; failures are aggregated per relay just like publish().
   */
  async publishEdit(
    recipientPubkey: string,
    originalAppMessageId: string,
    newPlaintext: string
  ): Promise<PublishResult> {
    if(!this.privateKeyBytes) {
      return {
        successes: [],
        failures: [{url: 'wrap', error: 'no private key available for edit wrap'}]
      };
    }

    let wraps: NostrEvent[];
    try {
      // Use v2 (AES-256-GCM) with legacy fallback
      const v2Event = await wrapEditV2(this.privateKeyBytes, recipientPubkey, originalAppMessageId, newPlaintext);
      wraps = [v2Event] as unknown as NostrEvent[];
    } catch{
      // Fallback to legacy NIP-17 edit wrap
      try {
        wraps = wrapNip17Edit(this.privateKeyBytes, recipientPubkey, originalAppMessageId, newPlaintext) as unknown as NostrEvent[];
      } catch(err) {
        return {
          successes: [],
          failures: [{url: 'wrap', error: err instanceof Error ? err.message : String(err)}]
        };
      }
    }

    const successes: string[] = [];
    const failures: {url: string; error: string}[] = [];

    // Write set minus read-back-quarantined relays, floor of 3 (issue #359).
    const writeEntries = this.writeEntries();

    const promises = writeEntries.map(async(entry) => {
      try {
        for(const wrap of wraps) {
          entry.instance.publishRawEvent(wrap);
        }
        successes.push(wraps[0]?.id || '');
      } catch(err) {
        failures.push({
          url: entry.config.url,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    });

    await Promise.all(promises);
    return {successes, failures};
  }

  /**
   * Publish a presence PING or PONG to `recipientPubkey`. Builds the phantomchat
   * envelope `{type:'presence-ping'|'presence-pong', nonce, ...}`, NIP-17-wraps
   * it, and publishes ONLY the recipient wrap (wraps[0]) — never the self-wrap:
   * a presence probe is point-to-point, our own other devices have no use for
   * it, and skipping the self-wrap avoids us ping-ponging with ourselves. Rides
   * the kind-1059 path on purpose so a pong proves the real message path is live.
   * Best-effort: resolves even if all relays fail (presence is advisory).
   */
  async publishPresence(
    recipientPubkey: string,
    nonce: string,
    kind: 'ping' | 'pong'
  ): Promise<void> {
    if(!this.privateKeyBytes) return;
    const envelope = JSON.stringify({
      id: (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `presence-${Date.now()}`,
      from: this.publicKey,
      to: recipientPubkey,
      type: kind === 'ping' ? 'presence-ping' : 'presence-pong',
      nonce,
      content: '',
      timestamp: Date.now()
    });

    let recipientWrap: NostrEvent | undefined;
    try {
      const {wraps} = wrapNip17Message(this.privateKeyBytes, recipientPubkey, envelope);
      recipientWrap = wraps[0] as unknown as NostrEvent;
    } catch(err) {
      this.log.debug('[NostrRelayPool] presence wrap failed:', err);
      return;
    }
    if(!recipientWrap) return;

    // Write set minus read-back-quarantined relays, floor of 3 (issue #359).
    const writeEntries = this.writeEntries();
    for(const entry of writeEntries) {
      try {
        entry.instance.publishRawEvent(recipientWrap);
      } catch{
        // best-effort per relay; presence is advisory
      }
    }
  }

  /**
   * Publish a pre-signed event to all write-enabled relays.
   * Used for publishing pre-built gift-wrap events.
   */
  async publishRawEvent(event: NostrEvent): Promise<PublishResult> {
    // Sending is activity (same as publish()): wake to ACTIVE if we were idle
    // so sockets reopen for this event. The relay-level pendingPublishes buffer
    // holds it and flushes on open, so a send that races the reconnect is not
    // dropped.
    this.noteActivity();

    const successes: string[] = [];
    const failures: {url: string; error: string}[] = [];

    // Write set minus read-back-quarantined relays, floor of 3 (issue #359).
    const writeEntries = this.writeEntries();

    for(const entry of writeEntries) {
      try {
        entry.instance.publishRawEvent(event);
        successes.push(event.id || '');
      } catch(err) {
        failures.push({
          url: entry.config.url,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    return {successes, failures};
  }

  /**
   * On-demand inbox catch-up (ChatAPI chat-open / conversation backfill): walk
   * our kind-1059 inbox on every enabled, connected read relay since `since`,
   * and DELIVER what comes back through the normal receive pump
   * (handleIncomingMessage: dedup, control-envelope routing, onMessage, watermark).
   *
   * Delivery is not optional. The relay's query path claims each outer wrap id
   * before decrypting, so a wrap returned here and then dropped is deduped away
   * on every later replay — returning results to a caller that ignores them
   * would lose the message, not merely fail to recover it.
   *
   * Same fetch-everything-first discipline as backfillRecent(): a walk that
   * truncated (page cap hit, range unexhausted) — or timed out after collecting
   * a partial page ('unknown' with messages) — raises backfillGapOpen BEFORE
   * any dispatch, so the newest message of the partial walk cannot drag the
   * watermark over wraps nobody fetched. The catch-up poll owns clearing it.
   *
   * The result is EVIDENCE, not a boolean. `completed` counts relays whose walk
   * reached the bottom of the range ('exhausted'); only that proves the range
   * was caught up. `responded` also counts truncated walks. A walk that threw,
   * timed out or was never connected ('unknown') counts toward neither — an
   * all-relays failure resolves `{completed: 0, responded: 0}`, never as success.
   */
  async catchUpInbox(since?: number): Promise<{delivered: number; completed: number; responded: number; queried: number}> {
    const readEntries = this.relayEntries.filter(e =>
      e.config.read &&
      this.enabled.get(e.config.url) !== false &&
      e.instance.getState() === 'connected'
    );

    const before = this.deliveredMessageCount;
    let completed = 0;
    let responded = 0;
    let truncated = false;
    await this.holdWatermarkDuring(async(claim) => {
      // Every relay streams its pages into the receive pump as they land; the
      // walk hold keeps the watermark still until the evidence below is in.
      const pages = await Promise.all(readEntries.map((entry) =>
        this.streamRelayWalk(entry, since, undefined, 'inbox catch-up', claim)));
      ({completed, responded, truncated} = this.tallyCatchUp(pages));
    });

    return {delivered: this.deliveredMessageCount - before, completed, responded, queried: readEntries.length};
  }

  /**
   * Evidence of one catchUpInbox pass. Raises the gap (holding the watermark)
   * when any walk ran out of pages or timed out mid-walk with partial results.
   * Called INSIDE the walk hold, so the raise lands before the hold releases
   * the watermark over the streamed messages.
   */
  private tallyCatchUp(
    pages: Array<{messages: DecryptedMessage[]; outcome?: string} | null>
  ): {completed: number; responded: number; truncated: boolean} {
    let completed = 0;
    let responded = 0;
    let truncated = false;
    for(const page of pages) {
      if(page?.outcome === 'exhausted') {
        completed++;
        responded++;
      } else if(page?.outcome === 'truncated') {
        responded++;
        truncated = true;
      } else if(page?.outcome === 'unknown' && page.messages.length > 0) {
        // A page that timed out mid-walk still hands back what it collected
        // (getMessagesPaged). Those messages are real and must be delivered, but
        // the range below them was never proven exhausted — same hazard as a
        // truncated walk, so hold the watermark before dispatch. Not counted as
        // responded: it proves nothing about the range.
        truncated = true;
      }
    }

    if(truncated && !this.backfillGapOpen) {
      this.log.warn('[NostrRelayPool] inbox catch-up unexhausted (truncated or timed out with partial results) - holding watermark until the catch-up poll closes the gap');
      this.backfillGapOpen = true;
      this.persistGapState();
    }

    return {completed, responded, truncated};
  }

  /**
   * Run one relay's paged walk, delivering each page through the receive pump
   * AS IT LANDS (newest first) instead of after every relay has answered.
   * Fetching and delivery overlap: page N+1 is in flight while page N is
   * being dispatched; delivery stays in page order within the relay.
   *
   * MUST run inside holdWatermarkDuring(): streamed delivery happens before
   * the walk's outcome is known, and only the hold stops it from advancing
   * the watermark over a range a truncated walk never finished.
   *
   * Resolves only after every page it fetched has been delivered. A relay
   * implementation that never calls `onPage` (or a page whose callback
   * failed) is covered: whatever the walk returned beyond what was streamed is
   * delivered at the end — the claim gate drops anything already seen.
   */
  private async streamRelayWalk(
    entry: RelayEntry,
    since: number | undefined,
    resumeFrom: number | undefined,
    label: string,
    claim: WalkClaim
  ): Promise<{messages: DecryptedMessage[]; outcome?: WalkOutcome; oldestReached?: number} | null> {
    let streamed = 0;
    let tail: Promise<void> = Promise.resolve();
    const deliver = (batch: DecryptedMessage[]) => {
      tail = tail.then(async() => {
        const before = this.deliveredMessageCount;
        try {
          for(const msg of this.prioritizeCatchUp(batch)) {
            await this.handleIncomingMessage(msg, claim);
          }
        } catch(err) {
          this.log.error('[NostrRelayPool]', label, 'delivery failed for:', entry.config.url, err);
        }
        // Per-page progress: the chat list converges page by page instead of
        // once at the end of the slowest relay's walk.
        this.notifyBackfillProgress(before);
      });
    };

    let page: {messages: DecryptedMessage[]; outcome?: WalkOutcome; oldestReached?: number} | null = null;
    try {
      page = await entry.instance.getMessagesPaged(since, resumeFrom, (messages) => {
        streamed += messages.length;
        deliver(messages);
      });
    } catch(err) {
      this.log.error('[NostrRelayPool]', label, 'failed for:', entry.config.url, err);
    }
    if(page && page.messages.length > streamed) {
      deliver(page.messages.slice(streamed));
    }
    await tail;
    return page;
  }

  /**
   * Run a walk (fetch + streamed delivery + evidence) with ITS claims held.
   *
   * Walks hand each page to the receive pump the moment it lands instead of
   * waiting for every relay to finish — a slow relay must not hold the chat
   * list hostage. But dispatch is what advances the watermark, and a walk's
   * outcome (exhausted / truncated / unknown) is only known at its END. So
   * the claim of every message THIS walk delivers is parked in its own
   * `claim`, and released after `work` has applied the walk's evidence —
   * only if no gap is open by then.
   *
   * That is exactly the old "evidence first, then dispatch" order, per walk:
   * - Only this walk's own messages are released, so the claim never exceeds
   *   the range this walk fetched. Live messages and other walks' messages
   *   never ride along — they follow their own rule (live: advance unless a
   *   gap is open; other walks: their own release).
   * - Overlapping walks release independently: a truncated walk that ends
   *   with the gap open discards its claims, exactly as the old code
   *   dispatched them without advancing; a later exhausting walk can't
   *   resurrect them.
   *
   * `work` MUST apply its walk evidence before it resolves.
   */
  private async holdWatermarkDuring(work: (claim: WalkClaim) => Promise<void>): Promise<void> {
    const claim: WalkClaim = {max: 0};
    try {
      await work(claim);
    } finally {
      // An open gap means older wraps are still unfetched — the old code never
      // advanced while gapOpen either.
      if(!this.backfillGapOpen && claim.max > this.lastSeenTimestamp) {
        this.lastSeenTimestamp = claim.max;
        localStorage.setItem(LS_LAST_SEEN_KEY, String(this.lastSeenTimestamp));
      }
    }
  }

  /**
   * On-demand deep history: the user scrolled to the top of what this device
   * holds. Gift wraps are addressed to the account, not to a chat, so "this
   * chat's older messages" can only come from the account-wide history walk —
   * pull its next pages NOW instead of waiting for the next poll tick.
   *
   * No-op once a walk has reached the bottom of the history (nothing older is
   * left to fetch) and while not subscribed; throttled so a scroll burst costs
   * one walk. The background drain keeps running either way: this only moves
   * the next resume forward. Never throws.
   */
  requestOlderHistory(now: number = Date.now()): boolean {
    if(!this.isSubscribedFlag) return false;
    if(this.deepWalkCompleted && !this.backfillGapOpen) return false;
    if(now - this.lastOlderHistoryPullAt < OLDER_HISTORY_PULL_MIN_INTERVAL_MS) return false;
    this.lastOlderHistoryPullAt = now;
    this.log('[NostrRelayPool] older history requested - pulling the next history pages now');
    void this.backfillRecent().catch((err) => {
      this.log.error('[NostrRelayPool] on-demand history pull failed:', err);
    });
    return true;
  }

  /**
   * Fan-out generic raw query across all enabled read relays.
   * Dedupes by event.id. Used by ChatAPI.queryLatestEvent to fetch
   * replaceable events (e.g., kind 30078 folder snapshots) that
   * catchUpInbox() does not support.
   */
  async queryRawEvents(filter: Record<string, unknown>): Promise<NostrEvent[]> {
    return (await this.queryRawEventsWithMeta(filter)).events;
  }

  /**
   * Like queryRawEvents, but also reports how many read relays actually
   * ANSWERED the query (resolved without throwing) vs merely being enrolled.
   *
   * The distinction matters for authoritative-absence decisions (CrdtSync):
   * an empty `events` array only means "no such event exists" if at least one
   * relay actually responded (`responded > 0`). If every read relay's query
   * threw/timed out (`responded === 0`), an empty result means "nobody
   * answered" — a transport failure, NOT a confirmed absence — even if a
   * stale socket is still flagged connected. Callers must not seed/publish
   * stale local state off a zero-responded read.
   */
  async queryRawEventsWithMeta(
    filter: Record<string, unknown>,
    opts: RawQueryOptions = {}
  ): Promise<{events: NostrEvent[]; responded: number; queried: number; partial: boolean}> {
    const readEntries = this.relayEntries.filter(e =>
      e.config.read && this.enabled.get(e.config.url) !== false
    );

    const seenIds = new Set<string>();
    const results: NostrEvent[] = [];
    let responded = 0;
    let closed = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let releaseEarly: (() => void) | undefined;
    const early = new Promise<void>((resolve) => { releaseEarly = resolve; });
    const settleMs = opts.settleAfterFirstEventMs;

    const promises = readEntries.map(async(entry) => {
      try {
        const events = await entry.instance.queryRawEvents(filter);
        // A straggler answering after an early settle is ignored entirely —
        // it neither counts as responded nor mutates the returned arrays.
        if(closed) return;
        responded++;
        for(const ev of events) {
          if(ev.id && !seenIds.has(ev.id)) {
            seenIds.add(ev.id);
            results.push(ev);
          }
        }
        // Early settle starts only once a relay has answered WITH an event.
        // Empty answers never start it: "nothing there" is an authoritative
        // absence callers may seed from, so it still needs every relay.
        if(settleMs !== undefined && results.length > 0 && settleTimer === undefined) {
          settleTimer = setTimeout(() => releaseEarly?.(), settleMs);
        }
      } catch(err) {
        if(closed) return;
        this.log.error('[NostrRelayPool] queryRawEvents failed for:', entry.config.url, err);
      }
    });

    const winner = await Promise.race([
      Promise.all(promises).then(() => 'all' as const),
      early.then(() => 'early' as const)
    ]);
    closed = true;
    if(settleTimer !== undefined) clearTimeout(settleTimer);
    // `partial` = settled early with relays still pending — NOT "some relay
    // failed" (that is `responded < queried` on a full wait, as before).
    const partial = winner === 'early' && responded < readEntries.length;
    return {events: results.slice(), responded, queried: readEntries.length, partial};
  }

  subscribeMessages(): void {
    this.isSubscribedFlag = true;
    for(const entry of this.relayEntries) {
      if(entry.config.read) {
        if(entry.instance.getState() === 'connected') {
          entry.instance.subscribeMessages();
        } else {
          // Relay not connected yet — subscribe on open
          entry.instance.pendingSubscribe = true;
        }
      }
    }
  }

  /**
   * WU-3: resolve true once ANY read relay has gone live (sent EOSE for its
   * message subscription), or false on timeout / when no relay is subscribable.
   * Races each relay's per-relay whenSubscribed(); never rejects or hangs — safe
   * to await on the boot path. "ANY relay ready" is the right barrier: the pool
   * dedupes across relays, so the first relay that goes live is enough to stop
   * dropping the first inbound events; waiting for ALL would stall behind the
   * slowest/unreachable relay.
   */
  whenSubscribed(timeoutMs = 8000): Promise<boolean> {
    const readEntries = this.relayEntries.filter((e) =>
      e.config.read && this.enabled.get(e.config.url) !== false
    );
    if(readEntries.length === 0) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (v: boolean) => {
        if(settled) return;
        settled = true;
        resolve(v);
      };
      let pending = readEntries.length;
      for(const entry of readEntries) {
        entry.instance.whenSubscribed(timeoutMs).then((ready) => {
          if(ready) {
            done(true);
          } else if(--pending === 0) {
            done(false);
          }
        });
      }
      // Hard ceiling — settle even if a relay's whenSubscribed never resolves.
      setTimeout(() => done(false), timeoutMs);
    });
  }

  unsubscribeMessages(): void {
    this.isSubscribedFlag = false;
    for(const entry of this.relayEntries) {
      entry.instance.unsubscribeMessages();
    }
  }

  // ─── Relay management ──────────────────────────────────────────

  addRelay(config: RelayConfig): void {
    // Avoid duplicates
    if(this.configs.find(c => c.url === config.url)) {
      return;
    }

    this.configs.push(config);
    const entry = this.createRelayEntry(config);
    this.relayEntries.push(entry);

    // Connect now if there's a free active slot; otherwise it waits on standby
    // and the supervisor promotes it when an active relay is benched.
    void this.superviseConnections();

    this.persistRelayConfig();
    this.notifyStateChange();
    this.dispatchRelayListChanged();
  }

  removeRelay(url: string): void {
    const idx = this.relayEntries.findIndex(e => e.config.url === url);
    if(idx !== -1) {
      this.relayEntries[idx].instance.disconnect();
      this.relayEntries.splice(idx, 1);
    }

    this.configs = this.configs.filter(c => c.url !== url);
    this.enabled.delete(url);
    this.activeUrls.delete(url);
    this.persistRelayConfig();
    // Removing an active relay frees a slot — pull a standby up to keep target.
    void this.superviseConnections();
    this.notifyStateChange();
    this.dispatchRelayListChanged();
  }

  getRelays(): RelayConfig[] {
    return [...this.configs];
  }

  getConnectedCount(): number {
    return this.relayEntries.filter(e => e.instance.getState() === 'connected').length;
  }

  // ─── State ─────────────────────────────────────────────────────

  getPublicKey(): string {
    return this.publicKey;
  }

  isConnected(): boolean {
    return this.getConnectedCount() > 0;
  }

  getRelayEntries(): RelayEntry[] {
    return this.relayEntries;
  }

  // ─── Enable/Disable (Phase 3) ──────────────────────────────────

  enableRelay(url: string): void {
    this.enabled.set(url, true);
    this.dispatchRelayListChanged();
  }

  disableRelay(url: string): void {
    // "Disabled" excludes a relay from publish/read fan-out but keeps its socket
    // — it is a policy flag, not a physical disconnect. Slot accounting is
    // unaffected (a disabled-but-connected relay still holds its socket).
    this.enabled.set(url, false);
    this.dispatchRelayListChanged();
  }

  // ─── Relay States (Phase 3) ───────────────────────────────────

  /**
   * Force an immediate latency measurement on every connected relay.
   * Fire-and-forget — callers can read fresh values via getRelayStates()
   * a short moment later.
   */
  measureAll(): void {
    for(const entry of this.relayEntries) {
      if(entry.instance.getState() === 'connected') {
        entry.instance.measureLatency().catch(swallowHandler('RelayPool.measureAll'));
      }
    }
  }

  getRelayStates(): Array<{url: string; connected: boolean; latencyMs: number; read: boolean; write: boolean; enabled: boolean}> {
    return this.relayEntries.map(entry => ({
      url: entry.config.url,
      connected: entry.instance.getState() === 'connected',
      latencyMs: entry.instance.getLatency(),
      read: entry.config.read,
      write: entry.config.write,
      enabled: this.enabled.get(entry.config.url) !== false
    }));
  }

  // ─── NIP-65 (Phase 3) ────────────────────────────────────────

  publishNip65(privateKey: Uint8Array): void {
    this.privateKeyBytes = privateKey;

    // If the pool hasn't been initialized yet (Tor-first flow defers this
    // until the circuit is ready), stash the request and replay it after
    // initialize() finishes connecting the relays.
    if(this.relayEntries.length === 0) {
      this._pendingNip65PrivateKey = privateKey;
      return;
    }

    this._publishNip65Now(privateKey);
  }

  private _pendingNip65PrivateKey: Uint8Array | null = null;

  private _publishNip65Now(privateKey: Uint8Array): void {
    // Sending is activity — reopen idle sockets for the NIP-65 publish.
    this.noteActivity();

    const enabledConfigs = this.configs.filter(c => this.enabled.get(c.url) !== false);
    const event = buildNip65Event(enabledConfigs, privateKey);

    // Publish on all write-enabled relays
    for(const entry of this.relayEntries) {
      if(entry.config.write && this.enabled.get(entry.config.url) !== false) {
        try {
          entry.instance.sendRawEvent(event);
        } catch{
          // ignore — relay may not be connected
        }
      }
    }
  }

  /**
   * Record one read-back outcome for a relay (issue #359). Called by every
   * NostrRelay after the read-back check it already performs post-publish
   * (#130), so this is the entire cost of relay health: no probe, no poller,
   * no timer.
   *
   * `confirmed` = the relay returned the event we just published to it, i.e.
   * it genuinely stored it. A single confirmation clears the strike streak —
   * quarantine is for relays that are CONSISTENTLY dropping, not ones that
   * hiccuped or indexed slowly. A confirmation while quarantined releases the
   * relay early: it has proved itself, so there is nothing left to wait for.
   */
  recordReadBackResult(url: string, confirmed: boolean, now: number = Date.now()): void {
    let h = this.readBackHealth.get(url);
    if(!h) {
      h = emptyReadBackHealth();
      this.readBackHealth.set(url, h);
    }

    if(confirmed) {
      h.confirmed++;
      h.strikes = 0;
      if(h.quarantinedUntil > now) {
        h.quarantinedUntil = 0;
        this.log('[NostrRelayPool] relay confirmed a store while quarantined — releasing', url);
      }
      return;
    }

    h.dropped++;
    h.strikes++;
    if(h.strikes < READBACK_STRIKE_THRESHOLD) return;
    if(h.quarantinedUntil > now) return; // already serving one

    // Exponential backoff with ±10% jitter, so a fleet that all watched the
    // same relay die doesn't un-quarantine it in lockstep and stampede it.
    const span = quarantineSpanMs(h.quarantineCount);
    const jitter = 1 + (Math.random() * 2 - 1) * READBACK_QUARANTINE_JITTER;
    const jittered = Math.round(span * jitter);
    h.quarantinedUntil = now + jittered;
    h.quarantineCount++;
    h.strikes = 0; // streak consumed by the quarantine
    this.log(
      '[NostrRelayPool] relay quarantined from WRITES (ACKs but does not store):',
      url, 'for', Math.round(jittered / 60000), 'min, offence', h.quarantineCount,
      '(confirmed', h.confirmed, '/ dropped', h.dropped + ')'
    );
  }

  /** True if `url` is currently quarantined from the write set. */
  isWriteQuarantined(url: string, now: number = Date.now()): boolean {
    return (this.readBackHealth.get(url)?.quarantinedUntil ?? 0) > now;
  }

  /**
   * Read-back health snapshot, for diagnostics / the relay settings UI.
   *
   * A DEEP copy: the records are cloned and frozen, so a caller cannot reach
   * through the snapshot and mutate live quarantine state. A shallow `new Map`
   * would have shared the record objects — the map is the copy, the values
   * would not have been.
   */
  getReadBackHealth(): ReadonlyMap<string, Readonly<ReadBackHealth>> {
    const snapshot = new Map<string, Readonly<ReadBackHealth>>();
    for(const [url, rec] of this.readBackHealth) snapshot.set(url, Object.freeze({...rec}));
    return snapshot;
  }

  /**
   * The relay entries to publish to right now: enabled + write-capable, minus
   * any under read-back quarantine, but NEVER fewer than MIN_WRITE_RELAYS —
   * if quarantine would take us below the floor, the best-ranked quarantined
   * relays are promoted back to fill it (the floor is a hard constraint, a
   * quarantine only an opinion). Promotion is free: quarantined relays kept
   * their sockets, so they are warm spares.
   *
   * This is the single chokepoint every publish path goes through, and the
   * ONLY place quarantine expiry is evaluated — lazily, against `now`. Nothing
   * wakes up to expire a quarantine.
   */
  private writeEntries(now: number = Date.now()): RelayEntry[] {
    const eligible = this.relayEntries.filter(e =>
      e.config.write && this.enabled.get(e.config.url) !== false
    );
    if(eligible.length <= MIN_WRITE_RELAYS) return eligible; // nothing to trim
    const chosen = new Set(
      selectWriteTargets(eligible.map(e => e.config.url), this.readBackHealth, now)
    );
    return eligible.filter(e => chosen.has(e.config.url));
  }

  // ─── Private ───────────────────────────────────────────────────

  private createRelayEntry(config: RelayConfig): RelayEntry {
    const instance = new NostrRelay(config.url);

    // Pre-decrypt dedup: claim each inbound event id against the pool-wide LRU
    // before this instance verifies/decrypts it. Returns true the first time an
    // id is seen (process it) and false for any duplicate (a copy from another
    // relay, or a reconnect replay) so the expensive unwrap runs at most once.
    // Optional-call so test mocks without the method don't break (the real
    // NostrRelay always implements it; nostr-relay.test.ts covers the gate).
    instance.setEventDedup?.((eventId) => this.claimWrapId(eventId));
    // ...and the rollback, so a wrap whose processing dies is not poisoned in
    // the seen-set and can be retried by a replay.
    instance.setEventRelease?.((eventId, error) => this.releaseWrapId(eventId, error));
    // Read-back outcomes drive write quarantine (issue #359). Assigned rather
    // than set via a method so a test mock lacking the field is harmless.
    instance.onReadBackResult = (url, confirmed) => this.recordReadBackResult(url, confirmed);
    // ...and the success signal, so a wrap that unwraps cleanly stops carrying
    // the failure strikes it accrued while the worker/network was broken.
    instance.setEventCommit?.((eventId) => this.commitWrapId(eventId));

    // Feed the live subscription a `since` watermark so each (re)connect only
    // replays events since we last saw one — not the entire gift-wrap history.
    // Called at REQ time (incl. onopen re-arm) so it's always fresh.
    instance.liveSubscribeSince = () => this.catchUpSince();

    // Wire up message handler with dedup
    instance.onMessage((msg: DecryptedMessage) => this.enqueueLiveDelivery(msg));

    // Receipt + raw-event handlers are pool-level FORWARDERS wired once per
    // instance: the consumer slots (_onReceiptCb / _onRawEventCb) can be set,
    // cleared and re-set at will — shared-pool consumers come and go, so
    // per-instance wiring never has to be redone. Optional-call so test mocks
    // without the methods don't break (the real NostrRelay always has them).
    instance.onReceipt?.((receipt) => this._onReceiptCb?.(receipt));

    // Raw events (kind-7 reactions, kind-5 deletes). Dedup happens inside
    // handleIncomingRawEvent.
    instance.onRawEvent?.((ev) => this.handleIncomingRawEvent(ev));

    // Notify pool on relay state change so ConnectionStatusComponent updates.
    // Also detect RE-connects: a fresh REQ only streams events from now
    // forward, so anything that landed while this relay was disconnected
    // (idle WS drop, network blip) is recovered by an explicit since-backfill.
    // First connect is skipped here — initialize() already runs a global
    // backfill at startup.
    instance.onStateChange = () => {
      if(instance.getState() === 'connected') {
        if(this.resumeConnectAt) {
          const armedAt = this.resumeConnectAt;
          this.resumeConnectAt = 0;
          const elapsed = Date.now() - armedAt;
          if(elapsed <= RESUME_BREADCRUMB_MAX_AGE_MS) {
            this.log('[NostrRelayPool] resume: first relay connected in', elapsed, 'ms');
          }
        }
        const firstConnect = !this.relayHasConnected.has(config.url);
        this.relayHasConnected.add(config.url);
        if(!firstConnect && this.isSubscribedFlag && config.read) {
          // RESUME TRIGGER: a socket that just came back is the strongest signal
          // that whatever was breaking unwraps (frozen worker, dead network) has
          // cleared. Give parked wraps a fresh retry budget BEFORE the backfill
          // runs, so the backfill can actually re-deliver them.
          //
          // Throttled per relay: during a flap storm the same relay re-fires
          // this within seconds, and each backfill is a burst of main-thread
          // unwrap crypto. Short gaps are covered by the watermark poll.
          // Suppressed for a short window after a Palm-Pilot hard reset — see
          // RESUME_BACKFILL_SUPPRESSION_MS — so the reset's own staggered
          // redials cannot re-create the wake burst.
          const lastBackfill = this.lastReconnectBackfillAt.get(config.url) ?? 0;
          const suppressedByReset = Date.now() < this.suppressReconnectBackfillUntil;
          if(!suppressedByReset && Date.now() - lastBackfill >= RECONNECT_BACKFILL_MIN_INTERVAL_MS) {
            this.lastReconnectBackfillAt.set(config.url, Date.now());
            this.resetWrapRetryBudget();
            this.backfillRelay({config, instance}).catch(
              swallowHandler('NostrRelayPool.reconnectBackfill')
            );
          }
        }
      }
      this.trackRelayHealth(config.url, instance.getState());
      this.notifyStateChange();
      // Top up the active set: a relay just dropped/benched may have freed a
      // slot a standby should fill. Cheap no-op when already at target.
      void this.superviseConnections();
    };

    // Notify pool on latency update so UI re-dispatches phantomchat_relay_state
    // for this specific url.
    instance.onLatencyUpdate = () => {
      this.notifyRelayUpdate(config.url);
    };

    return {config, instance};
  }

  /**
   * Pool-wide pre-decrypt dedup. Returns true the FIRST time `eventId` is seen
   * (caller should process it) and false for every duplicate. Maintains its own
   * bounded LRU so a long-lived session can't grow it without bound.
   */
  private claimWrapId(eventId: string): boolean {
    if(this.seenWrapIds.has(eventId)) return false;
    this.seenWrapIds.add(eventId);
    this.seenWrapOrder.push(eventId);
    while(this.seenWrapOrder.length > DEDUP_CACHE_MAX) {
      const evicted = this.seenWrapOrder.shift()!;
      this.seenWrapIds.delete(evicted);
    }
    return true;
  }

  /**
   * Hand a claimed wrap id back to the seen-set (see `claimWrapId`).
   *
   * `claimWrapId` is a CLAIM, not a COMMIT: the relay marks a wrap id as seen
   * before it unwraps, so a duplicate copy from a second relay skips the
   * (expensive) crypto. If the unwrap then fails, the wrap was never delivered
   * — and leaving its id in the set means every later replay is deduped away.
   * The message is on the relay, retrievable, and permanently invisible to this
   * session. Only a reload clears it. Releasing the claim closes that hole.
   */
  public releaseWrapId(eventId: string, error?: Error): void {
    // TERMINAL PATH — deterministic errors: the wrap is structurally invalid
    // (bad signature, corrupt seal, mismatched pubkey, bad rumor hash) and will
    // NEVER succeed on retry. Remove from the seen-set so it doesn't block a
    // relay copy, but do NOT queue a refetch — re-fetching a wrap we proved
    // cannot unwrap is pure waste. No failure counter, no parking — gone.
    const deterministic = error && 'deterministic' in error && (error as any).deterministic === true;
    if(deterministic) {
      this.seenWrapIds.delete(eventId);
      const idx = this.seenWrapOrder.lastIndexOf(eventId);
      if(idx !== -1) this.seenWrapOrder.splice(idx, 1);
      this.pendingWrapRefetch.delete(eventId);
      this.wrapFailures.delete(eventId);
      this.log(
        '[NostrRelayPool] deterministic unwrap error — terminal, no retry:',
        eventId.slice(0, 8), error!.message
      );
      return;
    }

    // TRANSIENT PATH — bound the retry loop, but never permanently.
    //
    // An unconditional release re-opens a known freeze (FIND-poll-reunwrap): a
    // deterministically-corrupt wrap sitting near the watermark is re-fetched by
    // the 15s catch-up poll, fails, is released, re-fetched... forever, and the
    // re-unwrap storm saturates the worker. So we cap consecutive failures per
    // wrap and PARK it (keep the claim) once the cap is hit — the hot loop dies.
    //
    // But the cap must NOT be the terminal verdict. Failures here are not
    // independent trials: a frozen/backgrounded worker fails EVERY wrap it
    // touches, in a burst, so one background episode would burn a 3-strike
    // budget in ~45s and silently drop a perfectly good message — which is the
    // original bug wearing a hat. Instead the counters reset on RESUME
    // (visibility/online/reconnect — see resetWrapRetryBudget), the moments the
    // environmental cause has plausibly cleared and a retry is newly
    // informative. Net: corrupt wrap => <=N attempts per resume (bounded CPU);
    // transient wrap => always recovers on the next resume, no reload needed.
    const failures = (this.wrapFailures.get(eventId) ?? 0) + 1;
    this.wrapFailures.set(eventId, failures);
    if(failures >= WRAP_RETRY_LIMIT) {
      this.log.warn(
        '[NostrRelayPool] wrap failed', failures, 'times; parking until resume:', eventId.slice(0, 8)
      );
      return; // keep the claim — no retry until resetWrapRetryBudget()
    }

    if(!this.seenWrapIds.delete(eventId)) return;
    const idx = this.seenWrapOrder.lastIndexOf(eventId);
    if(idx !== -1) this.seenWrapOrder.splice(idx, 1);

    // Re-admitting the id to the seen-set only makes the wrap CLAIMABLE. It does
    // not make it REACHABLE: every replay path queries `since >= watermark-fuzz`,
    // and the watermark advances on any delivered message, so as soon as one
    // later message unwraps cleanly this wrap sits below the floor and no query
    // will ever mention it again. Mark it for targeted re-fetch by id.
    this.markWrapForRefetch(eventId);
  }

  /**
   * Queue a wrap id for targeted re-fetch, bounding the queue.
   *
   * The cap is a safety valve, not a policy: the set only ever holds wraps we
   * released within the last poll tick (refetchPendingWraps drains it), so in
   * practice it stays tiny. If something pathological floods it, drop the OLDEST
   * ids — a stale pending id is worth less than a fresh one, and the LRU
   * seen-set has the same shape.
   */
  private markWrapForRefetch(eventId: string): void {
    this.pendingWrapRefetch.add(eventId);
    while(this.pendingWrapRefetch.size > MAX_PENDING_WRAP_REFETCH) {
      const oldest = this.pendingWrapRefetch.values().next().value;
      if(oldest === undefined) break;
      this.pendingWrapRefetch.delete(oldest);
    }
  }

  /**
   * A claimed wrap unwrapped cleanly — forget its failure history.
   *
   * The counters are meant to measure CONSECUTIVE failures (a hot retry loop on
   * a wrap that cannot be unwrapped). A wrap that failed twice under a frozen
   * worker and then succeeded has proven the failures were environmental, so
   * keeping its strikes would park it a failure early next time — and leave the
   * entry in a map that otherwise only shrinks on resume, while `seenWrapIds`
   * is LRU-capped. Cheap to clear, honest to clear.
   */
  private commitWrapId(eventId: string): void {
    this.wrapFailures.delete(eventId);
    // Delivered — it no longer needs chasing. Without this a wrap that failed
    // once and then succeeded would generate an ids-query on every 15s tick for
    // the rest of the session.
    this.pendingWrapRefetch.delete(eventId);
  }

  /**
   * Clear the per-wrap retry budget and un-park everything it parked.
   *
   * Called on the resume triggers (visibilitychange -> visible, online, relay
   * reconnect). These are precisely the moments when the reason an unwrap was
   * failing — frozen worker, dead socket, no network — has plausibly gone away,
   * so a wrap we parked deserves a fresh set of attempts. Without this, parking
   * is indistinguishable from the poisoning this whole PR exists to remove.
   */
  /**
   * Register the DOM resume triggers that refresh the wrap retry budget.
   *
   * A backgrounded PWA is the environment that produces the failures we park on
   * (frozen unwrap worker), and coming back to the foreground / regaining the
   * network is the environment ceasing to be broken. Idempotent, and guarded for
   * non-DOM contexts (worker/test).
   */
  private resumeTriggersRegistered = false;
  private registerResumeTriggers(): void {
    if(this.resumeTriggersRegistered) return;
    if(typeof document === 'undefined' && typeof window === 'undefined') return;
    this.resumeTriggersRegistered = true;

    if(typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    if(typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline);
    }
  }

  public resetWrapRetryBudget(): void {
    if(this.wrapFailures.size === 0) return;
    let unparked = 0;
    for(const [eventId, failures] of this.wrapFailures) {
      if(failures < WRAP_RETRY_LIMIT) continue;
      // Parked: the claim was kept, so drop it now to make the wrap replayable.
      if(this.seenWrapIds.delete(eventId)) {
        const idx = this.seenWrapOrder.lastIndexOf(eventId);
        if(idx !== -1) this.seenWrapOrder.splice(idx, 1);
        // Same trap as releaseWrapId: un-parking clears a flag, it does not make
        // the wrap reachable. A parked wrap is BY DEFINITION old (it has been
        // failing for a while), so the watermark is almost certainly above it.
        // Un-parking without re-fetching is a no-op dressed as a recovery.
        this.markWrapForRefetch(eventId);
        unparked++;
      }
    }
    this.wrapFailures.clear();
    if(unparked > 0) {
      this.log('[NostrRelayPool] resume: un-parked', unparked, 'failed wrap(s) for retry');
    }
    // Resume is exactly when the environment that broke these unwraps (frozen
    // worker, dead socket, no network) has plausibly healed — go and get them
    // now rather than waiting up to 15s for the next poll tick.
    void this.refetchPendingWraps();
  }

  /**
   * Go and re-fetch the wraps we released, BY ID.
   *
   * This is the other half of releaseWrapId. Releasing the dedup claim says "you
   * may process this wrap again"; nothing in the system ever offers it again,
   * because every replay path is a since-query and the watermark has moved on.
   * The wrap id is the one piece of information that survives the failure — so
   * use it: ask the relays for exactly these ids, and push whatever comes back
   * through the normal ingest path (claim gate, unwrap, dispatch).
   *
   * WHY NOT JUST LOWER THE WATERMARK. A floor at the oldest failed wrap would
   * also reach it — and would re-request every wrap newer than it, on every tick,
   * for as long as the wrap kept failing. A deterministically-corrupt wrap would
   * hold the window open forever and turn each poll into a history replay. An
   * ids-query costs one REQ and is bounded by the number of wraps that actually
   * failed. Precision beats a wider net.
   *
   * ATTEMPT-ONCE, SELF-HEALING. The pending set is drained on attempt, not on
   * success: if the re-fetched wrap fails to unwrap again, releaseWrapId puts it
   * straight back (until the retry budget parks it), and if the relay no longer
   * has it, it simply falls out. No id can loop forever, and none is dropped
   * while it is still failing.
   */
  private async refetchPendingWraps(): Promise<void> {
    if(this.refetchInFlight) return;
    if(this.pendingWrapRefetch.size === 0) return;

    const readEntries = this.relayEntries.filter(
      e => e.config.read && e.instance.getState() === 'connected'
    );
    // Nobody can answer. Ignorance is not absence — keep the ids and retry on a
    // later tick, rather than draining the set into the void.
    if(readEntries.length === 0) return;

    this.refetchInFlight = true;
    const ids = [...this.pendingWrapRefetch];
    this.pendingWrapRefetch.clear();

    try {
      this.log('[NostrRelayPool] re-fetching', ids.length, 'released wrap(s) by id');
      for(const entry of readEntries) {
        try {
          const events = await entry.instance.queryRawEvents({
            ids,
            kinds: [GIFTWRAP_KIND]
          });
          for(const event of events) {
            // Identical path a socket-delivered wrap takes — claim gate included,
            // so a copy another relay already delivered is not unwrapped twice.
            await entry.instance.ingestExternalEvent(event);
          }
        } catch(err) {
          // A relay that throws told us nothing. Put the ids back so a later tick
          // can try again; do not let one bad relay strand the wrap.
          this.log.warn('[NostrRelayPool] wrap re-fetch failed on', entry.config.url, err);
          ids.forEach((id) => this.markWrapForRefetch(id));
        }
      }
    } finally {
      this.refetchInFlight = false;
    }
  }

  /**
   * Messages held for a consumer that has not attached yet (boot order: the
   * shared transport comes up at bridge init and starts backfilling, while
   * ChatAPI is constructed only after further onboarding/UI awaits). Held
   * OUTSIDE the watermark claim: the id is claimed once at
   * handleIncomingMessage entry (so a replayed copy while deferred is
   * deduped, and the held copy is what gets delivered), but nothing durable
   * claims an undelivered message — the watermark only advances on real
   * delivery, so a session that ends before the attach loses nothing across
   * reload.
   */
  private pendingDelivery: DecryptedMessage[] = [];

  private hasMessageConsumers(): boolean {
    return this._primaryAttached || this._onMessageListeners.length > 0;
  }

  private deferUndelivered(msg: DecryptedMessage): void {
    this.pendingDelivery.push(msg);
    while(this.pendingDelivery.length > PENDING_DELIVERY_MAX) {
      const evicted = this.pendingDelivery.shift()!;
      this.log.warn(
        '[NostrRelayPool] deferred-delivery buffer full, dropped oldest undelivered message:',
        evicted.id.slice(0, 8)
      );
    }
  }

  /**
   * Re-dispatch held messages once a consumer attaches (message listeners and
   * every control-envelope setter call this on registration). Drains only what
   * is held NOW (snapshot): a message re-deferred mid-drain — its consumer
   * detached again — lands in the fresh buffer and waits for the next attach
   * instead of spinning through an attach/detach loop.
   */
  private drainUndelivered(): void {
    if(this.pendingDelivery.length === 0) return;
    const batch = this.pendingDelivery;
    this.pendingDelivery = [];
    void (async(): Promise<void> => {
      for(const msg of batch) {
        try {
          await this.dispatchMessage(msg);
        } catch(err) {
          this.log.error('[NostrRelayPool] deferred delivery failed:', err);
        }
      }
    })();
  }

  /**
   * Serialize a live socket delivery onto the pool-wide pump — see the
   * field comment on liveDeliveryQueue for why. The pump body runs
   * synchronously up to the first message's first await, preserving the
   * pre-serialization behavior for a lone delivery (dedup, envelope
   * classifiers, and the onMessage callback all fire in the delivery
   * tick). A handler throw is logged and the pump continues, so one bad
   * message can never strand the queue.
   */
  private enqueueLiveDelivery(msg: DecryptedMessage): void {
    this.liveDeliveryQueue.push(msg);
    if(this.liveDeliveryRunning) return;
    this.liveDeliveryRunning = true;
    this.liveDeliveryDone = (async(): Promise<void> => {
      while(this.liveDeliveryQueue.length > 0) {
        const next = this.liveDeliveryQueue.shift()!;
        try {
          await this.handleIncomingMessage(next);
        } catch(err) {
          this.log.error('[NostrRelayPool] live delivery failed:', err);
        }
      }
      this.liveDeliveryRunning = false;
    })();
  }

  private async handleIncomingMessage(msg: DecryptedMessage, walkClaim?: WalkClaim): Promise<void> {
    // Dedup check
    if(this.seenIds.has(msg.id)) {
      return;
    }

    // Add to LRU cache
    this.seenIds.add(msg.id);
    this.seenOrder.push(msg.id);

    // Evict if over capacity
    while(this.seenOrder.length > DEDUP_CACHE_MAX) {
      const evicted = this.seenOrder.shift()!;
      this.seenIds.delete(evicted);
    }

    await this.dispatchMessage(msg, walkClaim);
  }

  /**
   * Route + deliver ONE already-claimed message. Split from
   * `handleIncomingMessage` so a message held for an un-attached consumer
   * (deferUndelivered) can be re-dispatched at attach time WITHOUT passing
   * through the dedup gate again — its id was claimed on first sight.
   */
  private async dispatchMessage(msg: DecryptedMessage, walkClaim?: WalkClaim): Promise<void> {
    // Presence PING/PONG interception. These ride the gift-wrap path but are
    // control envelopes, not chat: route them to the presence callback and stop
    // — they must never reach onMessageCb (no bubble, no auto-add, no delivery
    // receipt) and must not advance lastSeenTimestamp (a presence probe is not a
    // message and shouldn't move the backfill watermark). Self-sent presence is
    // ignored (we don't track our own liveness). Dedup above already ran, so a
    // replayed ping/pong is consumed once.
    const presence = this.parsePresenceEnvelope(msg);
    if(presence) {
      if(msg.from !== this.publicKey) {
        if(this._onPresenceCb) {
          try {
            this._onPresenceCb({type: presence.type, from: msg.from, nonce: presence.nonce});
          } catch(err) {
            this.log.error('[NostrRelayPool] presence handler threw:', err);
          }
        } else {
          this.deferUndelivered(msg);
        }
      }
      return;
    }

    // Device-sync DIGEST interception. Like presence, it rides the gift-wrap path
    // but is a control envelope, not chat: route to the digest callback and stop
    // (no bubble, no delivery receipt, no watermark advance). A digest is ALWAYS
    // self-authored (our own other device advertising what it holds), so unlike
    // presence we require msg.from === self. The device-sync module drops our own
    // echo by deviceId.
    const digest = this.parseDigestEnvelope(msg);
    if(digest) {
      if(msg.from === this.publicKey) {
        if(this._onDigestCb) {
          try {
            this._onDigestCb(digest);
          } catch(err) {
            this.log.error('[NostrRelayPool] digest handler threw:', err);
          }
        } else {
          this.deferUndelivered(msg);
        }
      }
      return;
    }

    // Device-sync REQUEST / RESPONSE interception. Same self-authored control-
    // envelope contract as the digest: only honor msg.from === self, never surface
    // as a bubble. The device-sync module owns targeting (deviceId) and strict-union.
    const syncReq = this.parseSyncRequestEnvelope(msg);
    if(syncReq) {
      if(msg.from === this.publicKey) {
        if(this._onSyncReqCb) {
          try {
            this._onSyncReqCb(syncReq);
          } catch(err) {
            this.log.error('[NostrRelayPool] sync-request handler threw:', err);
          }
        } else {
          this.deferUndelivered(msg);
        }
      }
      return;
    }

    const syncRes = this.parseSyncResponseEnvelope(msg);
    if(syncRes) {
      if(msg.from === this.publicKey) {
        if(this._onSyncResCb) {
          try {
            this._onSyncResCb(syncRes);
          } catch(err) {
            this.log.error('[NostrRelayPool] sync-response handler threw:', err);
          }
        } else {
          this.deferUndelivered(msg);
        }
      }
      return;
    }

    // BOOT-ORDER GATE (#261 review): a chat message whose consumer has not
    // attached yet is HELD, not delivered to a placeholder. Delivering it
    // anyway burned it twice over: the dedup claim marked it seen (so every
    // later replay was dropped) and the watermark advanced past it — startup
    // history reached ChatAPI as nothing at all. Held messages drain the
    // moment a message consumer registers (see drainUndelivered).

    if(!this.hasMessageConsumers()) {
      this.deferUndelivered(msg);
      return;
    }

    // Update lastSeenTimestamp — UNLESS a backfill gap is still open.
    //
    // The watermark is a claim: "everything at or below this has been
    // delivered." A truncated backfill (page cap hit with the range
    // unexhausted) means that claim is false — there are older wraps we have
    // NOT fetched yet. Advancing to the newest message we happen to have
    // decrypted would move the floor above them, and since every replay path
    // (live REQ `since`, catch-up poll, reconnect backfill) is keyed off this
    // watermark, they'd be permanently out of reach. Exactly the failure Robert
    // flagged, just reached through the pool instead of the relay.
    //
    // So while `backfillGapOpen` is set we deliver the message but hold the
    // watermark still. backfillRecent() resumes the walk from its saved cursor
    // on the next tick and clears the flag when the range is finally exhausted;
    // the watermark then jumps forward normally.
    // DELIVER FIRST, then advance the watermark. The watermark is a durable
    // claim — "everything at or below this has been delivered" — persisted to
    // localStorage and used as the `since` floor for every replay path. The
    // old order (advance, then dispatch) made that claim before the handler's
    // IndexedDB write had even started: a PWA close in that window lost the
    // row while the watermark already said "delivered", and once the relay's
    // gift-wrap TTL expired the message was unrecoverable (the vanishing-
    // reply bug). Awaiting delivery — which itself awaits the store put —
    // means a close mid-processing leaves the OLD watermark in place, so the
    // next session's replay re-fetches the message.
    // Count genuinely-new chat deliveries (post-dedup, post-control-envelope).
    // An idle tick reads this before/after to decide whether it delivered
    // anything — the signal to reset the backoff and wake to ACTIVE (#125).
    this.deliveredMessageCount++;

    // Snapshot the armed timestamp BEFORE the await. A visibility resume can
    // land while this delivery is still pending and arm a NEW epoch; a
    // post-await read would then clear and log that fresh breadcrumb as if
    // this pre-resume message belonged to it, reporting a bogus near-zero
    // time and losing the real wake's timing (#206 review).
    const armedAt = this.resumeDeliverAt;
    // Per-consumer isolation (review nit): the fan-out serves N INDEPENDENT
    // consumers, so one throwing handler must not starve the others. Any
    // failure still leaves the breadcrumb armed — the #206 contract is
    // "logged after a COMPLETED delivery", and a consumer that threw did not
    // complete its work.
    let deliveryFailed = false;
    try {
      await this.onMessageCb(msg);
    } catch(err) {
      deliveryFailed = true;
      this.log.error('[NostrRelayPool] onMessage handler threw:', err);
    }
    // Shared-transport fan-out (#257): every additional consumer receives
    // the same decrypted message through the SAME socket — one connection
    // and one unwrap per relay URL, every consumer served.
    for(const listener of this._onMessageListeners) {
      try {
        await listener(msg);
      } catch(err) {
        deliveryFailed = true;
        this.log.error('[NostrRelayPool] message listener threw:', err);
      }
    }
    // Breadcrumb fires only after delivery COMPLETED successfully — the
    // callbacks contain the IDB/UI work this timing is meant to measure, so
    // logging at entry would report a falsely-fast number, and logging on a
    // throw would report "delivered" for a failed delivery (#206 review).
    // On a throw the breadcrumb stays armed; the next successful delivery
    // logs the true total, and RESUME_BREADCRUMB_MAX_AGE_MS bounds how long
    // an undelivered wake can keep it alive.
    // Only consume the one-shot if the epoch is UNCHANGED since the snapshot:
    // a re-arm during the await means a newer wake owns the breadcrumb, so
    // leave it armed for that wake's own first delivery.
    if(!deliveryFailed && armedAt && this.resumeDeliverAt === armedAt) {
      this.resumeDeliverAt = 0;
      const elapsed = Date.now() - armedAt;
      if(elapsed <= RESUME_BREADCRUMB_MAX_AGE_MS) {
        this.log('[NostrRelayPool] resume: first message delivered in', elapsed, 'ms');
      }
    }

    if(walkClaim) {
      // Delivered by a streamed walk whose outcome is not known yet: park the
      // claim on THAT walk, whatever the gap state is now — the walk may yet
      // open the gap (truncated) or close it (exhausted).
      // holdWatermarkDuring() lands it after that walk's evidence, only if no
      // gap is open then. Live (and deferred) deliveries pass no claim and
      // keep the pre-streaming rule below exactly — dropping their claim is
      // NOT conservative: a client with no watermark polls only a short
      // recent window and can skip a missed wrap.
      if(msg.timestamp > walkClaim.max) walkClaim.max = msg.timestamp;
    } else if(msg.timestamp > this.lastSeenTimestamp && !this.backfillGapOpen) {
      this.lastSeenTimestamp = msg.timestamp;
      localStorage.setItem(LS_LAST_SEEN_KEY, String(this.lastSeenTimestamp));
    }
  }

  /**
   * Cheap classifier: is this decrypted message a presence ping/pong envelope?
   * Returns the parsed type + nonce, or null for anything else (chat text, file,
   * delete, edit, non-JSON). Only JSON content carrying our presence `type` is
   * matched, so a normal `{type:'text'}` message returns null and flows on.
   */
  private parsePresenceEnvelope(msg: DecryptedMessage): {type: 'ping' | 'pong'; nonce: string} | null {
    const content = msg.content;
    // Fast reject: presence envelopes always contain the marker substring.
    if(typeof content !== 'string' || content.indexOf('presence-p') === -1) return null;
    try {
      const env = JSON.parse(content);
      if(env?.type === 'presence-ping') return {type: 'ping', nonce: typeof env.nonce === 'string' ? env.nonce : ''};
      if(env?.type === 'presence-pong') return {type: 'pong', nonce: typeof env.nonce === 'string' ? env.nonce : ''};
    } catch{
      // not JSON — a plain message
    }
    return null;
  }

  /**
   * Cheap classifier: is this decrypted message a device-sync digest envelope?
   * Returns the parsed digest, or null for anything else (chat text, presence,
   * non-JSON). Only JSON content carrying our `device-digest` type matches, so a
   * normal message or a presence ping returns null and flows on.
   */
  private parseDigestEnvelope(msg: DecryptedMessage): {deviceId: string; conv: string; count: number; latestId: string; sentAt?: number} | null {
    const content = msg.content;
    // Fast reject: digest envelopes always contain the marker substring.
    if(typeof content !== 'string' || content.indexOf('device-digest') === -1) return null;
    try {
      const env = JSON.parse(content);
      if(env?.type !== 'device-digest') return null;
      if(typeof env.deviceId !== 'string' || typeof env.conv !== 'string') return null;
      return {
        deviceId: env.deviceId,
        conv: env.conv,
        count: typeof env.count === 'number' ? env.count : 0,
        latestId: typeof env.latestId === 'string' ? env.latestId : '',
        // `publishSelfControl` always stamps `timestamp` (ms). Surfacing it lets the
        // device-sync module drop replayed backlog envelopes.
        ...(typeof env.timestamp === 'number' ? {sentAt: env.timestamp} : {})
      };
    } catch{
      // not JSON — a plain message
    }
    return null;
  }

  /**
   * Cheap classifier: is this decrypted message a device-sync REQUEST envelope?
   * Returns the parsed request, or null. Only self-authored JSON carrying our
   * `device-sync-req` type matches.
   */
  private parseSyncRequestEnvelope(msg: DecryptedMessage): {deviceId: string; targetId: string; conv: string; haveIds: string[]; recentOnly?: boolean; limit?: number; sentAt?: number} | null {
    const content = msg.content;
    if(typeof content !== 'string' || content.indexOf('device-sync-req') === -1) return null;
    try {
      const env = JSON.parse(content);
      if(env?.type !== 'device-sync-req') return null;
      if(typeof env.deviceId !== 'string' || typeof env.targetId !== 'string' || typeof env.conv !== 'string') return null;
      return {
        deviceId: env.deviceId,
        targetId: env.targetId,
        conv: env.conv,
        haveIds: Array.isArray(env.haveIds) ? env.haveIds.filter((x: unknown) => typeof x === 'string') : [],
        ...(env.recentOnly === true ? {recentOnly: true} : {}),
        ...(typeof env.limit === 'number' ? {limit: env.limit} : {}),
        ...(typeof env.timestamp === 'number' ? {sentAt: env.timestamp} : {})
      };
    } catch{
      // not JSON — a plain message
    }
    return null;
  }

  /**
   * Cheap classifier: is this decrypted message a device-sync RESPONSE envelope?
   * Returns the parsed response, or null. Only self-authored JSON carrying our
   * `device-sync-res` type matches. Row shape is validated by the device-sync module.
   */
  private parseSyncResponseEnvelope(msg: DecryptedMessage): {deviceId: string; targetId: string; conv: string; rows: unknown[]; seq: number; last: boolean; sentAt?: number} | null {
    const content = msg.content;
    if(typeof content !== 'string' || content.indexOf('device-sync-res') === -1) return null;
    try {
      const env = JSON.parse(content);
      if(env?.type !== 'device-sync-res') return null;
      if(typeof env.deviceId !== 'string' || typeof env.targetId !== 'string' || typeof env.conv !== 'string') return null;
      return {
        deviceId: env.deviceId,
        targetId: env.targetId,
        conv: env.conv,
        rows: Array.isArray(env.rows) ? env.rows : [],
        seq: typeof env.seq === 'number' ? env.seq : 0,
        last: env.last === true,
        ...(typeof env.timestamp === 'number' ? {sentAt: env.timestamp} : {})
      };
    } catch{
      // not JSON — a plain message
    }
    return null;
  }

  private pendingRawDelivery: NostrEvent[] = [];

  private handleIncomingRawEvent(event: NostrEvent): void {
    if(!event.id) return;
    // Reuse the same LRU as gift-wrap dedup; event ids are globally unique.
    if(this.seenIds.has(event.id)) return;
    this.seenIds.add(event.id);
    this.seenOrder.push(event.id);
    while(this.seenOrder.length > DEDUP_CACHE_MAX) {
      const evicted = this.seenOrder.shift()!;
      this.seenIds.delete(evicted);
    }
    this.dispatchRawEvent(event);
  }

  /**
   * Deliver a dedup-claimed raw event to the raw consumer — or hold it when
   * none has attached yet (#262, same boot-order window as deferred message
   * delivery: the shared transport starts backfilling at bridge init, while
   * ChatAPI wires setOnRawEvent only after further onboarding awaits). The id
   * is claimed once at handleIncomingRawEvent entry, so a replayed copy while
   * deferred is deduped and the HELD copy is what gets delivered. A consumer
   * that detaches mid-drain re-defers the remainder instead of burning it.
   */
  private dispatchRawEvent(event: NostrEvent): void {
    const cb = this._onRawEventCb;
    if(!cb) {
      this.deferUndeliveredRaw(event);
      return;
    }
    try {
      cb(event);
    } catch(err) {
      this.log.error('[NostrRelayPool] raw event handler threw:', err);
    }
  }

  private deferUndeliveredRaw(event: NostrEvent): void {
    this.pendingRawDelivery.push(event);
    while(this.pendingRawDelivery.length > PENDING_RAW_EVENTS_MAX) {
      const evicted = this.pendingRawDelivery.shift()!;
      this.log.warn(
        '[NostrRelayPool] deferred raw-event buffer full, dropped oldest:',
        evicted.id.slice(0, 8)
      );
    }
  }

  /**
   * Re-dispatch held raw events once the raw consumer attaches. Drains only
   * what is held NOW (snapshot) — same shape as drainUndelivered().
   */
  private drainUndeliveredRaw(): void {
    if(this.pendingRawDelivery.length === 0) return;
    const batch = this.pendingRawDelivery;
    this.pendingRawDelivery = [];
    for(const event of batch) {
      this.dispatchRawEvent(event);
    }
  }

  private async connectAll(): Promise<void> {
    this.relayEntries = [];
    this.activeUrls.clear();

    // Create an entry for EVERY configured relay so they're all addressable,
    // but only open a socket to the first `maxActiveRelays`. The remainder stay
    // on standby (no socket) until a slot frees — see superviseConnections().
    for(const config of this.configs) {
      this.relayEntries.push(this.createRelayEntry(config));
    }

    await this.superviseConnections();
    this.notifyStateChange();
  }

  /**
   * Open a socket to a relay, optionally after a stagger delay. Claiming the slot
   * (activeUrls.add) is done by the CALLER, synchronously, before this runs — so
   * a concurrent supervise pass counts the slot as taken and doesn't over-dial.
   * The actual initialize()+connect() may be deferred (staggered) so a burst of
   * dials doesn't slam a cold mobile radio; every deferred open re-checks that
   * the relay is still active (not benched/removed during the delay).
   */
  private openRelaySocket(entry: RelayEntry, delayMs: number): void {
    const url = entry.config.url;
    const open = () => {
      if(!this.activeUrls.has(url)) return; // benched/removed during the stagger
      entry.instance.initialize().then(() => {
        if(!this.activeUrls.has(url)) return;
        if(this.isSubscribedFlag && entry.config.read) {
          entry.instance.pendingSubscribe = true;
        }
        entry.instance.connect();
      }).catch((err) => {
        this.log.error('[NostrRelayPool] failed to open relay socket:', url, err);
      });
    };
    if(delayMs > 0) {
      const timer = setTimeout(() => {
        this.dialTimers.delete(timer);
        open();
      }, delayMs);
      this.dialTimers.add(timer);
    } else {
      open();
    }
  }

  /**
   * Keep every eligible relay holding a socket (up to `maxActiveRelays`, which is
   * Infinity by default — connect to ALL relays). Slots are held by membership in
   * `activeUrls` (benching removes a url, freeing its slot). Newly-opened sockets
   * are STAGGERED (`dialStaggerMs` apart) so we never fan out a burst of
   * handshakes at once. Skips user-disabled relays and those serving a
   * flap/failover cooldown.
   *
   * Liveness floor: the pool must NEVER sit with zero relays dialing. If every
   * relay is benched (all cooling down) the normal promote loop would skip them
   * all and the app would hang at "reconnecting" forever — the exact bug the old
   * hard cap caused. So when nothing is active we force-revive the relay whose
   * cooldown expires soonest, ignoring its cooldown, guaranteeing there is always
   * one relay trying. It self-heals the instant connectivity returns; if it keeps
   * failing it rotates (each failover-bench sets a fresh cooldown, moving another
   * relay to "soonest").
   */
  private async superviseConnections(): Promise<void> {
    // Idle-gated: we are deliberately socket-less (Phase 1 tick mode). Do not
    // redial — that is exactly the always-on behaviour we are suppressing. The
    // idle controller reopens sockets via resumeFromIdle() when it wakes.
    if(this.idleGated) return;

    // Atomic teardown in progress (see teardownInFlight): the disconnect()
    // calls inside it synchronously fire onStateChange(.disconnected.), which
    // re-enters here while activeUrls still holds the relays being killed.
    if(this.teardownInFlight) return;

    // OFFLINE GATE (dial-storm fix): no dial can succeed while the device is
    // known-offline, and the liveness floor below would otherwise force-revive
    // relays into the dead radio on every sweep: its cooldown-ignoring revive
    // is exactly the wrong behaviour during an outage. Park on the slow probe.
    if(isNetworkOffline()) {
      this.armOfflineProbe();
      return;
    }

    const now = Date.now();
    const toOpen: RelayEntry[] = [];

    // Re-dial any ACTIVE relay whose socket fully dropped and isn't
    // self-reconnecting (state 'disconnected'), unless it's benched. Active
    // relays normally self-heal via their own reconnect loop; this covers a
    // socket that died without arming one.
    for(const entry of this.relayEntries) {
      if(!this.activeUrls.has(entry.config.url)) continue;
      if(entry.instance.getState() !== 'disconnected') continue;
      const health = this.relayHealth.get(entry.config.url);
      if(health && health.cooldownUntil > now) continue;
      toOpen.push(entry);
    }

    // Promote standby relays up to target (default: all of them), claiming each
    // slot synchronously so counting stays race-free across the stagger delay.
    let need = this.maxActiveRelays - this.activeUrls.size;
    for(const entry of this.relayEntries) {
      if(need <= 0) break;
      const url = entry.config.url;
      if(this.activeUrls.has(url)) continue;             // already active/dialing
      if(this.enabled.get(url) === false) continue;      // user-disabled
      const health = this.relayHealth.get(url);
      if(health && health.cooldownUntil > now) continue; // benched, cooling down
      this.activeUrls.add(url);
      toOpen.push(entry);
      need--;
    }

    // Liveness floor: the pool must never sit below MIN_WRITE_RELAYS relays
    // active/dialing. Raised from 1 to 3 with issue #359 — a floor of ONE was
    // enough to prove the pool wasn't deadlocked, but not enough to deliver:
    // sender and recipient bench relays INDEPENDENTLY, so a client sitting on
    // its single surviving relay has no headroom and may not even overlap with
    // the far end. Force-revive the soonest-cooldown relays, ignoring their
    // cooldown, until we're back at the floor (or we run out of relays).
    //
    // Known trade-off (reviewed, deliberate): this revive IGNORES cooldowns, so
    // a client whose relays are nearly all permanently dead will re-dial up to
    // MIN_WRITE_RELAYS of them on every sweep rather than resting. That is the
    // price of the floor — resting below it is the failure mode we are buying
    // our way out of. The churn is bounded (at most the floor, staggered, and
    // ordered by soonest-cooldown so it rotates), and the announce set below
    // keeps it from also becoming per-sweep log spam.
    if(this.activeUrls.size < MIN_WRITE_RELAYS) {
      const candidates = this.relayEntries.filter(
        (e) => this.enabled.get(e.config.url) !== false && !this.activeUrls.has(e.config.url)
      );
      candidates.sort((a, b) => {
        const ca = this.relayHealth.get(a.config.url)?.cooldownUntil ?? 0;
        const cb = this.relayHealth.get(b.config.url)?.cooldownUntil ?? 0;
        if(ca !== cb) return ca - cb;
        // Deterministic tiebreak so clients converge on the same subset.
        return a.config.url < b.config.url ? -1 : a.config.url > b.config.url ? 1 : 0;
      });
      for(const revive of candidates) {
        if(this.activeUrls.size >= MIN_WRITE_RELAYS) break;
        const url = revive.config.url;
        // Announce once per below-floor EPISODE, not once per sweep: while we
        // are stuck under the floor this loop re-picks the same dead relays
        // every tick, and logging each time buries everything else.
        if(!this.floorRevived.has(url)) {
          this.floorRevived.add(url);
          this.log('[NostrRelayPool] below relay floor — liveness revive of', url);
        }
        this.activeUrls.add(url);
        toOpen.push(revive);
      }
    } else if(this.floorRevived.size > 0) {
      // Back at or above the floor — the episode is over, so the next dip
      // announces itself again.
      this.floorRevived.clear();
    }

    // Open the collected sockets one at a time (staggered).
    toOpen.forEach((entry, i) => this.openRelaySocket(entry, i * this.dialStaggerMs));
  }

  /**
   * Bench an active relay and free its slot so a standby can take over. Used by
   * both failure paths (flap cooldown, repeated connect failure). Sets a cooldown
   * so the recovery sweep won't immediately re-promote the same sick relay, drops
   * it from the active set, and hard-disconnects to stop its own retry loop.
   */
  private benchRelay(url: string, cooldownMs: number): void {
    const now = Date.now();
    let benched = 0;
    for(const h of this.relayHealth.values()) {
      if(h.cooldownUntil > now) benched++;
    }
    if(benched >= MAX_BENCHED_RELAYS) {
      this.log('[NostrRelayPool] bench cap reached (' + MAX_BENCHED_RELAYS + ') — keeping', url, 'active despite failures');
      return;
    }
    const health = this.relayHealth.get(url);
    if(health) health.cooldownUntil = now + cooldownMs;
    this.activeUrls.delete(url);
    this.relayEntries.find((e) => e.config.url === url)?.instance.disconnect();
  }

  /**
   * Catch-up `since` for the startup / reconnect backfills. We subtract a small
   * fuzz window from lastSeenTimestamp to absorb clock skew and out-of-order
   * delivery (wrap timestamps are now truthful — no 48h backdate — so this no
   * longer needs to be hours wide). Returns undefined (= fetch all) when we have
   * no watermark yet. Dedup by rumor id makes the overlap harmless.
   */
  private catchUpSince(): number | undefined {
    if(this.lastSeenTimestamp <= 0) return undefined;
    return Math.max(0, this.lastSeenTimestamp - GIFTWRAP_FUZZ_WINDOW_SEC);
  }

  /**
   * Lower bound for a RESUMABLE walk.
   *
   * A resume cursor that sits at or below the bound we were about to ask for
   * means the bound is wrong: the gap demonstrably extends below it. Asking
   * `{since: bound, until: cursor}` in that state is an inverted range — the
   * relay answers with a short page, the walk reports 'exhausted', and the gap
   * is cleared over the very wraps it was protecting. This happens on exactly
   * the path #154 is about: a cold profile whose watermark jumps to today while
   * the deep walk is still draining months of history below it.
   *
   * So when the cursor is below the bound, drop the bound (walk all the way
   * down). Cost is a few duplicate wraps, which the dedup LRU eats for free.
   */
  private walkSince(since: number | undefined, resumeFrom: number | undefined): number | undefined {
    if(resumeFrom !== undefined && since !== undefined && since >= resumeFrom) return undefined;
    return since;
  }

  /**
   * Deep history walk across every read relay. Runs at startup (see
   * initialize()) and resumes from `backfillCursor` when a previous walk ran
   * out of pages, so a months-deep tail drains across ticks instead of
   * re-fetching the same newest page forever.
   *
   * Same discipline as the catch-up poll: PAGED (so truncation is visible),
   * evidence applied before the walk hold releases the watermark (so the
   * newest message of a partial walk cannot drag it over wraps nobody
   * fetched), and serialized
   * against the poll through the shared in-flight guard.
   */
  private async backfill(): Promise<void> {
    const readEntries = this.relayEntries.filter(
      e => e.config.read && e.instance.getState() === 'connected'
    );
    const resumeFrom = this.backfillCursor;
    const since = this.walkSince(this.catchUpSince(), resumeFrom);
    this.lastCatchUpAt = Date.now();

    // Streamed: each relay's pages reach the chat list as they land, so the
    // newest history paints without waiting for the slowest relay. The walk
    // hold keeps the watermark still until applyWalkEvidence has run.
    await this.holdWatermarkDuring(async(claim) => {
      const pages = await Promise.all(readEntries.map((entry) =>
        this.streamRelayWalk(entry, since, resumeFrom, 'backfill', claim)));
      this.applyWalkEvidence(pages);
    });
    // Boot is the deepest backlog there is, and first connect skips the
    // reconnect backfill — nothing else resumes this walk before the poll.
    this.drainIfProgressing(resumeFrom);
  }

  /**
   * Backfill a SINGLE relay after it reconnects. Closes the idle gap: events
   * that arrived while this relay's socket was down are not replayed to a fresh
   * REQ, so we query them explicitly (fuzz-aware `since`) and run them through
   * the normal dedup + dispatch path. Cheap and idempotent — already-seen
   * rumor ids are dropped by the LRU in handleIncomingMessage.
   */
  private async backfillRelay(entry: RelayEntry): Promise<void> {
    if(!entry.config.read) return;
    const resumeFrom = this.backfillCursor;
    const since = this.walkSince(this.catchUpSince(), resumeFrom);
    this.log('[NostrRelayPool] reconnect backfill for', entry.config.url, 'since', since ?? '(all)');
    await this.holdWatermarkDuring(async(claim) => {
      const page = await this.streamRelayWalk(entry, since, resumeFrom, 'reconnect backfill', claim);
      // Evidence before the hold releases, same as every other walk: this one
      // is paged too, so it can hit the page cap on a wide idle gap and must
      // not let its newest message advance the watermark over the rest.
      //
      // RAISE ONLY. One relay closing ITS idle gap is not proof that the
      // pool's deep gap is closed — this walk runs concurrently with the
      // startup walk and the poll, on one relay, over a range it did not
      // choose. Letting it clear would drop a resume cursor another walk is
      // still draining. The poll owns clearing.
      this.applyWalkEvidence([page], {mayClear: false});
    });
  }

  private startRecovery(): void {
    this.recoveryInterval = setInterval(() => {
      this.recoverFailedRelays();
    }, POOL_RECOVERY_INTERVAL_MS);
  }

  /**
   * Start the catch-up poll: the delivery backbone. Every
   * BACKFILL_POLL_INTERVAL_MS we re-query each CONNECTED read relay for the last
   * RECENT_BACKFILL_WINDOW_SEC of gift-wraps and run them through the normal
   * dedup + dispatch path. This is what makes delivery robust without depending
   * on relays to PUSH live events reliably: a wrap the live push silently
   * dropped still persists on the relay, so the next poll recovers it. The
   * window is a small FIXED span (not lastSeen-based) so the query stays cheap
   * regardless of how long ago the last message was — deep history is the job of
   * the startup / reconnect backfills, not this poll.
   */
  private startBackfillPoll(): void {
    this.backfillPollInterval = setInterval(() => {
      void this.backfillRecent();
    }, BACKFILL_POLL_INTERVAL_MS);
  }

  /**
   * Signal UI listeners that a background walk just delivered fresh rows to
   * the store. This is the per-PAGE completion signal the cold-profile chat
   * list converges on: the startup walk resumes across BACKFILL_POLL_INTERVAL
   * ticks when pages truncate, and those resume ticks never fire the (pass-)
   * level phantomchat_backfill_complete event — a deep drain would otherwise
   * finish delivering long after every fixed re-run timer expired with no
   * event for launch-time listeners to react to (#234 review). Only a
   * genuinely-new delivery fires it; an idle/duplicate-only tick is silent.
   */
  private notifyBackfillProgress(before: number): void {
    const delivered = this.deliveredMessageCount - before;
    if(delivered > 0) {
      rootScope.dispatchEvent('phantomchat_backfill_progress', {delivered});
    }
  }

  /**
   * Apply the evidence a set of paged walks produced to the gap state.
   *
   * GAP STATE MAY ONLY BE CLEARED BY A WALK THAT REACHED THE BOTTOM.
   *
   * Recomputing the flag from scratch each tick (`gapOpen = deepestUnclosed
   * !== undefined`) treats "nobody reported truncation" as proof the range was
   * exhausted. It isn't — it is equally what a walk that LEARNED NOTHING looks
   * like: every relay threw, every page timed out, or no read relay was
   * connected at all. Clearing on that throws the resume cursor away and
   * unfreezes the watermark over wraps we never fetched; the next dispatched
   * message then drags `lastSeenTimestamp` past them, and since every replay
   * path (live REQ `since`, catch-up poll, reconnect backfill) keys off that
   * watermark, the backlog below it is unreachable by all of them. Reload-only
   * recovery. And it fires hardest on a just-woken device: relays not yet
   * reconnected, sockets erroring, first query slow — the one moment a deep gap
   * is actually open.
   *
   * So: truncation is evidence (gap open). Exhaustion is evidence (gap closed).
   * Everything else is ignorance — leave the state exactly as it was and look
   * again next tick. Absence of a signal is not the signal.
   *
   * MUST be called before the walk's messages can advance the watermark —
   * i.e. inside holdWatermarkDuring(), which parks every claim a streamed
   * delivery makes until this has run. Raising the freeze after the watermark
   * moved lets the newest message of a partial walk drag it past the gap.
   */
  private applyWalkEvidence(
    pages: Array<{outcome?: string; oldestReached?: number} | null>,
    {mayClear = true}: {mayClear?: boolean} = {}
  ): void {
    let deepestUnclosed: number | undefined;
    for(const page of pages) {
      if(page?.outcome === 'truncated' && page.oldestReached !== undefined) {
        // Resume at the NEWEST of the truncated relays' cursors. Cheaper to
        // re-fetch overlap (the claim gate eats it) than to skip a region a
        // slower relay hasn't handed us yet.
        deepestUnclosed = deepestUnclosed === undefined ?
          page.oldestReached :
          Math.max(deepestUnclosed, page.oldestReached);
      }
    }

    if(deepestUnclosed !== undefined) {
      this.backfillCursor = deepestUnclosed;
      this.backfillGapOpen = true;
      this.log.warn(
        '[NostrRelayPool] backfill gap still open below', deepestUnclosed,
        '- holding watermark, resuming next tick'
      );
    } else if(mayClear && pages.some(p => p?.outcome === 'exhausted')) {
      // Positive evidence: a relay walked the range to the bottom. Gap closed.
      this.backfillCursor = undefined;
      this.backfillGapOpen = false;
      this.deepWalkCompleted = true;
    } else if(this.backfillGapOpen) {
      this.log.warn(
        '[NostrRelayPool] backfill walk learned nothing (no relay reached the bottom of the range)',
        '- preserving open gap below', this.backfillCursor
      );
    }

    this.persistGapState();
  }

  /**
   * Persist the resume cursor + freeze beside the watermark, so an unfinished
   * drain survives a reload / PWA eviction instead of coming back up as a
   * silent "caught up" (#154).
   */
  private persistGapState(): void {
    try {
      if(!this.backfillGapOpen && this.backfillCursor === undefined) {
        localStorage.removeItem(LS_BACKFILL_GAP_KEY);
        return;
      }
      localStorage.setItem(LS_BACKFILL_GAP_KEY, JSON.stringify({
        cursor: this.backfillCursor,
        open: this.backfillGapOpen
      }));
    } catch(err) {
      this.log.warn('[NostrRelayPool] could not persist backfill gap state', err);
    }
  }

  /** Restore a gap persisted by persistGapState(). */
  private restoreGapState(): void {
    const stored = localStorage.getItem(LS_BACKFILL_GAP_KEY);
    if(!stored) return;
    try {
      const {cursor, open} = JSON.parse(stored) as {cursor?: number; open?: boolean};
      this.backfillCursor = typeof cursor === 'number' ? cursor : undefined;
      this.backfillGapOpen = open === true;
      if(this.backfillGapOpen) {
        this.log.warn('[NostrRelayPool] resuming an open backfill gap below', this.backfillCursor);
      }
    } catch(err) {
      // Corrupt entry: ignore it. A truncated walk re-raises the gap on the
      // next tick — never treat an unreadable record as "caught up".
      this.log.warn('[NostrRelayPool] could not restore backfill gap state', err);
    }
  }

  /**
   * One catch-up poll tick. Pulls the last RECENT_BACKFILL_WINDOW_SEC of wraps
   * from every connected read relay. Guarded against overlap (a slow relay must
   * not let two polls pile up) and silent on a per-relay failure.
   */
  private async backfillRecent(): Promise<void> {
    if(!this.isSubscribedFlag) return;
    // The startup walk holds the same resume cursor this tick would advance —
    // wait for it rather than racing it (or dropping the tick).
    if(this.startupWalk) await this.startupWalk;
    if(this.backfillPollInFlight) return;
    this.backfillPollInFlight = true;
    this.lastCatchUpAt = Date.now();
    const cursorBefore = this.backfillCursor;
    try {
      // Reach back to the WATERMARK, not to a fixed wall-clock window.
      //
      // This poll is the delivery backbone — the thing that recovers a wrap the
      // live socket never pushed. A fixed `now - 90s` window silently assumed
      // the client is always awake to catch it. A PWA is not: freeze the tab
      // (background it, sleep the phone, lose the network) for longer than 90s
      // and the window slides clean past everything that arrived during the
      // gap. The message stays on the relay, retrievable, and the one component
      // whose job is to retrieve it is looking at the wrong 90 seconds. That is
      // the "Kai went quiet until I reloaded" bug.
      //
      // `catchUpSince()` is the honest lower bound: it tracks the newest event
      // we have actually PROCESSED (not wall-clock), so it cannot skip a gap no
      // matter how long we were asleep. We still floor the window at 90s so a
      // freshly-advanced watermark doesn't shrink the poll to nothing and lose
      // the out-of-order/clock-skew margin the fixed window was giving us.
      //
      // Cost of being wrong in this direction is a few duplicate wraps, which
      // the dedup LRU eats for free. Cost of being wrong in the other direction
      // is a lost message. The reach-back is bounded by SUBSCRIBE_REPLAY_LIMIT
      // inside getMessages(), so even a very stale watermark can't pull
      // unbounded history — and one successful tick advances the watermark,
      // which collapses the window back to normal.
      const recentWindow = Math.floor(Date.now() / 1000) - RECENT_BACKFILL_WINDOW_SEC;
      const watermark = this.catchUpSince();
      // NO WATERMARK AND NO COMPLETED WALK = we have never seen history, so the
      // 90s window is not a floor, it is a blindfold. The startup walk normally
      // covers this, but on a cold profile it can run before any socket is up
      // and learn nothing; without this the poll would then happily report
      // "caught up" on the last 90 seconds of a months-old account (#154).
      // One walk reaching the bottom retires it.
      const windowSince = watermark === undefined ?
        (this.deepWalkCompleted ? recentWindow : undefined) :
        Math.min(recentWindow, watermark);
      const readEntries = this.relayEntries.filter(
        e => e.config.read && e.instance.getState() === 'connected'
      );

      // The walk is PAGINATED (see NostrRelay.getMessagesPaged): a single
      // limit-capped REQ returns only the NEWEST page of the range, so on a gap
      // wider than the limit the oldest wraps are dropped on the floor. Resume
      // from `backfillCursor` when the previous tick ran out of pages, so a deep
      // backlog drains across ticks rather than being re-fetched from the top
      // (which would loop on the same newest page forever and never reach the
      // messages that are actually missing).
      const resumeFrom = this.backfillCursor;
      // An open cursor below the window means the window is not the real lower
      // bound — see walkSince(). Without this the resumed walk asks for an
      // inverted range and reads back as 'exhausted', clearing the gap it was
      // resuming.
      const since = this.walkSince(windowSince, resumeFrom);

      // FETCH EVERYTHING FIRST, THEN DECIDE, THEN DISPATCH.
      //
      // The gap flag has to be set BEFORE any message is handed to
      // handleIncomingMessage, because that is what advances the watermark.
      // Dispatching as each relay lands and only raising the flag afterwards
      // lets the newest message of a truncated walk move the watermark on its
      // way past — which is precisely the "advanced past an unclosed gap" bug
      // this is here to prevent. (Caught by its own test: the walk truncated at
      // t0+500 and the watermark still jumped to t0+900.)
      // Sequential, one relay at a time: this poll is a heartbeat, not a race.
      // Fanning out N concurrent REQ round-trips every tick bursts the radio on
      // mobile for no benefit — the pages are only USED once all of them are in
      // (fetch-everything-first, then decide, then dispatch), so per-relay
      // latency was never on the critical path.
      //
      // Pages are still DELIVERED as they land (streamRelayWalk): on a deep
      // drain that is what puts the next 2,000 messages on screen without
      // waiting for the last relay of the tick. The walk hold keeps "decide
      // before the watermark moves" intact — nothing advances it until
      // applyWalkEvidence has run.
      await this.holdWatermarkDuring(async(claim) => {
        const pages: Array<any> = [];
        for(const entry of readEntries) {
          pages.push(await this.streamRelayWalk(entry, since, resumeFrom, 'catch-up poll', claim));
        }
        this.applyWalkEvidence(pages);
      });

      // The since-walk above can only reach wraps ABOVE the watermark. Anything
      // we released that now sits below it is invisible to that walk by
      // construction, so chase those explicitly by id. Runs every tick, so a
      // failed unwrap recovers within one poll interval — no resume event needed.
      await this.refetchPendingWraps();
    } finally {
      this.backfillPollInFlight = false;
    }

    this.drainIfProgressing(cursorBefore);
  }

  /**
   * A deep backlog hits the page cap (BACKFILL_MAX_PAGES) and leaves the gap
   * open below a new cursor. Keep draining now instead of one page-cap's
   * worth per BACKFILL_POLL_INTERVAL_MS: a 2,000-wrap backlog otherwise takes
   * minutes to land. Only while the cursor MOVES — a stalled or unproductive
   * walk waits for the next poll as before, so this can never spin. Called
   * after the startup walk and after every poll tick.
   */
  private drainIfProgressing(cursorBefore: number | undefined): void {
    if(this.backfillGapOpen && this.backfillCursor !== undefined && this.backfillCursor !== cursorBefore) {
      setTimeout(() => void this.backfillRecent(), 0);
    }
  }

  private recoverFailedRelays(): void {
    // Active relays self-reconnect; benched relays sit on standby with a
    // cooldown. Recovery is simply topping the active set back up to target —
    // superviseConnections() promotes standby relays whose cooldown has expired.
    void this.superviseConnections();
  }

  // ─── Idle transport (Phase 1 / issue #125) ────────────────────

  /**
   * UI signal: the user is actively using chat (typing, opened a conversation,
   * sending). Wakes the transport to ACTIVE (reopens sockets for live
   * streaming) if it was idle, and defers the next idle transition. No-op when
   * idle transport is disabled.
   */
  noteActivity(): void {
    this.idleController?.noteActivity();
  }

  /** Current transport mode ('active' | 'idle'), for diagnostics and tests. */
  getTransportMode(): TransportMode {
    return this.idleController?.mode ?? 'active';
  }

  private startIdleTransport(): void {
    if(!this.idleTransportEnabled || this.idleController) return;
    this.idleController = new IdleTransportController({
      hooks: {
        suspend: () => this.suspendForIdle(),
        resume: () => this.resumeFromIdle(),
        pollOnce: () => this.idlePollOnce()
      }
    });
    this.idleController.start();
  }

  /**
   * Idle hook: enter socket-less mode. Gate the supervisor, stop the held-open
   * delivery machinery (catch-up poll + recovery), cancel pending dials, and
   * close every live socket. relayEntries and isSubscribedFlag are KEPT so
   * resumeFromIdle() can re-dial and re-arm the live REQ; only the sockets and
   * the active-set claims are dropped.
   */
  private suspendForIdle(): void {
    if(this.idleGated) return;
    this.idleGated = true;
    this.log('[NostrRelayPool] idle: closing sockets, entering tick mode');

    if(this.backfillPollInterval) {
      clearInterval(this.backfillPollInterval);
      this.backfillPollInterval = null;
    }
    if(this.recoveryInterval) {
      clearInterval(this.recoveryInterval);
      this.recoveryInterval = null;
    }
    for(const timer of this.dialTimers) {
      clearTimeout(timer);
    }
    this.dialTimers.clear();

    for(const entry of this.relayEntries) {
      entry.instance.disconnect();
    }
    this.activeUrls.clear();
    this.notifyStateChange();
    // Tell higher layers we've gone socket-less. The mesh tears down here so P2P
    // is strictly a foreground feature (relay remains the delivery floor).
    this.emitTransportMode('idle');
  }

  /**
   * Idle hook: return to ACTIVE. Un-gate the supervisor, restart the delivery
   * backbone timers, and re-dial every relay. openRelaySocket() re-subscribes
   * the live REQ because isSubscribedFlag stayed true through idle.
   */
  /**
   * PALM-PILOT RESUME: treat a return to the foreground as a fresh boot for the
   * transport. Kill every socket — including ones that merely LOOK connected —
   * and dial fresh ones; never try to resurrect a socket that lived through a
   * hidden period.
   *
   * Why this exists (the "Reconnecting until app restart" wedge): on a locked
   * phone the OS suspends JS timers, so the idle controller's 60s hidden-grace
   * teardown never fires and the pool stays in ACTIVE mode while the OS murders
   * every WebSocket silently. No close event is ever delivered, so instances
   * keep reporting 'connected' — and everything that could heal them
   * (superviseConnections, the resume cooldown-clear) trusts that state. The
   * result is a pool that is structurally at zero live sockets forever, with a
   * "Reconnecting" banner to match, recoverable only by killing the app. This
   * is exactly the case where reviving is hopeless and replacing is cheap.
   *
   * What it does NOT do: no backfill burst. Redials triggered by the reset have
   * their per-relay reconnect backfills suppressed for a short window — the live
   * REQ re-arms with a `since` watermark on every fresh socket and the 15s
   * watermark poll drains any gap sequentially, so the reset can never
   * re-create the wake black screen. Delivery durability (write quarantines,
   * wrap parking, dedup, watermarks) is untouched.
   *
   * No-op while idle-gated (the idle controller's resumeFromIdle owns that
   * transition — it already dials fresh) and for a short window after an idle
   * resume (the same foreground transition would otherwise kill the sockets
   * resumeFromIdle just opened — the two listeners fire on the same event).
   */
  private lastSyncRecoveryAt = -Infinity;
  /** Share one socket recovery across metadata/selected-chat retries. */
  recoverSyncTransport(): void {
    if(Date.now() - this.lastSyncRecoveryAt < 60_000) return;
    this.lastSyncRecoveryAt = Date.now();
    this.hardResetSockets('sync-recovery');
  }

  private hardResetSockets(reason: string): void {
    if(this.idleGated) return;
    if(Date.now() - this.lastResumeFromIdleAt < RESUME_RACE_GUARD_MS) return;
    this.log('[NostrRelayPool] hard reset (' + reason + '): closing every socket, dialing fresh');
    // Arm the wake-latency breadcrumbs: they clear themselves on the first
    // 'connected' state change and the first successful chat delivery after
    // this point (stale values past RESUME_BREADCRUMB_MAX_AGE_MS are dropped).
    this.resumeConnectAt = this.resumeDeliverAt = Date.now();

    // Reset-redials must not each fire a reconnect backfill (burst — see
    // RESUME_BACKFILL_SUPPRESSION_MS).
    this.suppressReconnectBackfillUntil = Date.now() + RESUME_BACKFILL_SUPPRESSION_MS;

    // ATOMIC TEARDOWN: the real NostrRelay.disconnect() synchronously fires
    // onStateChange('disconnected'), which re-enters superviseConnections()
    // while activeUrls still holds the relay this loop is killing — each
    // iteration would schedule its own fresh initialize/dial, those timers
    // survive the dialTimers.clear() below (it has already run by then), and
    // they stay valid once the intended pass re-adds the URLs: duplicate
    // identity decrypts and dial churn on every resume. Supervision is
    // suppressed for the whole teardown; the intended dial runs exactly
    // once, below, after it is over.
    this.teardownInFlight = true;
    try {
      // Cancel staggered dials still pending from a previous sweep so a deferred
      // open cannot resurrect a socket this reset just killed.
      for(const timer of this.dialTimers) {
        clearTimeout(timer);
      }
      this.dialTimers.clear();

      // Kill every socket, healthy or zombie alike. disconnect() nulls the WS
      // handlers first, so a late close event from a zombie cannot re-enter the
      // reconnect machinery.
      for(const entry of this.relayEntries) {
        entry.instance.disconnect();
      }
      this.activeUrls.clear();

      // Clean slate for relay health (cooldowns, flaps, strike refunds, backoff).
      // Its trailing superviseConnections() call is swallowed by the guard —
      // deliberately: the reset dials the full set exactly once, below.
      this.resetRelayCooldowns();
    } finally {
      this.teardownInFlight = false;
    }

    // Dial the full set fresh, staggered: every entry is now 'disconnected'
    // with a cleared bench and a clean health slate.
    void this.superviseConnections();

    this.notifyStateChange();
    // Honest banner: the user just picked the device up — we are reconnecting
    // AND about to catch up, not merely "Reconnecting...". Cleared by the UI the
    // moment a relay is live again.
    rootScope.dispatchEvent('phantomchat_resume_sync', {active: true});
  }

  private resumeFromIdle(): void {
    if(!this.idleGated) return;
    this.idleGated = false;
    this.lastResumeFromIdleAt = Date.now();
    this.log('[NostrRelayPool] active: reopening sockets, live streaming');
    // Same breadcrumbs as hardResetSockets — an idle resume also dials fresh.
    this.resumeConnectAt = this.resumeDeliverAt = Date.now();

    if(!this.backfillPollInterval) this.startBackfillPoll();
    if(!this.recoveryInterval) this.startRecovery();

    void this.superviseConnections();
    this.notifyStateChange();
    // Back to live: higher layers may re-establish (the mesh re-dials its
    // capability-gated peers now that a foreground session has resumed).
    this.emitTransportMode('active');
  }

  /**
   * Notify the transport-mode subscriber (if any) of an ACTIVE⇄IDLE transition.
   * Isolated + swallowed so a listener throwing can never wedge suspend/resume.
   */
  private emitTransportMode(mode: TransportMode): void {
    if(!this.onTransportModeChange) return;
    try {
      this.onTransportModeChange(mode);
    } catch(err) {
      this.log.warn('[NostrRelayPool] onTransportMode listener threw:', err);
    }
  }

  /**
   * Idle hook: one heartbeat tick — `open → REQ → EOSE → close`. Briefly
   * connects a small set of read relays, runs the existing (well-tested)
   * paginated since-walk to pull anything new, dispatches it through the normal
   * ingest path, then closes the sockets again. Resolves true iff at least one
   * new chat message was delivered. Never throws.
   */
  private async idlePollOnce(): Promise<boolean> {
    if(this.idleTickInFlight) return false;
    this.idleTickInFlight = true;
    const before = this.deliveredMessageCount;
    try {
      await this.openRelaysForTick();
      // backfillRecent() walks connected read relays since the watermark and
      // dispatches through handleIncomingMessage (which advances deliveredMessageCount).
      await this.backfillRecent();
    } catch(err) {
      this.log.warn('[NostrRelayPool] idle tick failed:', err);
    } finally {
      this.closeRelaysAfterTick();
      this.idleTickInFlight = false;
    }
    return this.deliveredMessageCount > before;
  }

  /**
   * Open (briefly) up to IDLE_TICK_RELAY_COUNT read relays for a single idle
   * tick and wait for them to connect. Tracked in idleTickUrls so
   * closeRelaysAfterTick() drops exactly the sockets this opened. Best-effort:
   * a relay that fails to connect in time is simply skipped by backfillRecent's
   * connected-only filter.
   */
  private async openRelaysForTick(): Promise<void> {
    const allRead = this.relayEntries.filter(
      (e) => e.config.read && this.enabled.get(e.config.url) !== false
    );
    const readEntries = allRead.slice(0, NostrRelayPool.IDLE_TICK_RELAY_COUNT);

    this.idleTickUrls.clear();
    await Promise.all(readEntries.map(async(entry) => {
      this.idleTickUrls.add(entry.config.url);
      try {
        if(entry.instance.getState() === 'disconnected') {
          await entry.instance.initialize();
          entry.instance.connect();
        }
        await this.waitForConnected(entry, NostrRelayPool.IDLE_TICK_CONNECT_TIMEOUT_MS);
      } catch(err) {
        this.log.warn('[NostrRelayPool] idle tick connect failed:', entry.config.url, err);
      }
    }));
  }

  private waitForConnected(entry: RelayEntry, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const start = Date.now();
      const check = (): void => {
        if(entry.instance.getState() === 'connected') return resolve();
        if(Date.now() - start >= timeoutMs) return resolve();
        setTimeout(check, 50);
      };
      check();
    });
  }

  private closeRelaysAfterTick(): void {
    // Tick/resume race guard. resumeFromIdle() can fire while this tick is still
    // in flight (user foregrounds mid-poll): it flips idleGated=false and re-dials
    // every relay for live streaming. If we then disconnect our tick URLs we would
    // kill the socket resume just reopened — a dead stream that only self-heals on
    // the supervisor's next redial. When ungated, resume owns the sockets: drop
    // our tracking and leave them open (our tick set is a subset of resume's).
    if(!this.idleGated) {
      this.idleTickUrls.clear();
      return;
    }
    for(const url of this.idleTickUrls) {
      this.relayEntries.find((e) => e.config.url === url)?.instance.disconnect();
    }
    this.idleTickUrls.clear();
  }

  /**
   * Flap detection. Called on every relay state transition. A relay that stays
   * connected past RELAY_FLAP_WINDOW_MS is healthy and resets its flap counter;
   * one that drops sooner counts as a flap. After RELAY_FLAP_THRESHOLD
   * consecutive flaps we set an exponentially-growing cooldown AND call
   * disconnect() to stop the instance's own forever-retry loop, so the relay
   * goes quiet until the next recovery sweep past `cooldownUntil` revives it.
   *
   * Side effects (disconnect) run AFTER all health fields are updated so the
   * re-entrant onStateChange('disconnected') disconnect triggers is a no-op.
   */
  private trackRelayHealth(url: string, state: string): void {
    let health = this.relayHealth.get(url);
    if(!health) {
      health = {connectedAt: -1, flaps: 0, cooldownUntil: 0, lastState: 'disconnected', failedConnects: 0};
      this.relayHealth.set(url, health);
    }

    const now = Date.now();
    const wasConnected = health.lastState === 'connected';
    health.lastState = state;

    if(state === 'connected') {
      health.connectedAt = now;
      health.failedConnects = 0; // reachable again — clear the failover streak
      // Back up — no longer part of any in-flight correlated drop. Without
      // this, a relay that recovered and then flaps again inside the window
      // would still see the stale drop history and evade flap accounting.
      this.recentDrops = this.recentDrops.filter((d) => d.url !== url);
      // Same anti-staleness for the dial-failure correlation set: a relay that
      // made it is no longer part of an in-flight network outage.
      this.recentDialFailures = this.recentDialFailures.filter((d) => d.url !== url);
      this.recentFailoverBenches = this.recentFailoverBenches.filter((b) => b.url !== url);
      return;
    }

    // Failover: a relay entering 'reconnecting' without ever having connected is
    // a failed socket attempt. After RELAY_FAILOVER_THRESHOLD of these in a row,
    // bench this ACTIVE relay and let a standby take its slot — a relay the
    // device simply can't reach shouldn't monopolise one of the few live slots.
    // (A relay that connected then dropped has failedConnects reset to 0 above,
    // so a healthy relay's blip never trips this.)
    if(state === 'reconnecting' && !wasConnected) {
      // Correlated-failure check first: if several DISTINCT relays failed to
      // dial inside the window, the device's network is down (frozen-tab wake
      // into a dead radio), not N relays independently unreachable — skip
      // failover accounting entirely (no increment, no bench). Without this,
      // a wake benches the whole pool as "sick" for a local network moment.
      this.recentDialFailures = this.recentDialFailures.filter((d) => now - d.t < NETWORK_DROP_WINDOW_MS);
      const failure = {url, t: now, charged: false};
      this.recentDialFailures.push(failure);
      const distinctDialFailures = new Set(this.recentDialFailures.map((d) => d.url)).size;
      if(distinctDialFailures >= NETWORK_DROP_THRESHOLD) {
        this.log(
          '[NostrRelayPool] correlated dial failure —', distinctDialFailures,
          'relays unreachable within', NETWORK_DROP_WINDOW_MS / 1000, 's; network event, no failover counted'
        );
        // Correlation only becomes provable when the Nth DISTINCT relay fails,
        // so relays #1..N-1 were already charged strikes — and possibly benched
        // — before the network event was visible. Undo that: restore any bench
        // handed out inside this window (recovering the strike count as it was
        // at bench time), then refund every strike charged to an in-window
        // failure. Pre-window strikes survive — they were earned solo.
        let unbenched = false;
        this.recentFailoverBenches = this.recentFailoverBenches.filter((b) => {
          if(now - b.t >= NETWORK_DROP_WINDOW_MS) return false; // stale record, drop
          const h = this.relayHealth.get(b.url);
          if(h) {
            h.failedConnects = b.prevFailedConnects; // refund step below nets out the in-window charge
            h.cooldownUntil = 0;
          }
          unbenched = true;
          return false; // handled — remove
        });
        for(const d of this.recentDialFailures) {
          if(!d.charged) continue;
          d.charged = false;
          const h = this.relayHealth.get(d.url);
          if(h) h.failedConnects = Math.max(0, h.failedConnects - 1);
        }
        if(unbenched) void this.superviseConnections(); // re-activate + re-dial the refunded relays
        return;
      }

      health.failedConnects = (health.failedConnects || 0) + 1;
      failure.charged = true;
      if(this.activeUrls.has(url) && health.failedConnects >= RELAY_FAILOVER_THRESHOLD) {
        this.recentFailoverBenches.push({url, t: now, prevFailedConnects: health.failedConnects});
        health.failedConnects = 0;
        this.log('[NostrRelayPool] relay unreachable — failing over off', url);
        this.benchRelay(url, RELAY_COOLDOWN_BASE_MS);
        return;
      }
    }

    // Only a transition out of a real connected session is a candidate flap.
    // connectedAt uses a -1 sentinel (0 is a valid timestamp under fake clocks).
    if(!wasConnected || health.connectedAt < 0) return;
    const connectedFor = now - health.connectedAt;
    health.connectedAt = -1;

    if(connectedFor >= RELAY_FLAP_WINDOW_MS) {
      health.flaps = 0; // healthy session — clear the streak
      return;
    }

    // Correlated-drop check: if several relays fell out of 'connected' inside
    // the window, this is the device's network blipping, not relay sickness —
    // skip flap accounting for the drop entirely (no increment, no bench).
    this.recentDrops = this.recentDrops.filter((d) => now - d.t < NETWORK_DROP_WINDOW_MS);
    this.recentDrops.push({url, t: now});
    const distinctRelaysDown = new Set(this.recentDrops.map((d) => d.url)).size;
    if(distinctRelaysDown >= NETWORK_DROP_THRESHOLD) {
      this.log(
        '[NostrRelayPool] correlated drop —', distinctRelaysDown,
        'relays down within', NETWORK_DROP_WINDOW_MS / 1000, 's; network event, no flap counted'
      );
      return;
    }

    health.flaps++;
    if(health.flaps < RELAY_FLAP_THRESHOLD) return;

    const backoff = Math.min(
      RELAY_COOLDOWN_BASE_MS * 2 ** (health.flaps - RELAY_FLAP_THRESHOLD),
      RELAY_COOLDOWN_MAX_MS
    );
    this.log(
      '[NostrRelayPool] relay flapping — cooling down', url,
      'for', Math.round(backoff / 1000), 's (flaps:', health.flaps + ')'
    );
    // Bench for the cooldown window: frees the slot for a standby AND stops the
    // instance's own auto-reconnect loop.
    this.benchRelay(url, backoff);
  }

  private notifyStateChange(): void {
    // Debounce: batch multiple relay changes into a single dispatch cycle.
    // Without this, 5 relays each firing a state change produces 5+ separate
    // `phantomchat_relay_state` event bursts, each triggering DOM updates in
    // ConnectionStatusComponent — causing UI thrash during chat switches.
    if(this.notifyStateChangeTimer) {
      return; // already scheduled
    }
    this.notifyStateChangeTimer = setTimeout(() => {
      this.notifyStateChangeTimer = null;
      this.flushStateChange();
    }, NostrRelayPool.STATE_DEBOUNCE_MS);
  }

  private flushStateChange(): void {
    const connected = this.getConnectedCount();
    const total = this.relayEntries.length;
    // Eligible = active (non-benched) relays. A benched relay re-enters the
    // eligible set when the recovery sweep revives it past cooldown, at which
    // point it must connect before all-green can fire again.
    const eligible = this.relayEntries.filter((e) => this.activeUrls.has(e.config.url)).length;
    if(this.onStateChangeCb) {
      this.onStateChangeCb(connected, total, eligible);
    }
    for(const cb of this._stateChangeListeners) {
      try {
        cb(connected, total, eligible);
      } catch(err) {
        this.log.debug('[NostrRelayPool] extra state-change listener threw:', err);
      }
    }

    // Dispatch phantomchat_relay_state events for each relay
    for(const entry of this.relayEntries) {
      rootScope.dispatchEvent('phantomchat_relay_state', {
        url: entry.config.url,
        connected: entry.instance.getState() === 'connected',
        latencyMs: entry.instance.getLatency(),
        read: entry.config.read,
        write: entry.config.write
      });
    }
  }

  /**
   * Re-dispatch phantomchat_relay_state for a single relay (e.g. after a latency
   * update). Cheaper than notifyStateChange() when only one value changed.
   */
  private notifyRelayUpdate(url: string): void {
    // Route through the debounced path so a single relay's latency update
    // doesn't produce an immediate out-of-band dispatch that bypasses batching.
    this.notifyStateChange();
  }

  private dispatchRelayListChanged(): void {
    const list = this.configs.map(c => ({
      url: c.url,
      read: c.read,
      write: c.write,
      enabled: this.enabled.get(c.url) !== false
    }));
    rootScope.dispatchEvent('phantomchat_relay_list_changed', list);
  }

  // ─── Persistence ───────────────────────────────────────────────

  private async loadRelayConfig(): Promise<RelayConfig[]> {
    try {
      const db = await this.openDB();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('config', 'readonly');
        const store = tx.objectStore('config');
        const request = store.get(IDB_RELAY_CONFIG_KEY);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const result = request.result;
          resolve(result ? result.value : []);
        };
      });
    } catch{
      // Fallback: try localStorage
      try {
        const stored = localStorage.getItem(IDB_RELAY_CONFIG_KEY);
        return stored ? JSON.parse(stored) : [];
      } catch{
        return [];
      }
    }
  }

  private persistRelayConfig(): void {
    // Fire-and-forget persist
    this.saveRelayConfig(this.configs).catch(() => {
      // Fallback to localStorage
      try {
        localStorage.setItem(IDB_RELAY_CONFIG_KEY, JSON.stringify(this.configs));
      } catch{
        // ignore
      }
    });
  }

  private async saveRelayConfig(configs: RelayConfig[]): Promise<void> {
    const db = await this.openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('config', 'readwrite');
      const store = tx.objectStore('config');
      const request = store.put({id: IDB_RELAY_CONFIG_KEY, value: configs});
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  }

  private async openDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('PhantomChatPool', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(closeOnVersionChange(request.result));
      request.onupgradeneeded = () => {
        const db = request.result;
        if(!db.objectStoreNames.contains('config')) {
          db.createObjectStore('config', {keyPath: 'id'});
        }
      };
    });
  }
}

// ─── Shared transport (issue #257) ─────────────────────────────────────────
//
// ONE NostrRelayPool per JS context, shared by every consumer (bridge,
// ChatAPI, group-api, device-sync / mesh signaling). Before this, each
// consumer constructed its own pool over the full relay list — at least two
// sockets per relay URL per window, each NostrRelay keeping its OWN reconnect
// counter and cooldown ladder, so benching a bad relay in one pool did not
// bench it in the others and the diag log showed interleaved attempt counters
// for the same URL.
//
// The shared pool owns the transport policy — dial-staggered, idle-capable
// (one app-wide ACTIVE/IDLE rhythm; per-consumer socket policies over the same
// relays are incoherent by construction) — and loads the identity ONCE.
// First-acquirer-wins applies to the RELAY SET and the IDENTITY both: options
// are honoured only at pool creation (the normal boot order passes the keys at
// the BRIDGE's acquire — see phantomchat-bridge init() — so the one identity
// load skips the redundant PBKDF2), so a later acquirer's `relays` /
// `preloadedIdentity` are ignored.
// Consumers subscribe via the add/setter callbacks and hold a release handle:
// the pool is disconnected only when the LAST acquirer releases it.

let _sharedPool: NostrRelayPool | null = null;
let _sharedPoolAcquirers = 0;

export interface SharedRelayPoolOptions {
  /**
   * Relay set. Applied when the acquiring caller CREATES the pool (typically
   * the bridge, with the canonical /relays.json list); later acquirers share
   * that set.
   */
  relays?: RelayConfig[];
  /**
   * Pre-decrypted identity, honoured only at pool creation — the shared pool
   * decrypts its identity exactly once either way (preloaded skips the PBKDF2
   * when the acquirer already has the keys). In the real boot order the BRIDGE
   * passes these at acquire (#262); ChatAPI's own preloadedIdentity is the
   * fallback for boots where ChatAPI acquires the pool first (tests/DI).
   */
  preloadedIdentity?: { publicKey: string; privateKeyHex: string };
}

/**
 * Acquire the shared transport. Every call bumps the refcount; the returned
 * `release` must be called when the consumer tears down. Releasing is
 * idempotent, and only the last release disconnects the pool.
 */
export function acquireSharedRelayPool(
  options: SharedRelayPoolOptions = {}
): { pool: NostrRelayPool; release: () => void } {
  if(!_sharedPool) {
    _sharedPool = new NostrRelayPool({
      relays: [...(options.relays ?? DEFAULT_RELAYS)],
      // NO primary message handler: real consumers wire addOnMessageListener
      // (or setOnMessage) and detach on teardown. Messages arriving before the
      // first consumer attaches are deferred and drained at attach — a no-op
      // placeholder would burn them through the dedup gate (boot-order
      // regression, #261 review).
      dialStaggerMs: RELAY_DIAL_STAGGER_MS,
      idleTransport: true,
      ...(options.preloadedIdentity ? {preloadedIdentity: options.preloadedIdentity} : {})
    });
  }
  _sharedPoolAcquirers++;
  const pool = _sharedPool;
  let released = false;
  return {
    pool,
    release: () => {
      if(released) return;
      released = true;
      _sharedPoolAcquirers--;
      if(_sharedPoolAcquirers <= 0 && _sharedPool === pool) {
        _sharedPool = null;
        _sharedPoolAcquirers = 0;
        pool.disconnect();
      }
    }
  };
}

/**
 * The current shared pool, if any — diagnostics and tests.
 */
export function getSharedRelayPool(): NostrRelayPool | null {
  return _sharedPool;
}

/**
 * TEST-ONLY: drop the shared pool without touching any consumer's release
 * handles. Mirrors "a fresh JS context" so tests cannot leak transport state
 * into each other through the module singleton.
 */
export function resetSharedRelayPool(): void {
  if(_sharedPool) {
    _sharedPool.disconnect();
  }
  _sharedPool = null;
  _sharedPoolAcquirers = 0;
}

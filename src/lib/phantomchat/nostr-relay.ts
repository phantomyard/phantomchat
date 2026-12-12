/**
 * Nostr Relay Storage - NIP-17 gift-wrapped message storage and retrieval
 *
 * Provides offline message storage via Nostr relays using kind 1059 gift-wrapped
 * direct messages (NIP-17). Messages are encrypted with NIP-44 inside a
 * rumor(14) -> seal(13) -> gift-wrap(1059) envelope for metadata privacy.
 *
 * Migration history:
 * - Phase 2: NIP-04 removed, all encryption moved to NIP-44
 * - Phase 4: Kind 4 removed, all messaging moved to NIP-17 gift-wrap (kind 1059)
 */

import {Logger, logger} from '@lib/logger';
import * as secp256k1 from '@noble/secp256k1';
import {wrapV2, wrapNip17Message, isV2Event} from './nostr-crypto';
import {getNostrUnwrapClient} from './nostr-unwrap-client';
import {finalizeEvent, verifyEvent} from 'nostr-tools/pure';
import {loadEncryptedIdentity, loadBrowserKey, decryptKeys} from './key-storage';
import {importStoredAccount} from './nostr-identity';
// npubEncode comes straight from nostr-tools (not via nostr-identity) so a
// partial nostr-identity mock in tests cannot break setIdentity().
import {npubEncode} from 'nostr-tools/nip19';
import {logSwallow, swallowHandler} from './log-swallow';
import {isNetworkOffline, OFFLINE_RETRY_PROBE_MS} from './network-status';

// Use the etc namespace for utility functions
const {bytesToHex, hexToBytes} = secp256k1.etc;

/**
 * NIP-17 gift-wrap event kind (kind 1059)
 */
export const NOSTR_KIND_GIFTWRAP = 1059;

/**
 * Kind 0 metadata event
 */
export const NOSTR_KIND_METADATA = 0;

/**
 * NIP-25 reaction event (kind 7) — plaintext, referenced via e/p tags.
 */
export const NOSTR_KIND_REACTION = 7;

/**
 * NIP-09 delete event (kind 5) — used by PhantomChat to retract a kind-7 reaction.
 */
export const NOSTR_KIND_DELETE = 5;

/**
 * Typing indicator (kind 20001) — a NIP-16 EPHEMERAL event (range 20000–29999).
 * Relays do NOT store ephemeral events; they only fan them out to connected
 * subscribers. That makes typing perfect as a transient signal: it cannot be
 * replayed on reconnect and self-expires the instant nobody is listening. The
 * sender (phantombot, or any PhantomChat peer) p-tags the recipient; the
 * recipient injects a native `updateUserTyping` (three-dots, 6s auto-expiry).
 * Must match phantombot's `NOSTR_KIND_TYPING`.
 */
export const NOSTR_KIND_TYPING = 20001;

/**
 * Activity bubble (kind 20002) — NIP-16 EPHEMERAL like typing, content NIP-44
 * encrypted to us. Must match phantombot's NOSTR_KIND_ACTIVITY and
 * ./activity/wire.ts.
 */
export const NOSTR_KIND_ACTIVITY = 20002;

/**
 * WebRTC P2P signaling (kind 21050) — a NIP-16 EPHEMERAL event carrying a
 * NIP-44-direct-encrypted offer/answer/ICE-candidate/hello/bye. Signed with the
 * peer's REAL key so the recipient derives the conversation key from
 * `event.pubkey`. Distinct from chat gift-wraps (1059) so the chat pipeline
 * never tries to unwrap a signal, and ephemeral so stale offers aren't stored.
 * ChatAPI does the decrypt + routes to the mesh. Must match phantombot's
 * `NOSTR_KIND_P2P_SIGNAL`.
 */
export const NOSTR_KIND_P2P_SIGNAL = 21050;

/**
 * NIP-38 user-status / presence (kind 30315, parameterized-replaceable). A peer
 * (phantombot, or any PhantomChat client) republishes one of these on a ~60s
 * heartbeat, p-tagged to us and carrying `["status","online"]`. We treat each as
 * a liveness beat: the contact shows a REAL "Online" while beats arrive and
 * flips to "last seen at HH:MM" once they stop past the offline threshold. Like
 * typing it's plaintext (not gift-wrapped) and routed through the raw-event
 * handler. Must match phantombot's `NOSTR_KIND_PRESENCE`.
 */
export const NOSTR_KIND_PRESENCE = 30315;

/**
 * NIP-42 auth event kind (kind 22242) — the signed answer to a relay's
 * ["AUTH", <challenge>] frame. See handleAuthChallenge().
 */
export const NOSTR_KIND_AUTH = 22242;

/**
 * Hard cap on the initial replay a REQ pulls before going live. Per NIP-01
 * `limit` applies only to the stored-event phase; live events still stream
 * afterwards. Bounds the gift-wrap firehose on (re)connect even when a `since`
 * watermark is absent (cold client) or very old.
 */
export const SUBSCRIBE_REPLAY_LIMIT = 100;

/**
 * Backoff for re-arming a live REQ the relay ended on an open socket (see
 * NostrRelay.dropLiveSubscription). A relay that keeps refusing costs one REQ
 * per LIVE_REARM_MAX_MS at worst.
 */
export const LIVE_REARM_BASE_MS = 5_000;
export const LIVE_REARM_MAX_MS = 300_000;

// Max pages a single backfill walk will pull (see getMessagesPaged). Bounds the
// work one poll tick can do — SUBSCRIBE_REPLAY_LIMIT * this many wraps — while
// still being deep enough that a realistic offline gap closes in one pass. When
// the cap IS hit the walk reports `truncated` and hands back a resume cursor, so
// the backlog drains across ticks instead of being silently skipped.
export const BACKFILL_MAX_PAGES = 20;

/**
 * How a backfill walk ended (see getMessagesPaged).
 *
 * The distinction that matters is EVIDENCE vs IGNORANCE. Only 'exhausted' is
 * positive evidence that a range holds nothing older; 'unknown' means the walk
 * never got an answer (not connected, socket threw, page timed out) and says
 * nothing at all about the range. Callers may clear gap state on 'exhausted'
 * only — never on 'unknown', which would mistake a failure to look for a
 * confirmed absence and strand the wraps below the cursor.
 */
export type WalkOutcome = 'exhausted' | 'truncated' | 'unknown';

/**
 * Decrypted message structure returned by getMessages.
 * After NIP-17 migration, includes rumor kind and tags for routing.
 */
export interface DecryptedMessage {
  id: string;
  from: string;
  content: string;
  timestamp: number;
  /** Rumor kind: 14 = text DM, 15 = file message */
  rumorKind?: number;
  /** Rumor tags (e.g., receipt-type, file metadata) */
  tags?: string[][];
}

/**
 * Generic Nostr event
 */
export interface NostrEvent {
  id?: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig?: string;
}

/**
 * Singleton relay instance for publishing events.
 * Set by NostrRelay.initialize() when the relay connects.
 */
let activeRelay: NostrRelay | null = null;

/**
 * Publish a kind 0 metadata event to the active relay.
 * Used by identity settings to update profile information.
 */
export async function publishKind0Metadata(metadata: {
  name?: string;
  display_name?: string;
  nip05?: string;
  about?: string;
  picture?: string;
  website?: string;
  lud16?: string;
}): Promise<string> {
  if(!activeRelay) {
    throw new Error('No active relay connection. Connect to a relay first.');
  }

  return activeRelay.publishMetadataEvent(metadata);
}

/**
 * Publish a signed event to the active relay.
 */
export async function publishEvent(event: NostrEvent): Promise<void> {
  if(!activeRelay) {
    throw new Error('No active relay connection. Connect to a relay first.');
  }

  activeRelay.sendRawEvent(event);
}

/**
 * NostrRelay - NIP-44 encrypted message storage and retrieval
 *
 * Stores encrypted direct messages on Nostr relays as kind 1059 gift-wrap events.
 * When the recipient comes online, messages can be retrieved and unwrapped.
 */
export class NostrRelay {
  private relayUrl: string;
  private ws: WebSocket | null = null;
  private connectionState: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' = 'disconnected';
  private log: Logger;

  // Identity
  private privateKey: Uint8Array = new Uint8Array();
  private publicKey: string = '';
  private ownId: string = '';

  // Message handler
  private onMessageHandler: ((message: DecryptedMessage) => void) | null = null;

  // Raw event handler — fires for non-giftwrap kinds that the subscription
  // filter allows through (kind-7 reactions, kind-5 deletes). Plaintext
  // Nostr events are NOT unwrapped since they have no rumor envelope.
  private onRawEventHandler: ((event: NostrEvent) => void) | null = null;

  // Receipt handler (delivery/read receipts)
  private onReceiptHandler: ((receipt: {eventId: string; type: 'delivery' | 'read'; from: string}) => void) | null = null;

  // Pre-decrypt dedup gate. Returns true the FIRST time an event id is seen and
  // false thereafter. Set by the pool to a SHARED (pool-wide) seen-set so that
  // the SAME gift-wrap arriving from multiple relays — or replayed on a
  // reconnect backfill — is verified + NIP-44-decrypted ONCE, not once per
  // relay. Gift-wrap unwrap is the dominant main-thread cost (secp256k1), so
  // skipping it for duplicates before any crypto runs is the single biggest
  // snappiness win. No-op (everything processed) when unset.
  private claimEvent: ((eventId: string) => boolean) | null = null;

  // Rollback for the gate above. A claim is only a promise to PROCESS the wrap;
  // if processing then fails we must hand the id back, or the wrap is poisoned
  // in the shared seen-set and no replay path can ever recover it. Set by the
  // pool alongside claimEvent. No-op when unset.
  private releaseEvent: ((eventId: string, error?: Error) => void) | null = null;

  // Success counterpart of `releaseEvent`: the wrap unwrapped cleanly, so the
  // pool can forget any failure count it accrued (see wrapFailures). Without it
  // a wrap that fails twice, then succeeds, carries its two strikes forever and
  // parks one failure early next time. No-op when unset.
  private commitEvent: ((eventId: string) => void) | null = null;

  // State change callback — notifies pool when relay connects/disconnects
  public onStateChange: ((state: 'disconnected' | 'connecting' | 'connected' | 'reconnecting') => void) | null = null;

  // Latency update callback — fires whenever measureLatency updates latencyMs.
  // Pool re-dispatches as phantomchat_relay_state.
  public onLatencyUpdate: ((latencyMs: number) => void) | null = null;

  // Subscription management
  private subscriptionId: string = '';
  // Retain only active REQs: auth-required CLOSED terminates the relay-side
  // subscription, so answering AUTH alone cannot recover a read or live stream.
  private requests = new Map<string, {payload: string; rejected: boolean; retried: boolean}>();
  private readAuthEventId: string | null = null;
  private readAuthAccepted = false;
  private readAuthChallenge: string | null = null;
  // The relay refused our last AUTH with OK false and no fresh AUTH has been
  // sent since. An auth-required CLOSED for the live REQ that lands AFTER that
  // refusal can never be retried by an accepted AUTH, so it re-arms instead.
  private readAuthRejected = false;
  // Re-arm timer for a live REQ the relay CLOSED (or left unauthenticated)
  // while the socket stayed open. Without it the subscription stayed dead
  // until the socket happened to drop — typing dots and live DMs silently
  // stopped on that relay. Backoff doubles from LIVE_REARM_BASE_MS up to
  // LIVE_REARM_MAX_MS; EOSE on the live REQ resets it.
  private liveRearmTimer: ReturnType<typeof setTimeout> | null = null;
  private liveRearmAttempts = 0;
  // Intent flag: true once a live REQ has been written to the socket and not
  // torn down. It tracks *intent*, NOT wire state — the pool's catch-up poll
  // and reconnect re-arm can briefly diverge from it. Named accordingly so it
  // isn't mistaken for "events are physically streaming right now".
  private liveReqArmed: boolean = false;
  public pendingSubscribe: boolean = false;
  // Watermark provider for the live subscription's `since`. Set by the pool to
  // its catch-up watermark (lastSeen − fuzz). Without it the live REQ is naked
  // and the relay replays the ENTIRE gift-wrap history on every (re)connect.
  // Called at REQ time so onopen re-arms always use a fresh watermark.
  public liveSubscribeSince: (() => number | undefined) | null = null;
  // WU-3: resolves when the relay sends EOSE for the message subscription
  // (the "live from here" marker). null until subscribeMessages() arms it.
  private subscriptionReady: {promise: Promise<boolean>; resolve: (v: boolean) => void} | null = null;

  // Reconnection — fast retries first, then persistent backoff.
  // After the initial burst (1s, 2s, 4s), retries continue every ~10s
  // (±25% jitter so a fleet of dropped relays doesn't re-dial in lockstep)
  // indefinitely. A relay glitch should not permanently kill the subscription.
  private reconnectAttempts: number = 0;
  private connectedAt: number = -1;
  private readonly reconnectHealthyAfterMs = 30_000;
  private readonly reconnectBurstDelays: number[] = [1000, 2000, 4000];
  private readonly reconnectBackoffMs: number = 10000;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  // Bad-relay cooldown (#61 R4). After this many consecutive failed reconnects
  // (the 3-step burst + a few steady ~10s backoff tries), a relay is treated as
  // "bad" and benched instead of hammering it every ~10s forever. During a
  // cooldown window no reconnect is attempted and one line is logged on
  // entering it; counters reset after a sustained healthy connection. Brief
  // opens must not refund the failure budget.
  // #257: a relay that is PERMANENTLY bad (e.g. fails from browser origins only)
  // was still dialled once per flat 60s window forever — ~60 dials/hour per
  // instance, and duplicate instances multiply it. The bench now ESCALATES
  // 60s → 2m → 5m → 15m (capped, ±25% jitter) per consecutive window, so a
  // never-recovering relay settles at ~4 dials/hour. The ladder only advances
  // while the relay keeps failing: it resets to the 60s base together with the
  // attempt counter after a sustained healthy connection (30s rule), and the
  // fresh-network reset (offline→online) clears it too, so the all-relays-red
  // stall stays impossible — a resumed network re-probes everything at the
  // short base schedule.
  private readonly reconnectCooldownAfter: number = 6;
  private reconnectCooldownMs: number = 60_000; // first-window bench (base of the ladder)
  private readonly reconnectCooldownLadder: number[] = [60_000, 120_000, 300_000, 900_000];
  private cooldownWindow: number = 0;
  private inCooldown: boolean = false;
  // Connect-attempt watchdog. A WebSocket handshake can hang in 'connecting'
  // for minutes (browser TCP timeout) when the network is half-up — far longer
  // than any retry interval. Cap a single dial at 10s: on timeout the socket
  // is torn down and the failure feeds the normal retry schedule.
  private readonly connectTimeoutMs: number = 10_000;
  private connectTimeout: ReturnType<typeof setTimeout> | null = null;

  // Zombie-socket detection. A half-open TCP socket (laptop sleep/resume, NAT
  // rebind, flaky wifi) can leave the WebSocket in readyState OPEN with onclose
  // NEVER firing — the relay believes it is 'connected' while no bytes flow.
  // Normal DMs are gift-wrapped/backfilled so they recover, but typing/presence
  // are NIP-16 ephemeral (kind 20000–29999): no storage, no replay. A deaf
  // socket silently drops every tick until something external forces a reload —
  // exactly the "typing suddenly started working after a refresh" symptom.
  // The periodic latency ping is our liveness probe: count its consecutive
  // timeouts while state is 'connected' and recycle the socket after
  // maxLatencyFailures so onopen re-arms a FRESH REQ (incl. kind 20001). Gated
  // at 2 so a single slow ping never causes needless reconnect churn /
  // status-dot flicker on the periodic path. This lives entirely on the
  // background interval — nowhere near the message-render or chat-switch path,
  // so UI snappiness is untouched.
  //
  // The interval alone is too slow for the case that actually bites: a
  // long-lived PWA whose machine sleeps / switches Wi-Fi. The browser FREEZES
  // background timers during sleep, so on resume the 20s interval may not have
  // fired for minutes, and onclose never fires for a half-open socket — typing
  // stays dead the whole time. So we ALSO probe on-demand the instant the tab
  // becomes visible again or the OS regains connectivity (checkHealthNow), and
  // there we recycle on the FIRST miss: a just-resumed socket that can't answer
  // a limit:0 REQ within the timeout is conclusively dead.
  private consecutiveLatencyFailures: number = 0;
  private readonly maxLatencyFailures: number = 2;
  // Ping timeout (ms) before a latency probe is counted as failed. Field (not
  // an inline literal) so tests can shrink it without waiting the full 5s.
  private latencyPingTimeoutMs: number = 5000;
  // Timestamp of the last inbound frame (any relay message). Used by the
  // event-driven health check as a fast-path: if a frame arrived within
  // healthyInboundWindowMs the read channel is provably live, so we skip the
  // probe (avoids a REQ storm when every tab focus would otherwise ping).
  private lastInboundAt: number = 0;
  private readonly healthyInboundWindowMs: number = 5000;
  // Bound document/window listeners for on-demand health checks; held so they
  // can be detached in disconnect(). Null until registerHealthTriggers() runs.
  private boundOnVisible: (() => void) | null = null;
  private boundOnOnline: (() => void) | null = null;

  // Outbound publish buffer (FIND-3786a35f / double-message fix). A DM sent
  // while the socket is still mid-connect (cold page load — the SW reconnects
  // every relay WS and presence beats only start landing once they're OPEN)
  // used to throw out of publishRawEvent and be silently dropped: the relay
  // pool's publish() recorded a per-relay failure but had NO retry layer
  // despite safeSend's comment claiming one. Net effect: the FIRST message in a
  // fresh session vanished, the second (sockets now OPEN) went through — the
  // "have to message Lena twice" bug. Fix: buffer STORED events (gift-wraps,
  // deletes, reactions, metadata) when the socket isn't OPEN and flush them on
  // the next onopen. Ephemeral events (typing/presence, kind 20000–29999) are
  // worthless once stale, so they are NOT buffered.
  private pendingPublishes: {payload: string; eventId?: string; kind?: number; expiresAt: number}[] = [];
  private readonly maxPendingPublishes: number = 50;
  private readonly pendingPublishTtlMs: number = 30000;

  // NIP-42 AUTH state (phantomchat #130, mirror of phantombot #370). A relay
  // with `nip42_auth = true` (nostr-rs-relay) demands an authenticated session
  // before it stores our publishes — without it the relay answers OK:true and
  // silently DROPS the event: the worst failure class a transport can have.
  // The challenge is PER-CONNECTION, so authState resets on every onopen and
  // the relay re-challenges each fresh socket. Publishes rejected with
  // `auth-required:` are queued and retried once the handshake completes.
  private authState: 'none' | 'authed' = 'none';
  // Publishes rejected with auth-required:, awaiting retry post-auth. TTL- and
  // count-bounded like pendingPublishes so a broken relay can't grow it.
  private authRejectedPublishes: {eventId: string; payload: string; expiresAt: number}[] = [];
  // One retry per event: an id lands here on first auth-required rejection; a
  // second rejection after the retry means the relay still refuses — give up
  // with a loud warning instead of looping forever.
  private authRetriedIds: Set<string> = new Set();
  // Recently-sent STORED-event payloads by event id — the lookup that lets an
  // OK:false rejection be mapped back to its payload for requeue. FIFO-capped;
  // entries are deleted as soon as the relay ACKs.
  private recentPublishes: Map<string, string> = new Map();
  private readonly maxRecentPublishes: number = 50;
  // Read-back verification timing (phantomchat #130). Fields (not literals) so
  // tests can shrink them — same pattern as latencyPingTimeoutMs.
  private readBackSettleMs: number = 1500;
  private readBackTimeoutMs: number = 5000;
  /**
   * Read-back outcome hook (issue #359). Set by the pool so every read-back —
   * which we were ALREADY running after each publish (#130) — feeds the
   * per-relay health score that drives write quarantine. This is why relay
   * health costs no extra traffic and no health-check loop: it is a pure
   * by-product of sends we were making anyway. Null when unowned (tests,
   * standalone relay use).
   */
  public onReadBackResult: ((url: string, confirmed: boolean) => void) | null = null;

  // Latency tracking
  private latencyMs: number = -1;
  public directLatencyMs: number = -1;
  private latencyInterval: ReturnType<typeof setInterval> | null = null;
  // 20s (was 60s): the slower cadence meant a silently-dead socket took up to
  // ~2 min (2 misses × 60s) to recycle — minutes of dead typing/reactions on a
  // long-lived session. 20s bounds steady-state detection to ~40s, and the
  // visibility/online triggers handle the sleep/wake case instantly.
  private readonly latencyRefreshMs: number = 20000;

  /**
   * Create a new NostrRelay
   * @param relayUrl - WebSocket URL of the Nostr relay
   */
  constructor(relayUrl: string = 'wss://relay.damus.io') {
    this.relayUrl = relayUrl;
    this.log = logger('NostrRelay');
    this.subscriptionId = `phantomchat-msgs-${Date.now()}`;

    // Expose for debug inspection
    if(typeof window !== 'undefined') {
      (window as any).__phantomchatNostrRelay = this;
    }
  }

  /**
   * Initialize the relay with identity from IndexedDB
   */
  async initialize(): Promise<void> {
    this.log('[NostrRelay] initializing with relay:', this.relayUrl);

    try {
      // Load from new encrypted identity store
      const record = await loadEncryptedIdentity();
      if(!record) {
        throw new Error('No identity found. Please create or import an identity first.');
      }

      const browserKey = await loadBrowserKey();
      if(!browserKey) {
        throw new Error('Browser key missing — cannot decrypt identity.');
      }

      const {seed, nsec} = await decryptKeys(record.iv, record.encryptedKeys, browserKey);
      // Runs on every socket open: the npub-verified nsec route skips the
      // PBKDF2 seed derivation (see importStoredAccount).
      const identity = importStoredAccount({seed, nsec}, record.npub);

      this.ownId = identity.npub;

      // Convert hex private key to Uint8Array
      this.privateKey = hexToBytes(identity.privateKey);

      // Derive 32-byte x-only public key from private key
      this.publicKey = identity.publicKey;

      // Register as active relay for publishEvent/publishKind0Metadata
      activeRelay = this;

      // Arm the on-demand health triggers (visibility/online) once we have an
      // identity. connect() runs after initialize, so this is in place before
      // the first socket opens.
      this.registerHealthTriggers();

      this.log('[NostrRelay] initialized for npub:', this.ownId.slice(0, 12) + '...', 'pubkey:', this.publicKey.slice(0, 8) + '...');
    } catch(err) {
      this.log.error('[NostrRelay] initialization failed:', err);
      throw err;
    }
  }

  /**
   * Replace the loaded identity — the account-switch / logout reload path
   * (#262). Called by NostrRelayPool.reloadIdentity() for every live relay
   * instance, so the old account's keys cannot keep driving signing, AUTH,
   * unwrap or the '#p' subscription filters after a switch. The private key
   * is copied (and the previous one zeroed) so a caller-owned buffer is never
   * aliased.
   */
  setIdentity(identity: {publicKey: string; privateKey: Uint8Array}): void {
    this.resetReadAuth();
    if(this.privateKey.length) {
      this.privateKey.fill(0);
    }
    this.privateKey = new Uint8Array(identity.privateKey);
    this.publicKey = identity.publicKey;
    this.ownId = npubEncode(identity.publicKey);
    // The armed live REQ filters on the OLD '#p' — without a re-arm the
    // socket keeps streaming the previous account's wraps (and misses the
    // new account's) until a reconnect recycles it. No consumer can fix
    // this from outside (subscriptionId/liveReqArmed are private), so the
    // transport owns it: drop the stale REQ and arm a fresh one.
    this.rearmLiveSubscription();
    this.log('[NostrRelay] identity reloaded for pubkey:', this.publicKey.slice(0, 8) + '...');
  }

  /**
   * Drop the loaded identity — the logout / failed-reload path (#262).
   * Zeroes the key copies this instance holds (AUTH, signing and unwrap all
   * read them), clears the identity fields and drops the live '#p'
   * subscription: with no identity no filter can be valid, and leaving the
   * old one armed would keep streaming the logged-out account's wraps.
   */
  clearIdentity(): void {
    this.resetReadAuth();
    if(this.privateKey.length) {
      this.privateKey.fill(0);
    }
    this.privateKey = new Uint8Array();
    this.publicKey = '';
    this.ownId = '';
    this.unsubscribeMessages();
    this.pendingSubscribe = false;
    this.log('[NostrRelay] identity cleared');
  }

  /** Drop the armed live REQ (if any) and arm a fresh one on the CURRENT
   * identity. No-op when nothing was armed — a disconnected relay arms
   * `pendingSubscribe` so the next onopen re-subscribes. */
  private rearmLiveSubscription(): void {
    if(!this.liveReqArmed && !this.pendingSubscribe) {
      return;
    }
    this.unsubscribeMessages();
    if(this.connectionState === 'connected') {
      this.subscribeMessages();
    } else {
      this.pendingSubscribe = true;
    }
  }

  /**
   * Connect to the Nostr relay
   */
  connect(): void {
    if(this.connectionState === 'connected' || this.connectionState === 'connecting') {
      this.log('[NostrRelay] already connected or connecting');
      return;
    }

    // OFFLINE GATE (dial-storm fix): a dial cannot succeed without a network.
    // Retry timers that fire mid-outage park on the slow probe instead of
    // burning a burst attempt into a dead radio, which also exhausted the
    // 6-attempt budget and benched the relay for 60s on failures earned on a
    // network that no longer exists.
    if(isNetworkOffline()) {
      this.log('[NostrRelay] offline, deferring dial:', this.relayUrl);
      this.setConnectionState('reconnecting');
      this.scheduleOfflineProbe();
      return;
    }

    this.log('[NostrRelay] connecting to relay:', this.relayUrl);
    this.setConnectionState('connecting');

    try {
      this.ws = new WebSocket(this.relayUrl);

      // Watchdog: if the handshake hasn't completed within connectTimeoutMs,
      // tear the socket down and route through the normal retry schedule.
      this.clearConnectTimeout();
      this.connectTimeout = setTimeout(() => {
        this.connectTimeout = null;
        if(this.connectionState !== 'connecting') return;
        this.log('[NostrRelay] connect attempt timed out after', this.connectTimeoutMs, 'ms:', this.relayUrl);
        const ws = this.ws;
        this.ws = null;
        if(ws) {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null; // suppress double-handling; we fail it ourselves
          try { ws.close(); } catch{ /* already gone */ }
        }
        this.handleDisconnect();
      }, this.connectTimeoutMs);

      this.ws.onopen = () => {
        this.clearConnectTimeout();
        this.log('[NostrRelay] connected to relay');
        this.connectedAt = Date.now();
        this.setConnectionState('connected');
        // NIP-42: the AUTH challenge is per-connection — a fresh socket must
        // re-authenticate when the relay challenges it again.
        this.authState = 'none';
        this.readAuthAccepted = false;
        this.readAuthEventId = null;
        this.readAuthChallenge = null;
        this.readAuthRejected = false;
        // Fresh socket — treat as just-heard-from so the first health check
        // doesn't probe a socket we know is alive.
        this.lastInboundAt = Date.now();

        // Subscribe if we were subscribed before OR if pool wants subscription
        if(this.liveReqArmed || this.pendingSubscribe) {
          this.pendingSubscribe = false;
          this.subscribeMessages();
        }

        // Flush any stored-event publishes buffered while the socket was
        // opening (the double-message / first-DM-dropped fix).
        this.flushPendingPublishes();

        this.startLatencyRefresh();
      };

      this.ws.onmessage = (event) => {
        this.handleMessage(event.data);
      };

      this.ws.onerror = (error) => {
        this.log.error('[NostrRelay] WebSocket error:', this.relayUrl,
          'attempt:', this.reconnectAttempts, 'cooldown:', this.inCooldown, error);
      };

      this.ws.onclose = (event) => {
        this.clearConnectTimeout();
        this.log('[NostrRelay] relay connection closed:', event.code, event.reason);
        this.handleDisconnect();
      };
    } catch(err) {
      this.clearConnectTimeout();
      this.log.error('[NostrRelay] failed to create WebSocket:', err);
      this.handleDisconnect();
    }
  }

  private clearConnectTimeout(): void {
    if(this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
  }

  /**
   * Park on the slow offline probe. Always re-arms (clearing any prior timer),
   * so a fired/stale reconnectTimeout can never leave us in 'reconnecting' with
   * nothing scheduled: the probe is the ONLY recovery path during an outage.
   */
  private scheduleOfflineProbe(): void {
    if(this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
    }
    this.reconnectTimeout = setTimeout(() => {
      this.connect();
    }, OFFLINE_RETRY_PROBE_MS);
  }

  /**
   * Send a payload only if the underlying WebSocket is OPEN.
   *
   * Why: callers reach this from `setTimeout` closures (query timeouts) and
   * from state-change cascades (`onopen`/`onclose` → pool → backfill). Between
   * scheduling and firing the socket can transition to CONNECTING (during
   * reconnect) or CLOSING — calling `send()` then throws `InvalidStateError`.
   * Skipping silently is correct: a CLOSE on a stale subscription is a no-op
   * for the remote, and publishes that race a reconnect are retried by the
   * relay pool's higher-level retry layer.
   */
  private safeSend(payload: string): boolean {
    const ws = this.ws;
    if(ws && ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
      return true;
    }
    return false;
  }

  private sendRequest(id: string, filter: Record<string, unknown>): boolean {
    const payload = JSON.stringify(['REQ', id, filter]);
    if(!this.safeSend(payload)) return false;
    this.requests.set(id, {payload, rejected: false, retried: false});
    return true;
  }

  private closeRequest(id: string): void {
    this.requests.delete(id);
    this.safeSend(JSON.stringify(['CLOSE', id]));
  }

  private resetReadAuth(): void {
    this.clearLiveRearm();
    this.requests.clear();
    this.readAuthEventId = null;
    this.readAuthAccepted = false;
    this.readAuthChallenge = null;
    this.readAuthRejected = false;
  }

  private clearLiveRearm(): void {
    if(this.liveRearmTimer) {
      clearTimeout(this.liveRearmTimer);
      this.liveRearmTimer = null;
    }
  }

  /**
   * The relay ended the live REQ on an open socket (a non-retryable CLOSED, a
   * second auth-required, or a rejected AUTH). Mark it unarmed so
   * subscribeMessages() no longer short-circuits, keep the intent in
   * pendingSubscribe (so a reconnect also re-arms it), and schedule a fresh REQ
   * with backoff. Each fresh REQ gets its own single auth retry.
   */
  private dropLiveSubscription(reason: string): void {
    if(!this.liveReqArmed) return;
    this.requests.delete(this.subscriptionId);
    this.liveReqArmed = false;
    // A refused AUTH is consumed by this drop: the fresh REQ waits for a fresh
    // challenge rather than being dropped again by the stale refusal.
    this.readAuthRejected = false;
    this.pendingSubscribe = true;
    this.subscriptionReady?.resolve(false);
    const delay = Math.min(LIVE_REARM_BASE_MS * 2 ** this.liveRearmAttempts, LIVE_REARM_MAX_MS);
    this.liveRearmAttempts++;
    this.log.warn('[NostrRelay] live subscription ended by relay:', this.relayUrl,
      'reason:', reason, '— re-subscribing in', delay, 'ms');
    this.clearLiveRearm();
    this.liveRearmTimer = setTimeout(() => {
      this.liveRearmTimer = null;
      if(this.connectionState !== 'connected' || this.liveReqArmed || !this.pendingSubscribe) return;
      this.pendingSubscribe = false;
      this.subscribeMessages();
      // REQ not sent (socket not open): keep the intent for the next onopen.
      if(!this.liveReqArmed) this.pendingSubscribe = true;
    }, delay);
  }

  private retryAuthRejectedRequests(): void {
    if(!this.readAuthAccepted) return;
    for(const request of this.requests.values()) {
      if(!request.rejected || request.retried) continue;
      if(this.safeSend(request.payload)) {
        request.retried = true;
        request.rejected = false;
      }
    }
  }

  /**
   * Fresh network context = clean slate for the reconnect backoff. Called by
   * the pool on the resume triggers (visibilitychange -> visible, online).
   *
   * Why: a frozen-tab wake redials into a radio that isn't up yet, burning the
   * 6-attempt budget in seconds and parking the relay in the 10-minute
   * bad-relay cooldown (#61 R4) — earned entirely on a network that no longer
   * exists. Resets the counters, cancels a pending (possibly 10-min) retry
   * timer, and re-dials immediately if we were mid-reconnect. An explicitly
   * disconnected relay (user-disabled, pool-benched) is left alone.
   */
  resetReconnectBackoff(): void {
    if(this.connectionState === 'disconnected') return; // intentional — stay down
    this.reconnectAttempts = 0;
    this.inCooldown = false;
    this.cooldownWindow = 0;
    if(this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    if(this.connectionState === 'reconnecting') {
      this.connect();
    }
  }

  /**
   * Disconnect from the relay
   */
  disconnect(): void {
    // A re-arm-owned intent dies with the socket, exactly like an armed live
    // REQ does below (liveReqArmed = false): an explicit disconnect must not
    // leave a dropped subscription to come back on a later connect.
    if(this.liveRearmTimer) this.pendingSubscribe = false;
    this.resetReadAuth();
    this.log('[NostrRelay] disconnecting');

    this.unregisterHealthTriggers();
    this.stopLatencyRefresh();
    this.setLatency(-1);

    if(this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.clearConnectTimeout();

    if(this.ws) {
      this.ws.onclose = null; // Prevent reconnection logic
      this.ws.close();
      this.ws = null;
    }

    this.connectedAt = -1;
    this.setConnectionState('disconnected');
    this.liveReqArmed = false;
    this.subscriptionReady?.resolve(false);
    this.subscriptionReady = null;

    // Unregister as active relay
    if(activeRelay === this) {
      activeRelay = null;
    }
  }

  /**
   * Store an encrypted message on the relay via NIP-17 gift-wrap.
   *
   * Wraps the plaintext as kind 14 rumor -> kind 13 seal -> kind 1059 gift-wrap
   * and publishes ALL resulting events (recipient wrap + self-send wrap).
   *
   * @param recipientPubkey - Recipient's hex public key (32-byte x-coordinate)
   * @param plaintext - Message content to encrypt
   * @returns Event ID of the recipient's gift-wrap event
   */
  async storeMessage(recipientPubkey: string, plaintext: string): Promise<string> {
    if(this.connectionState !== 'connected') {
      this.log.warn('[NostrRelay] cannot publish: not connected');
      throw new Error('Not connected to relay');
    }

    this.log('[NostrRelay] storing gift-wrapped message for:', recipientPubkey.slice(0, 8) + '...');

    try {
      // Use v2 (AES-256-GCM) with legacy fallback
      let wraps;
      try {
        const {event} = await wrapV2(this.privateKey, recipientPubkey, plaintext);
        wraps = [event];
      } catch{
        // Fallback to legacy NIP-17 wrap
        wraps = wrapNip17Message(this.privateKey, recipientPubkey, plaintext).wraps;
      }

      // Publish ALL wraps to relay (self-send + recipient)
      for(const wrap of wraps) {
        const payload = JSON.stringify(['EVENT', wrap]);
        if(this.safeSend(payload)) {
          this.trackPublishedEvent(wrap, payload);
          void this.verifyStored(wrap);
        }
      }

      // Return the first event ID (recipient wrap)
      const eventId = wraps[0]?.id || '';
      this.log('[NostrRelay] published', wraps.length, 'gift-wrap event(s), ID:', eventId.slice(0, 8) + '...');

      return eventId;
    } catch(err) {
      this.log.error('[NostrRelay] failed to store message:', err);
      throw err;
    }
  }

  /**
   * Retrieve messages from the relay addressed to us
   *
   * Queries the relay for kind 1059 gift-wrap events where we're the recipient,
   * decrypts each message, and returns them.
   *
   * @param since - Optional Unix timestamp to query messages after
   * @returns Array of decrypted messages
   */
  async getMessages(since?: number): Promise<DecryptedMessage[]> {
    const {messages} = await this.getMessagesPaged(since);
    return messages;
  }

  /**
   * Paginated backfill query — the reach-back that actually closes a gap.
   *
   * WHY PAGINATION. A single REQ carries `limit: SUBSCRIBE_REPLAY_LIMIT`, and
   * NIP-01 says a limited filter returns the **newest** N events in the range,
   * then EOSE. So `{since: watermark, limit: 100}` against a 500-wrap gap hands
   * back the newest 100 and silently discards the OLDEST 400 — the relay is not
   * lying, it answered exactly what we asked. We would then advance the
   * watermark past those 400 (we "caught up"), and they become unreachable by
   * any later query. Widening `since` to the watermark — the whole point of this
   * PR — made this WORSE, not better: the longer the sleep, the bigger the gap,
   * the more the limit eats. The reach-back has to walk the range, not peek at
   * the top of it.
   *
   * HOW. Page backwards with `until`, anchored at the oldest wrap of the
   * previous page, until a page comes back short (= range exhausted, gap
   * CLOSED) or we hit BACKFILL_MAX_PAGES. Page fullness is judged on the RAW
   * event count from the relay, not on how many we collected — wraps already in
   * the dedup set are skipped by collectQueryEvent and would otherwise make a
   * full page look short and end the walk early, re-creating the bug.
   *
   * `until` is inclusive, so the boundary wrap repeats across pages; the
   * pre-decrypt claim gate absorbs it (no double crypto, no double dispatch).
   *
   * OUTCOME IS THREE-VALUED, and that is load-bearing. A boolean `truncated`
   * conflates "the range is exhausted" (positive evidence: the relay answered
   * and had nothing older) with "we learned nothing" (the socket threw, the page
   * timed out, we were never connected). The caller CLEARS its gap state on a
   * closed range — so reporting an unproductive walk as `truncated: false` tells
   * it to throw away the resume cursor and unfreeze the watermark over wraps it
   * never fetched, which is the very bug this pagination exists to prevent, and
   * it fires hardest on a just-woken device (relays not reconnected, sockets
   * erroring, first query slow) — exactly the scenario we are fixing.
   *
   *   'exhausted' — the relay answered and had nothing older. Gap CLOSED.
   *   'truncated' — hit the page cap, range still unexhausted. Gap OPEN,
   *                 `oldestReached` is the resume cursor.
   *   'unknown'   — we failed to look. Says NOTHING about the range; the caller
   *                 must preserve whatever gap state it already had.
   *
   * Absence of a signal is not the signal.
   *
   * `onPage` (optional) is called with each page's decrypted messages the
   * moment that page lands, so the caller can deliver the newest history while
   * older pages are still in flight. The returned `messages` still carries
   * EVERY page (in the same order), so a caller that ignores `onPage` sees no
   * change. A caller that streams MUST NOT let a streamed message advance its
   * watermark until the walk's outcome is known (NostrRelayPool's walk hold).
   */
  async getMessagesPaged(since?: number, startUntil?: number, onPage?: (messages: DecryptedMessage[]) => void): Promise<{
    messages: DecryptedMessage[];
    outcome: WalkOutcome;
    oldestReached?: number;
  }> {
    if(this.connectionState !== 'connected') {
      // Not a closed range — we never asked. Report ignorance, not absence.
      this.log.warn('[NostrRelay] cannot query: not connected');
      return {messages: [], outcome: 'unknown'};
    }

    this.log('[NostrRelay] querying messages', since ? `since ${since}` : '(all)');

    const messages: DecryptedMessage[] = [];
    let until = startUntil;
    let page = 0;

    for(; page < BACKFILL_MAX_PAGES; page++) {
      const {collected, rawCount, oldest, timedOut} = await this.queryPage(since, until);
      messages.push(...collected);
      if(onPage && collected.length) {
        try {
          onPage(collected);
        } catch(err) {
          this.log.error('[NostrRelay] onPage callback threw:', err);
        }
      }

      // A timed-out page is a partial answer: we cannot tell a short page from a
      // truncated one, so we must not claim either. Hand back what we collected
      // plus the cursor we were walking, and let the caller keep its gap state.
      if(timedOut) {
        this.log.warn('[NostrRelay] backfill page timed out at until', until, '- outcome unknown');
        return {messages, outcome: 'unknown', oldestReached: until};
      }

      // Short page => the relay had nothing older left in the range. Gap closed.
      if(rawCount < SUBSCRIBE_REPLAY_LIMIT || oldest === undefined) {
        return {messages, outcome: 'exhausted'};
      }

      // A full page of wraps all sharing one timestamp would make `until` stand
      // still and spin us on the same page. Bail rather than loop forever — but
      // the range is NOT exhausted: the relay just answered a FULL page, which
      // is positive evidence there is more below. Report 'truncated' with the
      // cursor we were walking so the caller keeps its gap state; reporting
      // 'exhausted' here clears the gap and unfreezes the watermark over wraps
      // we never fetched (issue #80, same failure class as #77/#79).
      if(until !== undefined && oldest >= until) {
        this.log.warn('[NostrRelay] backfill pagination stalled at', oldest, '- range still open below', until);
        return {messages, outcome: 'truncated', oldestReached: until};
      }

      until = oldest;

      // Walked back past the lower bound — nothing older is in range.
      if(since !== undefined && until <= since) {
        return {messages, outcome: 'exhausted'};
      }
    }

    this.log.warn(
      '[NostrRelay] backfill hit page cap after', page, 'pages;',
      'gap still open below', until, '- caller must not advance its watermark'
    );
    return {messages, outcome: 'truncated', oldestReached: until};
  }

  /**
   * One page of the backfill walk. Resolves on EOSE (or a 10s timeout) with the
   * decrypted messages PLUS the raw event count and oldest raw timestamp, which
   * the pager needs and which the decrypted list cannot supply (deduped and
   * failed wraps never reach it, and rumor timestamps are a different clock from
   * the wrap `created_at` the relay filters on).
   */
  private async queryPage(since: number | undefined, until: number | undefined): Promise<{
    collected: DecryptedMessage[];
    rawCount: number;
    oldest?: number;
    timedOut?: boolean;
  }> {
    const filter: Record<string, unknown> = {
      'kinds': [NOSTR_KIND_GIFTWRAP],
      '#p': [this.publicKey],
      // Cap each PAGE. The walk above is what bounds the total.
      'limit': SUBSCRIBE_REPLAY_LIMIT
    };

    if(since) {
      filter.since = since;
    }

    if(until !== undefined) {
      filter.until = until;
    }

    const queryId = `phantomchat-query-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const collected: DecryptedMessage[] = [];

    // Hold the resolver by reference, not by map lookup: the EOSE handler DELETES
    // it from `queryResolvers` before invoking resolve(), so a lookup at resolve
    // time finds nothing and the page's rawCount/oldest would read as 0/undefined
    // — which the pager reads as "short page", ending the walk on page 1 and
    // quietly restoring the exact truncation this pagination exists to fix.
    const resolver: {
      events: DecryptedMessage[];
      inflight: Promise<void>[];
      rawCount: number;
      oldestCreatedAt?: number;
      resolve: (events: DecryptedMessage[]) => void;
    } = {
      events: collected,
      inflight: [],
      rawCount: 0,
      oldestCreatedAt: undefined,
      resolve: () => {}
    };

    const result = await new Promise<{
      collected: DecryptedMessage[];
      rawCount: number;
      oldest?: number;
      timedOut?: boolean;
    }>((resolve) => {
      const timeout = setTimeout(() => {
        this.log.warn('[NostrRelay] query timeout for:', queryId, 'returning', collected.length, 'partial results');
        this.queryResolvers.delete(queryId);
        this.closeRequest(queryId);
        // A timed-out page is a partial answer: we cannot tell a short page from
        // a truncated one. Flag it EXPLICITLY as timed out — reporting it as a
        // short page (rawCount 0) would read as "range exhausted" up the stack,
        // and the caller would clear the gap and walk the watermark past wraps
        // it never fetched. The next tick must re-query the same range instead.
        resolve({collected, rawCount: 0, oldest: resolver.oldestCreatedAt, timedOut: true});
      }, 10_000);

      resolver.resolve = () => {
        clearTimeout(timeout);
        resolve({collected, rawCount: resolver.rawCount, oldest: resolver.oldestCreatedAt});
      };

      this.queryResolvers.set(queryId, resolver);
      this.sendRequest(queryId, filter);
    });

    this.log('[NostrRelay] query page complete:', result.collected.length, 'messages,', result.rawCount, 'raw');
    return result;
  }

  /**
   * Generic raw query — returns unwrapped NostrEvents matching a filter.
   * Unlike getMessages(), this does NOT assume gift-wrap and does not decrypt.
   * Used for querying replaceable events (e.g., kind 30078 folder snapshots).
   */
  async queryRawEvents(filter: Record<string, unknown>): Promise<NostrEvent[]> {
    if(this.connectionState !== 'connected') {
      return [];
    }

    const queryId = `phantomchat-raw-query-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const collected: NostrEvent[] = [];

    return new Promise<NostrEvent[]>((resolve) => {
      const timeout = setTimeout(() => {
        this.rawQueryResolvers.delete(queryId);
        this.closeRequest(queryId);
        resolve(collected);
      }, 10_000);

      this.rawQueryResolvers.set(queryId, {
        events: collected,
        resolve: (events) => {
          clearTimeout(timeout);
          resolve(events);
        }
      });

      this.sendRequest(queryId, filter);
    });
  }

  /**
   * Subscribe to incoming messages
   *
   * Sets up a subscription to receive kind 1059 gift-wrap events addressed to us
   * in real-time as they arrive on the relay.
   */
  subscribeMessages(): void {
    if(this.liveReqArmed) {
      this.log('[NostrRelay] already subscribed to messages');
      return;
    }

    if(this.connectionState !== 'connected') {
      this.log.warn('[NostrRelay] cannot subscribe: not connected');
      return;
    }

    this.log('[NostrRelay] subscribing to messages');

    const filter: Record<string, unknown> = {
      // No NOSTR_KIND_PRESENCE (30315): presence was removed, so we don't ask
      // relays for peers' status heartbeats — that's wasted bandwidth + crypto.
      'kinds': [NOSTR_KIND_GIFTWRAP, NOSTR_KIND_REACTION, NOSTR_KIND_DELETE, NOSTR_KIND_TYPING, NOSTR_KIND_ACTIVITY, NOSTR_KIND_P2P_SIGNAL],
      '#p': [this.publicKey],
      // Bound the initial replay. Without a limit a relay replays the entire
      // gift-wrap history on every (re)connect/recycle (the kind-1059 firehose).
      'limit': SUBSCRIBE_REPLAY_LIMIT
    };

    // Seed `since` from the pool's catch-up watermark so the relay only replays
    // events since we last saw one (minus a fuzz window for clock skew), not the
    // whole archive. Missing/old watermark falls back to the limit cap above.
    // Anything that landed while fully offline is still recovered by the pool's
    // reconnect since-backfill, so this loses no messages.
    const liveSince = this.liveSubscribeSince?.();
    if(liveSince) {
      filter.since = liveSince;
    }

    // WU-3: arm the readiness barrier BEFORE sending REQ, and only mark
    // subscribed if the REQ actually went out. Previously isSubscribed was set
    // unconditionally even when safeSend dropped the frame (socket not OPEN),
    // so a cold client believed it was subscribed and silently missed the
    // first events. Callers can await whenSubscribed() for the relay's EOSE.
    this.armSubscriptionReady();
    if(!this.sendRequest(this.subscriptionId, filter)) {
      this.log.warn('[NostrRelay] subscribeMessages: REQ not sent (socket not open); will retry');
      return;
    }
    this.liveReqArmed = true;
  }

  /** WU-3: (re)arm the EOSE readiness deferred. */
  private armSubscriptionReady(): void {
    let resolve!: (v: boolean) => void;
    const promise = new Promise<boolean>((r) => {resolve = r;});
    this.subscriptionReady = {promise, resolve};
  }

  /**
   * WU-3: resolve true once the relay has sent EOSE for the message
   * subscription (live events are now flowing), or false on timeout / when not
   * subscribed. Never rejects or hangs — safe to await on the boot path.
   */
  whenSubscribed(timeoutMs = 8000): Promise<boolean> {
    if(!this.subscriptionReady) return Promise.resolve(this.liveReqArmed);
    return Promise.race([
      this.subscriptionReady.promise,
      new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs))
    ]);
  }

  /**
   * Unsubscribe from messages
   */
  unsubscribeMessages(): void {
    // Cancel a scheduled re-arm and the subscribe intent FIRST: after
    // dropLiveSubscription() liveReqArmed is already false, so the early return
    // below would otherwise leave the timer to re-subscribe a caller that has
    // unsubscribed (#535 review).
    this.clearLiveRearm();
    this.pendingSubscribe = false;

    if(!this.liveReqArmed) {
      return;
    }

    this.log('[NostrRelay] unsubscribing from messages');

    this.closeRequest(this.subscriptionId);
    this.liveReqArmed = false;
  }

  /**
   * Register a handler for incoming messages
   */
  onMessage(handler: (message: DecryptedMessage) => void): void {
    this.onMessageHandler = handler;
  }

  /**
   * Install the shared pre-decrypt dedup gate (see `claimEvent`). The pool wires
   * this to a pool-wide LRU so duplicate wraps across relays/replays skip all
   * crypto.
   */
  setEventDedup(fn: (eventId: string) => boolean): void {
    this.claimEvent = fn;
  }

  /**
   * Install the rollback for the gate above (see `releaseEvent`). Called when a
   * claimed wrap fails to process, so the id leaves the shared seen-set and a
   * later replay can retry it instead of being silently deduped into the void.
   */
  setEventRelease(fn: (eventId: string, error?: Error) => void): void {
    this.releaseEvent = fn;
  }

  /**
   * Install the success counterpart of the rollback above (see `commitEvent`).
   * Called when a claimed wrap unwraps cleanly, so the pool can discard the
   * failure count it accrued while the environment was broken.
   */
  setEventCommit(fn: (eventId: string) => void): void {
    this.commitEvent = fn;
  }

  /**
   * Ingest an event that arrived OUT-OF-BAND (not over this relay's socket) —
   * e.g. a gift-wrap copy delivered directly over a P2P transport (issue #61).
   * It runs the identical path a relay-delivered event takes: the shared
   * pre-decrypt dedup gate (so a copy the relay ALSO delivers is unwrapped once),
   * NIP-17 unwrap, and dispatch to the same onMessage/onReceipt/onRawEvent
   * handlers. That reuse is the whole point — the direct copy inherits every
   * crypto, dedup and routing guarantee the relay path already has.
   */
  ingestExternalEvent(event: NostrEvent): Promise<void> {
    return this.handleEvent(event);
  }

  /**
   * Register a handler for raw (non-giftwrap) events — currently kind-7
   * reactions and kind-5 deletes that the subscription filter admits.
   */
  onRawEvent(handler: (event: NostrEvent) => void): void {
    this.onRawEventHandler = handler;
  }

  /**
   * Register a handler for delivery/read receipts
   */
  onReceipt(handler: (receipt: {eventId: string; type: 'delivery' | 'read'; from: string}) => void): void {
    this.onReceiptHandler = handler;
  }

  /**
   * Publish a pre-built signed event to the relay.
   * Used by relay pool to publish pre-wrapped gift-wrap events.
   */
  publishRawEvent(event: NostrEvent): void {
    const payload = JSON.stringify(['EVENT', event]);

    // Fast path: socket OPEN → send live.
    if(this.connectionState === 'connected' && this.safeSend(payload)) {
      this.trackPublishedEvent(event, payload);
      void this.verifyStored(event);
      return;
    }

    // Socket not OPEN (cold-load connecting, or a reconnect race). Ephemeral
    // events (typing/presence) are pointless once stale — preserve the old
    // throw-and-drop behaviour. Stored events MUST NOT be lost: buffer and
    // flush on reconnect so a message sent while the socket is still opening
    // still reaches the relay.
    const isEphemeral = event.kind >= 20000 && event.kind < 30000;
    if(isEphemeral) {
      throw new Error('Not connected to relay');
    }

    this.bufferPendingPublish(payload, event);
  }

  /**
   * Queue a stored-event payload for delivery on the next successful connect.
   * Bounded by count and TTL so a long offline stretch can't grow unbounded or
   * flush hopelessly-stale events. Kicks a connect if we're fully disconnected.
   * Carries the event id/kind so a flushed publish still enters the NIP-42
   * retry tracking + read-back verification like a live send.
   */
  private bufferPendingPublish(payload: string, event?: NostrEvent): void {
    const now = Date.now();
    // Evict expired before appending.
    this.pendingPublishes = this.pendingPublishes.filter(p => p.expiresAt > now);
    this.pendingPublishes.push({
      payload,
      eventId: event?.id,
      kind: event?.kind,
      expiresAt: now + this.pendingPublishTtlMs
    });
    // Drop oldest if over cap.
    while(this.pendingPublishes.length > this.maxPendingPublishes) {
      this.pendingPublishes.shift();
    }
    this.log('[NostrRelay] buffered publish (socket not open); pending:', this.pendingPublishes.length);
    // Make sure something is driving us back to connected.
    if(this.connectionState === 'disconnected') {
      this.connect();
    }
  }

  /**
   * Flush buffered stored-event publishes after the socket reopens. Expired
   * entries are discarded; anything that re-races a flapping socket is kept for
   * the next onopen. Called from the onopen handler.
   */
  private flushPendingPublishes(): void {
    if(this.pendingPublishes.length === 0) return;
    const now = Date.now();
    const queued = this.pendingPublishes;
    this.pendingPublishes = [];
    let flushed = 0;
    let dropped = 0;
    for(const p of queued) {
      if(p.expiresAt <= now) {
        dropped++;
        continue;
      }
      if(this.safeSend(p.payload)) {
        flushed++;
        // A flushed publish is a live send: track it for NIP-42 retry and run
        // the read-back check like any other publish.
        if(p.eventId && p.kind !== undefined) {
          const flushedEvent = {id: p.eventId, kind: p.kind};
          this.trackPublishedEvent(flushedEvent, p.payload);
          void this.verifyStored(flushedEvent);
        }
      } else {
        // Socket flapped between onopen and here — requeue for the next open.
        this.pendingPublishes.push(p);
      }
    }
    if(flushed || dropped) {
      this.log(`[NostrRelay] flushed ${flushed} buffered publish(es), dropped ${dropped} expired`);
    }
  }

  /**
   * NIP-42: answer the relay's AUTH challenge (phantomchat #130, mirror of
   * phantombot #370). Signs a kind-22242 event scoped to THIS relay (the
   * `relay` tag means the signed answer is only valid for the challenger — no
   * identity leak to third parties), sends it, then retries any publishes the
   * relay rejected with `auth-required:` while the session was unauthenticated.
   */
  private handleAuthChallenge(challenge: string): void {
    if(!this.privateKey.length) {
      this.log.warn('[NostrRelay] relay requested AUTH but no identity is loaded:', this.relayUrl);
      return;
    }
    if(challenge === this.readAuthChallenge) return;
    try {
      const authEvent = finalizeEvent({
        kind: NOSTR_KIND_AUTH,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['relay', this.relayUrl], ['challenge', challenge]],
        content: ''
      }, this.privateKey);
      this.readAuthEventId = authEvent.id;
      this.readAuthAccepted = false;
      this.readAuthRejected = false;
      if(this.safeSend(JSON.stringify(['AUTH', authEvent]))) {
        this.readAuthChallenge = challenge;
        this.authState = 'authed';
        this.log('[NostrRelay] answered AUTH challenge for', this.relayUrl);
        this.flushAuthRejectedPublishes();
      }
    } catch(err) {
      this.log.error('[NostrRelay] failed to answer AUTH challenge:', err);
    }
  }

  /**
   * Queue a publish the relay rejected with `auth-required:` for retry once
   * the NIP-42 handshake completes. One retry per event — a second rejection
   * after the retry means the relay still refuses, so we warn loudly and drop
   * rather than loop forever.
   */
  private queueAuthRejectedPublish(eventId: string, payload: string): void {
    if(this.authRetriedIds.has(eventId)) {
      this.log.warn('[NostrRelay] relay still rejects after AUTH — giving up on event',
        eventId.slice(0, 8) + '...', 'relay:', this.relayUrl);
      return;
    }
    this.authRetriedIds.add(eventId);
    const now = Date.now();
    this.authRejectedPublishes = this.authRejectedPublishes.filter(p => p.expiresAt > now);
    this.authRejectedPublishes.push({eventId, payload, expiresAt: now + this.pendingPublishTtlMs});
    while(this.authRejectedPublishes.length > this.maxPendingPublishes) {
      this.authRejectedPublishes.shift();
    }
    this.log.warn('[NostrRelay] relay demands AUTH — queued publish for post-auth retry:',
      this.relayUrl, eventId.slice(0, 8) + '...');
    if(this.authState === 'authed') {
      this.flushAuthRejectedPublishes();
    }
  }

  /**
   * Re-send publishes queued by queueAuthRejectedPublish. Called after the
   * AUTH answer goes out. Re-sent payloads re-enter recentPublishes so a
   * repeat rejection is still visible to the OK handler (and stopped there by
   * the authRetriedIds guard).
   */
  private flushAuthRejectedPublishes(): void {
    if(this.authRejectedPublishes.length === 0) return;
    const now = Date.now();
    const queued = this.authRejectedPublishes;
    this.authRejectedPublishes = [];
    let retried = 0;
    for(const p of queued) {
      if(p.expiresAt <= now) continue;
      if(this.safeSend(p.payload)) {
        retried++;
        this.recentPublishes.set(p.eventId, p.payload);
      } else {
        // Socket flapped mid-flush — keep for the next challenge/open.
        this.authRejectedPublishes.push(p);
      }
    }
    if(retried) {
      this.log('[NostrRelay] retried', retried, 'publish(es) after AUTH on', this.relayUrl);
    }
  }

  /**
   * Remember a just-sent STORED-event payload so an OK:false rejection can be
   * mapped back to it for requeue (see the OK handler). Ephemeral events
   * (kinds 20000–29999) are worthless once stale — never tracked. FIFO-capped;
   * entries are deleted when the relay ACKs.
   */
  private trackPublishedEvent(event: {kind: number; id?: string}, payload: string): void {
    if(!event.id) return;
    if(event.kind >= 20000 && event.kind < 30000) return;
    this.recentPublishes.set(event.id, payload);
    if(this.recentPublishes.size > this.maxRecentPublishes) {
      const oldest = this.recentPublishes.keys().next().value;
      if(oldest !== undefined) this.recentPublishes.delete(oldest);
    }
  }

  /**
   * Read-back check for a freshly published event (phantomchat #130, mirror
   * of phantombot #370's verifyStored). After a short settle delay, re-query
   * THIS relay for the event id; a relay that ACK'd with OK:true but never
   * stored the event (nostr-rs-relay's ACK-then-drop on non-conformant
   * events) gets named in a warning. Resolves true when confirmed. Never
   * throws — a failed read-back is only a warning; the periodic catch-up
   * poll remains the delivery backstop.
   *
   * Skipped for EPHEMERAL events (kinds 20000–29999, NIP-16 — typing ticks):
   * relays don't store those by design, so a read-back would always "fail".
   *
   * `timing` overrides the settle delay / query timeout — tests only.
   */
  async verifyStored(
    event: {kind: number; id?: string},
    timing?: {settleMs?: number; timeoutMs?: number},
  ): Promise<boolean> {
    if(event.kind >= 20000 && event.kind < 30000) return true;
    if(!event.id) return true;
    await new Promise(r => setTimeout(r, timing?.settleMs ?? this.readBackSettleMs));
    const timeoutMs = timing?.timeoutMs ?? this.readBackTimeoutMs;
    let timedOut = false;
    const found = await Promise.race([
      this.queryRawEvents({ids: [event.id]}).then(events => events.some(e => e.id === event.id)),
      new Promise<boolean>(resolve => setTimeout(() => {
        timedOut = true;
        resolve(false);
      }, timeoutMs))
    ]);
    if(!found) {
      this.log.warn(
        '[NostrRelay] publish NOT confirmed stored — relay ACKed but never stored the event:',
        this.relayUrl, 'event:', event.id.slice(0, 8) + '...', 'kind:', event.kind,
        timedOut ? '(read-back timed out)' : '(read-back returned nothing)',
      );
    }
    // Feed the pool's health tracker (issue #359). Guarded: a throwing owner
    // must never turn a diagnostic into a publish-path failure.
    try {
      this.onReadBackResult?.(this.relayUrl, found);
    } catch(err) {
      this.log.warn('[NostrRelay] onReadBackResult threw', err);
    }
    return found;
  }

  /**
   * Get the current connection state
   */
  getState(): string {
    return this.connectionState;
  }

  /**
   * Get the public key being used
   */
  getPublicKey(): string {
    return this.publicKey;
  }

  /**
   * Publish a kind 0 metadata event
   */
  async publishMetadataEvent(metadata: Record<string, string | undefined>): Promise<string> {
    if(this.connectionState !== 'connected') {
      throw new Error('Not connected to relay');
    }

    // Clean undefined values
    const cleanMeta: Record<string, string> = {};
    for(const [k, v] of Object.entries(metadata)) {
      if(v !== undefined) cleanMeta[k] = v;
    }

    const eventTemplate = {
      kind: NOSTR_KIND_METADATA,
      created_at: Math.floor(Date.now() / 1000),
      tags: [] as string[][],
      content: JSON.stringify(cleanMeta)
    };

    const signedEvent = finalizeEvent(eventTemplate, this.privateKey);
    const payload = JSON.stringify(['EVENT', signedEvent]);
    if(!this.safeSend(payload)) {
      throw new Error('Not connected to relay');
    }
    this.trackPublishedEvent(signedEvent, payload);
    void this.verifyStored(signedEvent);

    const eventId = (signedEvent as any).id || '';
    this.log('[NostrRelay] published metadata event:', eventId.slice(0, 8) + '...');
    return eventId;
  }

  /**
   * Send a raw signed event to the relay
   */
  sendRawEvent(event: NostrEvent): void {
    if(this.connectionState !== 'connected') {
      throw new Error('Not connected to relay');
    }

    const payload = JSON.stringify(['EVENT', event]);
    if(!this.safeSend(payload)) {
      throw new Error('Not connected to relay');
    }
    this.trackPublishedEvent(event, payload);
    void this.verifyStored(event);
  }

  /**
   * Measure relay latency.
   * Sends a REQ with limit:0, times the EOSE response.
   * @returns Latency in ms, or -1 if unreachable
   */
  async measureLatency(): Promise<number> {
    if(this.connectionState !== 'connected' || !this.ws) {
      this.setLatency(-1);
      return -1;
    }

    const ws = this.ws;
    const start = performance.now();
    const pingId = `ping-${Date.now()}`;

    return new Promise<number>((resolve) => {
      let settled = false;
      const origHandler = ws.onmessage;

      const cleanup = (latency: number) => {
        if(settled) return;
        settled = true;
        clearTimeout(timeout);
        // Only restore if our wrapper is still the live handler — a nested
        // measureLatency call or a mode switch may have replaced it.
        if(ws.onmessage === wrapper) {
          ws.onmessage = origHandler;
        }
        // Tell the relay we're done with this sub. Swallow errors — the ws
        // may be closing.
        try {
          ws.send(JSON.stringify(['CLOSE', pingId]));
        } catch(e) { logSwallow('NostrRelay.measureLatency.closePing', e); }
        if(latency >= 0) this.directLatencyMs = latency;
        this.setLatency(latency);
        // Zombie-socket liveness accounting. A good ping clears the streak; a
        // timeout while we still believe we're 'connected' means the socket may
        // be silently dead, so recycle after maxLatencyFailures consecutive
        // misses to re-arm typing/presence (see field docs above).
        if(latency >= 0) {
          this.consecutiveLatencyFailures = 0;
        } else if(this.connectionState === 'connected') {
          this.consecutiveLatencyFailures++;
          if(this.consecutiveLatencyFailures >= this.maxLatencyFailures) {
            this.consecutiveLatencyFailures = 0;
            this.recycleDeadSocket();
          }
        }
        resolve(latency);
      };

      const timeout = setTimeout(() => cleanup(-1), this.latencyPingTimeoutMs);

      const wrapper = (event: MessageEvent) => {
        try {
          const msg = JSON.parse(event.data);
          if(msg[0] === 'EOSE' && msg[1] === pingId) {
            cleanup(Math.round(performance.now() - start));
            return;
          }
        } catch{
          // ignore parse errors
        }
        origHandler?.call(ws, event);
      };

      ws.onmessage = wrapper;

      try {
        ws.send(JSON.stringify(['REQ', pingId, {kinds: [0], limit: 0}]));
      } catch{
        cleanup(-1);
      }
    });
  }

  /**
   * Record a new latency value and notify listeners (pool → UI).
   */
  private setLatency(value: number): void {
    this.latencyMs = value;
    this.onLatencyUpdate?.(value);
  }

  /**
   * Kick off an initial latency measurement and schedule periodic refreshes.
   * Safe to call multiple times — previous interval is cleared first.
   */
  private startLatencyRefresh(): void {
    this.stopLatencyRefresh();
    setTimeout(() => {
      this.measureLatency().catch(swallowHandler('NostrRelay.measureLatency.initial'));
    }, 500);
    this.latencyInterval = setInterval(() => {
      this.measureLatency().catch(swallowHandler('NostrRelay.measureLatency.interval'));
    }, this.latencyRefreshMs);
  }

  private stopLatencyRefresh(): void {
    if(this.latencyInterval) {
      clearInterval(this.latencyInterval);
      this.latencyInterval = null;
    }
  }

  /**
   * Get the last measured latency.
   */
  getLatency(): number {
    return this.latencyMs;
  }

  isConnected(): boolean {
    return this.connectionState === 'connected';
  }

  getConnectionState(): string {
    return this.connectionState;
  }

  // ==================== Private Methods ====================

  // Pending query resolvers: queryId -> {collected events, resolve fn, inflight}
  // `inflight` holds the per-event unwrap promises: unwrap is now async (worker
  // offload), so EVENT handlers may still be populating `events` when EOSE
  // arrives. EOSE awaits these before resolving so a query never returns a
  // half-decrypted result set.
  private queryResolvers: Map<string, {
    events: DecryptedMessage[];
    resolve: (events: DecryptedMessage[]) => void;
    inflight: Promise<void>[];
    // Pagination bookkeeping (see getMessagesPaged). `rawCount` counts EVENT
    // frames as the relay sent them — BEFORE dedup/unwrap filtering — because
    // page fullness is a fact about the relay's answer, not about how many
    // events survived our processing. `oldestCreatedAt` is the next page's
    // `until` anchor, taken from the WRAP's created_at (the field the relay
    // filters on), not the rumor's.
    rawCount: number;
    oldestCreatedAt?: number;
  }> = new Map();

  // Pending raw query resolvers (non-giftwrap queries): queryId -> {events, resolve}
  private rawQueryResolvers: Map<string, {
    events: NostrEvent[];
    resolve: (events: NostrEvent[]) => void;
  }> = new Map();

  /**
   * Handle incoming WebSocket messages
   */
  private handleMessage(data: string): void {
    // Any inbound frame proves the read channel is live — stamp it for the
    // event-driven health-check fast-path.
    this.lastInboundAt = Date.now();
    try {
      const message = JSON.parse(data);

      if(!Array.isArray(message)) {
        return;
      }

      const type = message[0];

      switch(type) {
        case 'EVENT': {
          const [, subId, event] = message as [string, string, NostrEvent];
          // Check if this event belongs to a pending query
          const queryResolver = this.queryResolvers.get(subId);
          const rawResolver = this.rawQueryResolvers.get(subId);
          if(queryResolver) {
            // Count the raw frame and track the oldest wrap timestamp BEFORE any
            // dedup/unwrap filtering — the pager needs the relay's own answer
            // size to tell a full page from a short one (see getMessagesPaged).
            queryResolver.rawCount++;
            if(typeof event.created_at === 'number' && (
              queryResolver.oldestCreatedAt === undefined ||
              event.created_at < queryResolver.oldestCreatedAt
            )) {
              queryResolver.oldestCreatedAt = event.created_at;
            }
            // Track the async unwrap so EOSE can await it (see EOSE handler).
            queryResolver.inflight.push(this.collectQueryEvent(event, queryResolver.events));
          } else if(rawResolver) {
            rawResolver.events.push(event);
          } else {
            this.handleEvent(event);
          }
          break;
        }
        case 'EOSE': {
          const [, subId] = message as [string, string];
          // Resolve any pending query for this subscription
          const queryResolver = this.queryResolvers.get(subId);
          const rawResolver = this.rawQueryResolvers.get(subId);
          if(queryResolver) {
            this.log('[NostrRelay] EOSE received for query:', subId, 'with', queryResolver.events.length, 'events');
            // Close the query subscription
            this.closeRequest(subId);
            this.queryResolvers.delete(subId);
            // Wait for in-flight async unwraps to finish landing in `events`
            // before resolving — collectQueryEvent is now async (worker
            // offload). The unwrap promises never reject (errors are caught and
            // logged inside collectQueryEvent), so Promise.all is safe.
            Promise.all(queryResolver.inflight).then(() => queryResolver.resolve(queryResolver.events));
          } else if(rawResolver) {
            this.log('[NostrRelay] EOSE received for raw query:', subId, 'with', rawResolver.events.length, 'events');
            this.closeRequest(subId);
            this.rawQueryResolvers.delete(subId);
            rawResolver.resolve(rawResolver.events);
          } else if(subId === this.subscriptionId) {
            this.log.debug('[NostrRelay] message subscription live (EOSE)');
            this.liveRearmAttempts = 0;
            this.subscriptionReady?.resolve(true);
          } else {
            this.log.debug('[NostrRelay] EOSE received for subscription:', subId);
          }
          break;
        }
        case 'CLOSED': {
          const [, subId, reason] = message as [string, string, string?];
          const request = this.requests.get(subId);
          if(request && typeof reason === 'string' && /^(?:ERROR:\s*)?auth-required:/.test(reason) && !request.retried) {
            request.rejected = true;
            // CLOSED may arrive before AUTH, before its OK, or after its OK.
            // Retry only after the relay accepted our signed authentication.
            this.retryAuthRejectedRequests();
            // ...unless the relay already REFUSED our AUTH: no accepted OK is
            // coming, so re-arm the live REQ (a fresh REQ draws a fresh challenge).
            if(this.readAuthRejected && subId === this.subscriptionId) {
              this.dropLiveSubscription('auth-required after AUTH was rejected');
            }
          } else if(request && subId === this.subscriptionId) {
            this.dropLiveSubscription(typeof reason === 'string' ? reason : '(no reason)');
          } else {
            this.requests.delete(subId);
          }
          break;
        }
        case 'AUTH': {
          // NIP-42: the relay demands an authenticated session. Sign the
          // kind-22242 answer and retry any publishes it rejected.
          const [, challenge] = message as [string, string];
          this.handleAuthChallenge(challenge);
          break;
        }
        case 'NOTICE': {
          const [, notice] = message as [string, string];
          this.log('[NostrRelay] relay notice:', notice);
          break;
        }
        case 'OK': {
          // Per NIP-01 ["OK", <event-id>, <accepted>, <message>] — relays use
          // this to accept/reject a published event. We previously dropped these
          // silently, which hid Bug #3 for weeks: strfry was rejecting kind-7
          // reactions with `unexpected size for fixed-size tag: e` and nothing
          // surfaced in the console. Now rejections are a warning so misrouted
          // publishes are immediately visible in dev and in CI logs.
          const [, okEventId, accepted, reason] = message as [string, string, boolean, string?];
          if(okEventId === this.readAuthEventId && accepted === true) {
            this.readAuthAccepted = true;
            this.retryAuthRejectedRequests();
          } else if(okEventId && okEventId === this.readAuthEventId && accepted === false && !this.readAuthAccepted) {
            // The relay refused our AUTH (e.g. clock skew on created_at). Forget
            // the challenge so the next one is signed afresh, and re-arm a live
            // REQ that is parked waiting on this handshake — otherwise it waits
            // forever on an OK that will never come.
            this.readAuthChallenge = null;
            this.readAuthEventId = null;
            this.readAuthRejected = true;
            if(this.requests.get(this.subscriptionId)?.rejected) {
              this.dropLiveSubscription('AUTH rejected: ' + (reason || '(no reason)'));
            }
          }
          if(accepted === false) {
            this.log.warn('[NostrRelay] relay REJECTED event', okEventId?.slice(0, 8) + '...', 'reason:', reason || '(no reason)');
            // NIP-42: `auth-required:` means the relay wants an authenticated
            // session before it stores our events. Map the id back to its
            // payload and queue it — handleAuthChallenge() flushes the queue
            // once the handshake completes. If we're already authed on this
            // connection the retry goes out immediately.
            if(okEventId && typeof reason === 'string' && reason.startsWith('auth-required')) {
              const payload = this.recentPublishes.get(okEventId);
              if(payload) {
                this.recentPublishes.delete(okEventId);
                this.queueAuthRejectedPublish(okEventId, payload);
              }
            }
          } else {
            this.log.debug('[NostrRelay] relay accepted event:', okEventId?.slice(0, 8) + '...');
            if(okEventId) this.recentPublishes.delete(okEventId);
          }
          break;
        }
        default:
          this.log.debug('[NostrRelay] unknown message type:', type);
      }
    } catch(err) {
      this.log.error('[NostrRelay] failed to parse message:', err);
    }
  }

  /**
   * Collect and unwrap a gift-wrap event into the query results array
   */
  private async collectQueryEvent(event: NostrEvent, collected: DecryptedMessage[]): Promise<void> {
    if(!event.content || !event.pubkey || event.kind !== NOSTR_KIND_GIFTWRAP) {
      return;
    }

    // Pre-decrypt dedup — the same gate handleEvent() uses, applied to the QUERY
    // path. The catch-up poll (backfillRecent) and reconnect backfills re-query
    // the same recent window every tick; without this gate every tick re-ran the
    // expensive Schnorr verify + NIP-44 unwrap on wraps we had already decrypted.
    // The downstream rumor-id dedup only stops re-DISPATCH, not the crypto, so a
    // long session piled up hundreds of thousands of redundant unwraps that
    // saturated the unwrap worker, blew past its 8s timeout, and dumped a storm
    // of synchronous unwrapV2 onto the main thread — the freeze. A wrap the live
    // push genuinely dropped was never claimed, so it still passes here and gets
    // recovered; only already-unwrapped wraps are skipped. (FIND-poll-reunwrap)
    if(event.id && this.claimEvent && !this.claimEvent(event.id)) {
      return;
    }

    try {
      // Unwrap off the main thread when a worker is available. The wrap's
      // Schnorr signature is verified inside the unwrap (step a) before any
      // decryption, so the previous main-thread `verifyEvent` pre-check was a
      // redundant second verify and is gone. A forged wrap rejects and is
      // caught below.
      const rumor = await getNostrUnwrapClient().unwrap(event as any, this.privateKey);

      // Unwrapped cleanly — whatever was breaking this wrap has stopped, so drop
      // its failure count rather than carrying stale strikes into the next
      // failure and parking it early.
      if(event.id && this.commitEvent) {
        this.commitEvent(event.id);
      }

      // Skip receipt messages for query results
      const receiptTag = rumor.tags?.find((t: string[]) => t[0] === 'receipt-type');
      if(receiptTag) return;

      collected.push({
        id: rumor.id || event.id || '',
        from: rumor.pubkey,
        content: rumor.content,
        timestamp: rumor.created_at,
        rumorKind: rumor.kind,
        tags: rumor.tags
      });
    } catch(err) {
      this.log.error('[NostrRelay] failed to unwrap query event:', err);
      // RELEASE THE DEDUP CLAIM — same rollback as handleEvent()'s catch, and
      // for a sharper reason: THIS is the recovery path. collectQueryEvent
      // serves the catch-up poll, the reconnect backfill and the startup
      // backfill. A claim left behind here doesn't just lose the live push, it
      // poisons the wrap against the very mechanisms whose job is to go back
      // and fetch what the live push missed — so the message is unreachable by
      // every path at once, until a reload.
      //
      // Fixing the rollback in handleEvent() but not here left the bug fully
      // intact for exactly the frozen-worker case it was meant to fix: the
      // poll re-fetches the wrap, the frozen worker fails the unwrap again,
      // and the claim sticks. Same asymmetry as handleEvent: deliberate
      // rejections above (non-giftwrap kind, empty content, receipt) are
      // terminal verdicts and KEEP the claim; only failures are released.
      if(event.id && this.releaseEvent) {
        this.releaseEvent(event.id, err instanceof Error ? err : undefined);
      }
    }
  }

  /**
   * Handle incoming Nostr events - unwrap NIP-17 gift-wrap (kind 1059)
   *
   * Gift-wraps use ephemeral pubkeys, so we cannot filter by event.pubkey.
   * Instead, we unwrap the event and check the rumor's pubkey to identify
   * self-sent messages vs. messages from others.
   */
  private async handleEvent(event: NostrEvent): Promise<void> {
    // Ignore events without required fields (kind-7 reactions allow empty
    // content in theory, but NIP-25 defines content as the reaction emoji
    // so in practice it is always set; kind-5 delete has content='' but
    // still has pubkey).
    if(!event.pubkey) {
      this.log.warn('[NostrRelay] received event missing pubkey');
      return;
    }

    // Pre-decrypt dedup: the SAME event (gift-wrap OR raw reaction/delete/typing)
    // is delivered by every connected relay and replayed on reconnect
    // backfills. Claim its id against the pool-wide seen-set and bail BEFORE the
    // expensive Schnorr verify + NIP-44 decrypt for any duplicate — one wrap is
    // unwrapped once, not once per relay. The downstream rumor-id dedup in the
    // pool still handles the recipient-vs-self double.
    if(event.id && this.claimEvent && !this.claimEvent(event.id)) {
      return;
    }

    // Route plaintext non-giftwrap kinds (reactions, deletes, typing) through
    // the raw-event handler after verifying the signature. These do not go
    // through NIP-17 unwrap — they carry their referent in e/p tags. Typing
    // (kind 20001, NIP-16 ephemeral) was being dropped at the gift-wrap-only
    // gate below, so the three-dots indicator never fired.
    if(event.kind === NOSTR_KIND_REACTION || event.kind === NOSTR_KIND_DELETE || event.kind === NOSTR_KIND_TYPING || event.kind === NOSTR_KIND_ACTIVITY || event.kind === NOSTR_KIND_P2P_SIGNAL) {
      if(!verifyEvent(event as any)) {
        this.log.warn('[NostrRelay] dropping non-giftwrap event with invalid signature, kind:', event.kind, 'pubkey:', event.pubkey.slice(0, 8) + '...');
        return;
      }
      if(this.onRawEventHandler) {
        try {
          this.onRawEventHandler(event);
        } catch(err) {
          this.log.error('[NostrRelay] raw event handler threw:', err);
        }
      }
      return;
    }

    // Only process kind 1059 gift-wrap events beyond this point
    if(event.kind !== NOSTR_KIND_GIFTWRAP) {
      this.log.debug('[NostrRelay] ignoring non-gift-wrap event kind:', event.kind);
      return;
    }

    // Gift-wraps require content — other kinds may not, but we only
    // reach this branch for kind 1059.
    if(!event.content) {
      this.log.warn('[NostrRelay] received incomplete gift-wrap event');
      return;
    }

    try {
      // Unwrap NIP-17 gift-wrap to get the rumor, off the main thread when a
      // worker is available. The unwrap itself verifies the wrap's Schnorr
      // signature (step a) before any decryption — a hostile relay's forged
      // kind-1059 is dropped there (rejects with GiftWrapVerificationError,
      // caught below) — so the previous main-thread `verifyEvent` pre-check was
      // a redundant second verify and is gone. The cheap pre-decrypt dedup gate
      // (claimEvent, above) still runs on this thread so duplicates never reach
      // the worker.
      const rumor = await getNostrUnwrapClient().unwrap(event as any, this.privateKey);

      // Unwrapped cleanly — clear any failure count this wrap accrued (see
      // commitEvent), so stale strikes from a broken environment don't park it
      // early the next time it stumbles.
      if(event.id && this.commitEvent) {
        this.commitEvent(event.id);
      }

      // Check if this is a self-sent message (for multi-device sync)
      const isSelfSent = rumor.pubkey === this.publicKey;

      this.log('[NostrRelay] unwrapped gift-wrap, rumor kind:', rumor.kind,
        'from:', rumor.pubkey.slice(0, 8) + '...',
        isSelfSent ? '(self-sent)' : '');

      // Route based on rumor kind and tags
      const receiptTag = rumor.tags?.find((t: string[]) => t[0] === 'receipt-type');

      if(receiptTag) {
        // Receipt message (delivery or read confirmation)
        const eTag = rumor.tags?.find((t: string[]) => t[0] === 'e');
        if(eTag && this.onReceiptHandler) {
          this.onReceiptHandler({
            eventId: eTag[1],
            type: receiptTag[1] as 'delivery' | 'read',
            from: rumor.pubkey
          });
        }
        return;
      }

      // Text message (kind 14) or file message (kind 15)
      const decryptedMessage: DecryptedMessage = {
        id: rumor.id || event.id || '',
        from: rumor.pubkey,
        content: rumor.content,
        timestamp: rumor.created_at,
        rumorKind: rumor.kind,
        tags: rumor.tags
      };

      // Emit via handler
      if(this.onMessageHandler) {
        this.onMessageHandler(decryptedMessage);
      }

      // Emit debug signal if enabled
      if(typeof window !== 'undefined' && localStorage.getItem('pg:transport:debug') === '1') {
        (window as any).__phantomchatLastRelayMessage = {
          id: decryptedMessage.id,
          from: decryptedMessage.from.slice(0, 8) + '...',
          timestamp: Date.now()
        };
      }
    } catch(err) {
      this.log.error('[NostrRelay] failed to unwrap gift-wrap:', err);
      // RELEASE THE DEDUP CLAIM. `claimEvent` (above) marked this wrap id as
      // seen BEFORE the unwrap ran, so that a copy from a second relay is not
      // decrypted twice. But a claim is not a commit: if we get here the wrap
      // was never dispatched, and leaving the id in the seen-set poisons it —
      // every subsequent replay (reconnect re-arm, catch-up poll, manual
      // backfill) is deduped away and the message is lost until a full page
      // reload rebuilds the pool with an empty set.
      //
      // This is not hypothetical: a backgrounded PWA can have its unwrap worker
      // frozen mid-flight, so the wrap lands, gets claimed, and dies here while
      // the relay still holds it. Releasing the claim makes the replay paths
      // able to retry, which is the whole point of having them.
      //
      // Note the asymmetry with the DELIBERATE rejections above (bad signature,
      // non-giftwrap kind, empty content): those are terminal verdicts on the
      // event, so they KEEP the claim and are not retried. Only failures —
      // where we never reached a verdict — are released.
      if(event.id && this.releaseEvent) {
        this.releaseEvent(event.id, err instanceof Error ? err : undefined);
      }
      // Don't throw - just log the error and skip this message
    }
  }

  /**
   * Register document/window listeners that trigger an on-demand health check.
   * Idempotent — safe to call more than once. Guarded for non-DOM (worker/test)
   * contexts. The phantomchat stack runs main-thread, so `document`/`window`
   * are present in production.
   */
  private registerHealthTriggers(): void {
    if(this.boundOnVisible) return; // already registered
    if(typeof document === 'undefined' && typeof window === 'undefined') return;

    this.boundOnVisible = () => {
      if(typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      this.checkHealthNow('visibilitychange').catch(swallowHandler('NostrRelay.checkHealthNow.visible'));
    };
    this.boundOnOnline = () => {
      this.checkHealthNow('online').catch(swallowHandler('NostrRelay.checkHealthNow.online'));
    };

    if(typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.boundOnVisible);
    }
    if(typeof window !== 'undefined') {
      window.addEventListener('online', this.boundOnOnline);
    }
  }

  private unregisterHealthTriggers(): void {
    if(this.boundOnVisible && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.boundOnVisible);
    }
    if(this.boundOnOnline && typeof window !== 'undefined') {
      window.removeEventListener('online', this.boundOnOnline);
    }
    this.boundOnVisible = null;
    this.boundOnOnline = null;
  }

  /**
   * On-demand liveness check — fired the instant the tab becomes visible or the
   * OS regains connectivity, the two events that overwhelmingly produce a
   * half-open socket on a long-lived PWA. Unlike the periodic interval (which is
   * frozen during sleep and gated at 2 misses), this recycles on the FIRST
   * conclusive signal, because the resume context makes a single miss decisive.
   */
  private async checkHealthNow(reason: string): Promise<void> {
    // Only meaningful while we believe we're connected. If we're already
    // reconnecting/disconnected the existing backoff path owns recovery.
    if(this.connectionState !== 'connected' || !this.ws) return;

    // onclose never fires for a half-open socket, so readyState can still read
    // OPEN on a dead one — but if it reads anything else, it's unambiguously
    // gone and we recycle immediately.
    if(this.ws.readyState !== WebSocket.OPEN) {
      this.log('[NostrRelay] health check (' + reason + '): socket not OPEN — recycling');
      this.recycleDeadSocket();
      return;
    }

    // Fast-path: a frame arrived moments ago, so the read channel is provably
    // live — skip the probe (avoids a REQ on every single tab focus).
    if(Date.now() - this.lastInboundAt < this.healthyInboundWindowMs) {
      this.consecutiveLatencyFailures = 0;
      return;
    }

    // Actively probe and recycle on the first miss (resume context = decisive).
    const latency = await this.measureLatency();
    if(latency < 0 && this.connectionState === 'connected') {
      this.log('[NostrRelay] health check (' + reason + '): ping failed — recycling');
      this.consecutiveLatencyFailures = 0;
      this.recycleDeadSocket();
    }
  }

  /**
   * Handle disconnection and initiate reconnection if needed
   */
  /**
   * Force-recycle a socket that looks alive (readyState OPEN, state 'connected')
   * but has gone silent — repeated latency-ping timeouts with no onclose. We
   * detach the dead socket's handlers and close it BEFORE routing through
   * handleDisconnect, so a late onclose from the zombie can't double-fire a
   * disconnect on the fresh socket that the reconnect spins up. handleDisconnect
   * then arms pendingSubscribe + schedules reconnect, and the next onopen sends
   * a fresh REQ (incl. kind 20001 typing).
   */
  private recycleDeadSocket(): void {
    this.log('[NostrRelay] latency ping timed out', this.maxLatencyFailures,
      'times — recycling silently-dead socket');
    const dead = this.ws;
    if(dead) {
      dead.onclose = null;
      dead.onmessage = null;
      dead.onopen = null;
      dead.onerror = null;
      try {
        dead.close();
      } catch(e) {
        logSwallow('NostrRelay.recycleDeadSocket.close', e);
      }
    }
    this.handleDisconnect();
  }

  private handleDisconnect(): void {
    this.resetReadAuth();
    if(this.connectionState === 'disconnected') {
      return;
    }

    // The socket is gone, and any REQ subscription on the relay died with it.
    // Clear isSubscribed and arm pendingSubscribe so the NEXT onopen sends a
    // FRESH REQ. Previously isSubscribed stayed true across a reconnect, so
    // onopen's `subscribeMessages()` hit the `if(this.liveReqArmed) return`
    // guard and never re-sent the REQ — after an idle disconnect the client
    // believed it was subscribed but no live subscription existed on the new
    // socket, so inbound DMs silently stopped until a full page reload. This
    // is the root cause of the "ignores the first message after idle" bug.
    // (Live DMs are NIP-17 single-shot with no redundancy, unlike groups which
    // are gift-wrapped per-member across all relays, so the dead sub was
    // invisible on group chats.) The pool runs a since-backfill on reconnect
    // to recover anything that landed during the dead window.
    if(this.liveReqArmed || this.pendingSubscribe) {
      this.liveReqArmed = false;
      this.pendingSubscribe = true;
    }
    // A pending readiness barrier can never resolve on a dead socket — settle
    // it false so any awaiter unblocks instead of hanging until timeout.
    this.subscriptionReady?.resolve(false);
    this.subscriptionReady = null;

    this.stopLatencyRefresh();
    this.setLatency(-1);
    if(this.connectedAt >= 0 && Date.now() - this.connectedAt >= this.reconnectHealthyAfterMs) {
      this.reconnectAttempts = 0;
      this.inCooldown = false;
      this.cooldownWindow = 0;
    }
    this.connectedAt = -1;
    this.setConnectionState('reconnecting');
    // Pool health tracking can synchronously bench/disconnect us in this
    // notification. Do not resurrect its stopped retry loop afterwards.
    if(this.getState() !== 'reconnecting') return;

    // OFFLINE GATE (dial-storm fix): skip the burst/backoff burn entirely while
    // the device is known-offline: every attempt fails identically, and the
    // wave of close/error events is what produced the 300+ dials/min storm. One
    // slow probe stands in for the whole outage (no attempt counter burn, no
    // 60s cooldown earned on a dead radio); the burst schedule resumes once the
    // network is back.
    if(isNetworkOffline()) {
      this.log('[NostrRelay] offline, retry deferred to probe:', this.relayUrl);
      this.scheduleOfflineProbe();
      return;
    }

    // Fast burst for the first few attempts, then steady jittered backoff, then
    // a short cooldown once a relay proves persistently unreachable (#61 R4).
    // Never give up — only an explicit disconnect() call stops retries. The
    // ±25% jitter on the steady cadence keeps relays that dropped together
    // (network blip) from re-dialing in lockstep forever.
    const useCooldown = this.reconnectAttempts >= this.reconnectCooldownAfter;
    const jitter = 1 + (Math.random() * 0.5 - 0.25); // ±25%
    // #257: escalating cooldown ladder. Every consecutive cooldown window pushes
    // the next bench one rung up (60s → 2m → 5m → 15m cap), so a permanently bad
    // relay is dialled ~4×/hour per instance instead of ~60×. The ladder resets
    // to the 60s base together with the attempt counter after a sustained
    // healthy connection, and on a fresh network context (offline→online).
    // Cooldown windows jitter ONE-SIDED (+0–25%): the stated window is a floor,
    // never a sub-window dial (lockstep avoidance without shortening benches).
    const cooldownJitter = 1 + Math.random() * 0.25;
    const cooldownDelay = Math.round(
      this.reconnectCooldownLadder[Math.min(this.cooldownWindow, this.reconnectCooldownLadder.length - 1)] * cooldownJitter
    );
    const delay = useCooldown ?
      cooldownDelay :
      (this.reconnectAttempts < this.reconnectBurstDelays.length ?
        this.reconnectBurstDelays[this.reconnectAttempts] :
        Math.round(this.reconnectBackoffMs * jitter));
    this.reconnectAttempts++;
    if(useCooldown) this.cooldownWindow++;

    if(useCooldown) {
      // Log ONCE per cooldown window (on its entry), with the escalation level,
      // then stay silent for the whole window so a dead relay doesn't spam a
      // reconnect line every ~10s.
      this.inCooldown = true;
      this.log('[NostrRelay]', this.relayUrl, 'unreachable after', this.reconnectAttempts - 1,
        'attempts — cooling down', Math.round(cooldownDelay / 1000), 's (window', this.cooldownWindow + ')');
    } else {
      this.log('[NostrRelay] reconnecting in', delay, 'ms (attempt', this.reconnectAttempts + ')');
    }

    this.reconnectTimeout = setTimeout(() => {
      this.connect();
    }, delay);
  }

  /**
   * Update connection state
   */
  private setConnectionState(state: 'disconnected' | 'connecting' | 'connected' | 'reconnecting'): void {
    if(this.connectionState !== state) {
      this.log('[NostrRelay] connection state:', state);
      this.connectionState = state;
      this.onStateChange?.(state);
    }
  }

  /**
   * SHA-256 hash using Web Crypto API
   */
  private async sha256(message: string): Promise<Uint8Array> {
    const encoder = new TextEncoder();
    const data = encoder.encode(message);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    return new Uint8Array(hashBuffer);
  }
}

/**
 * Create a NostrRelay instance
 * @param relayUrl - WebSocket URL of the Nostr relay
 */
export function createNostrRelay(relayUrl?: string): NostrRelay {
  return new NostrRelay(relayUrl);
}

// ==================== Utility Functions ====================

/**
 * Convert Uint8Array to base64 string
 */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for(let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Convert base64 string to Uint8Array
 */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for(let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

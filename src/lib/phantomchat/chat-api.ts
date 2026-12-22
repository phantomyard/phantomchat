import {vaultSecretContent, vaultSecretPlaceholder} from './vault-secret';
import {syncStep} from './session-sync-recovery';
/**
 * ChatAPI - High-level composition layer for PhantomChat.chat 1:1 chat
 *
 * Wires NostrRelayPool + OfflineQueue + MessageStore + identity into a single
 * send/receive/history API for 1:1 text, image, video, and GIF messaging.
 *
 * All messaging goes through the Nostr relay pool using NIP-17 gift-wrap
 * (kind 1059). No WebRTC in v1.
 *
 * Phase 4 changes:
 * - Gift-wrap pipeline via NostrRelayPool.publish() (delegates wrapping)
 * - IndexedDB message store for persistent chat history
 * - Relay backfill on init/reconnect (MSG-02)
 * - ChatMessageStatus includes 'read' state
 */

import {Logger, logger} from '@lib/logger';
import {NostrRelayPool, PublishResult, DEFAULT_RELAYS, acquireSharedRelayPool, getSharedRelayPool, type RawQueryOptions} from './nostr-relay-pool';
import {DecryptedMessage, NostrEvent, NOSTR_KIND_P2P_SIGNAL} from './nostr-relay';
import {OfflineQueue} from './offline-queue';
import {getMessageStore, StoredMessage} from './message-store';
import {DeliveryTracker} from './delivery-tracker';
import {getMessageRequestStore} from './message-requests';
import {wrapNip17Message, getConversationKey, nip44Encrypt, nip44Decrypt} from './nostr-crypto';
import {SignalMessage} from './webrtc-config';
import {encodeSignalPayload, decodeSignalPayload} from './mesh-signaling';
import {isControlEvent, getGroupIdFromRumor} from './group-control-messages';
import rootScope from '@lib/rootScope';
import {handleRelayMessage as handleRelayMessageImpl, IncomingEdit} from './chat-api-receive';
import {phantomchatReactionsReceive} from './phantomchat-reactions-receive';
import {phantomchatTypingReceive} from './phantomchat-typing-receive';
import {phantomchatActivityReceive} from './activity/receive';
import {NOSTR_KIND_ACTIVITY} from './activity/wire';
import {setChatAPI as setReactionsChatAPI} from './phantomchat-reactions-publish';
import {swallowHandler} from './log-swallow';
import {getVoiceUploadQueue} from './voice-upload-queue';

/**
 * Optional P2P fast-path (issue #61). Implemented by TransportSelector; kept as
 * a minimal structural type here so ChatAPI stays decoupled from the transport
 * module. It is handed the SAME gift-wraps the relay publish just built (so the
 * direct copy shares the relay copy's outer wrap id and inner rumor id, and the
 * two dedup against each other on the receiver). Fire-and-forget; never throws.
 */
export interface P2PFastPath {
  tryDeliver(recipientPubkey: string, wraps: NostrEvent[]): Promise<{tier: string}>;
  /** Resolves true once the peer acknowledged the wrap over P2P (#140). */
  awaitAck?(recipientPubkey: string, wraps: NostrEvent[]): Promise<boolean>;
  /** 'webrtc' when a VERIFIED-live data channel to the peer is open right now,
   * else null. Selects the P2P-first send path (phantomchat#143). */
  liveDirectTier?(recipientPubkey: string): string | null;
}

/**
 * Message types supported in chat
 */
export type ChatMessageType = 'text' | 'image' | 'video' | 'gif' | 'file' | 'voice' | 'vault-secret';

/**
 * Delivery status of a message
 */
export type ChatMessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed';

/**
 * Chat message structure
 */
export interface ChatMessage {
  /** Unique message identifier */
  id: string;
  /** Sender's public key */
  from: string;
  /** Recipient's public key */
  to: string;
  /** Message content type */
  type: ChatMessageType;
  /** Message content - plaintext for text, metadata JSON for file */
  content: string;
  /** Unix timestamp in milliseconds */
  timestamp: number;
  /**
   * Millisecond-of-second (0-999) from the rumor's `ms` tag — the sub-second
   * ordering signal. Carried on the message object so that BOTH mid writers for
   * an incoming message (chat-api-receive's eager row save AND
   * PhantomChatSync.onIncomingMessage's authoritative save) derive the SAME mid
   * from the SAME source. If they disagreed, the same message would land twice
   * under two mids — two bubbles. Undefined for legacy/foreign senders.
   */
  msSlot?: number;
  /** Current delivery status */
  status: ChatMessageStatus;
  /** Nostr relay event ID - set after successful relay publish */
  relayEventId?: string;
  /** File metadata for kind 15 (Blossom media) messages */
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
    /** #11: caption typed with the photo/file (rendered as the bubble text) */
    caption?: string;
    /** Authoritative sender-tagged media class (image/video/voice/file). */
    mediaType?: 'image' | 'video' | 'voice' | 'file';
    /** Every successful Blossom URL including primary (multi-mirror). */
    servers?: string[];
  };
}

/**
 * Connection state of the ChatAPI
 */
export type ChatState = 'disconnected' | 'connecting' | 'connected';

/**
 * Event callback types
 */
export type MessageCallback = (msg: ChatMessage) => void;
export type StatusChangeCallback = (peerId: string, status: string) => void;

/**
 * ChatAPI - High-level chat API for PhantomChat.chat
 *
 * Provides a simple API that:
 * 1. Manages relay pool connection lifecycle
 * 2. Sends messages via relay pool (NIP-17 gift-wrap internally)
 * 3. Receives messages from relay pool subscription
 * 4. Persists messages to IndexedDB message store
 * 5. Backfills missed messages on init/reconnect (MSG-02)
 */
/**
 * Minimum interval between reconnect-recovery runs (offline-queue flush +
 * conversation backfill). The pool fans out a state notification on every
 * debounced flush — several per second during a reconnect flap storm — and
 * each unguarded notification used to kick a full backfill + queue flush,
 * blocking the main thread with gift-wrap crypto. Edge-trigger (0 → >0) +
 * this window bounds that work to at most one burst per interval.
 */
const RECONNECT_RECOVERY_MIN_INTERVAL_MS = 30_000;

/**
 * Chat-open relay catch-up throttle. Opening a chat asks the relays for anything
 * missed since that conversation's newest stored message, but a conversation
 * caught up (by chat-open OR by the all-conversation backfill) within this window
 * is skipped, so flicking between chats doesn't flood the relays.
 */
export const CHAT_OPEN_CATCHUP_MIN_INTERVAL_MS = 60_000;

/**
 * Seconds of overlap below the newest stored timestamp. A wrap's created_at is the
 * SENDER's clock, which can trail ours; a small overlap costs only duplicate wraps
 * the dedup gate drops before decrypting.
 */
export const CHAT_OPEN_CATCHUP_OVERLAP_S = 300;

/**
 * Max eventIds per deletion event (peer notification + NIP-09) when a whole
 * conversation is deleted. Local history is uncapped, so a long chat is
 * deleted in batches no bigger than the old 500-row cap ever produced.
 */
export const DELETE_BATCH_EVENT_IDS = 500;

export type ChatCatchUpOutcome = 'ran' | 'skipped' | 'offline' | 'failed';

export class ChatAPI {
  private ownId: string;
  private log: Logger;

  // Core components
  private relayPool: NostrRelayPool;
  private offlineQueue: OfflineQueue | null;
  private deliveryTracker: DeliveryTracker | null = null;

  // Shared-transport bookkeeping (#257). When ChatAPI runs on the shared
  // NostrRelayPool, its handlers are wired ADDITIVELY and detached on destroy;
  // the release handle drops the refcount (the pool is torn down only when the
  // last consumer releases it).
  private _sharedPoolRelease: (() => void) | null = null;
  private _messageListener: ((msg: DecryptedMessage) => void) | null = null;
  private _stateListener: ((connectedCount: number, totalCount: number) => void) | null = null;

  // Optional P2P fast-path (issue #61). Wired by the bridge after construction.
  // When set AND the recipient has advertised P2P capability, a live copy of the
  // outgoing payload is pushed over the fastest direct transport, IN PARALLEL
  // with — never replacing — the relay publish. Null (a pure no-op) for every
  // existing user until phantombot#258 ships and peers advertise capability.
  transportSelector: P2PFastPath | null = null;

  // Connection state
  private state: ChatState = 'disconnected';
  private activePeer: string | null = null;

  // Reconnect-recovery throttling state (see RECONNECT_RECOVERY_MIN_INTERVAL_MS).
  private lastPoolConnectedCount = 0;
  private lastReconnectRecoveryAt = 0;
  private backfillInFlight: Promise<void> | null = null;
  // Chat-open catch-up state (see CHAT_OPEN_CATCHUP_MIN_INTERVAL_MS).
  private lastFullBackfillAt = 0;
  private lastChatCatchUpAt = new Map<string, number>();
  private chatCatchUpInFlight = new Map<string, Promise<ChatCatchUpOutcome>>();

  // Message history (in-memory)
  private history: ChatMessage[] = [];

  // ID generation counter
  private messageIdCounter = 0;

  // Event callbacks
  onMessage: MessageCallback | null = null;
  onEditMessage: ((edit: IncomingEdit) => void) | null = null;
  onStatusChange: StatusChangeCallback | null = null;

  // WebRTC signaling receiver (issue: PWA↔node P2P). Registered by the bridge;
  // called with a decrypted, decoded kind-21050 signal from a peer.
  private signalHandler: ((senderPubkey: string, msg: SignalMessage) => void) | null = null;

  /**
   * Create a new ChatAPI instance
   * @param ownId - The user's public key
   * @param privateKeyHex - Optional 64-char hex private key. When provided,
   *   the relay pool skips redundant identity decryption at initialize() time.
   *   Fallback path only: in the real boot order the bridge already passes the
   *   keys at the shared pool's acquire (#262), so this fires solely when
   *   ChatAPI acquires the pool first (tests / DI-less boots).
   */
  constructor(ownId: string, privateKeyHex?: string);

  /**
   * Create a new ChatAPI instance with dependency injection (for testing)
   * @param ownId - The user's public key
   * @param relayPool - NostrRelayPool instance (mockable)
   * @param offlineQueue - OfflineQueue instance (mockable)
   */
  constructor(
    ownId: string,
    relayPool: NostrRelayPool,
    offlineQueue: OfflineQueue | null
  );

  constructor(
    ownId: string,
    relayPool?: NostrRelayPool | string,
    offlineQueue?: OfflineQueue | null
  ) {
    this.ownId = ownId;
    this.log = logger('ChatAPI');

    this.log('[ChatAPI] initializing with ownId:', ownId.slice(0, 8) + '...');

    // Use injected dependencies or create real ones
    if(relayPool && typeof relayPool === 'object' && offlineQueue) {
      this.relayPool = relayPool;
      this.offlineQueue = offlineQueue;

      // Wire up callbacks on injected pool (DI / test path)
      if(typeof relayPool.setOnMessage === 'function') {
        relayPool.setOnMessage((msg: DecryptedMessage) => this.handleRelayMessage(msg));
      }
      if(typeof relayPool.setOnStateChange === 'function') {
        relayPool.setOnStateChange((connectedCount: number, _totalCount: number) => {
          this.handlePoolStateChange(connectedCount);
        });
      }
    } else {
      // privateKeyHex may be passed as the 2nd arg (string) to skip redundant
      // identity decryption in the relay pool — the fallback for boots where
      // ChatAPI acquires the shared pool before the bridge does.
      const privateKeyHex = typeof relayPool === 'string' ? relayPool : undefined;

      // SHARED transport (#257): one NostrRelayPool per JS context — one
      // socket and one backoff counter per relay URL, shared with the bridge
      // and every other consumer. The shared pool owns the transport policy
      // (dial-staggered, idle-capable) and loads the identity exactly once.
      const acquired = acquireSharedRelayPool({
        relays: [...DEFAULT_RELAYS],
        ...(privateKeyHex ? {preloadedIdentity: {publicKey: ownId, privateKeyHex}} : {})
      });
      this.relayPool = acquired.pool;
      this._sharedPoolRelease = acquired.release;

      // Wire our handlers onto the shared pool (additive + reversible — the
      // pool outlives us and other consumers share it).
      this._messageListener = (msg: DecryptedMessage) => this.handleRelayMessage(msg);
      this.relayPool.addOnMessageListener(this._messageListener);
      this._stateListener = (connectedCount: number, _totalCount: number) => {
        this.handlePoolStateChange(connectedCount);
      };
      this.relayPool.addStateChangeListener(this._stateListener);
      // Re-broadcast the transport's ACTIVE⇄IDLE transitions as an app event so
      // the WebRTC mesh can follow them (P2P is a foreground-only optimisation;
      // the relay stays the delivery floor). Kept as a thin re-dispatch here —
      // ChatAPI consumes the shared pool, the bridge owns the mesh.
      this.relayPool.setOnTransportMode((mode) => {
        rootScope.dispatchEvent('phantomchat_transport_mode', {mode});
      });

      this.offlineQueue = new OfflineQueue(this.relayPool);
    }

    // When an offline-queued text send finally flushes, the publish returns the
    // canonical rumor id. Migrate the local row + delivery tracker off the app
    // message id onto that rumor id so the receiver's delivery receipt (which
    // references the rumor id) marks the bubble delivered — mirrors what the
    // connected send path does inline via publishedRumorId + rekey().
    if(this.offlineQueue && typeof this.offlineQueue.setOnFlushed === 'function') {
      this.offlineQueue.setOnFlushed((info) => {
        void this.handleQueueFlushed(info);
      });
    }

    // Wire receipt handler from relay pool to delivery tracker
    if(typeof this.relayPool.setOnReceipt === 'function') {
      this.relayPool.setOnReceipt((receipt: {eventId: string; type: 'delivery' | 'read'; from: string}) => {
        if(this.deliveryTracker) {
          // Convert relay receipt format to rumor-like event for handleReceipt
          this.deliveryTracker.handleReceipt({
            kind: 14,
            content: '',
            pubkey: receipt.from,
            created_at: Math.floor(Date.now() / 1000),
            tags: [['e', receipt.eventId], ['receipt-type', receipt.type]],
            id: `receipt-${Date.now()}`
          });
        }
      });
    }

    // Wire the reactions publish module as early as possible. Previously this
    // was only done inside initGlobalSubscription(), which is fire-and-forget
    // and can be overtaken by an early sendReaction coming through the VMT
    // bridge — observed as "ChatAPI not wired" in FIND-bbf8efa8. Doing it in
    // the constructor makes wiring deterministic without waiting on the relay
    // pool to connect.
    setReactionsChatAPI(this as any);

    // Expose for debug inspection
    if(typeof window !== 'undefined') {
      (window as any).__phantomchatChatAPI = this;
    }
  }

  /**
   * Connect to a peer by their public key.
   *
   * If a global subscription is already active (from initGlobalSubscription),
   * this is a lightweight operation: we just update `activePeer` without
   * tearing down the relay pool. The relay pool uses a SINGLE subscription
   * for all messages, so switching peers does not require resubscribing.
   *
   * Tearing down the pool here would kill the global subscription and cause
   * the sender to miss their own self-echo (which breaks the bubble render
   * on send, as the P2P shortcut relies on the echo path).
   *
   * @param peerOwnId - The peer's public key
   */
  async connect(peerOwnId: string): Promise<void> {
    if(this.state === 'connected' || this.state === 'connecting') {
      if(this.activePeer === peerOwnId) {
        this.log('[ChatAPI] already connected/connecting to peer');
        return;
      }
      // Reuse existing connection: the global subscription already covers
      // all incoming messages. Just switch the active peer for delivery
      // tracking context — do NOT tear down the pool.
      this.log('[ChatAPI] switching active peer to:', peerOwnId.slice(0, 8) + '...');
      this.activePeer = peerOwnId;
      if(this.onStatusChange) {
        this.onStatusChange(peerOwnId, 'connected');
      }
      return;
    }

    this.log('[ChatAPI] connecting to peer:', peerOwnId.slice(0, 8) + '...');
    this.setState('connecting');
    this.activePeer = peerOwnId;

    try {
      // Initialize relay pool (connects to all relays)
      await this.relayPool.initialize();

      // Initialize delivery tracker with pool's identity
      try {
        const poolPrivateKey = this.relayPool.getPrivateKey?.();
        if(poolPrivateKey) {
          this.deliveryTracker = new DeliveryTracker({
            privateKey: poolPrivateKey,
            publicKey: this.ownId,
            publishFn: async(events: any[]) => {
              for(const event of events) {
                await this.relayPool.publishRawEvent(event);
              }
            },
            // Always-on retry: re-publish the original wraps (same rumor id →
            // receiver dedups) until a delivery ack arrives.
            resendFn: async(wraps: any[]) => {
              for(const wrap of wraps) {
                await this.relayPool.publishRawEvent(wrap);
              }
            }
          });
        }
      } catch(err) {
        this.log.warn('[ChatAPI] delivery tracker init failed (non-fatal):', err);
      }

      // Subscribe to relay messages
      this.relayPool.subscribeMessages();

      this.setState('connected');
      this.log('[ChatAPI] connected to peer:', peerOwnId.slice(0, 8) + '...');

      // Notify status change
      if(this.onStatusChange) {
        this.onStatusChange(peerOwnId, 'connected');
      }

      // Trigger relay backfill in background (MSG-02)
      this.backfillConversations().catch((err) => {
        this.log.error('[ChatAPI] backfill failed:', err);
      });
    } catch(err) {
      this.log.error('[ChatAPI] connection failed:', err);
      this.setState('disconnected');
      throw err;
    }
  }

  /**
   * Initialize relay pool and subscribe to incoming messages globally.
   * Call this at boot so messages from ANY peer are received,
   * not just from peers connected via connect().
   * Also initializes the delivery tracker so receipts work without
   * needing to open a specific chat first.
   */
  async initGlobalSubscription(): Promise<void> {
    await this.relayPool.initialize();

    // Initialize delivery tracker with pool's identity (same as connect() does).
    // Without this, incoming delivery/read receipts are silently ignored and
    // outgoing checkmarks stay at single (✓) forever.
    try {
      const poolPrivateKey = this.relayPool.getPrivateKey?.();
      if(poolPrivateKey && !this.deliveryTracker) {
        this.deliveryTracker = new DeliveryTracker({
          privateKey: poolPrivateKey,
          publicKey: this.ownId,
          publishFn: async(events: any[]) => {
            for(const event of events) {
              await this.relayPool.publishRawEvent(event);
            }
          },
          // Always-on retry: re-publish the original wraps (same rumor id →
          // receiver dedups) until a delivery ack arrives.
          resendFn: async(wraps: any[]) => {
            for(const wrap of wraps) {
              await this.relayPool.publishRawEvent(wrap);
            }
          }
        });
      }
    } catch(err) {
      this.log.warn('[ChatAPI] delivery tracker init failed (non-fatal):', err);
    }

    this.relayPool.subscribeMessages();

    // WU-3: wait for the subscription to actually go live (relay EOSE) before
    // the kind-1059 backfill below, so a cold client doesn't backfill into a
    // not-yet-live subscription and miss the gap. whenSubscribed() is
    // timeout-guarded (resolves false on timeout) so boot NEVER hangs, and we
    // do not branch on the result. typeof-guarded for injected test pools.
    if(typeof (this.relayPool as any).whenSubscribed === 'function') {
      await this.relayPool.whenSubscribed(8000);
    }

    // Wire kind-7 / kind-5 routing for NIP-25 reactions. The relay pool
    // dedupes by event.id; the receive module handles author verification,
    // out-of-order buffering, and store persistence + dispatch.
    this.relayPool.setOnRawEvent((event) => {
      if(event.kind === 7) {
        phantomchatReactionsReceive.onKind7(event as any).catch((err) => {
          this.log.warn('[ChatAPI] reactions onKind7 failed:', err);
        });
        return;
      }
      if(event.kind === 5) {
        phantomchatReactionsReceive.onKind5(event as any).catch((err) => {
          this.log.warn('[ChatAPI] reactions onKind5 failed:', err);
        });
        return;
      }
      if(event.kind === 20001) {
        // NIP-16 ephemeral typing indicator → native three-dots.
        phantomchatTypingReceive.onTyping(event as any).catch((err) => {
          this.log.warn('[ChatAPI] typing onTyping failed:', err);
        });
        return;
      }
      if(event.kind === NOSTR_KIND_ACTIVITY) {
        // NIP-16 ephemeral, NIP-44 encrypted: a phantom's live activity bubble.
        phantomchatActivityReceive.onActivity(event as any, this.relayPool.getPrivateKey?.()).catch((err) => {
          this.log.debug('[ChatAPI] activity onActivity failed:', err);
        });
        return;
      }
      if(event.kind === NOSTR_KIND_P2P_SIGNAL) {
        // WebRTC signaling (kind 21050): NIP-44-direct, signed with the peer's
        // real key. Decrypt with the conversation key derived from our secret
        // key + the event author, then hand the decoded signal to the mesh.
        // Wire-compatible with phantombot's node (src/p2p/signaling.ts).
        const sk = this.relayPool.getPrivateKey?.();
        if(!sk || !this.signalHandler) return;
        try {
          const convKey = getConversationKey(sk, event.pubkey);
          const msg = decodeSignalPayload(nip44Decrypt(event.content, convKey));
          if(msg) this.signalHandler(event.pubkey, msg);
        } catch(err) {
          this.log.debug('[ChatAPI] failed to decode P2P signal:', err);
        }
        return;
      }
      // NOTE: kind-30315 (NIP-38 one-way presence beacon) is intentionally NOT
      // handled here. It only ever proved "the peer shouted online", never "the
      // peer can hear you". It was replaced by the gift-wrapped ping/pong
      // handshake wired via setOnPresence below, where a returned pong proves the
      // real message-delivery path is alive.
    });

    // Presence PING/PONG handshake (restores honest online / last-seen, #52).
    // A ping from a peer means they can reach us AND are asking if we can reach
    // them: mark them alive and answer with a pong over the same gift-wrap path.
    // A pong is the answer to one of OUR pings: the presence engine correlates
    // it by nonce and flips the peer's badge to an HONEST online.
    this.relayPool.setOnPresence((presence) => {
      import('./phantomchat-presence').then((mod) => {
        if(presence.type === 'ping') {
          mod.onRemotePing(presence.from);
          this.relayPool.publishPresence(presence.from, presence.nonce, 'pong').catch(
            (e) => this.log.debug('[ChatAPI] pong publish failed:', e?.message)
          );
        } else {
          mod.onRemotePong(presence.from, presence.nonce);
        }
      }).catch((err) => {
        this.log.warn('[ChatAPI] presence handler failed:', err);
      });
    });

    phantomchatReactionsReceive.setOwnPubkey(this.ownId);
    phantomchatTypingReceive.setOwnPubkey(this.ownId);
    phantomchatActivityReceive.setOwnPubkey(this.ownId);
    phantomchatReactionsReceive.setMessageResolver(async(eventId) => {
      const {getMessageStore} = await import('./message-store');
      const store = getMessageStore();
      const row = await store.getByEventId(eventId);
      if(!row) return undefined;
      if(row.mid === undefined || row.twebPeerId === undefined) return undefined;
      return {mid: row.mid, peerId: row.twebPeerId};
    });

    this.backfillConversations().catch((e) => this.log('[ChatAPI] backfill failed:', e?.message));
    this.log('[ChatAPI] global relay subscription active');
  }

  /**
   * Publish an arbitrary Nostr event authored by the current user.
   * Signs the provided `{kind, created_at, tags, content}` with the
   * identity held by the relay pool, then fans out to all write relays
   * via publishRawEvent().
   *
   * Used by FoldersSync to publish kind 30078 snapshots.
   */
  async publishEvent(unsigned: {
    kind: number;
    created_at: number;
    tags: string[][];
    content: string;
  }): Promise<{id: string; pubkey: string; kind: number; created_at: number; tags: string[][]; content: string; sig: string}> {
    const sk = this.relayPool.getPrivateKey?.();
    if(!sk) {
      throw new Error('[ChatAPI] cannot publish event: relay pool has no private key');
    }
    if(!this.relayPool.isConnected()) {
      // Initialize lazily — callers may invoke this before initGlobalSubscription resolves.
      await this.relayPool.initialize();
    }
    const {finalizeEvent} = await import('nostr-tools/pure');
    const signed = finalizeEvent({
      kind: unsigned.kind,
      created_at: unsigned.created_at,
      tags: unsigned.tags as string[][],
      content: unsigned.content
    }, sk);
    await this.relayPool.publishRawEvent(signed as any);
    return signed as any;
  }

  /**
   * Register the receiver for inbound WebRTC signals (kind 21050). Called once
   * by the bridge to route decrypted signals into the mesh manager.
   */
  onSignal(handler: (senderPubkey: string, msg: SignalMessage) => void): void {
    this.signalHandler = handler;
  }

  /**
   * Publish a WebRTC signal to a peer — wire-compatible with phantombot's node
   * (src/p2p/signaling.ts). Encrypts the `{t}` payload with the NIP-44
   * conversation key (our secret + recipient pubkey) and publishes it as a
   * kind-21050 ephemeral event signed with our REAL key (so the recipient can
   * derive the same conversation key from `event.pubkey`), tagged `p` = peer.
   * Best-effort and never used as the message floor — relay is always the floor.
   */
  async publishSignal(recipientPubkey: string, msg: SignalMessage): Promise<void> {
    const sk = this.relayPool.getPrivateKey?.();
    if(!sk) {
      this.log.warn('[ChatAPI] cannot publish signal: relay pool has no private key');
      return;
    }
    const convKey = getConversationKey(sk, recipientPubkey);
    const content = nip44Encrypt(encodeSignalPayload(msg), convKey);
    await this.publishEvent({
      kind: NOSTR_KIND_P2P_SIGNAL,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', recipientPubkey]],
      content
    });
  }

  /**
   * Query relays for the single latest event matching a filter, ordered
   * by created_at descending.
   *
   * Return contract (relied on by CrdtSync's tri-state RemoteFetch):
   *  - resolves an event  — a relay answered with a matching event.
   *  - resolves `null`    — a relay answered and there is genuinely NO matching
   *                         event (confirmed absence).
   *  - THROWS             — transport failure: relay init failed, or no live
   *                         relay was reachable to confirm absence. Callers must
   *                         NOT treat this as "no event" — an empty relay result
   *                         with zero live sockets cannot distinguish "nothing
   *                         there" from "nobody answered". CrdtSync maps the
   *                         throw to `unavailable` and aborts without writing,
   *                         so a transient outage can't clobber a newer remote
   *                         snapshot with stale local state.
   *
   * Used by FoldersSync and CrdtSync to fetch the latest kind 30078 snapshot
   * authored by the current user.
   *
   * `opts.settleAfterFirstEventMs` stops waiting for slow relays once one has
   * answered with an event (see RawQueryOptions) — the result may then be an
   * OLDER copy than a slow relay holds. Only CrdtSync.reconcile's local-apply
   * read uses it; FoldersSync (last-write-wins) must never.
   */
  async queryLatestEvent(filter: {
    kinds: number[];
    '#d'?: string[];
    authors?: string[];
    limit?: number;
  }, opts: RawQueryOptions = {}): Promise<{kind: number; created_at: number; content: string; tags: string[][]; id?: string} | null> {
    const authors = filter.authors && filter.authors.length > 0 ?
      filter.authors :
      [this.ownId];
    const req: Record<string, unknown> = {
      kinds: filter.kinds,
      authors,
      limit: filter.limit ?? 1
    };
    if(filter['#d']) req['#d'] = filter['#d'];

    if(!this.relayPool.isConnected()) {
      try {
        await this.relayPool.initialize();
      } catch(err) {
        // Transport failure — NOT an authoritative "no event". Throw so callers
        // (CrdtSync) treat it as `unavailable`, never as `absent`.
        this.log.warn('[ChatAPI] queryLatestEvent: relay init failed', err);
        const wrapped = new Error('queryLatestEvent: relay transport unavailable');
        (wrapped as any).cause = err;
        throw wrapped;
      }
    }

    const {events, responded, queried} = await this.relayPool.queryRawEventsWithMeta(req, opts);
    if(!events.length) {
      // Empty result is only a *confirmed absence* if at least one read relay
      // actually ANSWERED the query. isConnected() is not enough: a socket can
      // stay flagged connected while its query times out/errors, and the pool
      // swallows per-relay failures. If zero relays responded (all threw, or
      // there were none to ask), nobody confirmed absence — that's a transport
      // failure, so throw rather than let CrdtSync cast it into `absent` and
      // republish stale local state over a newer remote snapshot.
      if(responded === 0) {
        throw new Error(
          `queryLatestEvent: no relay confirmed absence (responded=0/${queried})`
        );
      }
      return null;
    }

    let latest = events[0];
    for(const ev of events) {
      if(ev.created_at > latest.created_at) latest = ev;
    }
    return {
      kind: latest.kind,
      created_at: latest.created_at,
      content: latest.content,
      tags: latest.tags,
      id: latest.id
    };
  }

  /**
   * Every event of `kind` carrying tag `['t', tag]` authored by this user — the
   * read side of a sharded CRDT domain (see CrdtSync's `shard` dep).
   *
   * Throws when no relay answered: an empty array is an authoritative "nothing
   * published yet", a missing answer is not, and conflating the two would let a
   * cold socket republish stale local state over a newer remote snapshot.
   */
  async queryTaggedEvents(
    kind: number,
    tag: string,
    limit = 500,
    opts: RawQueryOptions = {}
  ): Promise<Array<{content: string; created_at: number; tags: string[][]}>> {
    if(!this.relayPool.isConnected()) await this.relayPool.initialize();
    const {events, responded} = await this.relayPool.queryRawEventsWithMeta({
      'kinds': [kind], 'authors': [this.ownId], '#t': [tag], 'limit': limit
    }, opts);
    if(!responded) throw new Error(`queryTaggedEvents: no relay answered (${tag})`);
    if(events.length >= limit) throw new Error(`queryTaggedEvents: reached its safety limit (${tag})`);
    return events.map((event) => ({content: event.content, created_at: event.created_at, tags: event.tags}));
  }

  /** All per-device catalog shards. Separate addresses prevent concurrent writers
   * replacing each other's only durable copy before either can merge. */
  async queryCatalogEvents(): Promise<Array<{content: string; tags: string[][]}>> {
    if(!this.relayPool.isConnected()) await this.relayPool.initialize();
    const {events, responded} = await this.relayPool.queryRawEventsWithMeta({
      'kinds': [30078], 'authors': [this.ownId], '#t': ['phantomchat.chat/catalog-v1'], 'limit': 1000
    });
    if(!responded) throw new Error('No relay answered the account catalog query');
    if(events.length >= 1000) throw new Error('Account catalog query reached its safety limit');
    const {verifyEvent} = await import('nostr-tools/pure');
    if(events.some((event) => event.pubkey !== this.ownId || event.kind !== 30078 || !verifyEvent(event as any))) {
      throw new Error('Invalid account catalog signature');
    }
    return events;
  }

  /**
   * This user's own public key (hex). Used by local-node discovery to query and
   * self-decrypt its OWN capability advert (phantomchat#61 / phantombot#258).
   */
  getOwnId(): string {
    return this.ownId;
  }

  /**
   * Disconnect from the current peer
   */
  disconnect(): void {
    this.log('[ChatAPI] disconnecting from peer:', this.activePeer?.slice(0, 8) + '...');

    const wasConnected = this.activePeer;

    this.relayPool.disconnect();

    this.setState('disconnected');
    this.activePeer = null;

    // Notify status change
    if(wasConnected && this.onStatusChange) {
      this.onStatusChange(wasConnected, 'disconnected');
    }
  }

  /**
   * Send a text message
   * @param content - The text content to send
   * @param opts - Optional mirror-coherence metadata so the initial IDB row
   *   carries `mid`/`twebPeerId`/`isOutgoing`. VMT sendMessage passes these
   *   through to eliminate the two-write race that caused FIND-e49755c1
   *   (mirror had mids, IDB row was still partial).
   *
   *   `timestampSec` is the authoritative "now" second captured by the
   *   caller BEFORE send. When provided, the partial IDB row's timestamp
   *   is set to this value so any later `mapEventId(eventId, row.timestamp)`
   *   fallback (used by getDialogs/getHistory/refreshDialogPreview when the
   *   row's mid hasn't merged yet) computes the SAME mid the caller will
   *   later write via its authoritative save. Without this, VMT's
   *   `Math.floor(Date.now()/1000)` captured before sendText can diverge
   *   from ChatAPI's internal `Math.floor(Date.now()/1000)` captured after
   *   relay publish — which silently spawns a second mirror mid with no
   *   IDB row (FIND-e49755c1 residual).
   * @returns The generated message ID
   */
  async sendText(content: string, opts?: {mid?: number; messageId?: string; twebPeerId?: number; timestampSec?: number; msSlot?: number; replyTo?: {eventId: string; relayUrl?: string}}): Promise<string> {
    return this.sendMessage('text', content, opts);
  }

  /**
   * Send a secret to the active peer's vault (vault-secret.ts). The wire
   * carries a `vault-secret` envelope; this device stores and shows only the
   * placeholder. The value is never written to the message store, the
   * in-memory history or the offline queue: when no relay takes it, this
   * returns false and the caller tells the user to send it again.
   */
  async sendVaultSecret(name: string, value: string, opts: {messageId?: string; twebPeerId?: number; timestampSec?: number; msSlot?: number}): Promise<boolean> {
    const messageId = await this.sendMessage('vault-secret', vaultSecretContent(name, value), {
      ...opts,
      storedContent: vaultSecretPlaceholder(name),
      noOfflineQueue: true,
      noSelfCopy: true
    });
    return this.history.find((m) => m.id === messageId)?.status !== 'failed';
  }

  /**
   * Send a file message (consumed by Plan 02 for Blossom media).
   * Creates a kind 15 rumor content string with file metadata tags.
   *
   * @param type - File type ('image' | 'video' | 'file')
   * @param url - Blossom URL of the uploaded file
   * @param sha256 - SHA-256 hash of the file
   * @param key - Encryption key hex
   * @param iv - Encryption IV hex
   * @param mimeType - MIME type of the file
   * @param size - File size in bytes
   * @param dim - Optional dimensions {width, height}
   * @param extras - Optional metadata (duration/waveform) + mirror-coherence opts
   * @returns The generated message ID
   */
  async sendFileMessage(
    type: 'image' | 'video' | 'file' | 'voice',
    url: string,
    sha256: string,
    key: string,
    iv: string,
    mimeType: string,
    size: number,
    dim?: {width: number; height: number},
    extras?: {
      duration?: number;
      waveform?: string;
      mid?: number;
      twebPeerId?: number;
      timestampSec?: number;
      caption?: string;
      /** All successful Blossom URLs; primary first. */
      servers?: string[];
    }
  ): Promise<string> {
    // A voice note recorded via opus-recorder can arrive with an empty
    // `blob.type` → 'application/octet-stream', which made the receiver's
    // mime heuristic fail and render it as a generic "Unknown file". Pin a
    // sensible default so even the heuristic fallback classifies it as audio.
    const effectiveMime = (type === 'voice' && (!mimeType || mimeType === 'application/octet-stream')) ?
      'audio/ogg; codecs=opus' :
      mimeType;
    // Prefer an explicit multi-mirror list; fall back to just the primary URL
    // so old callers that don't pass servers still put a usable list on the wire.
    const servers = (extras?.servers && extras.servers.length > 0) ?
      extras.servers :
      [url];
    const fileContent = JSON.stringify({
      url,
      sha256,
      mimeType: effectiveMime,
      size,
      key,
      iv,
      // Authoritative media class so the receiver never re-guesses voice vs
      // file from mime/duration (the cause of the "Unknown file" render).
      mediaType: type,
      // Multi-mirror list — receiver tries these before hash-geo elsewhere.
      servers,
      ...(dim ? {width: dim.width, height: dim.height} : {}),
      ...(extras?.duration !== undefined ? {duration: extras.duration} : {}),
      ...(extras?.waveform !== undefined ? {waveform: extras.waveform} : {}),
      // #11: carry the caption so the recipient sees the text typed with the
      // photo/file. The 1:1 path previously dropped it (group path carried it).
      ...(extras?.caption ? {caption: extras.caption} : {})
    });
    const {mid, twebPeerId, timestampSec} = extras || {};
    // Return the canonical rumor id (not the app message id) so the file-send
    // orchestrator keys its media store row by the SAME id ChatAPI's own row
    // uses. Otherwise the two rows diverge (rumor-id row = raw JSON envelope,
    // no fileMetadata → renders as text; app-id row = media) and BOTH render —
    // the duplicate "JSON bubble next to the real attachment" bug. Falls back
    // to the app id if publish was skipped (offline), in which case ChatAPI's
    // row is also app-id keyed, so they still converge.
    let rumorId: string | undefined;
    const appId = await this.sendMessage(type as ChatMessageType, fileContent, {
      mid,
      twebPeerId,
      timestampSec,
      onPublishedRumorId: (id) => { rumorId = id; }
    });
    return rumorId || appId;
  }

  /**
   * Internal send implementation
   */
  private async sendMessage(
    type: ChatMessageType,
    content: string,
    // `onPublishedRumorId` lets the file-send path learn the canonical rumor id
    // (this method returns the app message id, which the text mid path depends
    // on, so the return value can't change). The file orchestrator keys its
    // media store row by this rumor id so it MERGES with the row saved here
    // (also rumor-id keyed) instead of creating a second, fileMetadata-less row
    // that renders as raw JSON. See sendFileMessage.
    opts?: {
      mid?: number;
      messageId?: string;
      twebPeerId?: number;
      timestampSec?: number;
      msSlot?: number;
      replyTo?: {eventId: string; relayUrl?: string};
      onPublishedRumorId?: (rumorId: string) => void;
      // What this device keeps (history + store row) when it must differ from
      // the wire content. Set for a vault secret: the store gets the placeholder.
      storedContent?: string;
      // Never hand the payload to the offline queue (it persists to IndexedDB).
      // Set for a vault secret: an unsent secret fails instead of resting on disk.
      noOfflineQueue?: boolean;
      // Publish the recipient wrap only, no copy for our own other devices.
      // Set for a vault secret: an older app on another device would store and
      // show the unknown envelope (and so the value) as text.
      noSelfCopy?: boolean;
    }
  ): Promise<string> {
    // The text this device keeps. Equal to `content` except for a vault secret.
    const localContent = opts?.storedContent ?? content;
    // The caller (VMT) may pre-allocate the id so it can render the optimistic
    // outgoing bubble BEFORE this publish/save runs — the row's mid (derived
    // from messageId + timestamp) then matches the already-painted bubble.
    const messageId = opts?.messageId ?? this.generateMessageId();
    // If caller provided an authoritative seconds-precision timestamp, pin
    // the internal timestamp to it so the partial IDB row's timestamp
    // matches whatever VMT will later stamp on its authoritative save. See
    // FIND-e49755c1 residual analysis: mirror ended up with two mids when
    // these two timestamps landed in different seconds.
    const timestamp = opts?.timestampSec !== undefined ? opts.timestampSec * 1000 : Date.now();
    const peerOwnId = this.activePeer;

    this.log('[ChatAPI] sending message:', type, 'id:', messageId, 'peer:', peerOwnId?.slice(0, 8) + '...');

    // Create the message
    const message: ChatMessage = {
      id: messageId,
      from: this.ownId,
      to: peerOwnId || 'unknown',
      type,
      content: localContent,
      timestamp,
      status: 'sending'
    };

    // Add to history
    this.history.push(message);

    // Track delivery state
    if(this.deliveryTracker) {
      this.deliveryTracker.markSending(messageId);
    }

    // DURABLE-WRITE-FIRST (FIND-msg-disappear): persist the row to the message
    // store BEFORE the network publish, keyed by the stable app `messageId`
    // with deliveryState 'sending'. Previously the row was saved only AFTER
    // publish (keyed by rumorId), so re-entering the chat during the
    // multi-second publish/Blossom-upload window made getHistory re-read the
    // store, find nothing, and the optimistic bubble vanished until the
    // self-echo or the late save landed — the "message disappears on chat
    // switch, reappears a few seconds later" bug. We re-key messageId ->
    // rumorId after publish (below), exactly like the offline-queue flush
    // (handleQueueFlushed), so the end state is identical to before: the row is
    // keyed by the rumor id that reactions / deletions / receipts reference.
    let storedRow: StoredMessage | undefined;
    try {
      const store = getMessageStore();
      const conversationId = store.getConversationId(this.ownId, peerOwnId || '');
      const timestampSec = Math.floor(timestamp / 1000);

      let rowMid: number | undefined = opts?.mid;
      const twebPeerId = opts?.twebPeerId;
      // Sub-second slot for our own outgoing row. VMT pins it (same value it
      // used to paint the optimistic bubble) so the persisted mid MATCHES the
      // painted one; callers that don't pin it fall back to this send instant.
      const msSlot = opts?.msSlot !== undefined ? opts.msSlot : timestamp % 1000;
      if(rowMid === undefined && twebPeerId !== undefined) {
        try {
          const {PhantomChatBridge} = await import('./phantomchat-bridge');
          // Bridge hashes eventId+timestamp into a tweb mid. We key by messageId
          // (not rumorId) to preserve the mid value VMT computed for the painted
          // optimistic bubble so getHistory/getDialogs mirror coherence holds.
          rowMid = await PhantomChatBridge.getInstance().mapEventIdToMid(messageId, timestampSec, msSlot);
        } catch(e: any) {
          this.log.warn('[ChatAPI] mid compute failed:', e?.message);
        }
      }

      if(rowMid !== undefined && twebPeerId !== undefined) {
        // Resolve replyTo eventId → mid so the sender-side row carries the same
        // identifier the bubble renderer wants (messageReplyHeader.reply_to_msg_id
        // is a tweb mid, not a Nostr event id).
        let replyToMid: number | undefined;
        if(opts?.replyTo?.eventId) {
          try {
            const original = await store.getByEventId(opts.replyTo.eventId);
            if(original) replyToMid = original.mid;
          } catch(e: any) {
            this.log.warn('[ChatAPI] reply_to mid resolve failed:', e?.message);
          }
        }
        storedRow = {
          eventId: messageId,
          conversationId,
          senderPubkey: this.ownId,
          content: localContent,
          type: type === 'text' || type === 'vault-secret' ? 'text' : 'file',
          timestamp: timestampSec,
          deliveryState: 'sending',
          mid: rowMid,
          msSlot,
          twebPeerId,
          isOutgoing: true,
          appMessageId: messageId,
          ...(replyToMid !== undefined ? {replyToMid} : {})
        };
        await store.saveMessage(storedRow);
        // Device-sync: our history grew — re-advertise the open chat's digest so
        // our other devices see they're now behind and (Increment 2) pull it.
        import('./phantomchat-device-sync').then(({pokeDeviceSync}) => {
          pokeDeviceSync();
        }).catch(() => { /* device-sync is optional */ });
      } else {
        this.log.warn('[ChatAPI] skipping partial send save — caller did not supply identity triple', {messageId});
      }
    } catch(err) {
      this.log.warn('[ChatAPI] failed to pre-save to message store:', err);
    }

    // The sender row MUST end up keyed by the canonical rumor id so kind-7
    // reactions / kind-5 deletions carry a 64-hex `e` tag accepted by NIP-01
    // relays, and so the receiver's store (which also keys by rumor id)
    // resolves references bilaterally. See Bug #3 (FIND-4e18d35d) — the prior
    // `eventId = messageId` key caused strfry to reject e-tags with
    // `unexpected size for fixed-size tag: e`. We publish, capture the rumor id,
    // then re-key the pre-saved row below.
    let publishedRumorId: string | undefined;
    let publishSucceeded = false;
    // Delivery-tracking key. Starts as the app message id; for NIP-17 plain-text
    // sends it's re-keyed to the rumor id after publish (see below), because the
    // peer receipts the rumor id, not the envelope's app id.
    let trackId = messageId;
    // Build the wire envelope ONCE. Both the live publish below AND the
    // offline-queue fallback (queueMessage → offlineQueue → relayPool.publish)
    // must publish this SAME envelope as the rumor content: the receiver does
    // JSON.parse(rumor.content) and requires {type,content,...}. Previously the
    // offline path queued the RAW `content` instead, so every offline/cold-start
    // message arrived as a non-JSON rumor and was silently dropped by the peer —
    // the real cause of "first (cold) message ghosts, resend works"
    // (FIND-ghost-first-msg). The connected path took the correct envelope, so
    // a resend (once sockets were up) always went through.
    const wireEnvelope = JSON.stringify({
      id: messageId,
      from: this.ownId,
      to: peerOwnId,
      type,
      content,
      timestamp
    });
    // NIP-17 send: TEXT messages go out as plain rumor content (interops with
    // 0xchat/Amethyst). Non-text (files) keep the JSON envelope — the receiver
    // distinguishes a file by its JSON {url,…} content, and stock clients don't
    // interop on files anyway. metadata the envelope used to carry is native to
    // the rumor: from=pubkey, to=p-tag, timestamp=created_at, id=rumor id.
    const wirePayload = type === 'text' ? content : wireEnvelope;

    // P2P-FIRST (phantomchat#143). With a VERIFIED-live data channel to the peer,
    // the wrap goes over it BEFORE the relay fan-out, and the peer's P2P receipt
    // settles the send even when no relay socket is up. Returns null (and touches
    // nothing) for every peer without a live channel, so offline peers take the
    // relay path below exactly as before.
    let directAcked = false;
    let directRumor: {rumor: NonNullable<PublishResult['rumor']>; rumorId: string} | undefined;
    const direct = await this.sendDirectFirst(peerOwnId, wirePayload, messageId, opts?.replyTo, opts?.onPublishedRumorId, !opts?.noSelfCopy);

    if(direct) {
      publishedRumorId = direct.rumorId;
      trackId = direct.rumorId;
      publishSucceeded = direct.relayHandedOff;
      directAcked = direct.acked;
      directRumor = {rumor: direct.rumor, rumorId: direct.rumorId};
    } else if(this.relayPool.isConnected()) {
      try {
        const result: PublishResult = opts?.noSelfCopy ?
          await this.relayPool.publish(peerOwnId!, wirePayload, opts?.replyTo, {selfCopy: false}) :
          await this.relayPool.publish(peerOwnId!, wirePayload, opts?.replyTo);
        publishedRumorId = result.rumorId;
        if(publishedRumorId) {
          opts?.onPublishedRumorId?.(publishedRumorId);
        }

        // Additive P2P fast-path (issue #61, phase 1). Fire-and-forget: when the
        // recipient has advertised P2P capability, push a live copy of the SAME
        // gift-wrap the relay publish just built over the fastest direct transport
        // (localhost ws → LAN WebRTC → DHT). Reusing `result.wraps` keeps the outer
        // wrap id (and inner rumor id) identical to the relay copy, so the receiver
        // dedups whichever lands second for free. It never replaces the relay path —
        // the relay copy stays the source of truth for receipts, retries and offline.
        // The gate is closed for every peer until phantombot#258 ships, so this
        // resolves instantly with no transport touched and relay-only behaviour is
        // unchanged. `publishRawEvent` does not await relay acks, so `publish()`
        // returns as soon as the wrap is built — the direct copy is not delayed by
        // relay round-trips.
        if(this.transportSelector && result.wraps?.length) {
          const p2pPeer = peerOwnId!;
          const selector = this.transportSelector;
          const p2pWraps = result.wraps;
          selector.tryDeliver(p2pPeer, p2pWraps)
          .then(async(res) => {
            // A `webrtc` tier only means "handed to the data channel". When the
            // selector supports receipts, count it as a direct delivery only if
            // the peer acknowledged it; otherwise it went relay-only (#140).
            if(res.tier === 'webrtc' && selector.awaitAck) {
              const acked = await selector.awaitAck(p2pPeer, p2pWraps);
              if(!acked) {
                this.log('[ChatAPI] P2P copy not acknowledged, relay carries it:', messageId);
                return {...res, tier: 'relay'};
              }
            }
            return res;
          })
          .then((res) => {
            // Feed the UI-facing transport status so the P2P badge (#52) reflects
            // which tier this send actually used. Best-effort, never on the hot path.
            import('./transport/transport-status').then(({getTransportStatus}) => {
              getTransportStatus().record(p2pPeer, res.tier);
            }).catch(swallowHandler('ChatAPI.p2pStatusRecord'));
          })
          .catch(swallowHandler('ChatAPI.p2pFastPath'));
        }

        // Delivery receipts (text AND media) reference the rumor id, so re-key
        // delivery tracking from the app id → rumor id; otherwise the ✓ / ✓✓
        // ticks never match on file/voice bubbles (issue #86).
        if(publishedRumorId) {
          trackId = publishedRumorId;
          this.deliveryTracker?.rekey(messageId, trackId);
        }

        // Register a RE-WRAP closure with the delivery tracker so the always-on
        // retry layer can re-publish if no delivery ack comes back. It re-wraps
        // the SAME rumor (same rumor id → receiver dedups, never a double) in a
        // FRESH outer gift-wrap, which is the only thing relays will re-forward
        // to an already-live subscriber — a verbatim resend of result.wraps is
        // dropped as a duplicate and never rescues a ghosted first message
        // (FIND-ghost-first-msg). Registered before markSent so the retry timer
        // can pick it up.
        if(this.deliveryTracker && result.rumor) {
          const rumor = result.rumor;
          const recipient = peerOwnId!;
          this.deliveryTracker.registerOutgoing(trackId, () => {
            this.relayPool.rewrapAndPublish(recipient, rumor);
          });
        }

        if(result.successes.length > 0) {
          publishSucceeded = true;
          this.log('[ChatAPI] message published to', result.successes.length, 'relay(s):', messageId);
        } else {
          this.log('[ChatAPI] all relays failed, queueing message');
        }
      } catch(err) {
        this.log.error('[ChatAPI] relay publish failed:', err);
      }
    } else {
      this.log('[ChatAPI] relay pool not connected, queueing message');
    }

    // Re-key the pre-saved row messageId -> rumorId now that publish captured
    // the canonical rumor id, and transition deliveryState to 'sent'. This
    // mirrors the offline-queue flush (handleQueueFlushed) and leaves the store
    // in the exact end state the old save-after-publish path produced — a row
    // keyed by the rumor id — but without the disappear window, because the row
    // already existed (keyed by messageId) throughout the publish. The self
    // gift-wrap echo arrives only AFTER publish resolves, by which point the
    // re-key below has already run in this synchronous continuation, so the
    // echo's rumorId save merges into this row rather than inserting a dup.
    if(storedRow) {
      try {
        const store = getMessageStore();
        if(publishedRumorId && publishedRumorId !== storedRow.eventId) {
          await store.reKeyEventId(storedRow.eventId, publishedRumorId);
          storedRow = {...storedRow, eventId: publishedRumorId, appMessageId: messageId};
        }
        if((publishSucceeded || directAcked) && storedRow.deliveryState === 'sending') {
          storedRow = {...storedRow, deliveryState: 'sent'};
          await store.saveMessage(storedRow);
        }
      } catch(err) {
        this.log.warn('[ChatAPI] failed to finalize message store row:', err);
      }
    }

    if(publishSucceeded) {
      // Keep the in-memory `history` view in sync for legacy consumers that
      // read ChatAPI.getHistory() directly.
      const msg = this.history.find((m) => m.id === messageId);
      if(msg) msg.status = 'sent';
      if(this.deliveryTracker) {
        this.deliveryTracker.markSent(trackId);
      }
    } else if(directAcked && directRumor && peerOwnId) {
      // The peer already has it over P2P; relays were unreachable. Queue the SAME
      // rumor as a store-and-forward backstop for the peer's other devices and
      // our own history. No appMessageId: the row and tracker already sit on the
      // rumor id, so the flush must not touch them.
      const msg = this.history.find((m) => m.id === messageId);
      if(msg) msg.status = 'delivered';
      if(this.offlineQueue && !opts?.noOfflineQueue) {
        this.offlineQueue.queue(peerOwnId, wirePayload, undefined, directRumor)
        .catch((e) => this.log.warn('[ChatAPI] relay backstop queue failed:', e?.message));
      }
    } else {
      // Either offline, disconnected, or every relay rejected. Queue the same
      // wire payload we'd have published (plain text for NIP-17 text, envelope
      // for files) for later redelivery, so the flushed rumor parses on the
      // receiver exactly like a live send. The stored row (if any) has
      // deliveryState='sending' and will transition when the queue flushes.
      // A direct attempt that went unacknowledged hands its rumor over, so a
      // copy that did land silently dedups against the relay one.
      if(opts?.noOfflineQueue) {
        this.log.warn('[ChatAPI] send failed and this payload may not be queued:', messageId);
        // In memory only: updateMessageStatus would write the row again in the
        // background, after the caller has deleted it.
        const msg = this.history.find((m) => m.id === messageId);
        if(msg) msg.status = 'failed';
      } else {
        await this.queueMessage(messageId, wirePayload, directRumor);
      }
    }

    return messageId;
  }

  /**
   * Edit a previously sent text message in a 1:1 chat.
   *
   * Publishes a new NIP-17 gift-wrap carrying a marker tag
   * `['phantomchat-edit', originalAppMessageId]`. The receiver detects the tag and
   * updates the existing message instead of inserting a new bubble.
   *
   * Locally, the sender updates the original store row in place: same eventId,
   * new content + editedAt. The bubble's `mid`/`timestamp` are preserved so
   * ordering does not shift. Multi-device echo is handled because the wrap
   * publishes to both recipient and self.
   *
   * @param originalAppMessageId - App-level ID of the original message (chat-XXX-N)
   * @param newContent - New text content
   * @returns true on at least one relay success, false otherwise
   */
  async editMessage(originalAppMessageId: string, newContent: string): Promise<boolean> {
    const peerOwnId = this.activePeer;
    if(!peerOwnId) {
      this.log.warn('[ChatAPI] editMessage: no active peer');
      return false;
    }

    const store = getMessageStore();
    let existing: StoredMessage | null = null;
    try {
      existing = await store.getByAppMessageId(originalAppMessageId);
    } catch{
      existing = null;
    }
    if(!existing) {
      this.log.warn('[ChatAPI] editMessage: original not found:', originalAppMessageId);
      return false;
    }
    if(existing.senderPubkey !== this.ownId) {
      this.log.warn('[ChatAPI] editMessage: refusing to edit non-own message');
      return false;
    }

    const editedAt = Math.floor(Date.now() / 1000);
    const plaintext = JSON.stringify({
      id: originalAppMessageId,
      from: this.ownId,
      to: peerOwnId,
      type: 'text',
      content: newContent,
      timestamp: existing.timestamp * 1000,
      editedAt
    });

    // Update local store immediately so the sender's bubble re-renders without
    // waiting for the relay echo. Upsert preserves mid/twebPeerId/isOutgoing.
    try {
      await store.saveMessage({
        ...existing,
        content: newContent,
        editedAt
      });
    } catch(err) {
      this.log.warn('[ChatAPI] editMessage: local store update failed:', err);
    }

    // Update in-memory history mirror as well
    const histEntry = this.history.find(m => m.id === originalAppMessageId);
    if(histEntry) histEntry.content = newContent;

    if(!this.relayPool.isConnected()) {
      this.log.warn('[ChatAPI] editMessage: relay pool not connected; local-only update');
      return false;
    }

    try {
      const result = await this.relayPool.publishEdit(peerOwnId, originalAppMessageId, plaintext);
      if(result.successes.length > 0) {
        this.log('[ChatAPI] edit published to', result.successes.length, 'relay(s):', originalAppMessageId);
        return true;
      }
      this.log.warn('[ChatAPI] editMessage: all relays failed');
      return false;
    } catch(err) {
      this.log.error('[ChatAPI] editMessage: relay publish failed:', err);
      return false;
    }
  }

  /**
   * Load conversation history from IndexedDB message store (instant local cache).
   *
   * @param peerPubkey - Peer's hex public key
   * @param limit - Max messages to return (default 50)
   * @param before - Optional timestamp for pagination
   * @returns Array of stored messages sorted by timestamp desc
   */
  async loadHistory(peerPubkey: string, limit?: number, before?: number): Promise<StoredMessage[]> {
    try {
      const store = getMessageStore();
      const conversationId = store.getConversationId(this.ownId, peerPubkey);
      return await store.getMessages(conversationId, limit, before);
    } catch(err) {
      this.log.error('[ChatAPI] failed to load history:', err);
      return [];
    }
  }

  /**
   * Backfill conversations from relay pool (MSG-02).
   *
   * Called on ChatAPI init and relay reconnect.
   * For each known conversation, queries relays for missed messages
   * using getLatestTimestamp as the `since` filter.
   *
   * Runs in background (non-blocking). Dispatches phantomchat_backfill_complete
   * event when done so display bridge can refresh.
   */
  async backfillConversations(): Promise<void> {
    // Coalesce overlapping runs: reconnect flap storms can trigger several
    // near-simultaneous backfills, each re-querying every conversation and
    // re-running the unwrap path. One at a time.
    if(this.backfillInFlight) return this.backfillInFlight;
    const run = this.doBackfillConversations().finally(() => {
      if(this.backfillInFlight === run) this.backfillInFlight = null;
    });
    this.backfillInFlight = run;
    return run;
  }

  private async doBackfillConversations(): Promise<void> {
    this.log('[ChatAPI] starting relay backfill');

    try {
      const store = getMessageStore();
      const conversationIds = await store.getAllConversationIds();

      if(conversationIds.length === 0) {
        this.log('[ChatAPI] no conversations to backfill');
        // Still dispatch: a no-op pass IS a completed pass, and on a cold
        // profile this is the only completion signal boot-time listeners get
        // at init — conversations only exist once the pool's background
        // history drain has delivered something. A silent early-return left
        // launch-time listeners (the chat-list preview refresh re-run) never
        // triggered until a relay happened to reconnect.
        rootScope.dispatchEvent('phantomchat_backfill_complete', undefined);
        return;
      }

      this.log('[ChatAPI] backfilling', conversationIds.length, 'conversation(s)');

      // Gift wraps are p-tagged to US, not to a conversation, so one inbox walk
      // covers every chat: floor it at the OLDEST conversation's newest stored
      // message (less the overlap). A conversation with nothing stored yet adds
      // no floor — the pool's watermark backfill owns cold history.
      const latestTimestamps = await Promise.all(conversationIds.map(async(convId) => {
        try {
          return await store.getLatestTimestamp(convId);
        } catch(err) {
          this.log.warn('[ChatAPI] backfill: no latest timestamp for conversation:', convId, err);
          return 0;
        }
      }));
      let floor: number | undefined;
      for(const latest of latestTimestamps) {
        if(latest > 0 && (floor === undefined || latest < floor)) floor = latest;
      }
      const since = floor === undefined ? undefined : Math.max(0, floor - CHAT_OPEN_CATCHUP_OVERLAP_S);

      // Results are DELIVERED by the pool through its normal receive pump; the
      // query claims wrap ids, so discarding them here would lose messages.
      const result = await this.relayPool.catchUpInbox(since);
      this.log('[ChatAPI] backfill walk:', result);

      // Only a walk that some relay finished counts as "caught up" for the
      // chat-open throttle. All relays erroring / timing out / truncating learned
      // nothing conclusive and must not suppress chat-open recovery.
      if(result.completed > 0) this.lastFullBackfillAt = Date.now();

      // Dispatch completion event
      rootScope.dispatchEvent('phantomchat_backfill_complete', undefined);
      this.log('[ChatAPI] relay backfill complete');
    } catch(err) {
      this.log.error('[ChatAPI] backfill error:', err);
    }
  }

  /**
   * Relay catch-up for ONE conversation, run when the user opens that chat.
   *
   * Gift wraps are p-tagged only to the recipient (the sender is hidden inside),
   * so relays can't be asked for "this chat" — the query is our kind-1059 inbox
   * since this conversation's newest stored message (less a small overlap). Every
   * wrap it returns is delivered by the pool through the normal receive pump and
   * dedup (NostrRelayPool.catchUpInbox); wraps belonging to other chats are simply
   * delivered early. Only a walk some relay FINISHED is recorded as caught up —
   * an all-relays error/timeout resolves 'failed' and the next open retries.
   *
   * Skipped when this conversation, or everything via the full backfill, was
   * caught up within CHAT_OPEN_CATCHUP_MIN_INTERVAL_MS, and when relays aren't
   * connected (the reconnect backfill covers that). Concurrent calls for the
   * same chat share one query. Never throws.
   */
  /**
   * The user scrolled to the oldest message this device holds: pull the next
   * pages of the account-wide history walk now (see
   * NostrRelayPool.requestOlderHistory). Returns whether a pull started.
   */
  requestOlderHistory(): boolean {
    return this.relayPool.requestOlderHistory?.() ?? false;
  }

  catchUpConversation(peerPubkey: string, force = false): Promise<ChatCatchUpOutcome> {
    if(!peerPubkey || peerPubkey === this.ownId) return Promise.resolve('skipped');

    const inFlight = this.chatCatchUpInFlight.get(peerPubkey);
    if(inFlight) return inFlight;

    const now = Date.now();
    const lastAt = Math.max(this.lastChatCatchUpAt.get(peerPubkey) ?? 0, this.lastFullBackfillAt);
    if(!force && lastAt && now - lastAt < CHAT_OPEN_CATCHUP_MIN_INTERVAL_MS) {
      this.log.debug('[ChatAPI] chat catch-up skipped (recent):', peerPubkey.slice(0, 8));
      return Promise.resolve('skipped');
    }

    if(!this.relayPool.isConnected()) return Promise.resolve('offline');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    const step = <T>(work: Promise<T>) => syncStep(work, controller.signal);
    const run = (async(): Promise<ChatCatchUpOutcome> => {
      try {
        const store = getMessageStore();
        const convId = peerPubkey.startsWith('group:') ? peerPubkey : store.getConversationId(this.ownId, peerPubkey);
        const latest = await step(store.getLatestTimestamp(convId));
        const since = latest > 0 ? Math.max(0, latest - CHAT_OPEN_CATCHUP_OVERLAP_S) : undefined;
        this.log('[ChatAPI] chat catch-up:', peerPubkey.slice(0, 8), 'since', since);
        // Delivered through the pool's receive pump (see catchUpInbox).
        this.relayPool.setCatchUpPriority?.(peerPubkey);
        const result = await step(this.relayPool.catchUpInbox(since));
        if(result.completed === 0) {
          this.relayPool.recoverSyncTransport?.();
          // No relay finished the walk (all errored, timed out, or truncated):
          // record nothing, so the next open of this chat retries.
          this.log.warn('[ChatAPI] chat catch-up inconclusive:', peerPubkey.slice(0, 8), result);
          return 'failed';
        }
        this.lastChatCatchUpAt.set(peerPubkey, Date.now());
        return 'ran';
      } catch(err: any) {
        if(controller.signal.aborted) this.relayPool.recoverSyncTransport?.();
        this.log.warn('[ChatAPI] chat catch-up failed:', peerPubkey.slice(0, 8), err?.message);
        return 'failed';
      }
    })().finally(() => {
      clearTimeout(timeout);
      this.chatCatchUpInFlight.delete(peerPubkey);
    });
    this.chatCatchUpInFlight.set(peerPubkey, run);
    return run;
  }

  /**
   * Queue a message for offline delivery.
   *
   * @param payload The exact wire payload to publish on flush — the JSON
   *   envelope `{id,from,to,type,content,timestamp}`, NOT the raw text. The
   *   receiver JSON.parses the rumor content, so a raw-text payload is dropped
   *   as malformed (FIND-ghost-first-msg).
   */
  /**
   * P2P-first send (phantomchat#143). Runs only when the peer has a VERIFIED-live
   * WebRTC channel; returns null otherwise so the caller keeps today's relay path.
   *
   *  1. Build the wraps once (same outer + rumor id for both paths → the
   *     receiver dedups whichever copy lands second; the dedupe key is the rumor
   *     id, with the outer wrap id as the first gate).
   *  2. Push the recipient wrap over the data channel FIRST.
   *  3. Hand the wraps to the relays right after — never gated on the direct ack,
   *     so the peer's other devices and our own devices still get a copy.
   *  4. The peer's `["OK", id, true, "p2p"]` receipt marks the message delivered.
   *     With relays up that happens in the background (the send returns at once);
   *     with no relay hand-off we wait the short ack window to decide between
   *     "delivered directly" and the offline queue.
   */
  private async sendDirectFirst(
    peer: string | null,
    wirePayload: string,
    messageId: string,
    replyTo: {eventId: string; relayUrl?: string} | undefined,
    onPublishedRumorId: ((rumorId: string) => void) | undefined,
    selfCopy: boolean = true
  ): Promise<null | {rumorId: string; rumor: NonNullable<PublishResult['rumor']>; relayHandedOff: boolean; acked: boolean}> {
    const selector = this.transportSelector;
    const pool = this.relayPool as NostrRelayPool & Partial<Pick<NostrRelayPool, 'wrapForSend' | 'publishWraps'>>;
    if(!peer || !selector?.liveDirectTier || !selector.awaitAck) return null;
    if(typeof pool.wrapForSend !== 'function' || typeof pool.publishWraps !== 'function') return null;
    if(selector.liveDirectTier(peer) !== 'webrtc') return null;

    let built: Awaited<ReturnType<NostrRelayPool['wrapForSend']>>;
    try {
      built = await pool.wrapForSend(peer, wirePayload, replyTo);
    } catch(err: any) {
      this.log.warn('[ChatAPI] direct-first wrap failed, using relay path:', err?.message);
      return null;
    }
    const {rumorId, rumor} = built;
    // wraps[0] is the recipient copy, wraps[1] the self copy.
    const wraps = selfCopy ? built.wraps : built.wraps.slice(0, 1);
    onPublishedRumorId?.(rumorId);

    // Arm receipt matching on the rumor id BEFORE anything can acknowledge it.
    if(this.deliveryTracker) {
      this.deliveryTracker.rekey(messageId, rumorId);
      this.deliveryTracker.registerOutgoing(rumorId, () => {
        this.relayPool.rewrapAndPublish(peer, rumor);
      });
    }

    const awaitAck = selector.awaitAck.bind(selector);
    const directDone: Promise<boolean> = selector.tryDeliver(peer, wraps)
    .then((res) => res.tier === 'webrtc' ? awaitAck(peer, wraps) : false)
    .catch(() => false);

    let relayHandedOff = false;
    if(this.relayPool.isConnected()) {
      try {
        relayHandedOff = pool.publishWraps(wraps).successes.length > 0;
      } catch(err: any) {
        this.log.warn('[ChatAPI] relay fan-out after direct send failed:', err?.message);
      }
    }

    const settle = (acked: boolean) => {
      if(acked) {
        this.deliveryTracker?.markDeliveredDirect(rumorId);
        this.log('[ChatAPI] delivered over P2P:', messageId);
      } else {
        this.log('[ChatAPI] P2P copy not acknowledged, relay carries it:', messageId);
      }
      import('./transport/transport-status').then(({getTransportStatus}) => {
        getTransportStatus().record(peer, acked ? 'webrtc' : 'relay');
      }).catch(swallowHandler('ChatAPI.p2pStatusRecord'));
    };

    if(relayHandedOff) {
      directDone.then(settle).catch(swallowHandler('ChatAPI.directFirstSettle'));
      return {rumorId, rumor, relayHandedOff, acked: false};
    }
    const acked = await directDone;
    settle(acked);
    return {rumorId, rumor, relayHandedOff, acked};
  }

  private async queueMessage(
    messageId: string,
    payload: string,
    prebuilt?: {rumor: NonNullable<PublishResult['rumor']>; rumorId: string}
  ): Promise<void> {
    const peerOwnId = this.activePeer;

    if(!peerOwnId) {
      this.log.warn('[ChatAPI] no active peer, cannot queue message');
      this.updateMessageStatus(messageId, 'failed');
      return;
    }

    if(!this.offlineQueue) {
      this.log.warn('[ChatAPI] no offline queue available');
      this.updateMessageStatus(messageId, 'failed');
      return;
    }

    try {
      // Pass the app message id so the queue can hand it back on flush and we
      // can migrate the row + tracker to the canonical rumor id (see
      // handleQueueFlushed). Without it an offline text send stays single-check.
      await this.offlineQueue.queue(peerOwnId, payload, messageId, prebuilt);
      this.updateMessageStatus(messageId, 'sent');
      this.log('[ChatAPI] message queued:', messageId);
    } catch(err) {
      this.log.error('[ChatAPI] queue failed:', err);
      this.updateMessageStatus(messageId, 'failed');
    }
  }

  /**
   * Migrate an offline-queued send onto its canonical rumor id once the queue
   * flushes it to a relay. The local row was written under the app message id
   * (`chat-…`) because no rumor id existed at queue time; the receiver receipts
   * the rumor id, so without this migration the bubble stays single-check and
   * the self-wrap echo can't dedup against the row. Mirrors the connected
   * path's inline `publishedRumorId` + `rekey()`.
   */
  private async handleQueueFlushed(info: {appMessageId?: string; to: string; rumorId?: string; rumor?: unknown}): Promise<void> {
    const {appMessageId, rumorId, rumor, to} = info;
    if(!appMessageId || !rumorId || appMessageId === rumorId) return;

    // Arm receipt matching FIRST, synchronously — before any await. This handler
    // is invoked fire-and-forget from OfflineQueue.flush (`void
    // handleQueueFlushed`), and a delivery receipt for `rumorId` can arrive the
    // instant flush returns. If the tracker were still keyed by `appMessageId`
    // at that point (because we were awaiting the async store migration), the
    // receipt would be dropped. The connected send path re-keys the tracker
    // synchronously right after publish for exactly this reason.
    if(this.deliveryTracker) {
      // Move tracker state (still 'sending' from the offline send) onto the
      // rumor id, arm the retry re-wrap, then mark sent so a delivery receipt
      // referencing the rumor id transitions it to 'delivered'.
      this.deliveryTracker.rekey(appMessageId, rumorId);
      if(rumor) {
        this.deliveryTracker.registerOutgoing(rumorId, () => {
          this.relayPool.rewrapAndPublish(to, rumor as any);
        });
      }
      this.deliveryTracker.markSent(rumorId);
    }

    // Store row migration runs AFTER the tracker is armed; its only job is to
    // make reload/getHistory + the self-wrap dedup resolve by rumor id, none of
    // which races the live receipt. Failures are logged, not fatal.
    try {
      // Re-key the stored row app id → rumor id (in place; preserves the mid).
      await getMessageStore().reKeyEventId(appMessageId, rumorId);
    } catch(err: any) {
      this.log.warn('[ChatAPI] flush re-key failed:', err?.message);
    }
  }

  /**
   * Update the status of a message in history and message store.
   *
   * IDENTITY-TRIPLE CONTRACT (Phase 2b.1): this method must only mutate
   * `deliveryState` on the stored row — NEVER touch `mid`, `twebPeerId`, or
   * `timestamp`. Those are immutable after creation. We read the full row from
   * store and re-save it with only `deliveryState` changed, preserving the
   * triple.
   */
  private updateMessageStatus(messageId: string, status: ChatMessageStatus): void {
    const msg = this.history.find(m => m.id === messageId);
    if(msg) {
      msg.status = status;
    }

    // Update in message store (fire-and-forget).
    //
    // Bug #3: sender rows are now keyed by `eventId = rumorId` (64-hex) and
    // carry `appMessageId = chat-XXX-N`. Callers pass the app-level messageId,
    // so look up by `appMessageId` first with a fallback to `eventId` for
    // legacy rows written before the migration (e.g. offline queue with no
    // rumorId captured, or pre-existing installs upgrading).
    const store = getMessageStore();
    const peerOwnId = this.activePeer;
    if(peerOwnId) {
      const conversationId = store.getConversationId(this.ownId, peerOwnId);
      store.getMessages(conversationId, 1).then(msgs => {
        const stored = msgs.find(m => m.appMessageId === messageId) ||
                       msgs.find(m => m.eventId === messageId);
        if(stored) {
          // Explicit identity preservation — mutate ONLY deliveryState.
          const next: StoredMessage = {
            ...stored,
            deliveryState: status === 'failed' ? 'sending' : status as StoredMessage['deliveryState']
          };
          store.saveMessage(next).catch((e) => console.debug('[ChatAPI] delivery state persist failed:', e?.message));
        }
      }).catch((e) => console.debug('[ChatAPI] delivery state lookup failed:', e?.message));
    }
  }

  /**
   * Get the message history
   * @returns Messages sorted by timestamp ascending
   */
  getHistory(): ChatMessage[] {
    return [...this.history].sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * Get the current connection state
   */
  getState(): ChatState {
    return this.state;
  }

  /**
   * Get the active peer's public key
   */
  getActivePeer(): string | null {
    return this.activePeer;
  }

  setActivePeer(pubkey: string): void {
    this.activePeer = pubkey;
  }

  /**
   * Mark a message as read by the current user.
   * Sends a read receipt to the message sender if read receipts are enabled.
   *
   * @param eventId - The relay event ID of the message to mark as read
   * @param senderPubkey - The sender's hex public key
   */
  async markRead(eventId: string, senderPubkey: string): Promise<void> {
    if(!this.deliveryTracker) return;
    await this.deliveryTracker.sendReadReceipt(eventId, senderPubkey);
  }

  /**
   * Get the delivery tracker instance (for external state queries).
   */
  getDeliveryTracker(): DeliveryTracker | null {
    return this.deliveryTracker;
  }

  /**
   * Delete a conversation with 3-level cleanup:
   *
   * Level 1 - Local: Remove all messages from IndexedDB
   * Level 2 - Peer notification: Gift-wrapped delete notification with event IDs
   * Level 3 - Relay: NIP-09 kind 5 deletion request (best-effort)
   *
   * @param peerPubkey - The peer's hex public key
   */
  async deleteConversation(peerPubkey: string): Promise<void> {
    this.log('[ChatAPI] deleteConversation for peer:', peerPubkey.slice(0, 8) + '...');

    const store = getMessageStore();
    const conversationId = store.getConversationId(this.ownId, peerPubkey);

    // Collect event IDs BEFORE deleting (needed for Level 2 and 3)
    let eventIds: string[] = [];
    try {
      // Every eventId we hold — local history is uncapped, so a fixed page size
      // here would leave older messages undeleted on the relays.
      eventIds = (await store.getConversationEventIds(conversationId)).filter(Boolean);
    } catch(err) {
      this.log.warn('[ChatAPI] failed to collect event IDs for deletion:', err);
    }

    // Level 0: BLOCK + TOMBSTONE FIRST — the final word (principal's rule: a
    // deleted contact is gone and blocked until deliberately re-added). The
    // durable delete row is the block (isContactDeleted gates every inbound
    // path) and the tombstone, with every event id we held, stops replays and
    // makes the read path purge whatever a racing write leaves behind. Both
    // are written BEFORE the wipe and both must succeed: a delete that cannot
    // record them throws instead of pretending.
    const deletedAt = Math.floor(Date.now() / 1000);
    const {removeMapping, recordDeletedPeer} = await import('./virtual-peers-db');
    await recordDeletedPeer(peerPubkey, deletedAt);
    await store.setTombstone(conversationId, deletedAt, eventIds);

    // Level 1: Local deletion — remove all messages from IndexedDB. Already
    // invisible (purge-on-read), so a failure here is finished by the next read.
    try {
      await store.deleteMessages(conversationId);
      this.log('[ChatAPI] Level 1: local messages deleted for conversation:', conversationId);
    } catch(err) {
      this.log.error('[ChatAPI] Level 1 deletion failed (purge-on-read will finish it):', err);
    }

    // Level 1c: drop the peer from virtual-peers-db. The tombstone above only
    // suppresses MESSAGE replays; the Contacts tab rebuilds people from
    // getAllMappings(), so a still-mapped peer reappears on reload regardless
    // of the tombstone (delete-boomerang). removeMapping stops that.
    // Level 1d (#173): record the deletion as a POSITIVE, durable fact. The
    // watermark above can be wiped (a contacts-sync resurrect used to clear it,
    // and it is unreadable without an own pubkey), and a delete that exists
    // only as an absence loses every union merge against a stale live entry.
    try {
      await removeMapping(peerPubkey);
    } catch(err) {
      this.log.warn('[ChatAPI] removeMapping failed (non-fatal):', err);
    }

    // Remove from in-memory history
    this.history = this.history.filter(m => {
      const isConversation = (m.from === peerPubkey && m.to === this.ownId) ||
        (m.from === this.ownId && m.to === peerPubkey);
      return !isConversation;
    });

    // Levels 2 + 3 — peer gift-wrap notification + NIP-09 kind 5 to relays,
    // batched so one event never carries more ids than a 500-row chat did.
    for(let i = 0; i < eventIds.length; i += DELETE_BATCH_EVENT_IDS) {
      await this.publishMessageDeletions(eventIds.slice(i, i + DELETE_BATCH_EVENT_IDS), peerPubkey, 'Conversation deleted');
    }

    // Dispatch event for display bridge to remove synthetic dialog
    rootScope.dispatchEvent('phantomchat_conversation_deleted', {peerPubkey, conversationId});

    this.log('[ChatAPI] deleteConversation complete for:', peerPubkey.slice(0, 8) + '...');
  }

  /**
   * Publish a per-message deletion to the wire — both the gift-wrapped
   * peer notification (Level 2) and the public NIP-09 kind-5 (Level 3).
   *
   * Used by deleteConversation (whole-conversation cleanup) and by the
   * Virtual MTProto Server's deleteMessages handler for per-message
   * "Also delete for {peer}" requests. Local IDB removal is the caller's
   * responsibility (Level 1).
   *
   * Both levels are best-effort and log on failure rather than throwing,
   * matching the legacy deleteConversation contract.
   */
  async publishMessageDeletions(
    eventIds: string[],
    peerPubkey: string,
    reasonContent: string = ''
  ): Promise<void> {
    if(eventIds.length === 0) return;
    if(!this.relayPool.getPrivateKey()) return;

    // Level 2: Gift-wrapped peer notification with delete-notification tag.
    try {
      const privateKey = this.relayPool.getPrivateKey()!;
      const deleteContent = JSON.stringify({
        type: 'delete-notification',
        eventIds
      });
      const {wraps} = wrapNip17Message(privateKey, peerPubkey, deleteContent);
      for(const wrap of wraps) {
        await this.relayPool.publishRawEvent(wrap as any);
      }
      this.log('[ChatAPI] Level 2: delete notification sent to peer,', eventIds.length, 'event IDs');
    } catch(err) {
      this.log.warn('[ChatAPI] Level 2 peer notification failed (non-fatal):', err);
    }

    // Level 3: NIP-09 kind 5 deletion request to relays (best-effort).
    try {
      const {finalizeEvent} = await import('nostr-tools/pure');
      const privateKey = this.relayPool.getPrivateKey()!;
      const deletionEvent = finalizeEvent({
        kind: 5,
        created_at: Math.floor(Date.now() / 1000),
        tags: eventIds.map(eid => ['e', eid]),
        content: reasonContent
      }, privateKey);
      await this.relayPool.publishRawEvent(deletionEvent as any);
      this.log('[ChatAPI] Level 3: NIP-09 deletion request published,', eventIds.length, 'event IDs');
    } catch(err) {
      this.log.warn('[ChatAPI] Level 3 NIP-09 deletion failed (non-fatal):', err);
    }
  }

  // ==================== Private Methods ====================

  /**
   * Handle pool state changes (connected relay count changes)
   */
  private handlePoolStateChange(connectedCount: number): void {
    this.log('[ChatAPI] relay pool state change: connectedCount =', connectedCount);

    // 0 → >0 edge detection. The pool notifies on every debounced state flush,
    // not just transitions, so a flapping relay fires this repeatedly while
    // connectedCount stays > 0.
    const reconnectEdge = connectedCount > 0 && this.lastPoolConnectedCount === 0;
    this.lastPoolConnectedCount = connectedCount;

    if(connectedCount > 0) {
      if(this.state !== 'connected' && this.activePeer) {
        this.setState('connected');
        if(this.onStatusChange) {
          this.onStatusChange(this.activePeer, 'connected');
        }
      }

      // Drain the offline queue whenever relays are up. The queue's only
      // drain path is flush() — gating it behind the throttle below would
      // strand an outbound message queued mid-storm with no other retry.
      // Cheap when idle: doFlush early-returns on an empty queue and the
      // flushInFlight coalescer prevents overlapping re-wraps.
      if(this.offlineQueue && this.activePeer) {
        this.offlineQueue.flush(this.activePeer).catch((err: any) => {
          this.log.error('[ChatAPI] auto-flush failed:', err);
        });
      }

      // Drain the voice-upload queue on reconnect — persisted encrypted blobs
      // from failed file uploads (e.g. offline in a tunnel) get re-uploaded
      // to Blossom and completed through the normal send pipeline.
      // Await ready first — the queue restores from IndexedDB asynchronously;
      // checking size before that finishes would miss persisted entries.
      const voiceQueue = getVoiceUploadQueue();
      void voiceQueue.awaitReady().then(() => {
        if(voiceQueue.size > 0) {
          return import('./message-store').then(({getMessageStore}) => {
            return voiceQueue.flush(
              this as any,
              getMessageStore() as any,
              (name: string, payload: any) => {
                if(typeof rootScope !== 'undefined' && typeof (rootScope as any).dispatchEventSingle === 'function') {
                  (rootScope as any).dispatchEventSingle(name, payload);
                }
              }
            );
          }).then(result => {
            if(result.flushed > 0) {
              this.log('[ChatAPI] voice-upload queue flushed:', result.flushed, 'upload(s)');
            }
          }).catch((err: any) => {
            this.log.error('[ChatAPI] voice-upload queue flush failed:', err);
          });
        }
      });

      // Heavy recovery work (backfill) only on a genuine reconnect edge,
      // throttled to one burst per interval — it is heavy on main-thread
      // gift-wrap crypto and stalls the UI when fired per-flap. Backfill
      // recovers inbound history, which self-heals on the next genuine
      // reconnect, so a suppressed run is safe.
      const now = Date.now();
      if(reconnectEdge && now - this.lastReconnectRecoveryAt >= RECONNECT_RECOVERY_MIN_INTERVAL_MS) {
        this.lastReconnectRecoveryAt = now;

        // Trigger backfill on reconnect (MSG-02)
        this.backfillConversations().catch((err) => {
          this.log.error('[ChatAPI] reconnect backfill failed:', err);
        });
      }
    } else {
      if(this.state !== 'disconnected' && this.activePeer) {
        this.setState('disconnected');
        if(this.onStatusChange) {
          this.onStatusChange(this.activePeer, 'disconnected');
        }
      }
    }
  }

  /**
   * Handle messages received via relay pool subscription.
   * Delegates to chat-api-receive.ts for testability.
   */
  private async handleRelayMessage(msg: DecryptedMessage): Promise<void> {
    this.log('[ChatAPI] received relay message:', msg.id.slice(0, 8) + '...');

    // Presence (#52): any inbound message is proof the peer is active right now,
    // so mark them online immediately (don't wait for the next 60s heartbeat).
    if(msg.from && msg.from !== this.ownId) {
      import('./phantomchat-presence').then(({onPeerActivity}) => {
        onPeerActivity(msg.from);
      }).catch(() => { /* presence is optional */ });
      // Device-sync: an inbound message changed our local history — re-advertise
      // the open chat's digest so our other devices notice the change.
      import('./phantomchat-device-sync').then(({pokeDeviceSync}) => {
        pokeDeviceSync();
      }).catch(() => { /* device-sync is optional */ });
    }

    try {
      const result = await handleRelayMessageImpl(msg, {
        ownId: this.ownId,
        history: this.history,
        activePeer: this.activePeer,
        deliveryTracker: this.deliveryTracker,
        offlineQueue: this.offlineQueue,
        onMessage: this.onMessage,
        onEdit: this.onEditMessage,
        replay: (held: DecryptedMessage) => this.handleRelayMessage(held),
        log: this.log
      });
      this.log('[ChatAPI] relay message result:', result.action);
    } catch(err) {
      this.log.error('[ChatAPI] failed to handle relay message:', err);
    }
  }

  /**
   * Update internal state
   */
  private setState(state: ChatState): void {
    if(this.state !== state) {
      this.log('[ChatAPI] state:', state);
      this.state = state;
    }
  }

  /**
   * Generate a unique message ID
   */
  private generateMessageId(): string {
    return `chat-${Date.now()}-${this.messageIdCounter++}`;
  }

  /**
   * Pre-allocate the next message id WITHOUT sending. Lets the caller compute
   * the bubble mid and render the optimistic outgoing bubble before publish,
   * then pass the same id back into `sendText({messageId})` so the persisted
   * row keys to the same mid (no duplicate / re-keyed row).
   */
  public allocateMessageId(): string {
    return this.generateMessageId();
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    this.log('[ChatAPI] destroying');

    // Shared transport (#257): the pool outlives ChatAPI — detach our handlers
    // and release the refcount instead of tearing the transport down. The
    // pool is disconnected only when the LAST consumer releases it. (The
    // getSharedRelayPool() check also covers a shared pool handed in via the
    // DI path, which never carried a release handle.)
    const onSharedPool = !!this._sharedPoolRelease || this.relayPool === getSharedRelayPool();
    if(onSharedPool) {
      if(this._messageListener) {
        this.relayPool.removeOnMessageListener(this._messageListener);
      }
      if(this._stateListener) {
        this.relayPool.removeStateChangeListener(this._stateListener);
      }
      this.relayPool.setOnTransportMode(null);
      this.relayPool.setOnReceipt(null);
      this.relayPool.setOnRawEvent(null);
      this.relayPool.setOnPresence(null);
      if(this._sharedPoolRelease) {
        this._sharedPoolRelease();
        this._sharedPoolRelease = null;
      }
      this._messageListener = null;
      this._stateListener = null;
    } else {
      this.relayPool.disconnect();
    }
    if(this.offlineQueue) {
      this.offlineQueue.destroy();
    }

    this.history = [];
    this.activePeer = null;
    this.setState('disconnected');
  }
}

/**
 * Create a ChatAPI instance
 * @param ownId - The user's public key
 */
export function createChatAPI(ownId: string): ChatAPI {
  return new ChatAPI(ownId);
}

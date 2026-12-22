/**
 * Tests for PhantomChat.chat ChatAPI module (Nostr-first transport)
 */

import '../setup';
import {vi} from 'vitest';

// Hoisted mock state — lets individual tests flip isKnownContact to false
// to exercise the unknown-sender auto-add path.
const {messageRequestMocks} = vi.hoisted(() => ({
  messageRequestMocks: {
    isBlocked: vi.fn().mockResolvedValue(false),
    isKnownContact: vi.fn().mockResolvedValue(true),
    addRequest: vi.fn().mockResolvedValue(undefined)
  }
}));

// Mock message-requests and message-store to avoid indexedDB dependency
vi.mock('@lib/phantomchat/message-requests', () => ({
  getMessageRequestStore: () => messageRequestMocks
}));

// Mock phantomchat-bridge for unknown-sender auto-add tests
const {bridgeMocks} = vi.hoisted(() => ({
  bridgeMocks: {
    mapPubkeyToPeerId: vi.fn().mockResolvedValue(9999999999),
    storePeerMapping: vi.fn().mockResolvedValue(undefined)
  }
}));

vi.mock('@lib/phantomchat/phantomchat-bridge', () => ({
  PhantomChatBridge: {
    getInstance: () => bridgeMocks
  }
}));

const messageStoreMocks = {
  saveMessage: vi.fn().mockResolvedValue(undefined),
  reKeyEventId: vi.fn().mockResolvedValue(true),
  getConversationId: vi.fn().mockReturnValue('conv-1'),
  getAllConversationIds: vi.fn().mockResolvedValue([]),
  getMessages: vi.fn().mockResolvedValue([]),
  getByEventId: vi.fn().mockResolvedValue(null),
  getByAppMessageId: vi.fn().mockResolvedValue(null),
  getLatestTimestamp: vi.fn().mockResolvedValue(0),
  getConversationEventIds: vi.fn().mockResolvedValue([]),
  deleteMessages: vi.fn().mockResolvedValue(undefined),
  setTombstone: vi.fn().mockResolvedValue(undefined)
};
vi.mock('@lib/phantomchat/message-store', () => ({
  getMessageStore: () => messageStoreMocks
}));
// deleteConversation records the block BEFORE the wipe and fails loud if it
// cannot; this suite has no IndexedDB, so stub the two writes it makes.
vi.mock('@lib/phantomchat/virtual-peers-db', async(importOriginal) => ({
  ...(await importOriginal<typeof import('@lib/phantomchat/virtual-peers-db')>()),
  recordDeletedPeer: vi.fn(async() => {}),
  removeMapping: vi.fn(async() => {})
}));

// Mock rootScope to prevent event dispatch errors
vi.mock('@lib/rootScope', () => ({
  default: {
    dispatchEvent: vi.fn(),
    addEventListener: vi.fn()
  }
}));

import {ChatAPI, createChatAPI, ChatMessage, ChatState, CHAT_OPEN_CATCHUP_MIN_INTERVAL_MS, CHAT_OPEN_CATCHUP_OVERLAP_S, DELETE_BATCH_EVENT_IDS} from '@lib/phantomchat/chat-api';
import rootScope from '@lib/rootScope';
import {DecryptedMessage} from '@lib/phantomchat/nostr-relay';
import type {PublishResult, RelayConfig, NostrRelayPool} from '@lib/phantomchat/nostr-relay-pool';
import type {OfflineQueue} from '@lib/phantomchat/offline-queue';

// ==================== Mock Classes ====================

/**
 * Mock NostrRelayPool for testing
 */
class MockRelayPool {
  private _connected = false;
  private _connectedCount = 0;
  private _publicKey = 'mock-pubkey-abc123';
  private _relays: RelayConfig[] = [];

  publishCalls: Array<{recipientPubkey: string; plaintext: string; opts?: {selfCopy?: boolean}}> = [];
  publishResult: PublishResult = {successes: ['event-1'], failures: []};

  initializeCallCount = 0;
  disconnectCallCount = 0;
  subscribeCallCount = 0;
  unsubscribeCallCount = 0;

  private _onMessage: ((msg: DecryptedMessage) => void) | null = null;
  private _onStateChange: ((connectedCount: number, totalCount: number) => void) | null = null;

  constructor(options?: {
    onMessage?: (msg: DecryptedMessage) => void;
    onStateChange?: (connectedCount: number, totalCount: number) => void;
  }) {
    if(options) {
      this._onMessage = options.onMessage || null;
      this._onStateChange = options.onStateChange || null;
    }
  }

  /** When true, initialize() rejects — simulates relay transport init failure. */
  initializeShouldThrow = false;
  /** Result queryRawEvents returns (default empty = no matching event). */
  queryRawEventsResult: any[] = [];

  async initialize(): Promise<void> {
    this.initializeCallCount++;
    if(this.initializeShouldThrow) {
      throw new Error('mock relay init failure');
    }
    // A successful initialize brings at least one socket live.
    this._connected = true;
    this._connectedCount = Math.max(this._connectedCount, 1);
  }

  /** When true, the live socket drops during queryRawEvents (mid-query outage). */
  dropConnectionOnQuery = false;

  async queryRawEvents(_filter: Record<string, unknown>): Promise<any[]> {
    return (await this.queryRawEventsWithMeta(_filter)).events;
  }

  /** Force the `responded` count independent of connection flags. null =
   *  derive from live-socket state. Set to 0 to model "all relays errored
   *  mid-query while a stale socket stays flagged connected". */
  queryRespondedOverride: number | null = null;

  async queryRawEventsWithMeta(_filter: Record<string, unknown>): Promise<{events: any[]; responded: number; queried: number}> {
    if(this.dropConnectionOnQuery) {
      this._connected = false;
      this._connectedCount = 0;
    }
    const responded = this.queryRespondedOverride !== null ?
      this.queryRespondedOverride :
      (this._connected ? Math.max(this._connectedCount, 1) : 0);
    return {
      events: this.queryRawEventsResult,
      responded,
      queried: Math.max(this._relays.length, this._connectedCount, 1)
    };
  }

  async catchUpInbox(_since?: number): Promise<{delivered: number; completed: number; responded: number; queried: number}> {
    return {delivered: 0, completed: 0, responded: 0, queried: 0};
  }

  disconnect(): void {
    this.disconnectCallCount++;
    this._connected = false;
    this._connectedCount = 0;
  }

  async publish(recipientPubkey: string, plaintext: string, _replyTo?: unknown, opts?: {selfCopy?: boolean}): Promise<PublishResult> {
    this.publishCalls.push({recipientPubkey, plaintext, ...(opts ? {opts} : {})});
    return this.publishResult;
  }

  subscribeMessages(): void {
    this.subscribeCallCount++;
  }

  unsubscribeMessages(): void {
    this.unsubscribeCallCount++;
  }

  addRelay(config: RelayConfig): void {
    this._relays.push(config);
  }

  removeRelay(url: string): void {
    this._relays = this._relays.filter(r => r.url !== url);
  }

  getRelays(): RelayConfig[] {
    return [...this._relays];
  }

  getConnectedCount(): number {
    return this._connectedCount;
  }

  getPublicKey(): string {
    return this._publicKey;
  }

  isConnected(): boolean {
    return this._connected;
  }

  // ─── Test helpers ───────────────────────────────────────────

  /** Simulate relay pool being connected */
  simulateConnect(count = 1): void {
    this._connected = true;
    this._connectedCount = count;
  }

  /** Simulate relay pool disconnecting */
  simulateDisconnect(): void {
    this._connected = false;
    this._connectedCount = 0;
  }

  /** Simulate an incoming message via the pool's onMessage callback */
  simulateMessage(msg: DecryptedMessage): void {
    if(this._onMessage) {
      this._onMessage(msg);
    }
  }

  /** Simulate a state change via the pool's onStateChange callback */
  simulateStateChange(connectedCount: number, totalCount: number): void {
    this._connectedCount = connectedCount;
    this._connected = connectedCount > 0;
    if(this._onStateChange) {
      this._onStateChange(connectedCount, totalCount);
    }
  }

  /** Set the onMessage callback (used when ChatAPI wires it up) */
  setOnMessage(cb: (msg: DecryptedMessage) => void): void {
    this._onMessage = cb;
  }

  /** Set the onStateChange callback */
  setOnStateChange(cb: (connectedCount: number, totalCount: number) => void): void {
    this._onStateChange = cb;
  }
}

/**
 * Mock OfflineQueue for testing
 */
class MockOfflineQueue {
  queuedMessages: Array<{peerId: string; payload: string; id: string}> = [];
  acknowledgedIds: Set<string> = new Set();
  queueCallCount = 0;
  flushCallCount = 0;
  acknowledgeCallCount = 0;

  async queue(peerOwnId: string, payload: string): Promise<string> {
    this.queueCallCount++;
    const id = `oq-${Date.now()}-${this.queuedMessages.length}`;
    this.queuedMessages.push({peerId: peerOwnId, payload, id});
    return id;
  }

  async flush(peerOwnId: string): Promise<number> {
    this.flushCallCount++;
    return this.queuedMessages.filter(m => m.peerId === peerOwnId).length;
  }

  acknowledge(messageId: string): void {
    this.acknowledgeCallCount++;
    this.acknowledgedIds.add(messageId);
  }

  getQueued(peerOwnId?: string): Array<{id: string; to: string; payload: string; timestamp: number}> {
    if(peerOwnId) {
      return this.queuedMessages.filter(m => m.peerId === peerOwnId).map(m => ({
        id: m.id,
        to: m.peerId,
        payload: m.payload,
        timestamp: Math.floor(Date.now() / 1000)
      }));
    }
    return this.queuedMessages.map(m => ({
      id: m.id,
      to: m.peerId,
      payload: m.payload,
      timestamp: Math.floor(Date.now() / 1000)
    }));
  }

  destroy(): void {
    this.queuedMessages = [];
    this.acknowledgedIds.clear();
  }
}

// ==================== Tests ====================

describe('ChatAPI', () => {
  const OWN_ID = 'AAAAA.BBBBB.CCCCC';
  const PEER_ID = 'DDDDDD.EEEEE.FFFFF';

  let mockPool: MockRelayPool;
  let mockQueue: MockOfflineQueue;
  let chatApi: ChatAPI;

  beforeEach(() => {
    mockPool = new MockRelayPool();
    mockQueue = new MockOfflineQueue();

    chatApi = new ChatAPI(OWN_ID, mockPool as unknown as NostrRelayPool, mockQueue as unknown as OfflineQueue);
  });

  afterEach(() => {
    chatApi.disconnect();
    chatApi.destroy();
  });

  describe('getState()', () => {
    test('returns disconnected initially', () => {
      expect(chatApi.getState()).toBe('disconnected');
    });

    test('returns connected after connect()', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      expect(chatApi.getState()).toBe('connected');
    });

    test('returns disconnected after disconnect()', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);
      chatApi.disconnect();

      expect(chatApi.getState()).toBe('disconnected');
    });
  });

  describe('getActivePeer()', () => {
    test('returns null initially', () => {
      expect(chatApi.getActivePeer()).toBeNull();
    });

    test('returns peer ID after connect()', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      expect(chatApi.getActivePeer()).toBe(PEER_ID);
    });

    test('returns null after disconnect()', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);
      chatApi.disconnect();

      expect(chatApi.getActivePeer()).toBeNull();
    });
  });

  describe('connect()', () => {
    test('calls relayPool.initialize()', async() => {
      await chatApi.connect(PEER_ID);

      expect(mockPool.initializeCallCount).toBe(1);
    });

    test('calls relayPool.subscribeMessages()', async() => {
      await chatApi.connect(PEER_ID);

      expect(mockPool.subscribeCallCount).toBe(1);
    });

    test('no-op when already connected to same peer', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);
      await chatApi.connect(PEER_ID);

      expect(chatApi.getState()).toBe('connected');
      // initialize should only be called once
      expect(mockPool.initializeCallCount).toBe(1);
    });

    test('no-op when already connecting to same peer', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      // Try to connect again while connected
      await chatApi.connect(PEER_ID);

      expect(chatApi.getState()).toBe('connected');
    });
  });

  describe('disconnect()', () => {
    test('calls relayPool.disconnect()', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);
      chatApi.disconnect();

      expect(mockPool.disconnectCallCount).toBeGreaterThan(0);
    });

    test('no-op when called twice', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);
      chatApi.disconnect();
      chatApi.disconnect(); // Second call should not throw

      expect(chatApi.getState()).toBe('disconnected');
    });
  });

  describe('sendText()', () => {
    test('publishes via relayPool when connected - returns messageId, history contains message', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      const messageId = await chatApi.sendText('Hello, World!');

      expect(messageId).toBeDefined();
      expect(typeof messageId).toBe('string');

      // Verify publish was called
      expect(mockPool.publishCalls).toHaveLength(1);
      expect(mockPool.publishCalls[0].recipientPubkey).toBe(PEER_ID);

      const history = chatApi.getHistory();
      expect(history).toHaveLength(1);
      expect(history[0].id).toBe(messageId);
      expect(history[0].type).toBe('text');
      expect(history[0].content).toBe('Hello, World!');
      expect(history[0].status).toBe('sent');
    });

    test('returns messageId when disconnected but no active peer', async() => {
      // No active peer - message will be marked as failed
      const messageId = await chatApi.sendText('Offline message');

      expect(messageId).toBeDefined();
    });

    // Optimistic local echo (#1): VMT pre-allocates the id, paints the bubble,
    // then hands the SAME id to sendText so the persisted row keys to the mid
    // the bubble already used. These two invariants make that safe.
    test('allocateMessageId() returns fresh unique ids without sending', async() => {
      const a = chatApi.allocateMessageId();
      const b = chatApi.allocateMessageId();
      expect(typeof a).toBe('string');
      expect(a).not.toBe(b);
      // allocating must not push anything to history (no send happened)
      expect(chatApi.getHistory()).toHaveLength(0);
    });

    test('sendText honors a caller-provided messageId (row keys to the same id)', async() => {
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);

      const preAllocated = chatApi.allocateMessageId();
      const returned = await chatApi.sendText('Hi Lena can you read this?', {messageId: preAllocated});

      // The send must reuse the pre-allocated id, not mint a new one — otherwise
      // the optimistic bubble's mid and the persisted row's mid would diverge.
      expect(returned).toBe(preAllocated);
      const history = chatApi.getHistory();
      expect(history).toHaveLength(1);
      expect(history[0].id).toBe(preAllocated);
    });

    // FIND-msg-disappear: durable-write-first. The row must be persisted to the
    // message store (keyed by the app messageId, deliveryState 'sending') BEFORE
    // the network publish resolves — otherwise switching chats during a slow
    // publish/upload re-reads getHistory from the store, finds nothing, and the
    // optimistic bubble vanishes until the self-echo lands ("disappears on chat
    // switch, reappears seconds later").
    test('persists the row before publish resolves, then re-keys to the rumor id', async() => {
      messageStoreMocks.saveMessage.mockClear();
      messageStoreMocks.reKeyEventId.mockClear();
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);

      // Gate publish so we can inspect the store while it is still in flight.
      let releasePublish!: (r: PublishResult) => void;
      const publishGate = new Promise<PublishResult>((res) => { releasePublish = res; });
      mockPool.publish = vi.fn((recipientPubkey: string, plaintext: string) => {
        mockPool.publishCalls.push({recipientPubkey, plaintext});
        return publishGate;
      }) as any;

      const mid = 424242;
      const twebPeerId = 777;
      const sendPromise = chatApi.sendText('hold me', {messageId: 'chat-disappear-1', mid, twebPeerId});

      // Pre-publish save lands while publish is still pending.
      await vi.waitFor(() => expect(messageStoreMocks.saveMessage).toHaveBeenCalled());
      const firstSave = messageStoreMocks.saveMessage.mock.calls[0][0];
      expect(firstSave.eventId).toBe('chat-disappear-1');
      expect(firstSave.mid).toBe(mid);
      expect(firstSave.twebPeerId).toBe(twebPeerId);
      expect(firstSave.isOutgoing).toBe(true);
      expect(firstSave.deliveryState).toBe('sending');

      // Now resolve publish with a canonical rumor id.
      releasePublish({successes: ['relay-1'], failures: [], rumorId: 'rumorhex01'} as any);
      await sendPromise;

      // Row re-keyed messageId -> rumorId and transitioned to 'sent'.
      expect(messageStoreMocks.reKeyEventId).toHaveBeenCalledWith('chat-disappear-1', 'rumorhex01');
      const lastSave = messageStoreMocks.saveMessage.mock.calls.at(-1)![0];
      expect(lastSave.eventId).toBe('rumorhex01');
      expect(lastSave.deliveryState).toBe('sent');
    });

    test('allows empty content - returns messageId', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      const messageId = await chatApi.sendText('');

      expect(messageId).toBeDefined();
      const history = chatApi.getHistory();
      expect(history).toHaveLength(1);
      expect(history[0].content).toBe('');
    });

    test('queues via offlineQueue when relay pool not connected', async() => {
      // Connect first to set active peer, then simulate disconnect
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);
      mockPool.simulateDisconnect();

      const messageId = await chatApi.sendText('Message while offline');

      expect(messageId).toBeDefined();
      expect(mockQueue.queueCallCount).toBe(1);

      // The queued payload must be the SAME bytes the connected path would
      // publish. With NIP-17 alignment a text message goes out as PLAIN content
      // (not the JSON envelope), and the offline path must match — otherwise a
      // flushed cold-start message would arrive in a different shape than a live
      // one. (FIND-ghost-first-msg was the inverse bug: it queued nothing.)
      const queued = mockQueue.queuedMessages[0];
      expect(queued).toBeDefined();
      expect(queued.payload).toBe('Message while offline');
    });

    test('queues via offlineQueue when all relays fail', async() => {
      mockPool.simulateConnect();
      mockPool.publishResult = {successes: [], failures: [{url: 'wss://relay.test', error: 'fail'}]};

      await chatApi.connect(PEER_ID);

      const messageId = await chatApi.sendText('Message with relay failure');

      expect(messageId).toBeDefined();
      expect(mockQueue.queueCallCount).toBe(1);
    });

    test('queues via offlineQueue when no active peer', async() => {
      // Not connected to any peer - message should be marked as failed
      const messageId = await chatApi.sendText('Message without peer');

      expect(messageId).toBeDefined();
      // ChatAPI refuses to queue without an active peer - correctly marks as failed
    });
  });

  describe('sendVaultSecret()', () => {
    const VALUE = 'ghp_neverOnThisDevice_0000';

    test('publishes a vault-secret envelope and keeps only the placeholder locally', async() => {
      messageStoreMocks.saveMessage.mockClear();
      (bridgeMocks as any).mapEventIdToMid = vi.fn().mockResolvedValue(424243);
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);

      const sent = await chatApi.sendVaultSecret('GITHUB_TOKEN', VALUE, {messageId: 'chat-secret-1', twebPeerId: 777, timestampSec: 1000});
      expect(sent).toBe(true);

      expect(mockPool.publishCalls).toHaveLength(1);
      const wire = JSON.parse(mockPool.publishCalls[0].plaintext);
      expect(wire.type).toBe('vault-secret');
      expect(JSON.parse(wire.content)).toEqual({name: 'GITHUB_TOKEN', value: VALUE});
      // No self copy: an older app on another own device would show the value.
      expect(mockPool.publishCalls[0].opts).toEqual({selfCopy: false});

      const history = chatApi.getHistory();
      expect(history[0].content).toBe('[secret GITHUB_TOKEN for the vault]');
      const saved = messageStoreMocks.saveMessage.mock.calls.map((c) => c[0]);
      expect(saved.length).toBeGreaterThan(0);
      expect(JSON.stringify(saved)).not.toContain(VALUE);
      expect(saved[0].type).toBe('text');
      expect(saved[0].content).toBe('[secret GITHUB_TOKEN for the vault]');
      delete (bridgeMocks as any).mapEventIdToMid;
    });

    test('never hands the secret to the offline queue', async() => {
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);
      mockPool.simulateDisconnect();

      const sent = await chatApi.sendVaultSecret('K', VALUE, {messageId: 'chat-secret-2'});
      expect(sent).toBe(false);

      expect(mockQueue.queueCallCount).toBe(0);
      expect(JSON.stringify(mockQueue.queuedMessages)).not.toContain(VALUE);
      expect(chatApi.getHistory()[0].status).toBe('failed');
    });

    test('an ordinary text send keeps its self copy', async() => {
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);

      await chatApi.sendText('hello', {messageId: 'chat-plain-1'});

      expect(mockPool.publishCalls.at(-1)?.opts).toBeUndefined();
    });

    test('does not queue when every relay rejects it either', async() => {
      mockPool.simulateConnect();
      mockPool.publishResult = {successes: [], failures: [{url: 'wss://relay.test', error: 'fail'}]};
      await chatApi.connect(PEER_ID);

      const sent = await chatApi.sendVaultSecret('K', VALUE, {messageId: 'chat-secret-3'});
      expect(sent).toBe(false);

      expect(mockQueue.queueCallCount).toBe(0);
    });
  });

  describe('sendFileMessage()', () => {
    test('sends image file - returns messageId with type image', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      const messageId = await chatApi.sendFileMessage(
        'image', 'https://blossom.example/abc.jpg', 'sha256hash',
        'keyHex', 'ivHex', 'image/jpeg', 1024
      );

      expect(messageId).toBeDefined();
      const history = chatApi.getHistory();
      expect(history).toHaveLength(1);
      expect(history[0].type).toBe('image');
    });

    test('sends video file - returns messageId with type video', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      const messageId = await chatApi.sendFileMessage(
        'video', 'https://blossom.example/abc.mp4', 'sha256hash',
        'keyHex', 'ivHex', 'video/mp4', 2048
      );

      expect(messageId).toBeDefined();
      const history = chatApi.getHistory();
      expect(history).toHaveLength(1);
      expect(history[0].type).toBe('video');
    });

    test('sends file with dimensions - includes width/height in content', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      const messageId = await chatApi.sendFileMessage(
        'image', 'https://blossom.example/abc.jpg', 'sha256hash',
        'keyHex', 'ivHex', 'image/jpeg', 1024, {width: 800, height: 600}
      );

      expect(messageId).toBeDefined();
      const history = chatApi.getHistory();
      const content = JSON.parse(history[0].content);
      expect(content.width).toBe(800);
      expect(content.height).toBe(600);
    });

    test('sendFileMessage returns valid messageId', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      const messageId = await chatApi.sendFileMessage(
        'file', 'https://blossom.example/doc.pdf', 'sha256hash',
        'keyHex', 'ivHex', 'application/pdf', 4096
      );

      expect(messageId).toBeDefined();
      expect(messageId.length).toBeGreaterThan(0);
    });

    test('returns the published rumor id (not the app id) so the media row converges', async() => {
      // Regression: the file-send orchestrator keys its media store row by this
      // return value. If it returned the app id while ChatAPI keyed its own row
      // by the rumor id, the two rows diverged — one carried the raw JSON
      // envelope with no fileMetadata (rendered as text) and one carried the
      // media — and BOTH rendered (the "JSON bubble next to the attachment"
      // bug). Returning the rumor id makes the orchestrator's row MERGE onto
      // ChatAPI's row (same eventId), leaving a single media row.
      messageStoreMocks.saveMessage.mockClear();
      messageStoreMocks.reKeyEventId.mockClear();
      mockPool.simulateConnect();
      mockPool.publishResult = {successes: ['event-1'], failures: [], rumorId: 'rumor-deadbeef'} as any;
      await chatApi.connect(PEER_ID);

      const returned = await chatApi.sendFileMessage(
        'voice', 'https://blossom.example/v.ogg', 'sha256hash',
        'keyHex', 'ivHex', 'audio/ogg', 2048, undefined,
        {duration: 3, mid: 123456, twebPeerId: 9999999999}
      );

      expect(returned).toBe('rumor-deadbeef');
      // Durable-write-first (FIND-msg-disappear): the row is first persisted
      // keyed by the app id, then re-keyed to the rumor id once publish returns.
      // The re-key happens INSIDE sendMessage, before sendFileMessage returns —
      // so the orchestrator's later media-row save (which uses the returned
      // rumor id) merges onto this same row instead of duplicating.
      const reKeyedToRumor = messageStoreMocks.reKeyEventId.mock.calls.some((c: any[]) => c[1] === 'rumor-deadbeef');
      expect(reKeyedToRumor).toBe(true);
      // ChatAPI's own store row CONVERGES on the rumor id (final state).
      const fileRows = messageStoreMocks.saveMessage.mock.calls
        .map((c: any[]) => c[0])
        .filter((r: any) => r.type === 'file');
      expect(fileRows.at(-1)?.eventId).toBe('rumor-deadbeef');
      expect(fileRows.at(-1)?.deliveryState).toBe('sent');
    });
  });

  describe('getHistory()', () => {
    test('returns empty array when no messages', () => {
      expect(chatApi.getHistory()).toEqual([]);
    });

    test('returns sorted messages when history has messages', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      await chatApi.sendText('First');
      await chatApi.sendText('Second');
      await chatApi.sendText('Third');

      const history = chatApi.getHistory();
      expect(history).toHaveLength(3);
      expect(history[0].content).toBe('First');
      expect(history[1].content).toBe('Second');
      expect(history[2].content).toBe('Third');

      // Verify sorted by timestamp
      for(let i = 1; i < history.length; i++) {
        expect(history[i].timestamp).toBeGreaterThanOrEqual(history[i - 1].timestamp);
      }
    });

    test('maintains order of multiple messages', async() => {
      mockPool.simulateConnect();

      await chatApi.connect(PEER_ID);

      await chatApi.sendText('Message 1');
      await chatApi.sendText('Message 2');
      await chatApi.sendText('Message 3');

      const history = chatApi.getHistory();
      expect(history[0].content).toBe('Message 1');
      expect(history[1].content).toBe('Message 2');
      expect(history[2].content).toBe('Message 3');
    });
  });

  describe('onMessage callback', () => {
    /** Flush microtasks so async handleRelayMessage completes */
    const flush = () => new Promise(r => setTimeout(r, 50));

    test('fires when relay pool delivers message', async() => {
      await chatApi.connect(PEER_ID);

      let receivedMessage: ChatMessage | null = null;
      chatApi.onMessage = (msg) => {
        receivedMessage = msg;
      };

      const relayMsg: DecryptedMessage = {
        id: 'relay-event-1',
        from: PEER_ID,
        content: JSON.stringify({
          id: 'relay-msg-1',
          from: PEER_ID,
          to: OWN_ID,
          type: 'text',
          content: 'Hello via relay',
          timestamp: Math.floor(Date.now() / 1000)
        }),
        timestamp: Math.floor(Date.now() / 1000)
      };

      mockPool.simulateMessage(relayMsg);
      await flush();

      expect(receivedMessage).toBeDefined();
      expect(receivedMessage!.content).toBe('Hello via relay');
    });

    test('appends relay message to history', async() => {
      await chatApi.connect(PEER_ID);

      const relayMsg: DecryptedMessage = {
        id: 'relay-event-2',
        from: PEER_ID,
        content: JSON.stringify({
          id: 'relay-msg-2',
          from: PEER_ID,
          to: OWN_ID,
          type: 'text',
          content: 'Relay message',
          timestamp: Math.floor(Date.now() / 1000)
        }),
        timestamp: Math.floor(Date.now() / 1000)
      };

      mockPool.simulateMessage(relayMsg);
      await flush();

      const history = chatApi.getHistory();
      expect(history.some(m => m.content === 'Relay message')).toBe(true);
    });
  });

  describe('onStatusChange callback', () => {
    test('fires on state transitions', async() => {
      mockPool.simulateConnect();

      const statusChanges: string[] = [];
      chatApi.onStatusChange = (_peerId, status) => {
        statusChanges.push(status);
      };

      await chatApi.connect(PEER_ID);

      // Should have received connected status
      expect(statusChanges).toContain('connected');
    });

    test('fires disconnected status on disconnect', async() => {
      mockPool.simulateConnect();

      const statusChanges: string[] = [];
      chatApi.onStatusChange = (_peerId, status) => {
        statusChanges.push(status);
      };

      await chatApi.connect(PEER_ID);
      chatApi.disconnect();

      expect(statusChanges).toContain('disconnected');
    });
  });

  describe('reconnect flap throttling', () => {
    test('backfill fires on the 0→>0 edge only; queue flush drains on every connected notification', async() => {
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);
      const backfillSpy = vi.spyOn(chatApi as any, 'backfillConversations').mockResolvedValue(undefined);

      // First edge (0 → >0): one recovery burst
      mockPool.simulateStateChange(1, 7);
      expect(mockQueue.flushCallCount).toBe(1);
      expect(backfillSpy).toHaveBeenCalledTimes(1);

      // Flap storm WITHOUT dropping to zero: the pool fans out a notification
      // per debounced state flush while connectedCount stays > 0. The flush is
      // re-invoked each time (cheap — the real queue early-returns when empty
      // and the flushInFlight coalescer prevents overlap), but the heavy
      // backfill must NOT re-run (main-thread crypto storm).
      mockPool.simulateStateChange(2, 7);
      mockPool.simulateStateChange(1, 7);
      mockPool.simulateStateChange(3, 7);
      expect(mockQueue.flushCallCount).toBe(4);
      expect(backfillSpy).toHaveBeenCalledTimes(1);
    });

    test('genuine reconnects re-run backfill throttled to one burst per interval; flush always drains', async() => {
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);
      const backfillSpy = vi.spyOn(chatApi as any, 'backfillConversations').mockResolvedValue(undefined);

      mockPool.simulateStateChange(1, 7);   // edge #1
      expect(mockQueue.flushCallCount).toBe(1);
      expect(backfillSpy).toHaveBeenCalledTimes(1);

      // A genuine drop-to-zero and recovery INSIDE the window: backfill is
      // throttled, but the flush still drains — it is the offline queue's
      // only drain path, so gating it would strand queued messages.
      mockPool.simulateStateChange(0, 7);
      mockPool.simulateStateChange(1, 7);
      expect(mockQueue.flushCallCount).toBe(2);
      expect(backfillSpy).toHaveBeenCalledTimes(1);

      // Past the window, a genuine reconnect recovers again
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.now() + 31_000);
        mockPool.simulateStateChange(0, 7);
        mockPool.simulateStateChange(1, 7);
        expect(mockQueue.flushCallCount).toBe(3);
        expect(backfillSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    test('drains a message queued mid-storm even when the reconnect edge is throttled', async() => {
      mockPool.simulateConnect();
      await chatApi.connect(PEER_ID);

      // A prior recovery just happened → the 30s throttle window is open
      mockPool.simulateStateChange(1, 7);   // edge #1, opens the window
      expect(mockQueue.flushCallCount).toBe(1);

      // Relays drop → user sends → message lands in the offline queue
      mockPool.simulateStateChange(0, 7);
      const messageId = await chatApi.sendText('queued mid-storm');
      expect(messageId).toBeDefined();
      expect(mockQueue.queueCallCount).toBe(1);

      // A relay reconnects within the throttle window. The backfill edge is
      // suppressed, but the flush must still fire — the pool then stays
      // connected, so no further edge will ever come to drain the queue.
      mockPool.simulateStateChange(1, 7);
      expect(mockQueue.flushCallCount).toBe(2);
    });
  });

  describe('catchUpConversation() — chat-open relay catch-up', () => {
    const PEER_HEX = 'ab'.repeat(32);
    const DONE = {delivered: 0, completed: 1, responded: 1, queried: 1};
    let catchUpInbox: ReturnType<typeof vi.fn>;
    let now: number;

    beforeEach(() => {
      now = 1_800_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      catchUpInbox = vi.fn().mockResolvedValue(DONE);
      (mockPool as any).catchUpInbox = catchUpInbox;
      messageStoreMocks.getLatestTimestamp.mockReset().mockResolvedValue(1_700_000_000);
      mockPool.simulateConnect();
    });

    afterEach(() => {
      vi.mocked(Date.now).mockRestore();
    });

    test('walks our wrap inbox (pool delivers) since the chat\'s newest message, less the overlap', async() => {
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('ran');
      expect(messageStoreMocks.getConversationId).toHaveBeenCalledWith(OWN_ID, PEER_HEX);
      expect(catchUpInbox).toHaveBeenCalledTimes(1);
      expect(catchUpInbox).toHaveBeenCalledWith(1_700_000_000 - CHAT_OPEN_CATCHUP_OVERLAP_S);
    });

    test('an empty chat asks without a since floor', async() => {
      messageStoreMocks.getLatestTimestamp.mockResolvedValue(0);
      await chatApi.catchUpConversation(PEER_HEX);
      expect(catchUpInbox.mock.calls[0][0]).toBeUndefined();
    });

    test('skips a chat caught up within the last minute, runs again after it', async() => {
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('ran');
      now += CHAT_OPEN_CATCHUP_MIN_INTERVAL_MS - 1;
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('skipped');
      expect(catchUpInbox).toHaveBeenCalledTimes(1);

      now += 1;
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('ran');
      expect(catchUpInbox).toHaveBeenCalledTimes(2);
    });

    test('selected sessions use the canonical group conversation key', async() => {
      messageStoreMocks.getConversationId.mockClear();
      expect(await chatApi.catchUpConversation('group:session-id')).toBe('ran');
      expect(messageStoreMocks.getLatestTimestamp).toHaveBeenCalledWith('group:session-id');
      expect(messageStoreMocks.getConversationId).not.toHaveBeenCalled();
    });

    test('foreground/retry forces a new check inside the normal throttle', async() => {
      await chatApi.catchUpConversation(PEER_HEX);
      expect(await chatApi.catchUpConversation(PEER_HEX, true)).toBe('ran');
      expect(catchUpInbox).toHaveBeenCalledTimes(2);
    });

    test('the throttle is per chat', async() => {
      await chatApi.catchUpConversation(PEER_HEX);
      expect(await chatApi.catchUpConversation('cd'.repeat(32))).toBe('ran');
      expect(catchUpInbox).toHaveBeenCalledTimes(2);
    });

    test('a completed full backfill counts as caught up', async() => {
      messageStoreMocks.getAllConversationIds.mockResolvedValueOnce(['conv-1']);
      await chatApi.backfillConversations();
      catchUpInbox.mockClear();

      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('skipped');
      expect(catchUpInbox).not.toHaveBeenCalled();
    });

    test('a zero-conversation backfill still dispatches completion (cold profile)', async() => {
      messageStoreMocks.getAllConversationIds.mockResolvedValueOnce([]);
      await chatApi.backfillConversations();
      expect(rootScope.dispatchEvent).toHaveBeenCalledWith('phantomchat_backfill_complete', undefined);
    });

    test('full backfill: one inbox walk floored at the oldest conversation\'s newest message', async() => {
      messageStoreMocks.getAllConversationIds.mockResolvedValueOnce(['conv-a', 'conv-b', 'conv-empty']);
      messageStoreMocks.getLatestTimestamp.mockImplementation(async(id: string) =>
        id === 'conv-a' ? 1_700_000_900 : id === 'conv-b' ? 1_700_000_100 : 0);
      await chatApi.backfillConversations();
      expect(catchUpInbox).toHaveBeenCalledTimes(1);
      expect(catchUpInbox).toHaveBeenCalledWith(1_700_000_100 - CHAT_OPEN_CATCHUP_OVERLAP_S);
    });

    test.each([
      ['every relay errored', {delivered: 0, completed: 0, responded: 0, queried: 3}],
      ['every relay timed out / unknown', {delivered: 0, completed: 0, responded: 0, queried: 2}],
      ['no read relay connected', {delivered: 0, completed: 0, responded: 0, queried: 0}],
      ['walks only truncated', {delivered: 4, completed: 0, responded: 1, queried: 1}]
    ])('a full backfill where %s does NOT count as caught up', async(_label, result) => {
      catchUpInbox.mockResolvedValueOnce(result);
      messageStoreMocks.getAllConversationIds.mockResolvedValueOnce(['conv-1']);
      await chatApi.backfillConversations();
      catchUpInbox.mockClear();

      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('ran');
      expect(catchUpInbox).toHaveBeenCalledTimes(1);
    });

    test('offline: no query and nothing recorded, so the next open retries', async() => {
      mockPool.simulateDisconnect();
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('offline');
      expect(catchUpInbox).not.toHaveBeenCalled();

      mockPool.simulateConnect();
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('ran');
    });

    test('a thrown query is not recorded as caught up', async() => {
      catchUpInbox.mockRejectedValueOnce(new Error('boom'));
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('failed');
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('ran');
    });

    test.each([
      ['every relay errored', {delivered: 0, completed: 0, responded: 0, queried: 3}],
      ['every relay timed out / unknown', {delivered: 0, completed: 0, responded: 0, queried: 2}],
      ['walks only truncated', {delivered: 4, completed: 0, responded: 1, queried: 1}]
    ])('a chat catch-up where %s is \'failed\' and the next open retries', async(_label, result) => {
      catchUpInbox.mockResolvedValueOnce(result);
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('failed');
      expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('ran');
      expect(catchUpInbox).toHaveBeenCalledTimes(2);
    });

    test('a hung inner inbox flight expires and a forced attempt starts a fresh query', async() => {
      vi.useFakeTimers();
      try {
        let release: (result: typeof DONE) => void;
        catchUpInbox.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
        const first = chatApi.catchUpConversation(PEER_HEX);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(await first).toBe('failed');
        expect(await chatApi.catchUpConversation(PEER_HEX, true)).toBe('ran');
        release({...DONE, completed: 0});
        await vi.advanceTimersByTimeAsync(0);
        expect(catchUpInbox).toHaveBeenCalledTimes(2);
        expect(await chatApi.catchUpConversation(PEER_HEX)).toBe('skipped');
      } finally { vi.useRealTimers(); }
    });

    test('concurrent opens of the same chat share one query', async() => {
      let release!: () => void;
      catchUpInbox.mockImplementationOnce(() => new Promise<any>((r) => { release = () => r(DONE); }));
      const a = chatApi.catchUpConversation(PEER_HEX);
      const b = chatApi.catchUpConversation(PEER_HEX);
      await vi.waitFor(() => expect(catchUpInbox).toHaveBeenCalledTimes(1));
      release();
      expect(await a).toBe('ran');
      expect(await b).toBe('ran');
      expect(catchUpInbox).toHaveBeenCalledTimes(1);
    });
  });

  describe('relay message deduplication', () => {
    /** Flush microtasks so async handleRelayMessage completes */
    const flush = () => new Promise(r => setTimeout(r, 50));

    test('acknowledges relay message to prevent double-delivery', async() => {
      await chatApi.connect(PEER_ID);

      const relayMsg: DecryptedMessage = {
        id: 'unique-relay-event',
        from: PEER_ID,
        content: JSON.stringify({
          id: 'unique-msg-id',
          from: PEER_ID,
          to: OWN_ID,
          type: 'text',
          content: 'Unique message',
          timestamp: Math.floor(Date.now() / 1000)
        }),
        timestamp: Math.floor(Date.now() / 1000)
      };

      // Deliver the message
      mockPool.simulateMessage(relayMsg);
      await flush();

      // The queue should have been called to acknowledge
      expect(mockQueue.acknowledgeCallCount).toBeGreaterThan(0);
    });

    test('does not duplicate in history when same relay message delivered twice', async() => {
      await chatApi.connect(PEER_ID);

      const relayMsg: DecryptedMessage = {
        id: 'dup-relay-event',
        from: PEER_ID,
        content: JSON.stringify({
          id: 'dup-msg-id',
          from: PEER_ID,
          to: OWN_ID,
          type: 'text',
          content: 'Duplicated message',
          timestamp: Math.floor(Date.now() / 1000)
        }),
        timestamp: Math.floor(Date.now() / 1000)
      };

      // Deliver the same message twice
      mockPool.simulateMessage(relayMsg);
      await flush();
      mockPool.simulateMessage(relayMsg);
      await flush();

      const history = chatApi.getHistory();
      const matchingMessages = history.filter(m => m.content === 'Duplicated message');
      expect(matchingMessages).toHaveLength(1);
    });

    test('dedups relay replays after reload using persistent store', async() => {
      // Simulates: app reload → fresh ChatAPI (empty in-memory history) →
      // relay replays kind 1059 events still within its 24h retention window.
      // Without the persistent dedup, onMessage fires for already-read messages
      // and the main-thread unread counter grows on every boot.
      await chatApi.connect(PEER_ID);

      let onMessageCalls = 0;
      chatApi.onMessage = () => { onMessageCalls++; };

      // Pretend the store already has this rumor id from a previous session
      messageStoreMocks.getByEventId.mockImplementationOnce(async(id: string) => {
        return id === 'replay-relay-event' ? {eventId: id} as any : null;
      });

      const relayMsg: DecryptedMessage = {
        id: 'replay-relay-event',
        from: PEER_ID,
        content: JSON.stringify({
          id: 'replay-msg-id',
          from: PEER_ID,
          to: OWN_ID,
          type: 'text',
          content: 'Already seen before reload',
          timestamp: Math.floor(Date.now() / 1000)
        }),
        timestamp: Math.floor(Date.now() / 1000)
      };

      mockPool.simulateMessage(relayMsg);
      await flush();

      expect(onMessageCalls).toBe(0);
      expect(messageStoreMocks.getByEventId).toHaveBeenCalledWith('replay-relay-event');
    });
  });

  describe('sender gate (strangers dropped)', () => {
    /** Flush microtasks so async handleRelayMessage completes */
    const flush = () => new Promise(r => setTimeout(r, 50));

    const dm = (from: string, id: string, text: string): DecryptedMessage => ({
      id,
      from,
      content: JSON.stringify({id: id + '-app', from, to: OWN_ID, type: 'text', content: text, timestamp: Math.floor(Date.now() / 1000)}),
      timestamp: Math.floor(Date.now() / 1000)
    });

    beforeEach(async() => {
      bridgeMocks.mapPubkeyToPeerId.mockClear();
      bridgeMocks.storePeerMapping.mockClear();
      (rootScope.dispatchEvent as ReturnType<typeof vi.fn>).mockClear();
      messageRequestMocks.isKnownContact.mockResolvedValue(true);
      messageRequestMocks.addRequest.mockClear();
      const gate = await import('@lib/phantomchat/sender-gate');
      gate.resetSenderGateForTests();
      gate.markContactsSettled();
    });

    afterEach(async() => {
      messageRequestMocks.isKnownContact.mockResolvedValue(true);
      (await import('@lib/phantomchat/sender-gate')).resetSenderGateForTests();
    });

    test('drops a stranger: no delivery, no mapping, no request', async() => {
      messageRequestMocks.isKnownContact.mockResolvedValue(false);
      await chatApi.connect(PEER_ID);
      const received: ChatMessage[] = [];
      chatApi.onMessage = (msg) => { received.push(msg); };

      const stranger = 'ff'.repeat(32);
      mockPool.simulateMessage(dm(stranger, 'stranger-event', 'link won\'t stay long'));
      await flush();

      expect(received).toHaveLength(0);
      expect(bridgeMocks.storePeerMapping).not.toHaveBeenCalled();
      expect(messageRequestMocks.addRequest).not.toHaveBeenCalled();
      expect(messageStoreMocks.saveMessage).not.toHaveBeenCalledWith(expect.objectContaining({senderPubkey: stranger}));
      const requestDispatched = (rootScope.dispatchEvent as ReturnType<typeof vi.fn>).mock.calls
      .some((call) => call[0] === 'phantomchat_message_request');
      expect(requestDispatched).toBe(false);
    });

    test('drops a group_create from a stranger', async() => {
      messageRequestMocks.isKnownContact.mockResolvedValue(false);
      const {handleRelayMessage} = await import('@lib/phantomchat/chat-api-receive');
      const log = Object.assign((() => {}) as any, {warn: () => {}, error: () => {}});
      const stranger = 'fe'.repeat(32);
      const result = await handleRelayMessage({
        id: 'gc-event',
        from: stranger,
        content: JSON.stringify({type: 'group_create', groupId: 'g'.repeat(32), memberPubkeys: [stranger, OWN_ID]}),
        timestamp: Math.floor(Date.now() / 1000),
        tags: [['control', 'true'], ['group', 'g'.repeat(32)]]
      }, {ownId: OWN_ID, history: [], activePeer: null, deliveryTracker: null, offlineQueue: null, onMessage: null, onEdit: null, log});
      expect(result).toEqual({action: 'skipped', reason: 'not_a_contact'});
    });

    test('delivers a message from a local phantom that is not a contact yet', async() => {
      messageRequestMocks.isKnownContact.mockResolvedValue(false);
      const phantom = 'cc'.repeat(32);
      (await import('@lib/phantomchat/sender-gate')).rememberLocalPhantom(phantom);
      await chatApi.connect(PEER_ID);
      const received: ChatMessage[] = [];
      chatApi.onMessage = (msg) => { received.push(msg); };

      mockPool.simulateMessage(dm(phantom, 'phantom-event', 'Hi, I am Cora'));
      await flush();

      expect(received.map((m) => m.content)).toEqual(['Hi, I am Cora']);
    });

    test('before contacts settle, a not-yet-known sender is held, then delivered once known', async() => {
      const gate = await import('@lib/phantomchat/sender-gate');
      gate.resetSenderGateForTests(); // contacts NOT settled (fresh login)
      messageRequestMocks.isKnownContact.mockResolvedValue(false);
      await chatApi.connect(PEER_ID);
      const received: ChatMessage[] = [];
      chatApi.onMessage = (msg) => { received.push(msg); };

      const contact = 'bb'.repeat(32);
      mockPool.simulateMessage(dm(contact, 'backlog-event', 'from before sync'));
      await flush();
      expect(received).toHaveLength(0); // held, not dropped

      messageRequestMocks.isKnownContact.mockResolvedValue(true); // contacts sync restored it
      gate.markContactsSettled();
      await flush();
      expect(received.map((m) => m.content)).toEqual(['from before sync']);
    });

    test('before contacts settle, a stranger is held and then dropped', async() => {
      const gate = await import('@lib/phantomchat/sender-gate');
      gate.resetSenderGateForTests();
      messageRequestMocks.isKnownContact.mockResolvedValue(false);
      await chatApi.connect(PEER_ID);
      const received: ChatMessage[] = [];
      chatApi.onMessage = (msg) => { received.push(msg); };

      mockPool.simulateMessage(dm('fd'.repeat(32), 'spam-event', 'spam'));
      await flush();
      gate.markContactsSettled();
      await flush();
      expect(received).toHaveLength(0);
    });

    test('a known sender still gets its mapping persisted and no message request', async() => {
      await chatApi.connect(PEER_ID);
      const known = 'aa'.repeat(32);
      mockPool.simulateMessage(dm(known, 'known-relay-event', 'Hello from known'));
      await flush();

      expect(bridgeMocks.storePeerMapping).toHaveBeenCalledWith(
        known, 9999999999, undefined, {allowTombstoned: expect.any(Boolean)});
      const requestDispatched = (rootScope.dispatchEvent as ReturnType<typeof vi.fn>).mock.calls
      .some((call) => call[0] === 'phantomchat_message_request');
      expect(requestDispatched).toBe(false);
    });
  });

  // ─── P2P-first delivery (phantomchat#143) ─────────────────────
  describe('P2P-first delivery (#143)', () => {
    const RUMOR_ID = 'r'.repeat(64);
    const RUMOR = {id: RUMOR_ID, kind: 14, pubkey: 'own', created_at: 1, tags: [], content: 'hi'} as any;
    const RECIPIENT_WRAP = {id: 'wrap-to-peer', kind: 1059, pubkey: 'x', created_at: 1, tags: [['p', 'DDDDDD.EEEEE.FFFFF']], content: 'c', sig: 's'};
    const SELF_WRAP = {id: 'wrap-to-self', kind: 1059, pubkey: 'x', created_at: 1, tags: [['p', OWN_ID]], content: 'c', sig: 's'};

    let order: string[];
    let pool: MockRelayPool & Record<string, any>;
    let queue: MockOfflineQueue & Record<string, any>;
    let api: ChatAPI;
    let tracker: Record<string, any>;
    let selector: Record<string, any>;

    const build = (opts: {live: boolean; acked: boolean; relaysUp: boolean; relayHandOff?: boolean}) => {
      order = [];
      pool = new MockRelayPool() as any;
      if(opts.relaysUp) pool.simulateConnect();
      pool.wrapForSend = vi.fn(async() => {
        order.push('wrap');
        return {wraps: [RECIPIENT_WRAP, SELF_WRAP], rumorId: RUMOR_ID, rumor: RUMOR};
      });
      pool.publishWraps = vi.fn((_wraps: any[]): {successes: string[]; failures: {url: string; error: string}[]} => {
        order.push('relays');
        return opts.relayHandOff === false ?
          {successes: [], failures: [{url: 'wss://r', error: 'x'}]} :
          {successes: ['wrap-to-peer'], failures: []};
      });
      pool.rewrapAndPublish = vi.fn(async(): Promise<PublishResult> => ({successes: ['x'], failures: []}));

      queue = new MockOfflineQueue() as any;
      queue.queueArgs = [] as any[];
      const origQueue = queue.queue.bind(queue);
      queue.queue = vi.fn(async(peer: string, payload: string, appMessageId?: string, prebuilt?: any) => {
        queue.queueArgs.push({peer, payload, appMessageId, prebuilt});
        return origQueue(peer, payload);
      });

      api = new ChatAPI(OWN_ID, pool as unknown as NostrRelayPool, queue as unknown as OfflineQueue);
      tracker = {
        markSending: vi.fn(), rekey: vi.fn(), registerOutgoing: vi.fn(),
        markSent: vi.fn(), markDeliveredDirect: vi.fn()
      };
      (api as any).deliveryTracker = tracker;
      selector = {
        liveDirectTier: vi.fn(() => opts.live ? 'webrtc' : null),
        tryDeliver: vi.fn(async() => {
          order.push('direct');
          return {tier: 'webrtc'};
        }),
        awaitAck: vi.fn(async() => opts.acked)
      };
      api.transportSelector = selector as any;
      (api as any).activePeer = PEER_ID;
      (api as any).state = 'connected';
    };

    const flush = () => new Promise((r) => setTimeout(r, 0));

    afterEach(() => {
      api?.destroy();
    });

    test('a vault secret sends only the recipient wrap, over P2P and to the relays', async() => {
      build({live: true, acked: true, relaysUp: true});

      await api.sendVaultSecret('K', 'v', {messageId: 'app-secret'});

      expect(selector.tryDeliver).toHaveBeenCalledWith(PEER_ID, [RECIPIENT_WRAP]);
      expect(pool.publishWraps).toHaveBeenCalledWith([RECIPIENT_WRAP]);
    });

    test('direct-success: the wrap goes over P2P BEFORE the relay fan-out, and the ack marks it delivered', async() => {
      build({live: true, acked: true, relaysUp: true});
      const id = await api.sendText('hi');
      await flush();

      expect(order).toEqual(['wrap', 'direct', 'relays']);
      expect(pool.publishCalls).toHaveLength(0); // no second wrap via publish()
      expect(tracker.rekey).toHaveBeenCalledWith(id, RUMOR_ID);
      expect(tracker.markDeliveredDirect).toHaveBeenCalledWith(RUMOR_ID);
      expect(queue.queue).not.toHaveBeenCalled();
    });

    test('both-path dedupe: direct and relay copies are the SAME wraps (same wrap id + rumor id)', async() => {
      build({live: true, acked: true, relaysUp: true});
      await api.sendText('hi');
      const directWraps = selector.tryDeliver.mock.calls[0][1];
      const relayWraps = pool.publishWraps.mock.calls[0][0];
      expect(relayWraps).toBe(directWraps);
      expect(directWraps.map((w: any) => w.id)).toContain('wrap-to-peer');
    });

    test('relays down + direct ack: delivered without waiting on relays; same rumor queued as backstop', async() => {
      build({live: true, acked: true, relaysUp: false});
      const id = await api.sendText('hi');
      await flush();

      expect(pool.publishWraps).not.toHaveBeenCalled();
      expect(tracker.markDeliveredDirect).toHaveBeenCalledWith(RUMOR_ID);
      expect(api.getHistory().find((m) => m.id === id)?.status).toBe('delivered');
      expect(queue.queueArgs).toHaveLength(1);
      expect(queue.queueArgs[0].appMessageId).toBeUndefined();
      expect(queue.queueArgs[0].prebuilt).toEqual({rumor: RUMOR, rumorId: RUMOR_ID});
    });

    test('direct-fail → relay fallback: no ack and no relay hand-off queues the SAME rumor', async() => {
      build({live: true, acked: false, relaysUp: false});
      const id = await api.sendText('hi');
      await flush();

      expect(tracker.markDeliveredDirect).not.toHaveBeenCalled();
      expect(queue.queueArgs).toHaveLength(1);
      expect(queue.queueArgs[0].appMessageId).toBe(id);
      expect(queue.queueArgs[0].prebuilt?.rumorId).toBe(RUMOR_ID);
    });

    test('ack-window timeout with relays up: relay copy stands, send is marked sent, not delivered', async() => {
      build({live: true, acked: false, relaysUp: true});
      const id = await api.sendText('hi');
      await flush();

      expect(tracker.markSent).toHaveBeenCalledWith(RUMOR_ID);
      expect(tracker.markDeliveredDirect).not.toHaveBeenCalled();
      expect(api.getHistory().find((m) => m.id === id)?.status).toBe('sent');
      expect(queue.queue).not.toHaveBeenCalled();
    });

    test('the send does not wait for the direct ack when relays took the hand-off', async() => {
      build({live: true, acked: true, relaysUp: true});
      let release!: (v: boolean) => void;
      selector.awaitAck = vi.fn(() => new Promise<boolean>((r) => { release = r; }));
      await api.sendText('hi'); // resolves while the ack is still pending
      expect(tracker.markDeliveredDirect).not.toHaveBeenCalled();
      release(true);
      await flush();
      expect(tracker.markDeliveredDirect).toHaveBeenCalledWith(RUMOR_ID);
    });

    test('offline peer (no live channel): relay path unchanged — publish(), no direct-first wrap', async() => {
      build({live: false, acked: true, relaysUp: true});
      pool.publishResult = {successes: ['e'], failures: [], rumorId: RUMOR_ID, rumor: RUMOR, wraps: [RECIPIENT_WRAP] as any};
      await api.sendText('hi');

      expect(pool.wrapForSend).not.toHaveBeenCalled();
      expect(pool.publishWraps).not.toHaveBeenCalled();
      expect(pool.publishCalls).toHaveLength(1);
      expect(tracker.markDeliveredDirect).not.toHaveBeenCalled();
    });

    test('offline peer + relays down: queued exactly as before (no prebuilt rumor)', async() => {
      build({live: false, acked: true, relaysUp: false});
      const id = await api.sendText('hi');
      expect(queue.queueArgs).toHaveLength(1);
      expect(queue.queueArgs[0].appMessageId).toBe(id);
      expect(queue.queueArgs[0].prebuilt).toBeUndefined();
    });
  });

  describe('window.__phantomchatChatAPI exposure', () => {
    test('exposes ChatAPI instance for debug inspection', () => {
      // The instance should be exposed on window
      expect((global as any).__phantomchatChatAPI).toBeDefined();
    });
  });

  describe('createChatAPI factory', () => {
    test('creates a ChatAPI instance', () => {
      const api = createChatAPI(OWN_ID);
      expect(api).toBeInstanceOf(ChatAPI);
      api.destroy();
    });
  });

  // Contract relied on by CrdtSync's tri-state RemoteFetch: transport failure
  // must THROW (→ unavailable), only a confirmed no-event answer returns null
  // (→ absent). Guards against a transient relay outage clobbering a newer
  // remote snapshot with stale local contacts/groups (PR #73 review blocker).
  describe('queryLatestEvent() transport contract', () => {
    const FILTER = {kinds: [30078], '#d': ['phantomchat.chat/contacts'], limit: 1};

    test('THROWS when relay init fails (transport failure, not absence)', async() => {
      mockPool.simulateDisconnect();
      mockPool.initializeShouldThrow = true;
      await expect(chatApi.queryLatestEvent(FILTER)).rejects.toThrow();
    });

    test('THROWS on empty result when no relay is live to confirm absence', async() => {
      // Connected at entry (skips init), then the socket drops mid-query;
      // queryRawEvents returns [] but zero live sockets means nobody answered —
      // must throw, not report absence.
      mockPool.simulateConnect();
      mockPool.queryRawEventsResult = [];
      mockPool.dropConnectionOnQuery = true;
      await expect(chatApi.queryLatestEvent(FILTER)).rejects.toThrow();
    });

    test('THROWS when all relays error mid-query even though a socket stays connected', async() => {
      // The failure mode Kai flagged: the pool swallows per-relay errors and
      // returns [], while isConnected() still reports a stale socket as live.
      // The guard must key off "did any relay actually answer" (responded), not
      // isConnected() — otherwise a total query outage looks like confirmed
      // absence and republishes stale local state over a newer remote.
      mockPool.simulateConnect();
      mockPool.queryRawEventsResult = [];
      mockPool.queryRespondedOverride = 0; // nobody answered…
      await expect(chatApi.queryLatestEvent(FILTER)).rejects.toThrow();
      expect(mockPool.isConnected()).toBe(true); // …yet the socket stayed "connected"
    });

    test('returns null for a CONFIRMED absence (relay live, no matching event)', async() => {
      mockPool.simulateConnect();
      mockPool.queryRawEventsResult = [];
      await expect(chatApi.queryLatestEvent(FILTER)).resolves.toBeNull();
    });

    test('returns the latest event when a relay answers with matches', async() => {
      mockPool.simulateConnect();
      mockPool.queryRawEventsResult = [
        {id: 'a', kind: 30078, created_at: 100, content: 'older', tags: []},
        {id: 'b', kind: 30078, created_at: 200, content: 'newer', tags: []}
      ];
      const ev = await chatApi.queryLatestEvent(FILTER);
      expect(ev).not.toBeNull();
      expect(ev!.created_at).toBe(200);
      expect(ev!.content).toBe('newer');
    });
  });

  describe('deleteConversation() — uncapped local history', () => {
    it('deletes EVERY stored eventId on the relays, in batches of DELETE_BATCH_EVENT_IDS', async() => {
      // A long chat (no store cap any more): more ids than one page or one batch.
      const ids = Array.from({length: DELETE_BATCH_EVENT_IDS * 2 + 7}, (_, i) => `evt-${i}`);
      messageStoreMocks.getConversationEventIds.mockResolvedValueOnce(ids);
      messageStoreMocks.getMessages.mockClear();
      const publish = vi.spyOn(chatApi, 'publishMessageDeletions').mockResolvedValue(undefined);

      await chatApi.deleteConversation('peer-pubkey');

      expect(publish).toHaveBeenCalledTimes(3);
      const batches = publish.mock.calls.map((c) => c[0]);
      expect(batches.map((b) => b.length)).toEqual([DELETE_BATCH_EVENT_IDS, DELETE_BATCH_EVENT_IDS, 7]);
      expect(batches.flat()).toEqual(ids);                 // nothing left behind
      expect(messageStoreMocks.getMessages).not.toHaveBeenCalled(); // no fixed-size page
      expect(messageStoreMocks.deleteMessages).toHaveBeenCalledWith('conv-1');
    });

    it('publishes nothing for an empty conversation', async() => {
      messageStoreMocks.getConversationEventIds.mockResolvedValueOnce([]);
      const publish = vi.spyOn(chatApi, 'publishMessageDeletions').mockResolvedValue(undefined);
      await chatApi.deleteConversation('peer-pubkey');
      expect(publish).not.toHaveBeenCalled();
    });
  });
});

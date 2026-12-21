/**
 * Tests for PhantomChatMTProtoServer
 *
 * Verifies that handleMethod routes to correct handlers and returns
 * properly-shaped MTProto responses built from mocked store data.
 */

import '../setup';
import {describe, it, expect, vi, beforeEach} from 'vitest';

// ─── Polyfills ────────────────────────────────────────────────────────

if(!(Number.prototype as any).toPeerId) {
  (Number.prototype as any).toPeerId = function(isChat?: boolean) {
    return isChat ? -Math.abs(this as number) : Math.abs(this as number);
  };
}

// ─── Mocks ────────────────────────────────────────────────────────────

const PEER_PUBKEY = 'aabbcc0011223344aabbcc0011223344aabbcc0011223344aabbcc0011223344';
const OWN_PUBKEY = '1122334455667788112233445566778811223344556677881122334455667788';
const CONVERSATION_ID = [OWN_PUBKEY, PEER_PUBKEY].sort().join(':');
const PEER_ID = 1234567890123456;
const MID = 999000000001;

const mockMessage = {
  eventId: 'ev001',
  conversationId: CONVERSATION_ID,
  senderPubkey: PEER_PUBKEY,
  content: 'hello world',
  type: 'text' as const,
  timestamp: 1700000000,
  deliveryState: 'delivered' as const,
  mid: MID,
  twebPeerId: PEER_ID,
  isOutgoing: false
};

// Hoisted mock references for resetModules/doMock pattern
const mockStore = vi.hoisted(() => ({
  getAllConversationIds: vi.fn(),
  getMessages: vi.fn(),
  getMessagesByOffsetId: vi.fn(),
  getMessagesPage: vi.fn(),
  getByMid: vi.fn(),
  getConversationId: vi.fn((a: string, b: string) => [a, b].sort().join(':')),
  saveMessage: vi.fn(),
  deleteByMid: vi.fn(),
  deleteMessages: vi.fn(),
  getReadCursor: vi.fn(),
  setReadCursor: vi.fn(),
  countUnread: vi.fn(),
  getTombstone: vi.fn().mockResolvedValue(0),
  setTombstone: vi.fn().mockResolvedValue(undefined),
  getConversationEventIds: vi.fn().mockResolvedValue([])
}));

const mockGetPubkey = vi.hoisted(() => vi.fn());
const mockRemoveMapping = vi.hoisted(() => vi.fn());
const mockRecordDeletedPeer = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockIsContactDeleted = vi.hoisted(() => vi.fn(async(_pk: string) => false));

const mockApplyReadState = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockUnreadForPeer = vi.hoisted(() => vi.fn(() => 1));
// #418: captures what the send path hands the upload/publish orchestrator.
const mockSendFileViaPhantomChat = vi.hoisted(() => vi.fn().mockResolvedValue({ok: false}));
vi.mock('@lib/phantomchat/phantomchat-message-handler', () => ({
  applyRemoteReadState: mockApplyReadState,
  getUnreadForPeer: mockUnreadForPeer
}));

// rootScope is reached via dynamic `await import('@lib/rootScope')` inside
// handlers that dispatch UI events (e.g. deleteContacts → conversation_deleted).
// The real rootScope.dispatchEvent fires an async MTProtoMessagePort call that
// rejects in the test env; mock it to a no-op spy so dispatches are observable
// and don't leak unhandled rejections.
const mockDispatchEvent = vi.hoisted(() => vi.fn());

vi.mock('@lib/phantomchat/message-store', () => ({
  getMessageStore: () => mockStore
}));

vi.mock('@lib/phantomchat/virtual-peers-db', () => ({
  getPubkey: mockGetPubkey,
  getMapping: vi.fn(),
  getDB: vi.fn(),
  storeMapping: vi.fn(),
  getAllMappings: vi.fn().mockResolvedValue([]),
  removeMapping: mockRemoveMapping,
  recordDeletedPeer: mockRecordDeletedPeer,
  isContactDeleted: mockIsContactDeleted,
  updateMappingProfile: vi.fn()
}));

// peer-profile-cache mock — prevents real WebSocket connections in tests
vi.mock('@lib/phantomchat/peer-profile-cache', () => ({
  loadCachedPeerProfile: vi.fn().mockReturnValue(null),
  refreshPeerProfileFromRelays: vi.fn().mockResolvedValue(undefined),
  saveCachedPeerProfile: vi.fn(),
  clearPeerProfileCache: vi.fn()
}));

// group-store dynamic import mock
const mockGroupStore = vi.hoisted(() => ({
  getAll: vi.fn().mockResolvedValue([]),
  getByPeerId: vi.fn().mockResolvedValue(null),
  save: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@lib/phantomchat/group-store', () => ({
  getGroupStore: () => mockGroupStore
}));

// PhantomChatBridge mock for mapper.mapPubkey / mapper.mapEventId
vi.mock('@lib/phantomchat/phantomchat-bridge', () => ({
  PhantomChatBridge: {
    getInstance: () => ({
      mapPubkeyToPeerId: vi.fn().mockResolvedValue(1234567890123456),
      mapEventIdToMid: vi.fn().mockResolvedValue(999000000001)
    })
  }
}));

// ─── Dynamic module loading ──────────────────────────────────────────

let PhantomChatMTProtoServer: any;
let getMessageStore: any;
let getPubkey: any;
let loadCachedPeerProfileMock: any;

beforeAll(async() => {
  // Re-register mocks via doMock to override any contamination from
  // other test files (e.g. message-requests.test.ts mocks virtual-peers-db
  // with only getDB, missing getPubkey/getMapping).
  vi.resetModules();

  vi.doMock('@lib/phantomchat/message-store', () => ({
    getMessageStore: () => mockStore
  }));
  vi.doMock('@lib/phantomchat/virtual-peers-db', () => ({
    getPubkey: mockGetPubkey,
    getMapping: vi.fn(),
    getDB: vi.fn(),
    storeMapping: vi.fn(),
    getAllMappings: vi.fn().mockResolvedValue([]),
    removeMapping: mockRemoveMapping,
    recordDeletedPeer: mockRecordDeletedPeer,
    isContactDeleted: mockIsContactDeleted,
    updateMappingProfile: vi.fn()
  }));
  vi.doMock('@lib/rootScope', () => ({
    default: {
      dispatchEvent: mockDispatchEvent,
      dispatchEventSingle: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }
  }));
  vi.doMock('@lib/phantomchat/peer-profile-cache', () => ({
    loadCachedPeerProfile: vi.fn().mockReturnValue(null),
    refreshPeerProfileFromRelays: vi.fn().mockResolvedValue(undefined),
    saveCachedPeerProfile: vi.fn(),
    clearPeerProfileCache: vi.fn()
  }));
  vi.doMock('@lib/phantomchat/group-store', () => ({
    getGroupStore: () => mockGroupStore
  }));
  vi.doMock('@lib/phantomchat/phantomchat-bridge', () => ({
    PhantomChatBridge: {
      getInstance: () => ({
        mapPubkeyToPeerId: vi.fn().mockResolvedValue(1234567890123456),
        mapEventIdToMid: vi.fn().mockResolvedValue(999000000001)
      })
    }
  }));

  vi.doMock('@lib/phantomchat/phantomchat-send-file', () => ({
    sendFileViaPhantomChat: mockSendFileViaPhantomChat
  }));
  // Only encryptFile is stubbed (the group send stops there instead of
  // reaching Blossom); bytesToHex etc. stay real.
  vi.doMock('@lib/phantomchat/file-crypto', async() => ({
    ...(await vi.importActual<any>('@lib/phantomchat/file-crypto')),
    encryptFile: vi.fn().mockRejectedValue(new Error('test: no upload'))
  }));

  const serverMod = await import('@lib/phantomchat/virtual-mtproto-server');
  PhantomChatMTProtoServer = serverMod.PhantomChatMTProtoServer;

  const storeMod = await import('@lib/phantomchat/message-store');
  getMessageStore = storeMod.getMessageStore;

  const peersMod = await import('@lib/phantomchat/virtual-peers-db');
  getPubkey = peersMod.getPubkey;

  const ppcMod = await import('@lib/phantomchat/peer-profile-cache');
  loadCachedPeerProfileMock = ppcMod.loadCachedPeerProfile;
});

afterAll(() => {
  vi.unmock('@lib/phantomchat/peer-profile-cache');
  vi.restoreAllMocks();
});

// ─── Tests ────────────────────────────────────────────────────────────

describe('PhantomChatMTProtoServer', () => {
  let server: any;

  beforeEach(() => {
    server = new PhantomChatMTProtoServer();
    server.setOwnPubkey(OWN_PUBKEY);
    vi.clearAllMocks();

    mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID]);
    mockStore.getMessages.mockResolvedValue([mockMessage]);
    mockStore.getMessagesByOffsetId.mockResolvedValue([mockMessage]);
    mockStore.getMessagesPage.mockResolvedValue({messages: [mockMessage], total: 1, offsetIdOffset: 0});
    mockStore.getReadCursor.mockResolvedValue(0);
    mockStore.countUnread.mockResolvedValue(0);
    mockStore.setReadCursor.mockResolvedValue(undefined);
    mockGroupStore.getAll.mockResolvedValue([]);
    mockGroupStore.getByPeerId.mockResolvedValue(null);
    mockGroupStore.save.mockResolvedValue(undefined);

    mockGetPubkey.mockResolvedValue(PEER_PUBKEY);
  });

  describe('messages.getMessages cold reply lookup (#325)', () => {
    it('seeks the full mid in its conversation and returns the history message shape', async() => {
      const mid = 1_793_639_334_616_956;
      mockStore.getMessagesPage.mockResolvedValueOnce({messages: [{...mockMessage, mid}], total: 8, offsetIdOffset: 7});
      const result = await server.handleMethod('messages.getMessages', {
        peer: {user_id: PEER_ID}, id: [{_: 'inputMessageID', id: mid}]
      });
      expect(mockStore.getMessagesPage).toHaveBeenCalledWith(CONVERSATION_ID, 1, mid, 0);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0]).toMatchObject({id: mid, message: 'hello world', peer_id: {user_id: PEER_ID}});
      expect(result.users).toHaveLength(1);
    });

    it('does not return a neighbouring row for a missing anchor', async() => {
      const result = await server.handleMethod('messages.getMessages', {
        peer: {user_id: PEER_ID}, id: [{_: 'inputMessageID', id: MID + 10}]
      });
      expect(result.messages).toEqual([]);
    });

    it('ignores unsupported input types and deduplicates repeated ids', async() => {
      const result = await server.handleMethod('messages.getMessages', {
        peer: {user_id: PEER_ID}, id: [{_: 'inputMessageReplyTo', id: MID}, {_: 'inputMessageID', id: MID}, {_: 'inputMessageID', id: MID}]
      });
      expect(result.messages).toHaveLength(1);
      expect(mockStore.getMessagesPage).toHaveBeenCalledTimes(1);
    });
  });

  // ─── getDialogs ───────────────────────────────────────────────────

  describe('messages.getDialogs', () => {
    it('returns proper shape with dialogs/messages/users/chats/count', async () => {
      const result = await server.handleMethod('messages.getDialogs', {});

      expect(result._).toBe('messages.dialogs');
      expect(Array.isArray(result.dialogs)).toBe(true);
      expect(Array.isArray(result.messages)).toBe(true);
      expect(Array.isArray(result.users)).toBe(true);
      expect(Array.isArray(result.chats)).toBe(true);
      expect(typeof result.count).toBe('number');
    });

    it('includes one dialog per conversation', async () => {
      const result = await server.handleMethod('messages.getDialogs', {});

      expect(result.dialogs.length).toBe(1);
      expect(result.messages.length).toBe(1);
      expect(result.users.length).toBe(1);
    });

    it('never lists a DELETED contact\'s chat, even if rows survive (block choke point)', async() => {
      mockIsContactDeleted.mockImplementation(async(pk: string) => pk === PEER_PUBKEY);
      try {
        const result = await server.handleMethod('messages.getDialogs', {});
        expect(result.dialogs.length).toBe(0);
      } finally {
        mockIsContactDeleted.mockImplementation(async() => false);
      }
    });

    it('dialog has correct shape', async () => {
      const result = await server.handleMethod('messages.getDialogs', {});
      const dialog = result.dialogs[0];

      expect(dialog._).toBe('dialog');
      expect(dialog.top_message).toBe(MID);
      expect(typeof dialog.unread_count).toBe('number');
    });

    // Rule 8 on the response path: the sidebar preview must render from
    // `dialog.topMessage` directly, without a getMessageByPeer round-trip
    // against main-thread mirrors. Chats with no live traffic since boot
    // rendered name-only rows before this contract held here.
    it('attaches the full topMessage object to the dialog (Rule 8 response path)', async () => {
      const result = await server.handleMethod('messages.getDialogs', {});
      const dialog = result.dialogs[0];

      expect(typeof dialog.topMessage).toBe('object');
      expect(dialog.topMessage.mid).toBe(MID);
      expect(dialog.topMessage.message).toBe('hello world');
      // Same object identity as the entry in the messages[] array — one
      // source of truth, no divergent copies.
      expect(result.messages).toContain(dialog.topMessage);
    });

    // #236: the contact-init dialog seed carries a fresh Date.now()-based
    // timestamp, so on a freshly synced device it outranks every backfilled
    // row and used to become the dialog top message — rendering an empty
    // sidebar preview (the chat view itself filters seeds out of bubbles,
    // so only the left column went blank). The newest NON-seed row must win;
    // seed-only conversations still get a dialog.
    it('skips the contact-init seed when picking the dialog top message (#236)', async () => {
      const seed = {
        ...mockMessage,
        eventId: 'contact-init-' + PEER_PUBKEY,
        content: '',
        timestamp: 1700000100,
        mid: 999000000009
      };
      const real = {
        ...mockMessage,
        eventId: 'ev-real',
        content: 'real last message',
        timestamp: 1700000000,
        mid: MID
      };
      mockStore.getMessages.mockResolvedValue([seed, real]);

      const result = await server.handleMethod('messages.getDialogs', {});
      const dialog = result.dialogs[0];

      expect(dialog.top_message).toBe(MID);
      expect(dialog.topMessage.message).toBe('real last message');
      expect(result.messages).toContain(dialog.topMessage);
    });

    it('keeps the dialog when the conversation only has the contact-init seed', async () => {
      const seed = {
        ...mockMessage,
        eventId: 'contact-init-' + PEER_PUBKEY,
        content: '',
        timestamp: 1700000100,
        mid: 999000000009
      };
      mockStore.getMessages.mockResolvedValue([seed]);

      const result = await server.handleMethod('messages.getDialogs', {});
      expect(result.dialogs.length).toBe(1);
      expect(result.dialogs[0].top_message).toBe(999000000009);
    });

    // 2026-10-05 restart regression: the boot-time dialog preview used to
    // rebuild the top message WITHOUT media, and tweb's render cache served
    // that media-less copy forever — media bubbles rendered as empty shells
    // after every restart. The top message must now carry media built from
    // the stored row's fileMetadata (same contract as getHistory).
    it('attaches media built from the stored row to the top message (restart regression)', async () => {
      mockStore.getMessages.mockResolvedValue([{
        ...mockMessage,
        type: 'file',
        content: 'voice caption',
        fileMetadata: {
          url: 'https://nostr.download/67f8.bin',
          sha256: '67f8f9ad',
          mimeType: 'audio/ogg; codecs=opus',
          size: 25403,
          keyHex: 'be5a71d6',
          ivHex: 'de1d5379',
          mediaType: 'voice',
          duration: 4
        }
      }]);

      const result = await server.handleMethod('messages.getDialogs', {});
      const dialog = result.dialogs[0];

      expect(dialog.topMessage.media).toBeDefined();
      expect(dialog.topMessage.media._).toBe('messageMediaDocument');
      expect(dialog.topMessage.message).toBe('voice caption');
      expect(result.messages[0].media).toBeDefined();
    });

    it('heals a raw-envelope top row and writes the healed row back', async () => {
      const envelope = JSON.stringify({
        url: 'https://nostr.download/67f8.bin', sha256: '67f8f9ad',
        mimeType: 'audio/ogg; codecs=opus', size: 25403,
        key: 'be5a71d6', iv: 'de1d5379', mediaType: 'voice',
        duration: 4, caption: 'the caption'
      });
      mockStore.getMessages.mockResolvedValue([{
        ...mockMessage,
        type: 'file',
        content: envelope
      }]);

      const result = await server.handleMethod('messages.getDialogs', {});

      expect(result.dialogs[0].topMessage.media).toBeDefined();
      expect(result.dialogs[0].topMessage.message).toBe('the caption');
      // Self-repair: the healed row is persisted so the next boot skips the heal.
      expect(mockStore.saveMessage).toHaveBeenCalled();
    });

    it('routes messages.getPinnedDialogs to same handler', async () => {
      const result = await server.handleMethod('messages.getPinnedDialogs', {});

      expect(result._).toBe('messages.dialogs');
      expect(Array.isArray(result.dialogs)).toBe(true);
    });

    it('returns empty arrays when no conversations', async () => {
      mockStore.getAllConversationIds.mockResolvedValue([]);
      const result = await server.handleMethod('messages.getDialogs', {});

      expect(result.dialogs).toEqual([]);
      expect(result.messages).toEqual([]);
      expect(result.users).toEqual([]);
      expect(result.count).toBe(0);
    });

    it('propagates unread_count from store.countUnread', async () => {
      mockStore.countUnread.mockResolvedValueOnce(3);
      const result = await server.handleMethod('messages.getDialogs', {});

      expect(mockStore.countUnread).toHaveBeenCalledWith(CONVERSATION_ID, OWN_PUBKEY);
      expect(result.dialogs[0].unread_count).toBe(3);
    });

    it('propagates the read cursor into read_inbox/outbox_max_id', async () => {
      mockStore.getReadCursor.mockResolvedValueOnce(7);
      const result = await server.handleMethod('messages.getDialogs', {});

      expect(mockStore.getReadCursor).toHaveBeenCalledWith(CONVERSATION_ID);
      expect(result.dialogs[0].read_inbox_max_id).toBe(7);
      expect(result.dialogs[0].read_outbox_max_id).toBe(7);
    });
  });

  // ─── getPeerDialogs ───────────────────────────────────────────────
  // tweb's reloadConversation (fired for every restored dialog whose top message
  // is missing from worker storage) calls this. It used to be an empty static
  // stub, so those chat-list previews stayed blank until the chat was opened.

  describe('messages.getPeerDialogs', () => {
    const GROUP_PEER_ID = -777000111;
    const group = {groupId: 'ab'.repeat(16), peerId: GROUP_PEER_ID, name: 'Team', members: ['a', 'b'], createdAt: 1690000000};
    const userPeer = (id: number) => ({_: 'inputDialogPeer', peer: {_: 'inputPeerUser', user_id: id, access_hash: 0}});

    it('returns the requested 1:1 dialog with its top message attached', async () => {
      const result = await server.handleMethod('messages.getPeerDialogs', {peers: [userPeer(PEER_ID)]});

      expect(result._).toBe('messages.peerDialogs');
      expect(result.dialogs).toHaveLength(1);
      expect(result.dialogs[0].top_message).toBe(MID);
      expect(result.dialogs[0].topMessage?.message).toBe('hello world');
      expect(result.messages).toHaveLength(1);
      expect(result.users).toHaveLength(1);
      // No pts sequence here: a state would make reloadConversation compare
      // pts and retry forever on a mismatch.
      expect(result.state).toBeUndefined();
    });

    it('omits dialogs that were not requested', async () => {
      mockGroupStore.getAll.mockResolvedValue([group]);

      const result = await server.handleMethod('messages.getPeerDialogs', {peers: [userPeer(PEER_ID)]});
      expect(result.dialogs.map((d: any) => d.peer._)).toEqual(['peerUser']);
      expect(result.chats).toHaveLength(0);

      const other = await server.handleMethod('messages.getPeerDialogs', {peers: [userPeer(PEER_ID + 1)]});
      expect(other.dialogs).toHaveLength(0);
      expect(other.messages).toHaveLength(0);
    });

    it('reads no conversation it was not asked for (the boot preview refresh stays linear)', async () => {
      // The boot refresh reloads every cached dialog through here, a batch at
      // a time. Reading every conversation in the store per batch, and only
      // then dropping the unrequested ones, made it quadratic in the number
      // of chats — seconds of IndexedDB work in front of the splash.
      mockStore.getMessages.mockClear();
      mockStore.countUnread.mockClear();
      mockStore.getReadCursor.mockClear();
      mockIsContactDeleted.mockClear();

      const other = await server.handleMethod('messages.getPeerDialogs', {peers: [userPeer(PEER_ID + 1)]});
      expect(other.dialogs).toHaveLength(0);
      expect(mockStore.getMessages).not.toHaveBeenCalled();
      expect(mockStore.countUnread).not.toHaveBeenCalled();
      expect(mockStore.getReadCursor).not.toHaveBeenCalled();
      expect(mockIsContactDeleted).not.toHaveBeenCalled();
    });

    it('serves a requested group dialog', async () => {
      mockGroupStore.getAll.mockResolvedValue([group]);

      const result = await server.handleMethod('messages.getPeerDialogs', {
        peers: [{_: 'inputDialogPeer', peer: {_: 'inputPeerChat', chat_id: Math.abs(GROUP_PEER_ID)}}]
      });
      expect(result.dialogs).toHaveLength(1);
      expect(result.dialogs[0].peer._).toBe('peerChat');
      expect(result.dialogs[0].topMessage).toBeDefined();
      expect(result.chats).toHaveLength(1);
      expect(result.users).toHaveLength(0);
    });

    it('returns an empty, well-shaped result for no peers without reading the store', async () => {
      const result = await server.handleMethod('messages.getPeerDialogs', {peers: []});
      expect(result).toEqual({_: 'messages.peerDialogs', dialogs: [], messages: [], users: [], chats: []});
      expect(mockStore.getAllConversationIds).not.toHaveBeenCalled();
    });
  });

  // ─── getHistory ───────────────────────────────────────────────────

  describe('messages.getHistory', () => {
    it('returns messages for user_id peer', async () => {
      const result = await server.handleMethod('messages.getHistory', {
        peer: {_: 'inputPeerUser', user_id: PEER_ID}
      });

      expect(result._).toBe('messages.messages');
      expect(Array.isArray(result.messages)).toBe(true);
      expect(Array.isArray(result.users)).toBe(true);
      expect(Array.isArray(result.chats)).toBe(true);
    });

    it('includes message content from store', async () => {
      const result = await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID}
      });

      expect(result.messages.length).toBeGreaterThan(0);
      const msg = result.messages[0];
      expect(msg._).toBe('message');
      expect(msg.message).toBe('hello world');
      expect(msg.date).toBe(1700000000);
    });

    it('heals a file row missing fileMetadata (raw envelope JSON in content) into a media bubble', async () => {
      // Regression for the #105 queue-flush bug: rows written without nested
      // fileMetadata rendered the raw envelope JSON as bubble text after
      // reload. getHistory must recover the media from the envelope and show
      // the caption ('' here) instead of the JSON.
      const corruptRow = {
        ...mockMessage,
        type: 'file' as const,
        content: JSON.stringify({
          url: 'https://nostr.download/67f8.bin',
          sha256: '67f8f9ad',
          mimeType: 'audio/ogg; codecs=opus',
          size: 25403,
          key: 'be5a71d6',
          iv: 'de1d5379',
          mediaType: 'voice',
          servers: ['https://nostr.download/67f8.bin'],
          duration: 4,
          waveform: [0, 4, 240, 255, 191]
        })
        // no fileMetadata — the corruption being healed
      };
      mockStore.getMessagesPage.mockResolvedValueOnce({
        messages: [corruptRow],
        total: 1,
        offsetIdOffset: 0
      });

      const result = await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID}
      });

      expect(result.messages.length).toBe(1);
      const msg = result.messages[0];
      // Media recovered — voice document, not a text bubble
      expect(msg.media).toBeDefined();
      expect(msg.media._).toBe('messageMediaDocument');
      expect(msg.media.document.type).toBe('voice');
      expect(msg.media.document.phantomchatFileMetadata).toMatchObject({
        url: 'https://nostr.download/67f8.bin',
        keyHex: 'be5a71d6',
        ivHex: 'de1d5379'
      });
      // Bubble text is the recovered caption (empty), NOT the raw JSON
      expect(msg.message).toBe('');

      // Self-repair: the healed shape is persisted back so the next read
      // starts healthy instead of re-healing forever.
      expect(mockStore.saveMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: corruptRow.eventId,
          content: '',
          fileMetadata: expect.objectContaining({url: 'https://nostr.download/67f8.bin'})
        })
      );
    });

    it('heals a hybrid row (fileMetadata present, content still raw envelope JSON) into a clean media bubble', async () => {
      // Regression for the post-#111 hybrid state: the bubble showed the
      // player (fileMetadata ✓) AND the raw envelope JSON as text. The heal
      // must treat envelope JSON as transport — never user text — even when
      // fileMetadata is present.
      const envelope = {
        url: 'https://nostr.download/67f8.bin',
        sha256: '67f8f9ad',
        mimeType: 'audio/ogg; codecs=opus',
        size: 25403,
        key: 'be5a71d6',
        iv: 'de1d5379',
        mediaType: 'voice',
        duration: 4
      };
      const hybridRow = {
        ...mockMessage,
        type: 'file' as const,
        content: JSON.stringify(envelope),
        fileMetadata: {
          url: envelope.url,
          sha256: envelope.sha256,
          mimeType: envelope.mimeType,
          size: envelope.size,
          keyHex: envelope.key,
          ivHex: envelope.iv,
          mediaType: 'voice' as const,
          duration: 4
        }
      };
      mockStore.getMessagesPage.mockResolvedValueOnce({
        messages: [hybridRow],
        total: 1,
        offsetIdOffset: 0
      });

      const result = await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID}
      });

      expect(result.messages.length).toBe(1);
      const msg = result.messages[0];
      // Media renders from the row's own (authoritative) fileMetadata
      expect(msg.media).toBeDefined();
      expect(msg.media._).toBe('messageMediaDocument');
      expect(msg.media.document.type).toBe('voice');
      // Bubble text is the caption — NOT the raw envelope JSON
      expect(msg.message).toBe('');

      // Self-repair persists the cleaned row (JSON content overwritten)
      expect(mockStore.saveMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: hybridRow.eventId,
          content: '',
          fileMetadata: hybridRow.fileMetadata
        })
      );
    });

    it('does not write back healthy rows', async () => {
      const result = await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID}
      });

      expect(result.messages.length).toBeGreaterThan(0);
      expect(mockStore.saveMessage).not.toHaveBeenCalled();
    });

    it('returns empty when no pubkey for peerId', async () => {
      mockGetPubkey.mockResolvedValueOnce(null);

      const result = await server.handleMethod('messages.getHistory', {
        peer: {user_id: 999999}
      });

      expect(result._).toBe('messages.messages');
      expect(result.messages).toEqual([]);
    });

    it('returns empty when peer is missing', async () => {
      const result = await server.handleMethod('messages.getHistory', {});

      expect(result._).toBe('messages.messages');
      expect(result.messages).toEqual([]);
    });

    it('pages via getMessagesPage and returns a slice with true total when older history remains', async () => {
      const msgs = [
        {...mockMessage, mid: MID + 2, timestamp: mockMessage.timestamp + 2},
        {...mockMessage, mid: MID + 1, timestamp: mockMessage.timestamp + 1},
        mockMessage
      ];
      // Window of 2, anchored one position deep, with more history behind it.
      mockStore.getMessagesPage.mockResolvedValueOnce({
        messages: msgs.slice(1, 3),
        total: 3,
        offsetIdOffset: 1
      });

      const result = await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID},
        offset_id: MID + 2,
        add_offset: -1,
        limit: 2
      });

      expect(mockStore.getMessagesPage).toHaveBeenCalledWith(
        CONVERSATION_ID, 2, MID + 2, -1
      );
      // Partial view → messagesSlice carrying the real total + offset so tweb
      // knows there is older history to page in.
      expect(result._).toBe('messages.messagesSlice');
      expect(result.count).toBe(3);
      expect(result.offset_id_offset).toBe(1);
      expect(result.messages.length).toBe(2);
      expect(result.messages.map((m: any) => m.id)).toEqual([MID + 1, MID]);
    });

    it('returns messages.messages when the page covers the whole conversation', async () => {
      mockStore.getMessagesPage.mockResolvedValueOnce({
        messages: [mockMessage],
        total: 1,
        offsetIdOffset: 0
      });

      const result = await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID},
        limit: 10
      });

      expect(mockStore.getMessagesPage).toHaveBeenCalledWith(CONVERSATION_ID, 10, 0, 0);
      expect(result._).toBe('messages.messages');
      expect(result.count).toBe(1);
      expect(result.messages.length).toBe(1);
    });

    it('routes group getHistory with offset_id/add_offset to getMessagesPage', async () => {
      const GROUP_PEER_ID = -2_000_000_000_000_001;
      const GROUP_CONV_ID = 'group:testgroup123';

      mockGroupStore.getByPeerId.mockResolvedValueOnce({
        groupId: 'testgroup123',
        name: 'Test Group',
        adminPubkey: OWN_PUBKEY,
        members: [OWN_PUBKEY, PEER_PUBKEY],
        peerId: GROUP_PEER_ID,
        createdAt: 1000,
        updatedAt: 1000
      });

      const groupMsgs = [
        {...mockMessage, conversationId: GROUP_CONV_ID, mid: MID + 2, timestamp: mockMessage.timestamp + 2, senderPubkey: PEER_PUBKEY},
        {...mockMessage, conversationId: GROUP_CONV_ID, mid: MID + 1, timestamp: mockMessage.timestamp + 1, senderPubkey: PEER_PUBKEY},
        {...mockMessage, conversationId: GROUP_CONV_ID, mid: MID, timestamp: mockMessage.timestamp, senderPubkey: PEER_PUBKEY}
      ];
      mockStore.getMessagesPage.mockResolvedValueOnce({
        messages: groupMsgs.slice(1, 3),
        total: 3,
        offsetIdOffset: 1
      });

      const result = await server.handleMethod('messages.getHistory', {
        peer: {chat_id: Math.abs(GROUP_PEER_ID)},
        offset_id: MID + 2,
        add_offset: -1,
        limit: 2
      });

      expect(mockStore.getMessagesPage).toHaveBeenCalledWith(
        GROUP_CONV_ID, 2, MID + 2, -1
      );
      expect(result._).toBe('messages.messagesSlice');
      expect(result.count).toBe(3);
      expect(result.offset_id_offset).toBe(1);
      expect(result.messages.length).toBe(2);
      expect(result.messages.map((m: any) => m.id)).toEqual([MID + 1, MID]);
      expect(result.chats.length).toBe(1);
      expect(result.chats[0].title).toBe('Test Group');
    });
  });

  // ─── Load-on-scroll: older history this device does not hold yet ──

  describe('messages.getHistory pulls older history at the local bottom', () => {
    let requestOlderHistory: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      requestOlderHistory = vi.fn(() => true);
      server.setChatAPI({requestOlderHistory});
    });

    it('asks the pool for older pages when an older-direction page comes back short', async() => {
      // One stored row, limit 50: the user has scrolled past everything held.
      await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID}, offset_id: MID, add_offset: 0, limit: 50
      });
      expect(requestOlderHistory).toHaveBeenCalledTimes(1);
    });

    it('does not ask when the page was full (more local history is still there)', async() => {
      mockStore.getMessagesPage.mockResolvedValueOnce({
        messages: [mockMessage, {...mockMessage, eventId: 'ev002', mid: MID - 1}],
        total: 10,
        offsetIdOffset: 0
      });
      await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID}, offset_id: MID + 1, add_offset: 0, limit: 2
      });
      expect(requestOlderHistory).not.toHaveBeenCalled();
    });

    it('does not ask for a newer-direction / around-a-message page (add_offset < 0)', async() => {
      await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID}, offset_id: MID, add_offset: -10, limit: 50
      });
      expect(requestOlderHistory).not.toHaveBeenCalled();
    });

    it('covers group history too', async() => {
      mockGroupStore.getByPeerId.mockResolvedValueOnce({
        groupId: 'g1', name: 'G', members: [OWN_PUBKEY, PEER_PUBKEY], adminPubkey: OWN_PUBKEY,
        peerId: -42, createdAt: 1, updatedAt: 1
      });
      await server.handleMethod('messages.getHistory', {
        peer: {chat_id: 42}, offset_id: MID, add_offset: 0, limit: 50
      });
      expect(requestOlderHistory).toHaveBeenCalledTimes(1);
    });

    it('never fails the page when the pull throws', async() => {
      requestOlderHistory.mockImplementation(() => { throw new Error('boom'); });
      const result = await server.handleMethod('messages.getHistory', {
        peer: {user_id: PEER_ID}, offset_id: MID, add_offset: 0, limit: 50
      });
      expect(result.messages.length).toBe(1);
    });
  });

  // ─── searchMessages ───────────────────────────────────────────────

  describe('messages.search', () => {
    it('returns matching messages for query', async () => {
      const result = await server.handleMethod('messages.search', {q: 'hello'});

      expect(result._).toBe('messages.messages');
      expect(result.messages.length).toBeGreaterThan(0);
      expect(result.messages[0].message).toContain('hello');
    });

    it('is case-insensitive', async () => {
      const result = await server.handleMethod('messages.search', {q: 'HELLO'});

      expect(result.messages.length).toBeGreaterThan(0);
    });

    it('returns no matches for unrelated query', async () => {
      const result = await server.handleMethod('messages.search', {q: 'zzznomatch'});

      expect(result._).toBe('messages.messages');
      expect(result.messages).toEqual([]);
    });

    it('returns proper shape with users array', async () => {
      const result = await server.handleMethod('messages.search', {q: 'hello'});

      expect(Array.isArray(result.users)).toBe(true);
      expect(result.users.length).toBeGreaterThan(0);
    });

    // ─── #484: group conversations, peer scope, filters, paging ──────

    const GROUP_PEER_ID = -2_000_000_000_000_001;
    const GROUP_ID = 'abc123abc123abc123abc123abc12345';
    const GROUP_CONV_ID = 'group:' + GROUP_ID;

    const groupRecord = {
      groupId: GROUP_ID,
      name: 'Search Group',
      adminPubkey: OWN_PUBKEY,
      members: [OWN_PUBKEY, PEER_PUBKEY],
      peerId: GROUP_PEER_ID,
      createdAt: 1600000000,
      updatedAt: 1600000000
    };

    const groupMsg = {
      ...mockMessage,
      eventId: 'ev-group',
      conversationId: GROUP_CONV_ID,
      senderPubkey: PEER_PUBKEY,
      content: 'hello from the group',
      mid: MID + 500,
      isOutgoing: false
    };

    const imageMsg = {
      ...mockMessage,
      eventId: 'ev-img',
      content: 'hello picture',
      type: 'file' as const,
      mid: MID + 900,
      fileMetadata: {
        url: 'blossom://image',
        sha256: 'a'.repeat(64),
        mimeType: 'image/png',
        size: 1024,
        width: 320,
        height: 240,
        keyHex: 'ab',
        ivHex: 'cd',
        mediaType: 'image' as const
      }
    };

    it('searches group conversations and maps them to peerChat with sender users (#484)', async() => {
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID, GROUP_CONV_ID]);
      mockStore.getMessages.mockImplementation(async(convId: string) =>
        convId === GROUP_CONV_ID ? [groupMsg] : [mockMessage]
      );
      mockGroupStore.getAll.mockResolvedValue([groupRecord]);

      const result = await server.handleMethod('messages.search', {q: 'hello'});

      expect(result.messages.length).toBe(2);
      expect(result.count).toBe(2);

      const fromGroup = result.messages.find((m: any) => m.id === groupMsg.mid);
      expect(fromGroup).toBeDefined();
      expect(fromGroup.peer_id).toEqual({_: 'peerChat', chat_id: Math.abs(GROUP_PEER_ID)});
      expect(fromGroup.from_id).toEqual({_: 'peerUser', user_id: PEER_ID});
      expect(result.chats.length).toBe(1);
      expect(result.chats[0].title).toBe('Search Group');
    });

    it.each(['group', 'session'])('finds modern admin-bound %s messages globally', async(kind) => {
      const groupId = OWN_PUBKEY + 'a'.repeat(32);
      const convId = 'group:' + groupId;
      const record = {...groupRecord, groupId, kind};
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID, convId]);
      mockStore.getMessages.mockImplementation(async(id: string) =>
        id === convId ? [{...groupMsg, conversationId: convId}] : [mockMessage]
      );
      mockGroupStore.getAll.mockResolvedValue([record]);

      const result = await server.handleMethod('messages.searchGlobal', {q: 'hello', limit: 20});
      expect(result.count).toBe(2);
      expect(result.messages.map((m: any) => m.id)).toContain(groupMsg.mid);
      expect(result.chats[0].title).toBe('Search Group');
    });

    it('honours peer scope for a group so other conversations are not searched', async() => {
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID, GROUP_CONV_ID]);
      mockStore.getMessages.mockImplementation(async(convId: string) =>
        convId === GROUP_CONV_ID ? [groupMsg] : [mockMessage]
      );
      mockGroupStore.getByPeerId.mockResolvedValue(groupRecord);

      const result = await server.handleMethod('messages.search', {
        q: 'hello',
        peer: {_: 'inputPeerChat', chat_id: Math.abs(GROUP_PEER_ID)}
      });

      expect(mockStore.getMessages.mock.calls.map((c: any[]) => c[0])).not.toContain(CONVERSATION_ID);
      expect(result.messages.length).toBe(1);
      expect(result.messages[0].id).toBe(groupMsg.mid);
      expect(result.chats[0].title).toBe('Search Group');
    });

    it('honours peer scope for a 1:1 conversation', async() => {
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID, GROUP_CONV_ID]);
      mockStore.getMessages.mockImplementation(async(convId: string) =>
        convId === GROUP_CONV_ID ? [groupMsg] : [mockMessage]
      );

      const result = await server.handleMethod('messages.search', {
        q: 'hello',
        peer: {_: 'inputPeerUser', user_id: PEER_ID}
      });

      expect(mockStore.getMessages.mock.calls.map((c: any[]) => c[0])).toEqual([CONVERSATION_ID]);
      expect(result.messages.length).toBe(1);
      expect(result.messages[0].peer_id).toEqual({_: 'peerUser', user_id: PEER_ID});
    });

    it('narrows by media filter instead of returning plain text rows', async() => {
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID]);
      mockStore.getMessages.mockResolvedValue([mockMessage, imageMsg]);

      const photos = await server.handleMethod('messages.search', {
        q: 'hello',
        filter: {_: 'inputMessagesFilterPhotos'}
      });
      expect(photos.messages.map((m: any) => m.id)).toEqual([imageMsg.mid]);
      expect(photos.count).toBe(1);

      const text = await server.handleMethod('messages.search', {
        q: 'hello',
        filter: {_: 'inputMessagesFilterEmpty'}
      });
      expect(text.count).toBe(2);
    });

    it('serves the shared-media tabs with an empty query (#484 review)', async() => {
      // sharedMedia.ts browses Photos/Voice/Music with `q: ''` and a media
      // filter: the filter alone has to narrow, or every media tab renders
      // "Nothing found".
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID]);
      mockStore.getMessages.mockResolvedValue([mockMessage, imageMsg]);

      const photos = await server.handleMethod('messages.search', {
        q: '',
        peer: {_: 'inputPeerUser', user_id: PEER_ID},
        filter: {_: 'inputMessagesFilterPhotos'}
      });

      expect(photos.messages.map((m: any) => m.id)).toEqual([imageMsg.mid]);
      expect(photos.count).toBe(1);
    });

    it('keeps the empty-query guard for text search and the mention filters', async() => {
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID]);
      mockStore.getMessages.mockResolvedValue([mockMessage, imageMsg]);

      const text = await server.handleMethod('messages.search', {q: '', filter: {_: 'inputMessagesFilterEmpty'}});
      expect(text.messages).toEqual([]);
      expect(text.count).toBe(0);

      const mentions = await server.handleMethod('messages.search', {q: '', filter: {_: 'inputMessagesFilterMyMentions'}});
      expect(mentions.messages).toEqual([]);
    });

    it('pages a peerless searchGlobal by position, the shape the sidebar sends (#484 review)', async() => {
      // The sidebar show-more cannot page by mid: a peerless request is not
      // recognised by requestHistory's phantom mid passthrough, so an
      // offset_id anchor is truncated to `mid % 2^32` and every page after the
      // first comes back empty. `add_offset` passes through untouched.
      const rows = [0, 1, 2, 3, 4].map((i) => ({
        ...mockMessage,
        eventId: 'ev-pos-' + i,
        mid: MID + i,
        timestamp: mockMessage.timestamp + i,
        content: 'hello pos ' + i
      }));
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID]);
      mockStore.getMessages.mockResolvedValue(rows);

      const first = await server.handleMethod('messages.searchGlobal', {q: 'hello', limit: 2, offset_id: 0, add_offset: 0});
      expect(first.count).toBe(5);
      expect(first.messages.map((m: any) => m.id)).toEqual([MID + 4, MID + 3]);

      const second = await server.handleMethod('messages.searchGlobal', {q: 'hello', limit: 2, offset_id: 0, add_offset: 2});
      expect(second.count).toBe(5);
      expect(second.messages.map((m: any) => m.id)).toEqual([MID + 2, MID + 1]);

      const third = await server.handleMethod('messages.searchGlobal', {q: 'hello', limit: 2, offset_id: 0, add_offset: 4});
      expect(third.messages.map((m: any) => m.id)).toEqual([MID]);
    });

    it('answers an empty page for a filter it cannot classify', async() => {
      mockStore.getMessages.mockResolvedValue([mockMessage]);

      const result = await server.handleMethod('messages.search', {
        q: 'hello',
        filter: {_: 'inputMessagesFilterGif'}
      });

      expect(result.messages).toEqual([]);
      expect(result.count).toBe(0);
    });

    it('reports the total match count and pages with offset_id/add_offset/limit', async() => {
      const rows = [0, 1, 2, 3].map((i) => ({
        ...mockMessage,
        eventId: 'ev-page-' + i,
        mid: MID + i,
        timestamp: mockMessage.timestamp + i,
        content: 'hello page ' + i
      }));
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID]);
      mockStore.getMessages.mockResolvedValue(rows);

      const first = await server.handleMethod('messages.search', {q: 'hello', limit: 2});
      expect(first.count).toBe(4);
      expect(first.messages.map((m: any) => m.id)).toEqual([MID + 3, MID + 2]);

      // offset_id is an exclusive anchor: everything below MID + 2.
      const next = await server.handleMethod('messages.search', {q: 'hello', limit: 2, offset_id: MID + 2});
      expect(next.count).toBe(4);
      expect(next.messages.map((m: any) => m.id)).toEqual([MID + 1, MID]);

      const skipped = await server.handleMethod('messages.search', {q: 'hello', limit: 2, add_offset: 1});
      expect(skipped.messages.map((m: any) => m.id)).toEqual([MID + 2, MID + 1]);
    });

    it('messages.searchGlobal searches every conversation, groups included (#484)', async() => {
      mockStore.getAllConversationIds.mockResolvedValue([CONVERSATION_ID, GROUP_CONV_ID]);
      mockStore.getMessages.mockImplementation(async(convId: string) =>
        convId === GROUP_CONV_ID ? [groupMsg] : [mockMessage]
      );
      mockGroupStore.getAll.mockResolvedValue([groupRecord]);

      const result = await server.handleMethod('messages.searchGlobal', {q: 'hello', limit: 20});

      expect(result._).toBe('messages.messages');
      expect(result.count).toBe(2);
      expect(result.messages.length).toBe(2);
      expect(result.chats.length).toBe(1);
    });
  });

  // ─── contacts.getContacts ─────────────────────────────────────────

  describe('contacts.getContacts', () => {
    it('returns contacts shape with users', async () => {
      const result = await server.handleMethod('contacts.getContacts', {});

      expect(result._).toBe('contacts.contacts');
      expect(Array.isArray(result.contacts)).toBe(true);
      expect(Array.isArray(result.users)).toBe(true);
      expect(typeof result.saved_count).toBe('number');
    });

    it('has one contact per conversation', async () => {
      const result = await server.handleMethod('contacts.getContacts', {});

      expect(result.contacts.length).toBe(1);
      expect(result.contacts[0]._).toBe('contact');
      expect(result.contacts[0].user_id).toBe(PEER_ID);
    });
  });

  // ─── self:self skip (never surface the user as their own chat/contact) ───

  describe('self:self conversation is skipped everywhere', () => {
    const SELF_CONV_ID = [OWN_PUBKEY, OWN_PUBKEY].join(':');
    const selfMessage = {
      ...mockMessage,
      conversationId: SELF_CONV_ID,
      senderPubkey: OWN_PUBKEY,
      content: 'note to self hello',
      isOutgoing: true
    };

    it('getDialogs drops a self:self conversation', async () => {
      mockStore.getAllConversationIds.mockResolvedValue([SELF_CONV_ID]);
      mockStore.getMessages.mockResolvedValue([selfMessage]);

      const result = await server.handleMethod('messages.getDialogs', {});

      expect(result.dialogs).toEqual([]);
      expect(result.users).toEqual([]);
      expect(result.count).toBe(0);
    });

    it('getDialogs keeps a real peer but drops the self:self one', async () => {
      mockStore.getAllConversationIds.mockResolvedValue([SELF_CONV_ID, CONVERSATION_ID]);
      mockStore.getMessages.mockImplementation(async (convId: string) =>
        convId === SELF_CONV_ID ? [selfMessage] : [mockMessage]
      );

      const result = await server.handleMethod('messages.getDialogs', {});

      expect(result.dialogs.length).toBe(1);
      expect(result.users.length).toBe(1);
    });

    it('searchMessages does not return self:self matches', async () => {
      mockStore.getAllConversationIds.mockResolvedValue([SELF_CONV_ID]);
      mockStore.getMessages.mockResolvedValue([selfMessage]);

      const result = await server.handleMethod('messages.search', {q: 'hello'});

      expect(result.messages).toEqual([]);
      expect(result.users).toEqual([]);
    });

    it('getContacts does not list the user as their own contact', async () => {
      mockStore.getAllConversationIds.mockResolvedValue([SELF_CONV_ID]);
      mockStore.getMessages.mockResolvedValue([selfMessage]);

      const result = await server.handleMethod('contacts.getContacts', {});

      expect(result.contacts).toEqual([]);
      expect(result.users).toEqual([]);
    });
  });

  // ─── users.getFullUser ────────────────────────────────────────────

  describe('users.getFullUser', () => {
    it('returns userFull shape', async () => {
      const result = await server.handleMethod('users.getFullUser', {
        id: {user_id: PEER_ID}
      });

      expect(result._).toBe('users.userFull');
      expect(Array.isArray(result.users)).toBe(true);
      expect(result.full_user._).toBe('userFull');
    });

    it('emits bot_info + the bot flag when the cached kind-0 advertises commands', async () => {
      loadCachedPeerProfileMock.mockReturnValueOnce({
        profile: {
          bot: true,
          commands: [
            {command: 'help', description: 'Show this command list'},
            {command: 'stop', description: 'Abort the current turn'}
          ]
        },
        created_at: 100
      });

      const result = await server.handleMethod('users.getFullUser', {
        id: {user_id: PEER_ID}
      });

      // User flagged as a bot → isBot true → the "/" command menu unlocks.
      expect(result.users[0].pFlags.bot).toBe(true);
      // A single botInfo (Telegram shape) carrying the advertised commands.
      const botInfo = result.full_user.bot_info;
      expect(botInfo._).toBe('botInfo');
      expect(botInfo.commands[0]._).toBe('botCommand');
      expect(botInfo.commands.map((c: any) => c.command)).toEqual(['help', 'stop']);
    });

    it('omits bot_info + the bot flag for a non-bot profile', async () => {
      loadCachedPeerProfileMock.mockReturnValueOnce({
        profile: {about: 'just a person'},
        created_at: 100
      });

      const result = await server.handleMethod('users.getFullUser', {
        id: {user_id: PEER_ID}
      });

      expect(result.users[0].pFlags.bot).toBeUndefined();
      expect(result.full_user.bot_info).toBeUndefined();
      expect(result.full_user.about).toBe('just a person');
    });

    it('returns a valid empty botInfo for a bot with no commands (no crash path)', async () => {
      // The bot flag is set but the kind-0 advertises no commands. bot_info must
      // still be a real botInfo (never undefined) so the upstream
      // processPeerFullForCommands' `[].concat(full.bot_info)` doesn't crash.
      loadCachedPeerProfileMock.mockReturnValueOnce({
        profile: {bot: true},
        created_at: 100
      });

      const result = await server.handleMethod('users.getFullUser', {
        id: {user_id: PEER_ID}
      });

      expect(result.users[0].pFlags.bot).toBe(true);
      expect(result.full_user.bot_info._).toBe('botInfo');
      expect(result.full_user.bot_info.commands).toEqual([]);
    });

    it('drops malformed command names from a hostile kind-0', async () => {
      loadCachedPeerProfileMock.mockReturnValueOnce({
        profile: {
          bot: true,
          commands: [
            {command: 'help', description: 'ok'},
            {command: 'has space', description: 'bad name'},
            {command: 'x'.repeat(40), description: 'too long'},
            {command: 'rm-rf', description: 'dash not allowed'},
            {command: 'status', description: 'ok'}
          ]
        },
        created_at: 100
      });

      const result = await server.handleMethod('users.getFullUser', {
        id: {user_id: PEER_ID}
      });

      // Only the well-formed names survive.
      expect(result.full_user.bot_info.commands.map((c: any) => c.command)).toEqual(['help', 'status']);
    });
  });

  // ─── Write path ───────────────────────────────────────────────────

  describe('messages.sendMessage', () => {
    const mockChatAPI = {
      getActivePeer: vi.fn().mockReturnValue('differentPeer'),
      connect: vi.fn().mockResolvedValue(undefined),
      allocateMessageId: vi.fn().mockReturnValue('eventId123'),
      sendText: vi.fn().mockResolvedValue('eventId123')
    };

    beforeEach(() => {
      server.setChatAPI(mockChatAPI);
      mockChatAPI.getActivePeer.mockReturnValue('differentPeer');
      mockChatAPI.connect.mockResolvedValue(undefined);
      mockChatAPI.allocateMessageId.mockReturnValue('eventId123');
      mockChatAPI.sendText.mockResolvedValue('eventId123');

      mockStore.saveMessage = vi.fn().mockResolvedValue(undefined);
      mockStore.getConversationId = vi.fn((a: string, b: string) => [a, b].sort().join(':'));
    });

    it('calls chatAPI.sendText and returns updates shape', async () => {
      const result = await server.handleMethod('messages.sendMessage', {
        peer: {user_id: PEER_ID},
        message: 'hello there',
        random_id: BigInt(42)
      });

      expect(result._).toBe('updates');
      // VMT passes twebPeerId so the initial ChatAPI IDB row already carries
      // it — closes FIND-e49755c1 (mirror/IDB drift).
      expect(mockChatAPI.sendText).toHaveBeenCalledWith('hello there', expect.objectContaining({twebPeerId: expect.any(Number)}));
      // Source returns emptyUpdates — Worker's P2P shortcut in
      // appMessagesManager handles the pending-to-sent transition
      // instead of relying on updateNewMessage from the server.
      expect(Array.isArray(result.updates)).toBe(true);
    });

    // Persistence is now ChatAPI's responsibility — VMT delegates the row
    // save entirely (production: chat-api.ts:621-635 keys by `eventId =
    // publishedRumorId`). The previous "VMT writes a second row with
    // eventId = chat-XXX-N" path was the source of FIND-4e18d35d's recurrent
    // strfry rejection; removing it is the fix. This test now just asserts
    // the delegation contract: `chatAPI.sendText` receives the same content
    // and a `twebPeerId` so its save can land the full identity triple.
    it('delegates persistence to chatAPI.sendText (no direct store write from VMT)', async () => {
      await server.handleMethod('messages.sendMessage', {
        peer: {user_id: PEER_ID},
        message: 'persist me',
        random_id: BigInt(1)
      });

      expect(mockChatAPI.sendText).toHaveBeenCalledWith(
        'persist me',
        expect.objectContaining({twebPeerId: expect.any(Number), timestampSec: expect.any(Number)})
      );
      expect(mockStore.saveMessage).not.toHaveBeenCalled();
    });

    it('connects to peer if not already active', async () => {
      mockChatAPI.getActivePeer.mockReturnValue('someOtherPeer');
      await server.handleMethod('messages.sendMessage', {
        peer: {user_id: PEER_ID},
        message: 'test'
      });

      expect(mockChatAPI.connect).toHaveBeenCalledWith(PEER_PUBKEY);
    });

    it('skips connect if peer already active', async () => {
      mockChatAPI.getActivePeer.mockReturnValue(PEER_PUBKEY);
      await server.handleMethod('messages.sendMessage', {
        peer: {user_id: PEER_ID},
        message: 'test'
      });

      expect(mockChatAPI.connect).not.toHaveBeenCalled();
    });

    it('returns empty updates when chatAPI is not set', async () => {
      const bareServer = new PhantomChatMTProtoServer();
      bareServer.setOwnPubkey(OWN_PUBKEY);
      // no setChatAPI call

      const result = await bareServer.handleMethod('messages.sendMessage', {
        peer: {user_id: PEER_ID},
        message: 'test'
      });

      expect(result._).toBe('updates');
      expect(result.updates).toEqual([]);
    });

    it('#292 review: an archived chat refuses to send behind the hidden composer', async () => {
      // The composer being display:none is presentation; this is the refusal.
      // A retry, a share-to-chat flow or a shortcut never passes that input,
      // so the gate has to live on the bridge every 1:1 send crosses.
      //
      // The stub is ASYNC on purpose: `rootScope.managers` is the PROXIED
      // AppManagers, so the real `getAnyDialog` always answers a Promise. A
      // plain-object stub here passed against a synchronous reader and pinned
      // the mock, not the behaviour (Kai, #292 review at b21b342).
      const rootScopeMod = await import('@lib/rootScope');
      const scope = rootScopeMod.default as any;
      scope.managers = {dialogsStorage: {getAnyDialog: async() => ({_: 'dialog', peerId: PEER_ID, folder_id: 1})}};
      try {
        const result = await server.handleMethod('messages.sendMessage', {
          peer: {user_id: PEER_ID},
          message: 'into the archive'
        });

        expect(result._).toBe('updates');
        expect(result.updates).toEqual([]);
        expect(mockChatAPI.sendText).not.toHaveBeenCalled();
      } finally {
        delete scope.managers;
      }
    });

    it('#292 review: an unarchived chat still sends', async () => {
      const rootScopeMod = await import('@lib/rootScope');
      const scope = rootScopeMod.default as any;
      scope.managers = {dialogsStorage: {getAnyDialog: async() => ({_: 'dialog', peerId: PEER_ID, folder_id: 0})}};
      try {
        await server.handleMethod('messages.sendMessage', {
          peer: {user_id: PEER_ID},
          message: 'live again'
        });

        expect(mockChatAPI.sendText).toHaveBeenCalled();
      } finally {
        delete scope.managers;
      }
    });

    it('#292 review: an archived chat also refuses MEDIA (same gate, promise-aware)', async () => {
      // Text-only refusal was the original hole; both paths now read the same
      // async helper, so a drop / queued upload / attach cannot post media
      // into an archived 1:1 chat behind the hidden composer.
      const rootScopeMod = await import('@lib/rootScope');
      const scope = rootScopeMod.default as any;
      scope.managers = {dialogsStorage: {getAnyDialog: async() => ({_: 'dialog', peerId: PEER_ID, folder_id: 1})}};
      try {
        const result = await server.handleMethod('phantomchatSendFile', {
          peerId: PEER_ID,
          type: 'image',
          blob: new Blob(['x'], {type: 'image/png'})
        });

        expect(result._).toBe('updates');
        expect(result.updates).toEqual([]);
      } finally {
        delete scope.managers;
      }
    });

    describe('#418 voice waveform leaves the send path as base64', () => {
      // The recorder hands a Uint8Array over the bridge. JSON.stringify turns
      // that into {"0":n,...}, which every receiver's string guard drops.
      const RAW = new Uint8Array([0, 31, 7, 255, 128]);
      const B64 = btoa(String.fromCharCode(...RAW));

      beforeEach(() => {
        (mockChatAPI as any).relayPool = {getPrivateKey: () => new Uint8Array(32).fill(1)};
      });

      it('1:1: the orchestrator receives the base64 string, not the raw bytes', async () => {
        mockSendFileViaPhantomChat.mockClear();
        await server.handleMethod('phantomchatSendFile', {
          peerId: PEER_ID,
          type: 'voice',
          tempMid: 1,
          duration: 2,
          waveform: RAW,
          blob: new Blob(['x'], {type: 'audio/ogg'})
        });

        expect(mockSendFileViaPhantomChat).toHaveBeenCalledTimes(1);
        expect(mockSendFileViaPhantomChat.mock.calls[0][1].waveform).toBe(B64);
      });

      it('group: the wire/store value (also fed to the bubble) is the base64 string', async () => {
        const GROUP_PEER = -(2 * 10 ** 15 + 42);
        mockGroupStore.getByPeerId.mockResolvedValue({groupId: 'g1', peerId: GROUP_PEER});
        const bubble = vi.spyOn(server, 'injectOutgoingBubble').mockResolvedValue(undefined);
        if(typeof URL.createObjectURL !== 'function') (URL as any).createObjectURL = () => 'blob:test';
        await server.handleMethod('phantomchatSendFile', {
          peerId: GROUP_PEER,
          type: 'voice',
          tempMid: 2,
          duration: 2,
          waveform: RAW,
          blob: new Blob(['x'], {type: 'audio/ogg'})
        });

        expect(bubble).toHaveBeenCalledTimes(1);
        expect((bubble.mock.calls[0][0] as any).media.waveform).toBe(B64);
      });
    });

    it('returns empty updates when ownPubkey is not set', async () => {
      const bareServer = new PhantomChatMTProtoServer();
      bareServer.setChatAPI(mockChatAPI);
      // no setOwnPubkey call

      const result = await bareServer.handleMethod('messages.sendMessage', {
        peer: {user_id: PEER_ID},
        message: 'test'
      });

      expect(result._).toBe('updates');
      expect(result.updates).toEqual([]);
    });

    describe('reply_to plumbing', () => {
      it('extracts reply_to.reply_to_msg_id, resolves eventId via getByMid, and forwards as replyTo', async () => {
        mockStore.getByMid.mockResolvedValue({
          ...mockMessage,
          mid: 555,
          eventId: 'rumor-original-evt-hex'
        });

        await server.handleMethod('messages.sendMessage', {
          peer: {user_id: PEER_ID},
          message: 'this is a reply',
          reply_to: {_: 'inputReplyToMessage', reply_to_msg_id: 555}
        });

        expect(mockStore.getByMid).toHaveBeenCalledWith(555);
        expect(mockChatAPI.sendText).toHaveBeenCalledWith(
          'this is a reply',
          expect.objectContaining({
            replyTo: {eventId: 'rumor-original-evt-hex'}
          })
        );
      });

      it('does NOT pass replyTo when reply_to is absent on the request', async () => {
        await server.handleMethod('messages.sendMessage', {
          peer: {user_id: PEER_ID},
          message: 'plain message'
        });

        const opts = mockChatAPI.sendText.mock.calls[0][1];
        expect(opts.replyTo).toBeUndefined();
      });

      it('still sends the message when reply_to mid lookup fails', async () => {
        mockStore.getByMid.mockResolvedValue(null);

        await server.handleMethod('messages.sendMessage', {
          peer: {user_id: PEER_ID},
          message: 'reply with broken target',
          reply_to: {_: 'inputReplyToMessage', reply_to_msg_id: 999}
        });

        expect(mockChatAPI.sendText).toHaveBeenCalled();
        const opts = mockChatAPI.sendText.mock.calls[0][1];
        expect(opts.replyTo).toBeUndefined();
      });
    });
  });

  describe('messages.sendMedia', () => {
    it('returns updates shape (delegates to sendMessage with caption)', async () => {
      const mockChatAPI = {
        getActivePeer: vi.fn().mockReturnValue('differentPeer'),
        connect: vi.fn().mockResolvedValue(undefined),
        sendText: vi.fn().mockResolvedValue('mediaEventId')
      };
      server.setChatAPI(mockChatAPI);

      mockStore.saveMessage = vi.fn().mockResolvedValue(undefined);
      mockStore.getConversationId = vi.fn((a: string, b: string) => [a, b].sort().join(':'));

      const result = await server.handleMethod('messages.sendMedia', {
        peer: {user_id: PEER_ID},
        message: 'a caption'
      });

      expect(result._).toBe('updates');
      expect(Array.isArray(result.updates)).toBe(true);
    });
  });

  describe('messages.deleteMessages', () => {
    it('returns affectedMessages with correct pts_count', async () => {
      const result = await server.handleMethod('messages.deleteMessages', {
        id: [101, 102, 103]
      });

      expect(result._).toBe('messages.affectedMessages');
      // FIND-0ed3a22c: pts is now monotonic (allocatePts increments by
      // pts_count); hard-coding to 1 collided with apiUpdatesManager's
      // initial curState.pts=1 and dropped the update as duplicate.
      expect(result.pts).toBeGreaterThan(0);
      expect(result.pts_count).toBe(3);
    });

    it('returns pts_count 0 when id is missing', async () => {
      const result = await server.handleMethod('messages.deleteMessages', {});

      expect(result._).toBe('messages.affectedMessages');
      expect(result.pts_count).toBe(0);
    });

    it('returns monotonically increasing pts across calls (FIND-0ed3a22c)', async () => {
      const a = await server.handleMethod('messages.deleteMessages', {id: [1, 2]});
      const b = await server.handleMethod('messages.deleteMessages', {id: [3]});
      const c = await server.handleMethod('messages.deleteMessages', {id: [4, 5, 6]});
      expect(b.pts).toBeGreaterThan(a.pts);
      expect(c.pts).toBeGreaterThan(b.pts);
      // pts_count: 0 calls share the previous pts (no event delivered).
      const d = await server.handleMethod('messages.deleteMessages', {});
      expect(d.pts).toBe(c.pts);
    });

    it('seedPts lifts nextPts above persisted high-water-mark (FIND-0ed3a22c persistence regression)', async () => {
      // Simulate a returning user: apiUpdatesManager has restored
      // curState.pts = 100 from disk. A fresh VMT instance starts at
      // nextPts = 1; without the seed it would allocate pts <= 100 and
      // every update gets dropped as duplicate.
      const fresh = new PhantomChatMTProtoServer();
      fresh.seedPts(100);
      const r = await fresh.handleMethod('messages.deleteMessages', {id: [9, 8, 7]});
      expect(r.pts).toBeGreaterThan(100);
      expect(r.pts_count).toBe(3);
    });

    it('seedPts is monotonic-only (lower values do not regress the counter)', async () => {
      const fresh = new PhantomChatMTProtoServer();
      fresh.seedPts(50);
      const r1 = await fresh.handleMethod('messages.deleteMessages', {id: [1]});
      const ptsAfter = r1.pts; // 51
      // A late seed with a smaller value (e.g. stale state read) must NOT
      // pull nextPts back below the live counter.
      fresh.seedPts(10);
      const r2 = await fresh.handleMethod('messages.deleteMessages', {id: [2]});
      expect(r2.pts).toBeGreaterThan(ptsAfter);
    });

    it('seedPts ignores non-finite or undefined values', async () => {
      const fresh = new PhantomChatMTProtoServer();
      fresh.seedPts(undefined as unknown as number);
      fresh.seedPts(NaN);
      fresh.seedPts(-1);  // monotonic-only also rejects negatives
      const r = await fresh.handleMethod('messages.deleteMessages', {id: [1]});
      expect(r.pts).toBeGreaterThan(0);
      expect(r.pts).toBeLessThan(10); // proves we didn't accidentally jump
    });

    describe('revoke=true (delete-for-everyone)', () => {
      const publishMessageDeletions = vi.fn().mockResolvedValue(undefined);

      beforeEach(() => {
        publishMessageDeletions.mockClear();
        server.setChatAPI({
          getActivePeer: vi.fn().mockReturnValue(PEER_PUBKEY),
          connect: vi.fn().mockResolvedValue(undefined),
          sendText: vi.fn().mockResolvedValue('eventId'),
          publishMessageDeletions
        });
        mockStore.deleteByMid.mockResolvedValue(undefined);
        mockStore.getByMid.mockResolvedValue({
          ...mockMessage,
          eventId: 'rumor-evt-A'
        });
        mockGetPubkey.mockResolvedValue(PEER_PUBKEY);
      });

      it('publishes per-message deletions to peer when revoke=true', async () => {
        await server.handleMethod('messages.deleteMessages', {
          id: [MID],
          revoke: true
        });

        // Wait a microtask cycle for the fire-and-forget publish chain.
        await new Promise((r) => setTimeout(r, 0));

        expect(publishMessageDeletions).toHaveBeenCalledTimes(1);
        const [eventIds, peerPubkey] = publishMessageDeletions.mock.calls[0];
        expect(eventIds).toEqual(['rumor-evt-A']);
        expect(peerPubkey).toBe(PEER_PUBKEY);
      });

      it('does NOT publish when revoke is false (Local-only delete)', async () => {
        await server.handleMethod('messages.deleteMessages', {
          id: [MID],
          revoke: false
        });

        await new Promise((r) => setTimeout(r, 0));
        expect(publishMessageDeletions).not.toHaveBeenCalled();
      });

      it('still removes from local store even when publish path is unavailable', async () => {
        server.setChatAPI(null);
        await server.handleMethod('messages.deleteMessages', {
          id: [MID],
          revoke: true
        });

        expect(mockStore.deleteByMid).toHaveBeenCalledWith(MID);
        expect(publishMessageDeletions).not.toHaveBeenCalled();
      });

      it('skips eventIds for mids with missing rows', async () => {
        mockStore.getByMid
        .mockResolvedValueOnce({...mockMessage, eventId: 'rumor-evt-1'})
        .mockResolvedValueOnce(null);

        await server.handleMethod('messages.deleteMessages', {
          id: [MID, MID + 1],
          revoke: true
        });

        await new Promise((r) => setTimeout(r, 0));
        const [eventIds] = publishMessageDeletions.mock.calls[0];
        expect(eventIds).toEqual(['rumor-evt-1']);
      });
    });
  });

  describe('messages.deleteHistory', () => {
    beforeEach(() => {
      mockStore.deleteMessages.mockResolvedValue(undefined);
    });

    it('wipes the conversation in message-store for a 1:1 peer', async () => {
      const result = await server.handleMethod('messages.deleteHistory', {
        peer: {user_id: PEER_ID},
        max_id: 0
      });

      expect(result._).toBe('messages.affectedHistory');
      expect(result.offset).toBe(0);
      expect(mockStore.deleteMessages).toHaveBeenCalledWith(CONVERSATION_ID);
      // Deletion watermark recorded so relay replays can't boomerang the chat.
      expect(mockStore.setTombstone).toHaveBeenCalledWith(CONVERSATION_ID, expect.any(Number), expect.any(Array));
      // Brutal delete: the tombstone (the final word) lands BEFORE the wipe.
      expect(mockStore.setTombstone.mock.invocationCallOrder[0]).toBeLessThan(mockStore.deleteMessages.mock.invocationCallOrder[0]);
    });

    it('resolves an ORPHAN chat (rows, no mapping) by hashing its peer — Delete chat never silently no-ops', async() => {
      // The bounce-back: a chat on screen whose mapping is gone (contact
      // deleted elsewhere, mapping re-creation suppressed). getDialogs hashes
      // the pubkey to a peerId; deleteHistory must resolve it the same way.
      mockGetPubkey.mockResolvedValueOnce(null);
      mockStore.getAllConversationIds.mockResolvedValueOnce([CONVERSATION_ID]);
      await server.handleMethod('messages.deleteHistory', {peer: {user_id: PEER_ID}, max_id: 0});
      expect(mockStore.setTombstone).toHaveBeenCalledWith(CONVERSATION_ID, expect.any(Number), expect.any(Array));
      expect(mockStore.deleteMessages).toHaveBeenCalledWith(CONVERSATION_ID);
    });

    it('fails LOUD when the tombstone cannot be written (never a fake success)', async() => {
      mockStore.setTombstone.mockRejectedValueOnce(new Error('idb down'));
      await expect(server.handleMethod('messages.deleteHistory', {peer: {user_id: PEER_ID}, max_id: 0})).rejects.toThrow('idb down');
    });

    it('does not call deleteMessages when peer pubkey cannot be resolved', async () => {
      mockGetPubkey.mockResolvedValueOnce(null);

      const result = await server.handleMethod('messages.deleteHistory', {
        peer: {user_id: 999999},
        max_id: 0
      });

      expect(result._).toBe('messages.affectedHistory');
      expect(result.offset).toBe(0);
      expect(mockStore.deleteMessages).not.toHaveBeenCalled();
    });

    it('returns affectedHistory when peer is missing', async () => {
      const result = await server.handleMethod('messages.deleteHistory', {});

      expect(result._).toBe('messages.affectedHistory');
      expect(mockStore.deleteMessages).not.toHaveBeenCalled();
    });
  });

  describe('channels.deleteHistory', () => {
    it('returns truthy and is a no-op for unknown groups', async () => {
      mockStore.deleteMessages.mockResolvedValue(undefined);

      const result = await server.handleMethod('channels.deleteHistory', {
        channel: {channel_id: 42},
        max_id: 0
      });

      expect(result).toBe(true);
      expect(mockStore.deleteMessages).not.toHaveBeenCalled();
    });
  });

  describe('contacts.deleteContacts', () => {
    beforeEach(() => {
      mockStore.deleteMessages.mockResolvedValue(undefined);
      mockStore.setTombstone.mockResolvedValue(undefined);
      mockDispatchEvent.mockClear();
      mockRemoveMapping.mockClear();
      mockRemoveMapping.mockResolvedValue(undefined);
    });

    it('removes the peer from virtual-peers-db so it cannot re-appear in Contacts (delete-boomerang)', async () => {
      const result = await server.handleMethod('contacts.deleteContacts', {
        id: [{_: 'inputUser', user_id: PEER_ID, access_hash: 0}]
      });

      expect(result._).toBe('updates');
      // The tombstone alone is not enough — Contacts re-enumerates from
      // getAllMappings(), so the mapping itself must be dropped.
      expect(mockRemoveMapping).toHaveBeenCalledWith(PEER_PUBKEY);
    });

    it('wipes + tombstones the conversation for each deleted contact', async () => {
      const result = await server.handleMethod('contacts.deleteContacts', {
        id: [{_: 'inputUser', user_id: PEER_ID, access_hash: 0}]
      });

      // Returns an updates envelope (not the old silent fallback `true`).
      expect(result._).toBe('updates');
      expect(mockStore.deleteMessages).toHaveBeenCalledWith(CONVERSATION_ID);
      expect(mockStore.setTombstone).toHaveBeenCalledWith(CONVERSATION_ID, expect.any(Number), expect.any(Array));
      // Brutal delete: the tombstone (the final word) lands BEFORE the wipe.
      expect(mockStore.setTombstone.mock.invocationCallOrder[0]).toBeLessThan(mockStore.deleteMessages.mock.invocationCallOrder[0]);
      // Dispatches the dialog-drop event so the chat list removes the dialog.
      expect(mockDispatchEvent).toHaveBeenCalledWith(
        'phantomchat_conversation_deleted',
        expect.objectContaining({peerPubkey: PEER_PUBKEY, conversationId: CONVERSATION_ID})
      );
    });

    it('is a safe no-op when no ids are supplied', async () => {
      const result = await server.handleMethod('contacts.deleteContacts', {id: []});

      expect(result._).toBe('updates');
      expect(mockStore.deleteMessages).not.toHaveBeenCalled();
      expect(mockStore.setTombstone).not.toHaveBeenCalled();
    });

    it('skips a contact whose pubkey cannot be resolved', async () => {
      mockGetPubkey.mockResolvedValueOnce(null);

      const result = await server.handleMethod('contacts.deleteContacts', {
        id: [{_: 'inputUser', user_id: 999999, access_hash: 0}]
      });

      expect(result._).toBe('updates');
      expect(mockStore.deleteMessages).not.toHaveBeenCalled();
      expect(mockStore.setTombstone).not.toHaveBeenCalled();
    });
  });

  describe('messages.readHistory', () => {
    it('returns affectedMessages with pts_count 0', async () => {
      const result = await server.handleMethod('messages.readHistory', {
        peer: {user_id: PEER_ID},
        max_id: 9999
      });

      expect(result._).toBe('messages.affectedMessages');
      expect(result.pts).toBe(1);
      expect(result.pts_count).toBe(0);
    });

    it('advances the read cursor via setReadCursor', async () => {
      await server.handleMethod('messages.readHistory', {
        peer: {user_id: PEER_ID},
        max_id: 42
      });

      expect(mockStore.setReadCursor).toHaveBeenCalledWith(CONVERSATION_ID, 42);
    });

    it('persists full group mids under the canonical conversation key', async() => {
      const peerId = -8_000_000_000_000_001;
      const mid = 1_793_543_210_123_456;
      mockGroupStore.getByPeerId.mockResolvedValueOnce({groupId: 'read-group'});
      await server.handleMethod('messages.readHistory', {peer: {chat_id: -peerId}, max_id: mid});
      expect(mockStore.setReadCursor).toHaveBeenCalledWith('group:read-group', mid);
      expect(mockGetPubkey).not.toHaveBeenCalled();
      expect(mockApplyReadState).toHaveBeenCalledWith(peerId);
    });

    it('refreshes the main-thread counter after persisting a direct-chat read', async() => {
      const mid = 1_793_543_210_123_456;
      await server.handleMethod('messages.readHistory', {peer: {user_id: PEER_ID}, max_id: mid});
      expect(mockStore.setReadCursor).toHaveBeenCalledWith(CONVERSATION_ID, mid);
      expect(mockApplyReadState).toHaveBeenCalledWith(PEER_ID);
      expect(mockStore.setReadCursor.mock.invocationCallOrder[0]).toBeLessThan(mockApplyReadState.mock.invocationCallOrder[0]);
    });

    it('avoids re-counting the conversation when the receive counter is already zero', async() => {
      mockUnreadForPeer.mockReturnValueOnce(0);
      await server.handleMethod('messages.readHistory', {peer: {user_id: PEER_ID}, max_id: 42});
      expect(mockStore.setReadCursor).toHaveBeenCalledWith(CONVERSATION_ID, 42);
      expect(mockApplyReadState).not.toHaveBeenCalled();
    });

    it('is a no-op when max_id is 0', async () => {
      await server.handleMethod('messages.readHistory', {
        peer: {user_id: PEER_ID},
        max_id: 0
      });

      expect(mockStore.setReadCursor).not.toHaveBeenCalled();
    });

    it('is a no-op when peer cannot be resolved', async () => {
      mockGetPubkey.mockResolvedValueOnce(null);
      await server.handleMethod('messages.readHistory', {
        peer: {user_id: 999999},
        max_id: 42
      });

      expect(mockStore.setReadCursor).not.toHaveBeenCalled();
    });

    it('round-trip: getDialogs reports unread=3, then readHistory clears, getDialogs reports 1', async () => {
      mockStore.countUnread.mockResolvedValueOnce(3);
      const before = await server.handleMethod('messages.getDialogs', {});
      expect(before.dialogs[0].unread_count).toBe(3);

      await server.handleMethod('messages.readHistory', {
        peer: {user_id: PEER_ID},
        max_id: MID - 1
      });
      expect(mockStore.setReadCursor).toHaveBeenCalledWith(CONVERSATION_ID, MID - 1);

      mockStore.countUnread.mockResolvedValueOnce(1);
      const after = await server.handleMethod('messages.getDialogs', {});
      expect(after.dialogs[0].unread_count).toBe(1);
    });
  });

  // ─── Privacy ──────────────────────────────────────────────────────
  // WAVE 8 preventive fix: account.setPrivacy/getPrivacy now persist to
  // localStorage so the toggle round-trips across reload. Was a silent-
  // noop trap (the audit's #1 ranked candidate to surface as FIND-* HIGH
  // in the next explorer run).

  describe('account.setPrivacy + account.getPrivacy round-trip', () => {
    beforeEach(() => {
      if(typeof localStorage !== 'undefined') localStorage.clear();
    });

    it('getPrivacy returns allowAll fallback when no entry stored', async () => {
      const result = await server.handleMethod('account.getPrivacy', {
        key: {_: 'inputPrivacyKeyStatusTimestamp'}
      });

      expect(result._).toBe('account.privacyRules');
      expect(result.rules).toEqual([{_: 'privacyValueAllowAll'}]);
    });

    it('setPrivacy persists rules and returns the response shape tweb expects', async () => {
      const result = await server.handleMethod('account.setPrivacy', {
        key: {_: 'inputPrivacyKeyStatusTimestamp'},
        rules: [{_: 'inputPrivacyValueDisallowAll'}]
      });

      // Tweb's caller does .then(privacyRules => saveApiUsers(privacyRules.users))
      // so the response MUST have users + chats arrays.
      expect(result._).toBe('account.privacyRules');
      expect(Array.isArray(result.users)).toBe(true);
      expect(Array.isArray(result.chats)).toBe(true);
      // setPrivacy converts inputPrivacyValue* → privacyValue* in the response
      expect(result.rules[0]._).toBe('privacyValueDisallowAll');
    });

    it('round-trips: getPrivacy returns rules previously stored by setPrivacy', async () => {
      await server.handleMethod('account.setPrivacy', {
        key: {_: 'inputPrivacyKeyStatusTimestamp'},
        rules: [{_: 'inputPrivacyValueDisallowAll'}]
      });

      const get = await server.handleMethod('account.getPrivacy', {
        key: {_: 'inputPrivacyKeyStatusTimestamp'}
      });

      expect(get.rules[0]._).toBe('privacyValueDisallowAll');
    });

    it('keys are scoped — setting one privacy key does not affect another', async () => {
      await server.handleMethod('account.setPrivacy', {
        key: {_: 'inputPrivacyKeyStatusTimestamp'},
        rules: [{_: 'inputPrivacyValueDisallowAll'}]
      });

      const otherKey = await server.handleMethod('account.getPrivacy', {
        key: {_: 'inputPrivacyKeyPhoneNumber'}
      });

      expect(otherKey.rules).toEqual([{_: 'privacyValueAllowAll'}]);
    });
  });

  // ─── Notify settings ──────────────────────────────────────────────
  // WU-1 #4: account.updateNotifySettings/getNotifySettings now persist
  // per-peer to localStorage. Previously updateNotifySettings fell through
  // fallback() (matched '.set' → returned true, dropping the mute) and
  // getNotifySettings returned a hardcoded static, so per-peer mute did
  // not survive reload.

  describe('account.updateNotifySettings + getNotifySettings round-trip (WU-1)', () => {
    const peer = {_: 'inputNotifyPeer', peer: {_: 'inputPeerUser', user_id: 777}};

    beforeEach(() => {
      if(typeof localStorage !== 'undefined') localStorage.clear();
    });

    it('getNotifySettings returns a peerNotifySettings shape when nothing stored', async () => {
      const r = await server.handleMethod('account.getNotifySettings', {peer});
      expect(r._).toBe('peerNotifySettings');
    });

    it('updateNotifySettings persists mute_until + silent and round-trips via getNotifySettings', async () => {
      await server.handleMethod('account.updateNotifySettings', {
        peer,
        settings: {_: 'inputPeerNotifySettings', mute_until: 2147483647, silent: true}
      });

      const r = await server.handleMethod('account.getNotifySettings', {peer});
      expect(r._).toBe('peerNotifySettings');
      expect(r.mute_until).toBe(2147483647);
      expect(r.silent).toBe(true);
    });

    it('is per-peer scoped — muting one peer does not mute another', async () => {
      await server.handleMethod('account.updateNotifySettings', {
        peer,
        settings: {_: 'inputPeerNotifySettings', mute_until: 2147483647}
      });

      const other = await server.handleMethod('account.getNotifySettings', {
        peer: {_: 'inputNotifyPeer', peer: {_: 'inputPeerUser', user_id: 888}}
      });
      expect(other.mute_until ?? 0).toBe(0);
    });
  });

  // ─── Fallback ─────────────────────────────────────────────────────

  describe('fallback', () => {
    it('unknown method returns {pFlags: {}}', async () => {
      const result = await server.handleMethod('unknown.method', {});

      expect(result).toEqual({pFlags: {}});
    });

    it('action methods return true — contains .set', async () => {
      // account.setPrivacy now has its own handler (WAVE 8 preventive fix
      // for the silent-noop trap). Use a different .set method to exercise
      // the fallback action-pattern path.
      const result = await server.handleMethod('account.setAccountTTL', {});

      expect(result).toBe(true);
    });

    it('action methods return true — contains .save', async () => {
      const result = await server.handleMethod('account.saveWallPaper', {});

      expect(result).toBe(true);
    });

    it('action methods return true — contains .delete', async () => {
      // contacts.deleteContacts now has a real handler (see deleteContacts
      // tests below); use another unhandled .delete method to exercise the
      // fallback pattern.
      const result = await server.handleMethod('messages.deleteScheduledMessages', {});

      expect(result).toBe(true);
    });

    it('action methods return true — contains .mark', async () => {
      const result = await server.handleMethod('messages.markDialogUnread', {});

      expect(result).toBe(true);
    });

    it('action methods return true — contains .toggle', async () => {
      const result = await server.handleMethod('channels.toggleForum', {});

      expect(result).toBe(true);
    });

    it('action methods return true — contains .block', async () => {
      const result = await server.handleMethod('contacts.block', {});

      expect(result).toBe(true);
    });

    it('action methods return true — contains .join', async () => {
      const result = await server.handleMethod('channels.joinChannel', {});

      expect(result).toBe(true);
    });

    // WU-1 #5: surface unhandled silent-noops in dev/explorer builds so a UI
    // action routed through an unimplemented action method doesn't disappear
    // unnoticed. Return value is unchanged (still true) — diagnostic only.
    it('warns (dev) on an unhandled action-pattern method while still returning true', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await server.handleMethod('channels.toggleForum', {});

      expect(result).toBe(true);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });

    it('does not warn for a known static method', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await server.handleMethod('updates.getState', {});

      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('warns at most once per distinct unhandled method', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await server.handleMethod('channels.toggleSlowMode', {});
      await server.handleMethod('channels.toggleSlowMode', {});

      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('updates.getState returns state shape', async () => {
      const result = await server.handleMethod('updates.getState', {});

      expect(result._).toBe('updates.state');
      expect(typeof result.pts).toBe('number');
    });

    it('updates.getDifference returns differenceEmpty', async () => {
      const result = await server.handleMethod('updates.getDifference', {});

      expect(result._).toBe('updates.differenceEmpty');
    });

    it('help.getConfig returns config shape', async () => {
      const result = await server.handleMethod('help.getConfig', {});

      expect(result._).toBe('config');
      expect(Array.isArray(result.dc_options)).toBe(true);
    });

    it('account.getNotifySettings returns peerNotifySettings', async () => {
      const result = await server.handleMethod('account.getNotifySettings', {});

      expect(result._).toBe('peerNotifySettings');
    });

    it('langpack.getDifference returns langPackDifference', async () => {
      const result = await server.handleMethod('langpack.getDifference', {});

      expect(result._).toBe('langPackDifference');
      expect(Array.isArray(result.strings)).toBe(true);
    });
  });
});

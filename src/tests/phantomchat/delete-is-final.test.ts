/**
 * DELETE IS FINAL — the principal's rule, pinned against every comeback route.
 *
 *  - Delete CHAT: the chat and its history are gone for good. Relay replays,
 *    replays carrying a forged/clock-ahead `created_at`, my other devices and
 *    a write racing the delete can never bring it back. Only a genuinely NEW
 *    message (newer, never-seen event id) may start a fresh chat.
 *  - Delete CONTACT (phantom or human): gone from the list AND blocked. Every
 *    DM, group invite, group message, phantom group request and Local tools
 *    call from it is dropped — local phantoms included — until the principal
 *    deliberately re-adds it, on this device or another.
 *
 * Real IndexedDB stores (fake-indexeddb), real receive path. If you add a new
 * route that can feed the chat list or the contact list, add it HERE; a route
 * that bypasses isContactDeleted / MessageStore.isTombstoned is a security
 * bug (spam and deleted phantoms bouncing back), not a cosmetic one.
 */
import 'fake-indexeddb/auto';
import '../setup';
import {beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const handleLocalToolsRumor = vi.fn(async() => {});
vi.mock('@lib/phantomchat/local-tools', () => ({handleLocalToolsRumor}));
const handleGroupRequestRumor = vi.fn(async() => {});
vi.mock('@lib/phantomchat/group-requests', () => ({handleGroupRequestRumor}));
const handleControlMessage = vi.fn();
const handleIncomingGroupMessage = vi.fn();
vi.mock('@lib/phantomchat/group-api', () => ({
  getGroupAPI: () => ({handleControlMessage, handleIncomingGroupMessage})
}));

const ME = '1'.repeat(64);
const SPAMMER = '2'.repeat(64);
const PHANTOM = '3'.repeat(64);
const FRIEND = '4'.repeat(64);
const GROUP_ID = 'a'.repeat(32);

const now = () => Math.floor(Date.now() / 1000);
let seq = 0;
const freshId = () => (++seq).toString(16).padStart(64, 'e');

function ctx() {
  const log: any = vi.fn();
  log.warn = vi.fn();
  log.error = vi.fn();
  return {ownId: ME, history: [] as any[], activePeer: null as string | null, deliveryTracker: null as null,
    offlineQueue: null as null, onMessage: vi.fn(), onEdit: vi.fn(), log, replay: vi.fn()};
}

const dm = (from: string, opts: {id?: string; ts?: number} = {}) => ({
  id: opts.id ?? freshId(), from, content: JSON.stringify({type: 'text', content: 'hi'}),
  timestamp: opts.ts ?? now(), tags: [] as string[][]
} as any);
const groupCreate = (from: string) => ({
  ...dm(from), content: JSON.stringify({type: 'group_create', groupId: GROUP_ID}), tags: [['control', 'true'], ['group', GROUP_ID]]
} as any);
const groupMsg = (from: string) => ({...dm(from), tags: [['group', GROUP_ID]]} as any);
const groupRequest = (from: string) => ({
  ...dm(from), content: JSON.stringify({type: 'phantomchat-group-request'}), tags: [['phantomchat-group-request', '1'], ['control', 'true']]
} as any);
const localTools = (from: string) => ({
  ...dm(from), content: JSON.stringify({type: 'phantomchat-local-tools'}), tags: [['phantomchat-local-tools', '1'], ['control', 'true']]
} as any);

let receive: typeof import('@lib/phantomchat/chat-api-receive');
let peers: typeof import('@lib/phantomchat/virtual-peers-db');
let gate: typeof import('@lib/phantomchat/sender-gate');
let ms: typeof import('@lib/phantomchat/message-store');

beforeAll(async() => {
  (globalThis as any).window = Object.assign((globalThis as any).window ?? {}, {__phantomchatOwnPubkey: ME});
  receive = await import('@lib/phantomchat/chat-api-receive');
  peers = await import('@lib/phantomchat/virtual-peers-db');
  gate = await import('@lib/phantomchat/sender-gate');
  ms = await import('@lib/phantomchat/message-store');
});

beforeEach(() => {
  handleLocalToolsRumor.mockClear();
  handleGroupRequestRumor.mockClear();
  handleControlMessage.mockClear();
  handleIncomingGroupMessage.mockClear();
});

describe('Delete CONTACT = gone and blocked until deliberately re-added', () => {
  beforeAll(async() => {
    await peers.recordDeletedPeer(SPAMMER, now() - 60);
  });

  it.each([
    ['a brand-new DM (newer than the delete)', () => dm(SPAMMER, {ts: now() + 5})],
    ['a group invite (group_create)', () => groupCreate(SPAMMER)],
    ['a message into a shared group', () => groupMsg(SPAMMER)],
    ['a phantom group request', () => groupRequest(SPAMMER)],
    ['a Local tools call', () => localTools(SPAMMER)]
  ])('drops %s', async(_label, make) => {
    const c = ctx();
    const res = await receive.handleRelayMessage(make(), c);
    expect(res).toEqual({action: 'skipped', reason: 'blocked'});
    expect(c.onMessage).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 5));
    expect(handleLocalToolsRumor).not.toHaveBeenCalled();
    expect(handleGroupRequestRumor).not.toHaveBeenCalled();
    expect(handleControlMessage).not.toHaveBeenCalled();
    expect(handleIncomingGroupMessage).not.toHaveBeenCalled();
  });

  it('a deleted LOCAL phantom gets no pass (the old bounce-back route)', async() => {
    gate.rememberLocalPhantom(PHANTOM);
    await peers.recordDeletedPeer(PHANTOM, now() - 60);
    const c = ctx();
    expect(await receive.handleRelayMessage(dm(PHANTOM, {ts: now() + 5}), c)).toEqual({action: 'skipped', reason: 'blocked'});
    expect(c.onMessage).not.toHaveBeenCalled();
  });

  it('local phantom adoption never re-adds a deleted phantom', async() => {
    const {adoptLocalPhantoms} = await import('@lib/phantomchat/local-phantoms');
    const addContact = vi.fn(async() => {});
    const res = await adoptLocalPhantoms({
      call: (async(method: string) => method === 'personas.list' ?
        {ok: true, value: ['ghost']} :
        {ok: true, value: {npub: 'npub-ghost', configured: true, allowedNpubs: ['npub-me']}}) as any,
      ownNpub: 'npub-me',
      decode: () => PHANTOM,
      hasContact: async() => false,
      deletedAt: (hex) => peers.getDeletedPeer(hex),
      recordedPersona: async() => undefined,
      recordPersona: async() => {},
      addContact
    });
    expect(res[0].outcome).toBe('deleted');
    expect(addContact).not.toHaveBeenCalled();
  });

  it('a delete learned from another device (contacts sync) blocks here too', async() => {
    await peers.recordDeletedPeer(FRIEND, now() - 10);
    expect(await peers.isContactDeleted(FRIEND)).toBe(true);
    expect(await receive.handleRelayMessage(dm(FRIEND), ctx())).toEqual({action: 'skipped', reason: 'blocked'});
  });

  it('survives a restart (cold cache reads the durable row)', async() => {
    peers.resetDeletedPeerCacheForTests();
    expect(await peers.isContactDeleted(SPAMMER)).toBe(true);
  });

  it('never re-creates the mapping through an automatic path', async() => {
    expect(await peers.storeMapping(SPAMMER, 1000000000000009, undefined, undefined, {allowTombstoned: true})).toBe(false);
    expect(await peers.getMapping(SPAMMER)).toBeUndefined();
  });

  it('isKnownContact is false for a deleted contact', async() => {
    const {getMessageRequestStore} = await import('@lib/phantomchat/message-requests');
    expect(await getMessageRequestStore().isKnownContact(SPAMMER)).toBe(false);
    expect(await getMessageRequestStore().isBlocked(SPAMMER)).toBe(true);
  });

  it('only a deliberate re-add (clears the durable row) unblocks', async() => {
    await peers.clearDeletedPeer(FRIEND);
    expect(await peers.isContactDeleted(FRIEND)).toBe(false);
    const res = await receive.handleRelayMessage(dm(FRIEND), ctx()).catch(() => ({action: 'error'}));
    expect(res).not.toEqual({action: 'skipped', reason: 'blocked'});
  });
});

describe('Delete CHAT = gone for good; only a genuinely new message starts a fresh chat', () => {
  const OLD = 'f'.repeat(64);
  let conv: string;
  let deletedAt: number;

  beforeAll(async() => {
    // FRIEND stays a contact: this is "Delete chat", not "Delete contact".
    expect(await peers.storeMapping(FRIEND, 1000000000000007, 'Friend', undefined, {deliberateAddAt: Date.now()})).toBe(true);
    const store = ms.getMessageStore();
    conv = store.getConversationId(ME, FRIEND);
    deletedAt = now() - 30;
    await store.saveMessage({eventId: OLD, conversationId: conv, senderPubkey: FRIEND, content: 'old', type: 'text',
      timestamp: deletedAt - 100, deliveryState: 'delivered', mid: 1, twebPeerId: 7, isOutgoing: false} as any);
    const ids = await store.getConversationEventIds(conv);
    await store.setTombstone(conv, deletedAt, ids);
    await store.deleteMessages(conv);
  });

  const row = (eventId: string, timestamp: number, mid: number) => ({eventId, conversationId: conv, senderPubkey: FRIEND,
    content: 'x', type: 'text', timestamp, deliveryState: 'delivered', mid, twebPeerId: 7, isOutgoing: false} as any);

  it('a relay replay (old created_at) is dropped on receive and at the store', async() => {
    const store = ms.getMessageStore();
    expect(await receive.handleRelayMessage(dm(FRIEND, {id: OLD, ts: deletedAt - 100}), ctx()))
    .toEqual({action: 'skipped', reason: 'tombstoned'});
    await store.saveMessage(row(OLD, deletedAt - 100, 2));
    expect(await store.getMessages(conv, 50)).toHaveLength(0);
  });

  it('a replay of a deleted event with a clock-ahead created_at is still dropped', async() => {
    const store = ms.getMessageStore();
    expect(await receive.handleRelayMessage(dm(FRIEND, {id: OLD, ts: now() + 60}), ctx()))
    .toEqual({action: 'skipped', reason: 'tombstoned'});
    await store.saveMessage(row(OLD, now() + 60, 3));
    expect(await store.getMessages(conv, 50)).toHaveLength(0);
  });

  it('a write that passed its gate before the delete is purged on read, never shown', async() => {
    const store = ms.getMessageStore();
    expect(await store.getMessages(conv, 50)).toHaveLength(0); // marks the conversation clean
    const spy = vi.spyOn(store, 'isTombstoned').mockResolvedValueOnce(false); // the racing write's stale gate
    await store.saveMessage(row(freshId(), deletedAt - 5, 4));
    spy.mockRestore();
    expect(await store.getMessages(conv, 50)).toHaveLength(0);
    expect((await store.getMessagesPage(conv, 50)).messages).toHaveLength(0);
  });

  it('a stale write from ANOTHER TAB cannot resurrect history after this tab purged (PR #520 review)', async() => {
    // Two MessageStore instances over the same IndexedDB = two tabs.
    const PEER = '6'.repeat(64);
    const tabA = ms.getMessageStore();
    const tabB = new ms.MessageStore();
    const conv2 = tabA.getConversationId(ME, PEER);
    const t0 = now() - 1000;
    await tabA.saveMessage({...row(freshId(), t0, 10), conversationId: conv2, senderPubkey: PEER});
    // Tab B's cached gate says "alive" and its write is paused right there.
    let release!: () => void;
    const paused = new Promise<boolean>((r) => { release = () => r(false); });
    const spy = vi.spyOn(tabB, 'isTombstoned').mockReturnValueOnce(paused);
    const late = tabB.saveMessage({...row(freshId(), t0 + 1, 11), conversationId: conv2, senderPubkey: PEER});
    // Tab A deletes the chat and reads it once (marks it purged).
    const del = now();
    await tabA.setTombstone(conv2, del, await tabA.getConversationEventIds(conv2));
    await tabA.deleteMessages(conv2);
    expect(await tabA.getMessages(conv2, 50)).toHaveLength(0);
    // Tab B's stale write now runs.
    release();
    await late;
    spy.mockRestore();
    expect(await tabA.getMessages(conv2, 50)).toHaveLength(0);
    expect((await tabA.getMessagesPage(conv2, 50)).messages).toHaveLength(0);
    expect(await tabB.getMessages(conv2, 50)).toHaveLength(0);
  });

  it('the delete survives a restart (cold cache)', async() => {
    const fresh = new ms.MessageStore();
    expect(await fresh.isTombstoned(conv, OLD, now() + 60)).toBe(true);
    expect(await fresh.isTombstoned(conv, freshId(), deletedAt - 1)).toBe(true);
  });

  it('a genuinely NEW message starts a fresh chat (old history stays gone)', async() => {
    const store = ms.getMessageStore();
    const id = freshId();
    await store.saveMessage(row(id, now() + 1, 5));
    const rows = await store.getMessages(conv, 50);
    expect(rows.map((r) => r.eventId)).toEqual([id]);
  });
});

describe('a delete that half-fails is still a block', () => {
  it('the block is recorded BEFORE the Local tools / persona cleanup, which may throw', async() => {
    const VICTIM = '5'.repeat(64);
    const {deleteP2PContact} = await import('@lib/phantomchat/provider-contacts');
    // local-tools is mocked without setPhantomLocalTools here, so forgetContact
    // throws — the stand-in for a persona that refuses to go.
    const deleteConversation = vi.fn(async() => {});
    await expect(deleteP2PContact(VICTIM, {deleteConversation}, undefined)).rejects.toThrow();
    expect(await peers.isContactDeleted(VICTIM)).toBe(true);
    expect(await receive.handleRelayMessage(dm(VICTIM), ctx())).toEqual({action: 'skipped', reason: 'blocked'});
  });
});

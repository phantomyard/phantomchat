/**
 * DELETE IS FINAL — group live-render route (companion to delete-is-final.test.ts).
 *
 * A deleted group's remembered event ids are dead whatever `created_at` the
 * sender's clock stamped on them. The store-level save gate already refused
 * such a replay, but handleGroupIncoming checked only the timestamp watermark
 * and went on to inject the bubble, update the dialog and bump unread
 * (PR #520 review, Kai). Real MessageStore over fake-indexeddb, real
 * handleGroupIncoming; only peer-id resolution and the UI bus are stubbed.
 */
import 'fake-indexeddb/auto';
import '../setup';
import {beforeAll, describe, expect, it, vi} from 'vitest';

if(!(Number.prototype as any).toPeerId) {
  (Number.prototype as any).toPeerId = function(isChat?: boolean) {
    return isChat ? -Math.abs(this as number) : Math.abs(this as number);
  };
}

const GROUP_ID = 'd3'.repeat(32);
const CONV = `group:${GROUP_ID}`;
const GROUP_PEER_ID = -7100000000000001;
const ME = '7'.repeat(64);
const SENDER = '8'.repeat(64);
const OLD_ID = 'ab'.repeat(32);

vi.mock('@lib/phantomchat/group-types', async() => {
  const actual = await vi.importActual<typeof import('@lib/phantomchat/group-types')>('@lib/phantomchat/group-types');
  return {...actual, groupIdToPeerId: vi.fn().mockResolvedValue(GROUP_PEER_ID)};
});

vi.mock('@lib/rootScope', () => ({
  default: {dispatchEvent: vi.fn(), dispatchEventSingle: vi.fn(), addEventListener: vi.fn(), managers: {}}
}));

let handleGroupIncoming: typeof import('@lib/phantomchat/phantomchat-groups-sync')['handleGroupIncoming'];
let store: import('@lib/phantomchat/message-store').MessageStore;
let deletedAt: number;
const now = () => Math.floor(Date.now() / 1000);

const rumor = (id: string, createdAt: number) => ({
  id, created_at: createdAt,
  content: JSON.stringify({id: `m-${id.slice(0, 6)}`, content: 'hi', type: 'text', timestamp: createdAt * 1000})
});

beforeAll(async() => {
  handleGroupIncoming = (await import('@lib/phantomchat/phantomchat-groups-sync')).handleGroupIncoming;
  store = (await import('@lib/phantomchat/message-store')).getMessageStore();
  deletedAt = now() - 30;
  await store.saveMessage({eventId: OLD_ID, conversationId: CONV, senderPubkey: SENDER, content: 'old', type: 'text',
    timestamp: deletedAt - 100, deliveryState: 'delivered', mid: 1, twebPeerId: GROUP_PEER_ID, isOutgoing: false} as any);
  await store.setTombstone(CONV, deletedAt, await store.getConversationEventIds(CONV));
  await store.deleteMessages(CONV);
});

describe('deleted group: a replayed event never renders', () => {
  it('a remembered deleted event id with a clock-ahead created_at is dropped before render', async() => {
    const dispatch = vi.fn();
    await handleGroupIncoming(ME, GROUP_ID, rumor(OLD_ID, now() + 30), SENDER, dispatch);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await store.getMessages(CONV, 50)).toHaveLength(0);
  });

  it('control: a genuinely new message after the delete still renders', async() => {
    const dispatch = vi.fn();
    await handleGroupIncoming(ME, GROUP_ID, rumor('cd'.repeat(32), now() + 1), SENDER, dispatch);
    expect(dispatch).toHaveBeenCalled();
  });
});

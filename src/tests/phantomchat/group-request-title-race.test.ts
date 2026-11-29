/**
 * Kai's #509 finding: a phantom's rename request is checked against a group
 * snapshot read BEFORE several async contact lookups. A person who renames the
 * session in that gap must keep their title: the "still automatic" check runs
 * again inside the store's serialized write (GroupStore.updateInfo), with the
 * real GroupAPI and a real (fake-indexeddb) store, not before it.
 */
import 'fake-indexeddb/auto';
import '../setup';
import '@helpers/peerIdPolyfill';
import {describe, it, expect, beforeEach, beforeAll, vi} from 'vitest';

const ADMIN = 'd'.repeat(64);
const ROBBIE = 'c'.repeat(64);
const GROUP_ID = 'abcdef0123456789abcdef0123456700';

const tombstones = vi.hoisted(() => new Map<string, number>());
const mockMsgStore = vi.hoisted(() => ({
  getTombstone: vi.fn(async(convId: string) => tombstones.get(convId) ?? 0),
  setTombstone: vi.fn(async(convId: string, at: number) => { tombstones.set(convId, at); }),
  clearTombstone: vi.fn(async(convId: string) => { tombstones.delete(convId); }),
  deleteMessages: vi.fn(async() => {}),
  getMessages: vi.fn(async(): Promise<any[]> => []),
  getByMid: vi.fn(async(): Promise<any> => null),
  getByEventId: vi.fn(async(): Promise<any> => null),
  hasSeenEventId: vi.fn((): boolean => false),
  saveMessage: vi.fn(async() => {}),
  setReadCursor: vi.fn(async() => {})
}));

vi.mock('@lib/phantomchat/message-store', () => ({getMessageStore: () => mockMsgStore}));
vi.mock('@lib/phantomchat/nostr-crypto', () => ({
  wrapGroupMessage: vi.fn().mockReturnValue([{id: 'w1', kind: 1059}]),
  createRumor: vi.fn().mockReturnValue({id: 'r', kind: 14, content: '', pubkey: '', created_at: 0, tags: []}),
  createSeal: vi.fn(), createGiftWrap: vi.fn()
}));
vi.mock('@lib/phantomchat/group-control-messages', () => ({
  isControlEvent: (rumor: {tags?: string[][]}) =>
    rumor.tags?.some((t: string[]) => t[0] === 'control' && t[1] === 'true') ?? false,
  getGroupIdFromRumor: (rumor: {tags?: string[][]}) => rumor.tags?.find((t: string[]) => t[0] === 'group')?.[1] ?? null,
  broadcastGroupControl: vi.fn((): any[] => []),
  wrapGroupControl: vi.fn(), unwrapGroupControl: vi.fn()
}));
vi.mock('@lib/rootScope', () => ({
  default: {dispatchEvent: vi.fn(), addEventListener: vi.fn(), managers: {dialogsStorage: {dropDialogOnDeletion: vi.fn()}}}
}));
vi.mock('@lib/logger', () => ({
  Logger: class {},
  logger: () => Object.assign((..._args: any[]) => {}, {warn: vi.fn(), error: vi.fn()})
}));

let GroupAPI: any;
let getGroupStore: any;
let renameSessionIfAutomatic: any;
let handleGroupRequest: any;

beforeAll(async() => {
  ({GroupAPI} = await import('@lib/phantomchat/group-api'));
  ({getGroupStore} = await import('@lib/phantomchat/group-store'));
  ({renameSessionIfAutomatic, handleGroupRequest} = await import('@lib/phantomchat/group-requests'));
});

const session = () => ({
  groupId: GROUP_ID, name: 'New session', kind: 'session', adminPubkey: ADMIN,
  members: [ADMIN, ROBBIE], peerId: -2000000000123, createdAt: Date.now(), updatedAt: Date.now()
});

let api: any;
beforeEach(async() => {
  localStorage.clear();
  const store = getGroupStore();
  for(const record of await store.getAll()) await store.delete(record.groupId);
  await store.save(session());
  api = new GroupAPI(ADMIN, new Uint8Array(32).fill(1), async() => {}, vi.fn());
});

describe('a phantom rename never overwrites a title a person just chose', () => {
  it('a person renaming during the request lookups keeps their title', async() => {
    let release!: () => void;
    const lookup = new Promise<void>((r) => release = r);
    const deps = {
      ownPubkey: ADMIN,
      getGroup: (id: string) => getGroupStore().get(id),
      // The person renames while the request is still resolving contacts.
      isContact: async() => {
        await lookup;
        return true;
      },
      kindOf: async() => 'phantom',
      listContacts: async(): Promise<any[]> => [],
      isBlocked: async() => false,
      addMember: vi.fn(), removeMember: vi.fn(),
      renameSession: (id: string, name: string, expected: string) => renameSessionIfAutomatic(api, id, name, expected),
      reply: async() => {}
    };
    const pending = handleGroupRequest({
      from: ROBBIE, timestamp: Math.floor(Date.now() / 1000),
      content: JSON.stringify({t: 'request', requestId: 'race1', action: 'rename', groupId: GROUP_ID, name: 'Phantom title'})
    }, deps);
    await new Promise((r) => setTimeout(r, 0));
    await api.updateGroupInfo(GROUP_ID, {name: 'Human selected title'});
    release();
    const result = await pending;
    const record = await getGroupStore().get(GROUP_ID);
    expect(record.name).toBe('Human selected title');
    expect(record.autoName).toBeUndefined();
    expect(result).toMatchObject({status: 'refused'});
  });

  it('concurrent writes: a person rename queued first wins over the phantom rename', async() => {
    const human = api.updateGroupInfo(GROUP_ID, {name: 'Mine'});
    const phantom = renameSessionIfAutomatic(api, GROUP_ID, 'Phantom title', 'New session');
    await human;
    expect(await phantom).toBe(false);
    expect((await getGroupStore().get(GROUP_ID)).name).toBe('Mine');
  });

  it('a phantom rename queued first is still replaced by the person rename after it', async() => {
    const phantom = renameSessionIfAutomatic(api, GROUP_ID, 'Phantom title', 'New session');
    const human = api.updateGroupInfo(GROUP_ID, {name: 'Mine'});
    expect(await phantom).toBe(true);
    await human;
    const record = await getGroupStore().get(GROUP_ID);
    expect(record.name).toBe('Mine');
    expect(record.name).not.toBe(record.autoName);
  });

  it('with no race the phantom rename applies and stays automatic', async() => {
    expect(await renameSessionIfAutomatic(api, GROUP_ID, 'Phantom title', 'New session')).toBe(true);
    const record = await getGroupStore().get(GROUP_ID);
    expect(record.name).toBe('Phantom title');
    expect(record.autoName).toBe('Phantom title');
  });
});

// Kai's #509 round-2 finding: the per-group write chain lives in ONE JS
// context, but the database is shared by every tab. Another tab's person rename
// that commits between this tab's read and write must still win. The other tab
// is modelled as a second, already-open IndexedDB connection that commits a
// rename the moment this tab's read of the record succeeds.
describe('a person rename in another tab is never overwritten', () => {
  it('a rename committed by another tab during the read keeps its title', async() => {
    const otherTab = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('phantomchat-groups');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const otherTabRename = () => {
      const tx = otherTab.transaction('groups', 'readwrite');
      const store = tx.objectStore('groups');
      const get = store.get(GROUP_ID);
      get.onsuccess = () => store.put({...get.result, name: 'Human title', updatedAt: Date.now()});
    };
    // Arm only once updateInfo starts, so the other tab lands between the
    // store's OWN read and its write (not before GroupAPI's earlier lookup).
    const store = getGroupStore();
    const origUpdateInfo = store.updateInfo;
    let armed = false;
    store.updateInfo = function(...args: any[]) {
      armed = true;
      return origUpdateInfo.apply(this, args);
    };
    const origGet = IDBObjectStore.prototype.get;
    let fired = false;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function(this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      const req = origGet.call(this, key);
      if(armed && !fired && this.transaction.db !== otherTab && key === GROUP_ID) {
        fired = true;
        req.addEventListener('success', otherTabRename);
      }
      return req;
    });
    try {
      await renameSessionIfAutomatic(api, GROUP_ID, 'Phantom title', 'New session');
    } finally {
      spy.mockRestore();
      store.updateInfo = origUpdateInfo;
    }
    // Let the other tab's queued transaction finish.
    await new Promise<void>((resolve) => {
      const tx = otherTab.transaction('groups', 'readonly');
      tx.oncomplete = () => resolve();
      tx.objectStore('groups').get(GROUP_ID);
    });
    otherTab.close();
    expect(fired).toBe(true);
    const record = await getGroupStore().get(GROUP_ID);
    expect(record.name).toBe('Human title');
    expect(record.name).not.toBe(record.autoName);
  });
});


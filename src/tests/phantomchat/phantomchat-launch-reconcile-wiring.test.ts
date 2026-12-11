/**
 * PR #542 review regressions for the chats-vanish reconcile, through the real
 * installLaunchDialogs wiring:
 *  - an archived DM is not "missing" and is never reloaded into Chats;
 *  - a contact deleted the normal way (delete row recorded, mapping removed)
 *    still has its stale cached row dropped on the next launch;
 *  - a deliberately re-added contact keeps its row.
 */

import 'fake-indexeddb/auto';
import '../setup';
import '@helpers/peerIdPolyfill';
import {describe, it, expect, vi, beforeAll} from 'vitest';
import {installLaunchDialogs} from '@lib/phantomchat/phantomchat-launch-dialogs';
import {FOLDER_ID_ARCHIVE} from '@appManagers/constants';

const OWN_PUBKEY = 'd'.repeat(64);

let vpdb: typeof import('@lib/phantomchat/virtual-peers-db');
let mapPubkey: (pubkey: string) => Promise<number>;

beforeAll(async() => {
  (globalThis as any).window = Object.assign((globalThis as any).window || {}, {__phantomchatOwnPubkey: OWN_PUBKEY});
  vpdb = await import('@lib/phantomchat/virtual-peers-db');
  const {PhantomChatBridge} = await import('@lib/phantomchat/phantomchat-bridge');
  const bridge = PhantomChatBridge.getInstance();
  mapPubkey = (pubkey) => bridge.mapPubkeyToPeerId(pubkey);
});

function boot(folders: Record<number, number[]>, storedPeerIds: number[]) {
  const reloadConversation = vi.fn().mockResolvedValue(undefined);
  const dropDialogOnDeletion = vi.fn().mockResolvedValue(undefined);
  const invokeApi = vi.fn(async(method: string) => {
    if(method !== 'messages.getDialogs') throw new Error('unexpected ' + method);
    return {dialogs: storedPeerIds.map((peerId) => ({peerId}))};
  });
  const rootScope = {managers: {
    dialogsStorage: {
      getFolderDialogs: vi.fn(async(folderId: number) => (folders[folderId] || []).map((peerId) => ({peerId}))),
      dropDialogOnDeletion
    },
    appMessagesManager: {reloadConversation},
    apiManager: {invokeApi}
  }};
  installLaunchDialogs({
    rootScope,
    appImManager: {addEventListener: vi.fn(), setInnerPeer: vi.fn(), chat: undefined},
    chatAPI: {catchUpConversation: vi.fn().mockResolvedValue('ran')},
    launchedWithDeepLink: true,
    isMobile: () => false
  });
  return {reloadConversation, dropDialogOnDeletion, invokeApi};
}

describe('chats-vanish reconcile wiring (#542 review)', () => {
  it('an archived DM stays archived: it is in the snapshot, never reloaded', async() => {
    const live = 7001;
    const archived = 7002;
    const {reloadConversation, dropDialogOnDeletion, invokeApi} = boot({0: [live], [FOLDER_ID_ARCHIVE]: [archived]}, [live, archived]);
    await vi.waitFor(() => expect(invokeApi).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    // Boot preview refresh reloads Chats rows only; reconcile adds nothing.
    expect(reloadConversation.mock.calls.map((c) => c[0])).toEqual([live]);
    expect(reloadConversation).not.toHaveBeenCalledWith(archived);
    expect(dropDialogOnDeletion).not.toHaveBeenCalled();
  });

  it('drops a stale row for a contact deleted earlier, after its mapping was removed', async() => {
    const pubkey = 'a1'.repeat(32);
    const peerId = await mapPubkey(pubkey);
    await vpdb.storeMapping(pubkey, peerId, 'May');
    await vpdb.recordDeletedPeer(pubkey, Math.floor(Date.now() / 1000));
    await vpdb.removeMapping(pubkey);
    expect(await vpdb.getPubkey(peerId)).toBeFalsy();
    expect(await vpdb.isContactDeleted(pubkey)).toBe(true);

    const {dropDialogOnDeletion} = boot({0: [peerId, 7003]}, [7003]);
    await vi.waitFor(() => expect(dropDialogOnDeletion).toHaveBeenCalledTimes(1));
    expect(Number(dropDialogOnDeletion.mock.calls[0][0])).toBe(peerId);
  });

  it('drops a deleted contact archived DM too', async() => {
    const pubkey = 'c3'.repeat(32);
    const peerId = await mapPubkey(pubkey);
    await vpdb.recordDeletedPeer(pubkey, Math.floor(Date.now() / 1000));
    const {dropDialogOnDeletion} = boot({[FOLDER_ID_ARCHIVE]: [peerId]}, []);
    await vi.waitFor(() => expect(dropDialogOnDeletion).toHaveBeenCalledTimes(1));
    expect(Number(dropDialogOnDeletion.mock.calls[0][0])).toBe(peerId);
  });

  it('keeps the row of a contact deliberately re-added after deletion', async() => {
    const pubkey = 'b2'.repeat(32);
    const peerId = await mapPubkey(pubkey);
    await vpdb.storeMapping(pubkey, peerId, 'Rene');
    await vpdb.recordDeletedPeer(pubkey, Math.floor(Date.now() / 1000));
    await vpdb.removeMapping(pubkey);
    await vpdb.clearDeletedPeer(pubkey);
    await vpdb.storeMapping(pubkey, peerId, 'Rene', undefined, {deliberateAddAt: Math.floor(Date.now() / 1000)});
    expect(await vpdb.isContactDeleted(pubkey)).toBe(false);

    const {dropDialogOnDeletion, invokeApi} = boot({0: [peerId]}, [peerId]);
    await vi.waitFor(() => expect(invokeApi).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(dropDialogOnDeletion).not.toHaveBeenCalled();
  });
});

/**
 * Sessions, Groups and Archived must draw from the saved dialog list after
 * their first fetch, not rescan IndexedDB on every launch.
 *
 * The virtual server answers every getDialogs with the whole local dialog set,
 * and DialogsStorage restores that set from state at boot. Before the latch a
 * folder with fewer rows than a page (two sessions) never counted as loaded,
 * so each launch fell through to getTopMessages, a full conversation scan,
 * while the tab painted ghost skeleton rows.
 */
import {describe, it, expect, vi} from 'vitest';
import DialogsStorage, {FilterType} from '@lib/storages/dialogs';
import {FOLDER_ID_ALL, FOLDER_ID_ARCHIVE, FOLDER_ID_GROUPS, FOLDER_ID_SESSION, START_LOCAL_ID} from '@appManagers/constants';

function makeStorage(folderDialogs: any[], loaded: Record<number, boolean> = {}) {
  const ds = new DialogsStorage();
  const folder = {count: 0 as number, dialogs: folderDialogs};
  const getTopMessages = vi.fn(async() => ({count: 40, dialogs: folderDialogs, isEnd: true}));
  Object.assign(ds as any, {
    cachedResults: {},
    allDialogsLoaded: {...loaded},
    appStateManager: {pushToState: vi.fn()},
    appPeersManager: {isBotforum: () => false},
    appUsersManager: {fillContacts: () => ({cached: true, promise: Promise.resolve()})},
    filtersStorage: {reloadMissingPeerIds: vi.fn(() => undefined as undefined)},
    appMessagesManager: {getTopMessages}
  });
  (ds as any).isFilterIdForForum = () => false;
  (ds as any).isVirtualFilter = () => false;
  // The first page of a real folder usually sets an offset date, which turns
  // realFolderId into the global folder: the marker must still be found.
  (ds as any).getOffsetDate = () => 1;
  (ds as any).getFolder = () => folder;
  (ds as any).getFolderDialogs = () => folderDialogs;
  (ds as any).getDialogIndexKeyByFilterId = () => 'index_0';
  (ds as any).getFilterType = () => FilterType.Folder;
  (ds as any).getDialogIndex = () => 0;
  return {ds, getTopMessages, folder};
}

const two = [{peerId: 1, folder_id: FOLDER_ID_ALL}, {peerId: 2, folder_id: FOLDER_ID_ALL}];

describe('local system folders draw from the saved list', () => {
  for(const [name, filterId] of [['Sessions', FOLDER_ID_SESSION], ['Groups', FOLDER_ID_GROUPS], ['Archived', FOLDER_ID_ARCHIVE]] as const) {
    it(`${name}: first fetch latches the folder, the next answers locally`, async() => {
      const {ds, getTopMessages} = makeStorage(two);

      const first = await ds.getDialogs({filterId, limit: 20});
      expect(getTopMessages).toHaveBeenCalledTimes(1);
      expect(first.dialogs).toHaveLength(2);
      expect(ds.isDialogsLoaded(filterId)).toBe(true);

      const second = ds.getDialogs({filterId, limit: 20});
      // Synchronous local answer: no promise, no ghost rows while awaiting.
      expect(second).not.toBeInstanceOf(Promise);
      expect(getTopMessages).toHaveBeenCalledTimes(1);
      expect((second as any).dialogs).toHaveLength(2);
      expect((second as any).count).toBe(2);
      expect((second as any).isEnd).toBe(true);
    });

    it(`${name}: a marker restored from state answers the first launch fetch locally`, () => {
      const {ds, getTopMessages} = makeStorage(two, {[filterId]: true});
      const res = ds.getDialogs({filterId, limit: 20});
      expect(res).not.toBeInstanceOf(Promise);
      expect(getTopMessages).not.toHaveBeenCalled();
    });
  }

  it('a search never answers from the latch', async() => {
    const {ds} = makeStorage(two, {[FOLDER_ID_SESSION]: true});
    (ds as any).dialogsIndex = {search: () => new Set<number>()};
    (ds as any).dialogs = {};
    const res = await ds.getDialogs({filterId: FOLDER_ID_SESSION, limit: 20, query: 'x'});
    expect(res.dialogs).toHaveLength(0);
  });

  it('custom folders are not latched', async() => {
    const {ds} = makeStorage(two);
    (ds as any).getOffsetDate = () => 0;
    await ds.getDialogs({filterId: START_LOCAL_ID, limit: 20});
    expect(ds.isDialogsLoaded(START_LOCAL_ID)).toBe(false);
  });
});

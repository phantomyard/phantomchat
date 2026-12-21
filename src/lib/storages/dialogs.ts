/*
 * https://github.com/morethanwords/tweb
 * Copyright (C) 2019-2021 Eduard Kuzmenko
 * https://github.com/morethanwords/tweb/blob/master/LICENSE
 *
 * Originally from:
 * https://github.com/zhukov/webogram
 * Copyright (C) 2014 Igor Zhukov <igor.beatle@gmail.com>
 * https://github.com/zhukov/webogram/blob/master/LICENSE
 */

import type {Chat, ForumTopic as MTForumTopic, DialogPeer, Message, MessagesForumTopics, MessagesPeerDialogs, Update, Peer, MessagesMessages, MessagesSavedDialogs, DraftMessage} from '@layer';
import type {AppMessagesManager, Dialog, ForumTopic, MyMessage, SavedDialog} from '@appManagers/appMessagesManager';
import type {AccountDatabase} from '@config/databases/state';
import tsNow from '@helpers/tsNow';
import SearchIndex from '@lib/searchIndex';
import {SliceEnd} from '@helpers/slicedArray';
import {MyDialogFilter} from '@lib/storages/filters';
import {CAN_HIDE_TOPIC, FOLDER_ID_ALL, FOLDER_ID_ARCHIVE, FOLDER_ID_GROUPS, FOLDER_ID_SESSION, NULL_PEER_ID, REAL_FOLDERS, REAL_FOLDER_ID, TEST_NO_SAVED} from '@appManagers/constants';
import {MaybePromise, Modify, NoneToVoidFunction} from '@types';
import ctx from '@environment/ctx';
import AppStorage from '@lib/storage';
import forEachReverse from '@helpers/array/forEachReverse';
import indexOfAndSplice from '@helpers/array/indexOfAndSplice';
import insertInDescendSortedArray from '@helpers/array/insertInDescendSortedArray';
import safeReplaceObject from '@helpers/object/safeReplaceObject';
import getServerMessageId from '@appManagers/utils/messageId/getServerMessageId';
import {AppManager} from '@appManagers/manager';
import {isGroupPeer} from '@lib/phantomchat/group-types';
import getDialogIndexKey from '@appManagers/utils/dialogs/getDialogIndexKey';
import isObject from '@helpers/object/isObject';
import clearComputedDialogIndexes from '@lib/storages/clearComputedDialogIndexes';
import getDialogIndex from '@appManagers/utils/dialogs/getDialogIndex';
import getPeerIdsFromMessage from '@appManagers/utils/messages/getPeerIdsFromMessage';
import {AppStoragesManager} from '@appManagers/appStoragesManager';
import defineNotNumerableProperties from '@helpers/object/defineNotNumerableProperties';
import setDialogIndex from '@appManagers/utils/dialogs/setDialogIndex';
import deferredPromise, {CancellablePromise} from '@helpers/cancellablePromise';
import pause from '@helpers/schedulers/pause';
import {BroadcastEvents} from '@lib/rootScope';
import assumeType from '@helpers/assumeType';
import makeError from '@helpers/makeError';
import callbackify from '@helpers/callbackify';
import getPeerId from '@appManagers/utils/peers/getPeerId';
import {isDialog, isSavedDialog, isForumTopic} from '@appManagers/utils/dialogs/isDialog';
import getDialogKey from '@appManagers/utils/dialogs/getDialogKey';
import getDialogThreadId from '@appManagers/utils/dialogs/getDialogThreadId';
import {isTempId} from '@appManagers/utils/messages/isTempId';

export enum FilterType {
  Folder,
  Forum,
  Saved
}

export type FolderDialog = {
  dialog: Dialog,
  index: number
};

export type Folder = {
  dialogs: AnyDialog[],
  id: number,
  count: number,
  unreadMessagesCount: number,
  unreadPeerIds: Set<PeerId>,
  unreadUnmutedPeerIds: Set<PeerId>,
  unreadMentionsPeerIds: Set<PeerId>,
  dispatchUnreadTimeout?: number
};

export type AnyDialog = Dialog | ForumTopic | SavedDialog;

export const GLOBAL_FOLDER_ID: REAL_FOLDER_ID = undefined;

// let spentTime = 0;
// System folders whose membership is decided locally from the whole dialog set.
const LOCALLY_COMPLETE_FOLDERS: ReadonlySet<number> = new Set([
  FOLDER_ID_ARCHIVE,
  FOLDER_ID_GROUPS,
  FOLDER_ID_SESSION
]);

export default class DialogsStorage extends AppManager {
  private storage: AppStoragesManager['storages']['dialogs'];

  private dialogs: {[peerId: PeerId]: Dialog};
  private savedDialogs: {[peerId: PeerId]: SavedDialog};

  private folders: {[folderId: number]: Folder};

  private allDialogsLoaded: {[folder_id: number]: boolean};
  private dialogsOffsetDate: {[folder_id: number]: number};
  private pinnedOrders: {[folder_id: number]: PeerId[]};
  private dialogsNum: number;

  private dialogsIndex: SearchIndex<PeerId>;

  private cachedResults: {
    query: string,
    count: number,
    dialogs: (Dialog | ForumTopic)[],
    folderId: number
  };

  private forumTopics: Map<PeerId, {
    topics: Map<number, ForumTopic>,
    temporaryTopics: Map<number, ForumTopic>,
    deletedTopics: Set<number>,
    getTopicPromises: Map<number, CancellablePromise<ForumTopic>>,
    index: SearchIndex<ForumTopic['id']>,
    getTopicsPromise?: Promise<any>
  }>;

  private savedDialogsPromises: Map<PeerId, Promise<SavedDialog>>;

  constructor() {
    super();
    this.name = 'DIALOGS';
  }

  protected after() {
    this.clear(true);

    // Both rebuilds read every persisted row. The folder lists are index-driven
    // views and Chats hides groups, so a group missing from Groups/Sessions at this
    // moment would never be re-indexed and would stay out of its folder.
    const onFilterUpdate = (filter: MyDialogFilter) => {
      const dialogs = this.getAllPersistedDialogs();
      for(let i = 0; i < dialogs.length; ++i) {
        this.processDialogForFilter(dialogs[i], filter);
      }
    };

    this.rootScope.addEventListener('filter_order', () => {
      const dialogs = this.getAllPersistedDialogs();
      // const indexKeys: ReturnType<DialogsStorage['getDialogIndexKey']>[] = [];
      for(const filterId in this.folders) {
        if(!this.isVirtualFilter(+filterId)) {
          delete this.folders[filterId];
        }

        // indexKeys.push(this.getDialogIndexKey(+filterId));
      }

      for(let i = 0; i < dialogs.length; ++i) {
        const dialog = dialogs[i];
        // for(const indexKey of indexKeys) {
        //   delete dialog[indexKey];
        // }

        this.processDialogForFilters(dialog);
      }
    });

    this.rootScope.addEventListener('filter_update', onFilterUpdate);
    this.rootScope.addEventListener('filter_new', onFilterUpdate);

    this.rootScope.addEventListener('filter_delete', (filter) => {
      const dialogs = this.getCachedDialogs(false);

      const indexKey = this.getDialogIndexKeyByFilterId(filter.id);
      for(let i = 0; i < dialogs.length; ++i) {
        const dialog = dialogs[i];
        delete dialog[indexKey];
      }

      delete this.folders[filter.id];
    });

    this.rootScope.addEventListener('dialog_notify_settings', (dialog) => {
      this.processChangedUnreadOrUnmuted(dialog.peerId);
    });

    this.rootScope.addEventListener('chat_update', (chatId) => {
      const peerId = chatId.toPeerId(true);
      const dialog = this.getDialogOnly(peerId);
      if(dialog && !this.canSaveDialog(peerId, dialog)) {
        this.dropDialogOnDeletion(peerId);
      }
    });

    this.rootScope.addEventListener('chat_toggle_forum', ({chatId, enabled}) => {
      const peerId = chatId.toPeerId(true);
      if(!enabled) {
        this.flushForumTopicsCache(peerId);
      }

      this.processChangedUnreadOrUnmuted(peerId);
    });

    this.rootScope.addEventListener('user_auth', () => {
      this.rootScope.addEventListener('premium_toggle', () => {
        [FOLDER_ID_ALL, FOLDER_ID_ARCHIVE].forEach((folderId) => {
          this.apiUpdatesManager.processLocalUpdate({_: 'updatePinnedDialogs', folder_id: folderId});
        });
      });
    });

    this.apiUpdatesManager.addMultipleEventsListeners({
      updateFolderPeers: this.onUpdateFolderPeers,

      updateDialogPinned: this.onUpdateDialogPinned,
      updateSavedDialogPinned: this.onUpdateDialogPinned,

      updatePinnedForumTopic: this.onUpdatePinnedForumTopic,

      updatePinnedDialogs: this.onUpdatePinnedDialogs,
      updatePinnedSavedDialogs: this.onUpdatePinnedDialogs,

      updatePinnedForumTopics: this.onUpdatePinnedForumTopics,

      updateChannelViewForumAsMessages: this.onUpdateChannelViewForumAsMessages
    });

    return Promise.all([
      this.appStateManager.getState(),
      this.appStoragesManager.loadStorage('dialogs')
    ]).then(([state, {results: dialogs, storage}]) => {
      this.storage = storage;
      this.dialogs = this.storage.getCache();

      for(const folderId of REAL_FOLDERS) {
        const order = state.pinnedOrders[folderId];
        if(!order) {
          continue;
        }

        const _order = this.getPinnedOrders(folderId);
        _order.splice(0, _order.length, ...order);
      }

      if(dialogs.length) {
        AppStorage.freezeSaving<AccountDatabase>(this.setDialogsFromState.bind(this, dialogs), ['chats', 'dialogs', 'messages', 'users']);
      }

      this.allDialogsLoaded = state.allDialogsLoaded || {};

      if(dialogs.length) {
        this.appDraftsManager.addMissedDialogs();
      }
    });
  }

  public indexMyDialog() {
    const peerId = this.appUsersManager.getSelf().id.toPeerId(false);
    const dialog = this.getDialogOnly(peerId);
    if(dialog) {
      const peerText = this.appPeersManager.getPeerSearchText(peerId);
      this.dialogsIndex.indexObject(peerId, peerText);
    }
  }

  private setDialogsFromState(dialogs: Dialog[]) {
    for(let i = 0, length = dialogs.length; i < length; ++i) {
      const dialog = dialogs[i];
      if(!dialog) {
        continue;
      }

      // PhantomChat mids are chronological IDs, not Telegram wire IDs. Taking
      // mid % 2^32 here adds a stale anchor to the cold history slice; the first
      // open then renders only the preview even after IDB returns the full page.
      const peerId = Number(dialog.peerId);
      if(peerId < 1e15 && !isGroupPeer(peerId)) {
        dialog.top_message = getServerMessageId(dialog.top_message);
      }

      if(dialog.topMessage) {
        this.appMessagesManager.saveMessages([dialog.topMessage]);
      }

      clearComputedDialogIndexes(dialog);
      // delete dialog.indexes;

      this.saveDialog({
        dialog,
        ignoreOffsetDate: true
      });

      // ! WARNING, убрать это когда нужно будет делать чтобы pending сообщения сохранялись
      const message = this.appMessagesManager.getMessageByPeer(dialog.peerId, dialog.top_message);
      if(!message) {
        this.appMessagesManager.reloadConversation(dialog.peerId);
      }
    }
  }

  public isDialogsLoaded(folderId: number) {
    return !!this.allDialogsLoaded[folderId];
  }

  public setDialogsLoaded(folderId: number, loaded: boolean) {
    const isVirtualFilter = this.isVirtualFilter(folderId);

    if(folderId === GLOBAL_FOLDER_ID && loaded) {
      this.allDialogsLoaded[FOLDER_ID_ALL] = loaded;
      this.allDialogsLoaded[FOLDER_ID_ARCHIVE] = loaded;
    } else {
      if(isVirtualFilter) {
        defineNotNumerableProperties(this.allDialogsLoaded, [folderId]);
      }

      this.allDialogsLoaded[folderId] = loaded;
    }

    if(isVirtualFilter) {
      return;
    }

    if(Array.from(REAL_FOLDERS).every((folderId) => this.allDialogsLoaded[folderId])) {
      this.allDialogsLoaded[GLOBAL_FOLDER_ID] = true;
    }

    this.saveAllDialogsLoaded();
  }

  private saveAllDialogsLoaded() {
    this.appStateManager.pushToState('allDialogsLoaded', this.allDialogsLoaded);
  }

  public clear = (init = false) => {
    if(!init) {
      this.storage.clear();

      this.allDialogsLoaded = {};
      this.saveAllDialogsLoaded();

      // * clear not numerable properties
      this.pinnedOrders = Object.assign({}, this.pinnedOrders);
      for(const folderId of REAL_FOLDERS) {
        this.resetPinnedOrder(folderId);
      }
      this.savePinnedOrders();
    } else {
      this.allDialogsLoaded = {};
      this.pinnedOrders = {};
      for(const folderId of REAL_FOLDERS) {
        this.pinnedOrders[folderId] = [];
      }
    }

    this.forumTopics = new Map();
    this.savedDialogsPromises = new Map();
    this.folders = {};
    this.dialogsOffsetDate = {};
    this.dialogsNum = 0;
    this.dialogsIndex = this.createSearchIndex();
    this.cachedResults = {
      query: '',
      count: 0,
      dialogs: [],
      folderId: 0
    };
    this.savedDialogs = {};
  };

  private createSearchIndex<T>() {
    return new SearchIndex<T>({
      clearBadChars: true,
      ignoreCase: true,
      latinize: true,
      includeTag: true
    });
  }

  public handleDialogUnpinning(dialog: AnyDialog, folderId: number) {
    delete dialog.pFlags.pinned;
    indexOfAndSplice(this.getPinnedOrders(folderId), getDialogKey(dialog));
    this.savePinnedOrders();
  }

  public savePinnedOrders() {
    this.appStateManager.pushToState('pinnedOrders', this.pinnedOrders);
  }

  public resetPinnedOrder(folderId: number) {
    this.getPinnedOrders(folderId).length = 0;
  }

  /** Mutate the Worker's order here; MessagePort callers only receive a copy. */
  //
  // A move, not a single-bucket write (#315): a group-class row lives in exactly
  // one space (Groups, Sessions or Archive) and changes space on archive,
  // unarchive and class repair, so its entry is taken out of every space bucket
  // before it is put into `folderId`. Writing only the destination left the
  // entry behind in the space the row left (pinned block with no badge there).
  // All (0) is not a space a row moves between and is left alone; the buckets
  // are spliced in place because filters bind `pinnedPeerIds` to them.
  public setDialogPinnedOrder(peerId: PeerId, folderId: number, pinned: boolean) {
    for(const spaceId of [FOLDER_ID_GROUPS, FOLDER_ID_SESSION, FOLDER_ID_ARCHIVE]) {
      const bucket = this.pinnedOrders[spaceId];
      const at = bucket ? bucket.indexOf(peerId) : -1;
      if(at !== -1) bucket.splice(at, 1);
    }
    const orders = this.getPinnedOrders(folderId);
    const index = orders.indexOf(peerId);
    if(index !== -1) orders.splice(index, 1);
    if(pinned) orders.unshift(peerId);
    this.savePinnedOrders();
  }

  public getPinnedOrders(folderId: number) {
    let orders = this.pinnedOrders[folderId];
    if(!orders && this.isVirtualFilter(folderId)) {
      defineNotNumerableProperties(this.pinnedOrders, [folderId]);
      orders = this.pinnedOrders[folderId] = [];
    }

    return orders;
  }

  public isDialogPinned(peerId: PeerId, folderId: number) {
    // A group-class peer (owner batch 15): its pin is RECORD state synced over
    // the groups CRDT, and the row is rebuilt from that record, so `pFlags` is
    // the durable answer. The folder's `pinnedPeerIds` is a server-mirrored
    // order that no group ever appears in, and answering from it is exactly why
    // a pinned group showed no badge while a pinned chat did.
    const dialog = this.getDialogOnly(peerId);
    if(dialog && isGroupPeer(+peerId)) {
      return !!(dialog as Dialog).pFlags?.pinned;
    }

    const filter = this.filtersStorage.getFilter(folderId);
    let isPinned: boolean;
    if(filter) {
      isPinned = filter.pinnedPeerIds.indexOf(peerId) !== -1;
    } else {
      isPinned = !!this.getDialogOnly(peerId).pFlags.pinned;
    }

    return isPinned;
  }

  public getOffsetDate(folderId: number): number {
    const offsetDate = this.dialogsOffsetDate[folderId] || 0;
    if(folderId === GLOBAL_FOLDER_ID && !offsetDate) { // make request not from beginning if we have loaded some dialogs
      return Math.min(...Array.from(REAL_FOLDERS).sort((a, b) => a - b));
    }

    return offsetDate;
  }

  private generateFolder(id: number) {
    const folder: Folder = {
      dialogs: [],
      id,
      count: null,
      unreadMessagesCount: 0,
      unreadPeerIds: new Set(),
      unreadUnmutedPeerIds: new Set(),
      unreadMentionsPeerIds: new Set()
    };

    defineNotNumerableProperties(folder, ['dispatchUnreadTimeout']);

    return folder;
  }

  public getFolder(id: number) {
    return this.folders[id] ??= this.generateFolder(id);
  }

  public isVirtualFilter(filterId: number) {
    return this.getFilterType(filterId) !== FilterType.Folder;
  }

  public getFilterType(filterId: number) {
    if(filterId && filterId < 0 || this.appPeersManager.isBotforum(filterId)) return FilterType.Forum;
    else if(filterId && filterId === this.appPeersManager.peerId) return FilterType.Saved;
    else return FilterType.Folder;
  }

  public isFilterIdForForum(filterId: number) {
    return filterId && filterId < 0;
  }

  public getFilterIdForForum(forumTopic: ForumTopic) {
    return forumTopic.peerId;
  }

  public getFolderDialogs(id: number, skipMigrated = true): Folder['dialogs'] {
    if(id === GLOBAL_FOLDER_ID) { // * it won't be sorted
      return this.getCachedDialogs(skipMigrated);
    }

    const folder = this.getFolder(id);
    const filterType = this.getFilterType(id);
    if(filterType === FilterType.Forum) {
      return skipMigrated ? folder.dialogs.filter((forumTopic) => !(forumTopic as ForumTopic).pFlags.hidden) : folder.dialogs;
    } else if(filterType === FilterType.Saved) {
      return folder.dialogs;
    }

    const dialogs = skipMigrated ? folder.dialogs.filter((dialog) => (dialog as Dialog).migratedTo === undefined) : folder.dialogs;

    // "Chats" (folder 0) excludes group chats: groups have their own built-in
    // folder, so a group must never appear in both lists.
    // NOTE: this is a presentation rule living in an accessor every other caller
    // reads as "folder membership". The display gates (AutonomousDialogList's
    // testDialogForFilter, FiltersStorage.testDialogForFilter, the local
    // getFolderUnreadCount) are what actually keep groups out of the Chats UI; the
    // non-display readers that need the complete population are audited to ask for
    // it explicitly (getAllPersistedDialogs, FOLDER_ID_GROUPS, 0+1+3).
    if(id === FOLDER_ID_ALL) {
      return dialogs.filter((dialog) => !isGroupPeer((dialog as Dialog).peerId));
    }

    return dialogs;
  }

  public getNextDialog(currentPeerId: PeerId, next: boolean, filterId: number) {
    const folder = this.getFolderDialogs(filterId, true);
    let dialog: Folder['dialogs'][0];
    if(!currentPeerId) {
      if(next) {
        dialog = folder[0];
      }
    } else {
      const idx = folder.findIndex((dialog) => dialog.peerId === currentPeerId);
      if(idx !== -1) {
        const nextIndex = next ? idx + 1 : idx - 1;
        dialog = folder[nextIndex];
      }
    }

    return dialog;
  }

  public getDialogIndexKeyByFilterId(filterId: number) {
    if(this.isVirtualFilter(filterId)) return getDialogIndexKey();
    if(REAL_FOLDERS.has(filterId)) return getDialogIndexKey(filterId as REAL_FOLDER_ID);
    const filter = this.filtersStorage.getFilter(filterId);
    return getDialogIndexKey(filter.localId);
  }

  private isDialogUnmuted(dialog: Dialog | ForumTopic) {
    return !this.appNotificationsManager.isPeerLocalMuted({
      peerId: dialog.peerId,
      respectType: true,
      threadId: isForumTopic(dialog) ? (dialog as ForumTopic).id : undefined
    });
  }

  public getFolderUnreadCount(filterId: number) {
    const folder = this.getFolder(filterId);

    // Chats (0) no longer contains groups (see getFolderDialogs), so its badge
    // must not count them either — they are counted by the Groups folder.
    if(filterId === FOLDER_ID_ALL) {
      const isNotGroup = (peerId: PeerId) => !isGroupPeer(peerId);
      return {
        unreadUnmutedCount: [...folder.unreadUnmutedPeerIds].filter(isNotGroup).length,
        unreadCount: [...folder.unreadPeerIds].filter(isNotGroup).length,
        unreadMentionsCount: [...folder.unreadMentionsPeerIds].filter(isNotGroup).length
      };
    }

    return {
      unreadUnmutedCount: folder.unreadUnmutedPeerIds.size,
      unreadCount: folder.unreadPeerIds.size,
      unreadMentionsCount: folder.unreadMentionsPeerIds.size
    };
  }

  public getCachedDialogs(skipMigrated?: boolean) {
    const arrays = Array.from(REAL_FOLDERS).map((folderId) => this.getFolderDialogs(folderId, skipMigrated));
    return [].concat(...arrays) as Dialog[];
  }

  /**
   * EVERY persisted dialog, independent of any folder index and of the Chats (0)
   * group exclusion. Reconciliation sweeps must see the complete population:
   * folder lists are index-driven views, and Chats (0) deliberately hides
   * groups, so enumerating either would let persisted group ghosts survive.
   * Not for presentation — use getDialogs for that.
   */
  public getAllPersistedDialogs(skipMigrated = false): Dialog[] {
    const dialogs = Object.values(this.dialogs);
    return skipMigrated ? dialogs.filter((dialog) => dialog.migratedTo === undefined) : dialogs;
  }

  private setDialogIndexInFilter(
    dialog: AnyDialog,
    indexKey: ReturnType<typeof getDialogIndexKey>,
    filter?: MyDialogFilter
  ) {
    // if(this.isTopic(dialog)) {
    //   return dialog['index_0'];
    // }

    let index: number;

    // Chats (0) refuses groups by rule (FiltersStorage.testDialogForFilter), so
    // this pass produces no index for them — but writing `undefined` here would
    // DESTROY the row's sort anchor. A group's `index_0` is its top-message date
    // (PhantomChatPeerMapper stamps it) *because* groups are never in Chats, and
    // the Groups branch below falls back to exactly that key when the row is not
    // in the folder's pinned order. Folder 0 is walked FIRST (`getFilters()` is
    // integer-keyed and 0 sorts first), so wiping it here is what made an
    // unpinned group re-stamp to `now` (Robert's blocker at 9a728af). Leave the
    // key alone: `processDialogForFilter` still evicts the row from folder 0 on
    // the `undefined` this returns — only the anchor survives.
    if(filter?.id === FOLDER_ID_ALL && isGroupPeer((dialog as Dialog).peerId)) {
      return;
    }

    const isVirtual = this.isVirtualFilter(this.getDialogFilterId(dialog));
    const isRealFolder = isVirtual || REAL_FOLDERS.has(filter.id);
    /* if(isRealFolder) {
      // index = getDialogIndex(dialog, indexKey);
      index = this.generateIndexForDialog(dialog, true);
    } else  */if(this.filtersStorage.testDialogForFilter(dialog, filter)) {
      const pinnedIds = isVirtual ?
        this.getPinnedOrdersByDialog(dialog) :
        filter.pinnedPeerIds;

      const pinnedKey = getDialogKey(dialog);
      const pinnedIndex = pinnedIds.indexOf(pinnedKey);

      if(pinnedIndex !== -1) {
        index = this.generateDialogIndex(this.generateDialogPinnedDateByIndex(pinnedIds.length - 1 - pinnedIndex), true);
      } else if(dialog.pFlags?.pinned || (isRealFolder && !isGroupPeer(dialog.peerId))) {
        index = this.generateIndexForDialog(dialog, true, undefined, !isRealFolder);
      } else if(isGroupPeer(dialog.peerId)) {
        // A group row keeps its own sort anchor (`index_0`, stamped by
        // PhantomChatPeerMapper from the top message date) only as the
        // FALLBACK date inside `generateIndexForDialog` — never in place of
        // that call. Unpinning a group without it fell through to
        // `topDate ||= now` and stamped the row with the CURRENT time, so it
        // stayed at the very top of the list with the badge gone (owner bug
        // 2026-11-01). But `index_0` is written at row BUILD and nothing
        // re-stamps it on send, on receive or on a draft, while this branch
        // runs on every push of an unpinned group row, not only on unpin: used
        // as a precedence it would beat the top message date and the draft
        // date, and an unpinned group could never be lifted by new activity
        // (Robert's and Kai's blocker at 7ed6853). As `fallbackDate` a
        // resolvable top message or a newer draft still wins and the anchor
        // only replaces the `now` stamp.
        //
        // `topDate` is in SECONDS and `generateDialogIndex` reapplies the
        // `* 0x10000`, while `index_0` is a finished index — hence the
        // division. Passing the raw index would scale the date by 2^32.
        // The folder-0 guard above is still required: this read has to find
        // `index_0` BEFORE folder 0 (which is walked first) touches the row.
        const anchor = getDialogIndex(dialog, getDialogIndexKey(FOLDER_ID_ALL as any));
        index = this.generateIndexForDialog(
          dialog, true, undefined, false,
          anchor ? Math.floor(anchor / 0x10000) : undefined
        );
      } else {
        index = getDialogIndex(dialog) ?? this.generateIndexForDialog(dialog, true);
      }
    }

    // if(!dialog.hasOwnProperty(indexKey)) {
    //   defineNotNumerableProperties(dialog, [indexKey]);
    // }

    return setDialogIndex(dialog, indexKey, index);
  }

  public getDialog(peerId: PeerId, folderId?: number, topicOrSavedId?: number, skipMigrated = true): [Folder['dialogs'][0], number] | [] {
    const folders: Folder['dialogs'][] = [];

    if(topicOrSavedId) {
      folderId = peerId;
      // skipMigrated = false;
    }

    if(folderId === undefined) {
      folders.push(...Array.from(REAL_FOLDERS).map((folderId) => this.getFolder(folderId).dialogs));
    } else {
      folders.push(this.getFolderDialogs(folderId, false));
    }

    let verify: (d: Folder['dialogs'][0]) => boolean;
    if(topicOrSavedId) {
      if(this.isFilterIdForForum(folderId) || this.appPeersManager.isBotforum(peerId)) {
        verify = (dialog) => (dialog as ForumTopic).id === topicOrSavedId;
      } else {
        verify = (dialog) => (dialog as SavedDialog).savedPeerId === topicOrSavedId;
      }
    } else {
      verify = (dialog) => dialog.peerId === peerId;
    }

    for(const folder of folders) {
      let i = 0, skipped = 0;
      for(let length = folder.length; i < length; ++i) {
        const dialog = folder[i];
        if(verify(dialog)) {
          return [dialog, i - skipped];
        } else if(skipMigrated && ((dialog as ForumTopic).pFlags.hidden || (dialog as Dialog).migratedTo !== undefined)) {
          ++skipped;
        }
      }
    }

    return [];
  }

  public getDialogOnly(peerId: PeerId) {
    return this.dialogs[peerId];
  }

  public getAnyDialog(peerId: PeerId, topicOrSavedId?: number) {
    if(topicOrSavedId) {
      return peerId.isUser() && !this.appPeersManager.isBotforum(peerId) ? this.savedDialogs[topicOrSavedId] : this.getForumTopic(peerId, topicOrSavedId);
    }

    return this.dialogs[peerId];
  }

  public getDialogIndex(
    peerId: PeerId | Parameters<typeof getDialogIndex>[0],
    indexKey: ReturnType<typeof getDialogIndexKey>,
    topicOrSavedId?: number
  ) {
    const dialog = isObject(peerId) ? peerId : this.getAnyDialog(peerId, topicOrSavedId);
    return getDialogIndex(dialog, indexKey);
  }

  /*
  var date = Date.now() / 1000 | 0;
  var m = date * 0x10000;

  var k = (date + 1) * 0x10000;
  k - m;
  65536
  */
  public generateDialogIndex(date?: number, isPinned?: boolean) {
    date ??= tsNow(true) + this.timeManager.getServerTimeOffset();
    return (date * 0x10000) + (isPinned ? 0 : (++this.dialogsNum & 0xFFFF));
  }

  // public makeFilterForTopics(id: number): MyDialogFilter {
  //   return {
  //     _: 'dialogFilter',
  //     id,

  //   };
  // }

  public getDialogFilterId(dialog: AnyDialog) {
    let filterId: number;
    if(isForumTopic(dialog)) {
      filterId = this.getFilterIdForForum(dialog);
    } else if(isSavedDialog(dialog)) {
      filterId = dialog.peerId;
    } else {
      filterId = dialog.folder_id;
    }

    return filterId;
  }

  public getPinnedOrdersByDialog(dialog: AnyDialog) {
    return this.getPinnedOrders(this.getDialogFilterId(dialog));
  }

  public processDialogForFilters(dialog: AnyDialog, noIndex?: boolean) {
    // let perf = performance.now();
    if(dialog?._ === 'forumTopic' && isTempId(dialog.id)) return;

    if(!isDialog(dialog)) {
      this.processDialogForFilter(dialog, undefined, noIndex);
      return;
    }

    const filters = this.filtersStorage.getFilters();
    for(const id in filters) {
      const filter = filters[id];
      this.processDialogForFilter(dialog, filter, noIndex);
    }
    // spentTime += (performance.now() - perf);
    // console.log('generate index time:', spentTime);
  }

  public processDialogForFilter(
    dialog: AnyDialog,
    filter?: MyDialogFilter,
    noIndex?: boolean
  ) {
    const folderId = filter?.id ?? this.getDialogFilterId(dialog);

    const indexKey = this.getDialogIndexKeyByFilterId(folderId);
    const folder = this.getFolder(folderId);
    const dialogs = folder.dialogs;

    const m: {[key in AnyDialog['_']]: (dialog: any) => boolean} = {
      dialog: (dialog1: Dialog) => dialog1.peerId === (dialog as Dialog).peerId,
      forumTopic: (dialog1: ForumTopic) => dialog1.id === (dialog as ForumTopic).id,
      savedDialog: (dialog1: SavedDialog) => dialog1.savedPeerId === (dialog as SavedDialog).savedPeerId
    };

    const cmp = m[dialog._];
    const wasIndex = dialogs.findIndex(cmp);
    const wasDialog = dialogs[wasIndex];
    const wasDialogIndex = this.getDialogIndex(wasDialog, indexKey);

    // if(noIndex && !this.isVirtualFilter(folderId) && folderId > FOLDER_ID_ARCHIVE) {
    //   noIndex = undefined;
    // }

    const newDialogIndex = noIndex ? undefined : this.setDialogIndexInFilter(dialog, indexKey, filter);

    if(wasDialogIndex === newDialogIndex) {
      return false;
    }

    if(!!wasDialogIndex !== !!newDialogIndex) {
      this.prepareFolderUnreadCountModifyingByDialog(folderId, dialog, !!newDialogIndex);
    }

    if(wasIndex !== -1) {
      dialogs.splice(wasIndex, 1);
      if(folder.count !== null) {
        --folder.count;
      }
    }

    if(newDialogIndex) {
      insertInDescendSortedArray(dialogs, dialog, (dialog) => this.getDialogIndex(dialog, indexKey), -1);

      if(wasIndex === -1 && folder.count !== null) {
        ++folder.count;
      }
    }

    return true;
  }

  public prepareDialogUnreadCountModifying(dialog: AnyDialog, toggle?: boolean) {
    if(isSavedDialog(dialog)) {
      return () => {};
    }

    const isTopic = isForumTopic(dialog);
    const callbacks: NoneToVoidFunction[] = [];

    const folderId = isTopic ? this.getFilterIdForForum(dialog) : dialog.folder_id;
    callbacks.push(this.prepareFolderUnreadCountModifyingByDialog(folderId, dialog, toggle));

    if(!isTopic) {
      const filters = this.filtersStorage.getFilters();
      for(const id in filters) {
        const filter = filters[id];
        if(this.filtersStorage.testDialogForFilter(dialog, filter)) {
          callbacks.push(this.prepareFolderUnreadCountModifyingByDialog(filter.id, dialog, toggle));
        }
      }
    }

    return () => !toggle && callbacks.forEach((callback) => callback());
  }

  public prepareFolderUnreadCountModifyingByDialog(folderId: number, dialog: AnyDialog, toggle?: boolean) {
    if(isSavedDialog(dialog)) {
      if(toggle !== undefined) {
        return;
      }

      return () => {};
    }

    const wasUnreadCount = this.appMessagesManager.getDialogUnreadCount(dialog);
    const wasUnmuted = this.isDialogUnmuted(dialog);
    const wasUnreadMentionsCount = wasUnreadCount ? dialog.unread_mentions_count : 0;

    if(toggle !== undefined) {
      const addMessagesCount = toggle ? wasUnreadCount : -wasUnreadCount;
      // this.modifyFolderUnreadCount(folderId, addMessagesCount, !!wasUnreadCount, wasUnreadCount && wasUnmuted, dialog);
      this.modifyFolderUnreadCount(
        folderId,
        addMessagesCount,
        !!(toggle && wasUnreadCount),
        !!(toggle && wasUnreadCount && wasUnmuted),
        !!(toggle && wasUnreadMentionsCount),
        dialog
      );
      return;
    }

    return () => {
      const newUnreadCount = this.appMessagesManager.getDialogUnreadCount(dialog);
      const newUnmuted = this.isDialogUnmuted(dialog);
      const newUnreadMentionsCount = newUnreadCount ? dialog.unread_mentions_count : 0;

      const addMessagesCount = newUnreadCount - wasUnreadCount;
      this.modifyFolderUnreadCount(
        folderId,
        addMessagesCount,
        !!newUnreadCount,
        !!(newUnreadCount && newUnmuted),
        !!newUnreadMentionsCount,
        dialog
      );
    };
  }

  public modifyFolderUnreadCount(
    folderId: number,
    addMessagesCount: number,
    toggleDialog: boolean,
    toggleUnmuted: boolean,
    toggleMentions: boolean,
    dialog: Dialog | ForumTopic
  ) {
    const {peerId} = dialog;
    const isForum = this.appPeersManager.isForum(peerId);
    const isTopic = isForumTopic(dialog);
    if(isForum && !isTopic && !(dialog as Dialog).pFlags.view_forum_as_messages) {
      const forumUnreadCount = this.getForumUnreadCount(peerId);
      if(forumUnreadCount instanceof Promise) {
        forumUnreadCount.then(({count, hasUnmuted}) => {
          dialog = this.getDialogOnly(peerId);
          const folder = this.getFolder(folderId);
          if(
            !dialog ||
            !this.appPeersManager.isForum(peerId) ||
            !folder ||
            !folder.dialogs.some((dialog) => dialog.peerId === peerId)
          ) {
            return;
          }

          this.modifyFolderUnreadCount(
            folderId,
            0,
            false,
            false,
            false,
            dialog
          );
        });

        return;
      } else {
        addMessagesCount = 0;
        toggleDialog = forumUnreadCount.count > 0;
        toggleUnmuted = forumUnreadCount.hasUnmuted;
      }
    }

    const folder = this.getFolder(folderId);
    if(addMessagesCount) {
      folder.unreadMessagesCount = Math.max(0, folder.unreadMessagesCount + addMessagesCount);
    }

    const key = getDialogKey(dialog);
    if(toggleDialog) {
      folder.unreadPeerIds.add(key);
    } else {
      folder.unreadPeerIds.delete(key);
    }

    if(toggleUnmuted) {
      folder.unreadUnmutedPeerIds.add(key);
    } else {
      folder.unreadUnmutedPeerIds.delete(key);
    }

    if(toggleMentions) {
      folder.unreadMentionsPeerIds.add(key);
    } else {
      folder.unreadMentionsPeerIds.delete(key);
    }

    folder.dispatchUnreadTimeout ??= ctx.setTimeout(() => {
      folder.dispatchUnreadTimeout = undefined;
      const _folder = {...folder};
      delete _folder.dialogs;
      this.rootScope.dispatchEvent('folder_unread', _folder);

      if(isTopic) { // * refresh forum dialog unread count
        this.processChangedUnreadOrUnmuted(peerId);
      }
    }, 0);
  }

  /**
   * [PhantomChat] Record an unread count the main thread decided. Live PhantomChat
   * messages reach the chat list through a main-thread `dialogs_multiupdate`, so
   * the row's badge updated while this dialog, and the folder unread sets every
   * folder badge reads, stayed stale until a reload. No-op without a Worker row.
   * Writes the Worker's in-memory dialog only: nothing is persisted, the count is
   * re-derived from the store on the next reload or Worker restart.
   */
  public setLocalDialogUnreadCount(peerId: PeerId, unreadCount: number, clearUnreadMark?: boolean) {
    const dialog = this.getDialogOnly(peerId);
    if(!dialog) {
      return;
    }

    const releaseUnreadCount = this.prepareDialogUnreadCountModifying(dialog);
    dialog.unread_count = unreadCount;
    if(clearUnreadMark) {
      delete dialog.pFlags.unread_mark;
    }
    releaseUnreadCount();
  }

  public processChangedUnreadOrUnmuted(peerId: PeerId) {
    const dialog = this.getDialogOnly(peerId);
    if(!dialog) {
      return;
    }

    this.processDialogForFilters(dialog);
    this.prepareDialogUnreadCountModifying(dialog)(); // * because counter won't be changed if only changed muted status
    this.rootScope.dispatchEvent('dialog_unread', {
      peerId,
      dialog
    });
  }

  /**
   * @param fallbackDate date in SECONDS to use when neither the top message nor
   * a draft yields one, instead of stamping `now`. Callers that hold a value
   * which is merely a lower bound on the row's age (a build-time sort anchor)
   * must pass it here rather than in place of this call.
   */
  public generateIndexForDialog(
    dialog: AnyDialog,
    justReturn?: boolean,
    message?: MyMessage,
    noPinnedOrderUpdate?: boolean,
    fallbackDate?: number
  ) {
    if(!justReturn/*  && !isTopic */) {
      return;
    }

    const isTopic = isForumTopic(dialog);
    const _isDialog = isDialog(dialog);
    let topDate = 0, isPinned: boolean;
    if(isTopic && dialog.pFlags.hidden && CAN_HIDE_TOPIC) { // general topic must be first
      topDate = this.generateDialogPinnedDateByIndex(0xFFF);
      isPinned = true;
    } else if(dialog.pFlags.pinned && !noPinnedOrderUpdate) {
      topDate = this.generateDialogPinnedDate(dialog);
      isPinned = true;
    } else {
      topDate = fallbackDate ?? 0;
      const {peerId} = dialog;
      message ||= this.appMessagesManager.getMessageByPeer(peerId, dialog.top_message);

      topDate = (message as Message.message)?.date || topDate;

      if(_isDialog) {
        const channelId = this.appPeersManager.isChannel(peerId) && peerId.toChatId();
        if(channelId) {
          const channel = this.appChatsManager.getChat(channelId) as Chat.channel;
          if(!topDate || (channel.date && channel.date > topDate)) {
            topDate = channel.date;
          }
        }
      }

      if(
        (isTopic || _isDialog) &&
        dialog.draft?._ === 'draftMessage' &&
        dialog.draft.date > topDate
      ) {
        topDate = dialog.draft.date;
      }
    }

    topDate ||= tsNow(true);

    const index = this.generateDialogIndex(topDate, isPinned);
    if(justReturn) {
      return index;
    }

    const indexKey = getDialogIndexKey((dialog as Dialog).folder_id);
    setDialogIndex(dialog, indexKey, index);
  }

  public generateDialogPinnedDateByIndex(pinnedIndex: number) {
    return 0x7fff0000 + (pinnedIndex & 0xFFFF); // 0xFFFF - потому что в папках может быть бесконечное число пиннедов
  }

  public generateDialogPinnedDate(dialog: AnyDialog) {
    const order = this.getPinnedOrdersByDialog(dialog);

    const dialogKey = getDialogKey(dialog);
    let pinnedIndex = order.indexOf(dialogKey);
    if(pinnedIndex === -1) {
      order.unshift(dialogKey);
      pinnedIndex = 0;

      if(isDialog(dialog)) {
        this.savePinnedOrders();
      }
    }

    return this.generateDialogPinnedDateByIndex(order.length - 1 - pinnedIndex);
  }

  /* public generateDialog(peerId: PeerId) {
    const dialog: Dialog = {
      _: 'dialog',
      pFlags: {},
      peer: this.appPeersManager.getOutputPeer(peerId),
      top_message: 0,
      read_inbox_max_id: 0,
      read_outbox_max_id: 0,
      unread_count: 0,
      unread_mentions_count: 0,
      notify_settings: {
        _: 'peerNotifySettings',
      },
    };

    return dialog;
  } */

  private getDialogMessageForState(dialog: AnyDialog) {
    const {peerId} = dialog;
    const threadId = isSavedDialog(dialog) ? dialog.savedPeerId : undefined;
    const historyStorage = this.appMessagesManager.getHistoryStorage(peerId, threadId);
    const messagesStorage = this.appMessagesManager.getHistoryMessagesStorage(peerId);
    const history = historyStorage.history.slice;
    let incomingMessage: MyMessage;
    for(let i = 0, length = history.length; i < length; ++i) {
      const mid = history[i];
      const message: MyMessage = this.appMessagesManager.getMessageFromStorage(messagesStorage, mid);
      if(message && !message.pFlags.is_outgoing/*  || peerId === SERVICE_PEER_ID */) {
        incomingMessage = message;
        break;
      }
    }

    return incomingMessage;
  }

  public setDialogToState(dialog: AnyDialog) {
    if(!isDialog(dialog)) {
      return;
    }

    const {peerId, pts} = dialog;
    const incomingMessage = this.getDialogMessageForState(dialog);
    if(incomingMessage) {
      const peerIds = getPeerIdsFromMessage(incomingMessage);
      this.peersStorage.requestPeersForKey(peerIds, `topMessage_${peerId}`);
    }

    dialog.topMessage = incomingMessage;

    // DO NOT TOUCH THESE LINES, SOME REAL MAGIC HERE.
    // * Read service chat when refreshing page with outgoing & getting new service outgoing message
    /* if(incomingMessage && dialog.read_inbox_max_id >= dialog.top_message) {
      dialog.unread_count = 0;
    }

    dialog.read_inbox_max_id = this.appMessagesIdsManager.clearMessageId(dialog.read_inbox_max_id);
    dialog.read_outbox_max_id = this.appMessagesIdsManager.clearMessageId(dialog.read_outbox_max_id); */
    // CAN TOUCH NOW

    if(peerId.isAnyChat() && pts) {
      const newPts = this.apiUpdatesManager.getChannelState(peerId.toChatId(), pts).pts;
      dialog.pts = newPts;
    }

    this.storage.set({
      [peerId]: dialog
    });

    this.peersStorage.requestPeer(peerId, 'dialog');

    /* for(let id in this.filtersStorage.filters) {
      const filter = this.filtersStorage.filters[id];

      if(this.filtersStorage.testDialogForFilter(dialog, filter)) {

      }
    } */
  }

  public pushDialog({dialog, offsetDate, ignoreOffsetDate, saveGlobalOffset}: {
    dialog: AnyDialog,
    offsetDate?: number,
    ignoreOffsetDate?: boolean,
    saveGlobalOffset?: boolean
  }) {
    const _isDialog = isDialog(dialog);
    const {peerId} = dialog;
    const key = getDialogKey(dialog);

    if(_isDialog) {
      this.dialogs[key] = dialog;
    } else if(isForumTopic(dialog)) {
      const forumTopics = this.getForumTopicsCache(peerId);
      forumTopics.topics.set(key, dialog);
    } else if(isSavedDialog(dialog)) {
      this.savedDialogs[key] = dialog;
    }

    offsetDate ??= this.getDialogOffsetDate(dialog);

    // if(!isTopic) {
    this.processDialogForFilters(dialog);
    // }

    if(offsetDate && !dialog.pFlags.pinned) {
      if(_isDialog && saveGlobalOffset) {
        const savedGlobalOffsetDate = this.dialogsOffsetDate[GLOBAL_FOLDER_ID];
        if(!savedGlobalOffsetDate || offsetDate < savedGlobalOffsetDate) {
          this.setDialogOffsetDate(GLOBAL_FOLDER_ID, offsetDate);
        }
      }

      const folderId = this.getDialogFilterId(dialog);
      const savedOffsetDate = this.dialogsOffsetDate[folderId];
      if(!savedOffsetDate || offsetDate < savedOffsetDate) {
        // if(pos !== -1) {
        if(!ignoreOffsetDate && !this.isDialogsLoaded(folderId)) {
          // Chats-vanish breadcrumb: this hides a chat from the list (its data
          // stays). The launch reconcile restores it; the log says when it hit.
          this.log?.warn('saveDialog: dropping dialog older than the loaded window', {peerId, folderId, offsetDate, savedOffsetDate});
          this.dropDialog(peerId, getDialogThreadId(dialog), true);
          return;
        }

        this.setDialogOffsetDate(folderId, offsetDate);
      }
    }

    this.setDialogToState(dialog);

    // if(pos === -1) {
    // this.prepareFolderUnreadCountModifyingByDialog(folder_id, dialog, true);
    // }

    // const indexKey = getDialogIndexKey(folder_id);
    // /* const newPos =  */insertInDescendSortedArray(dialogs, dialog, (dialog) => getDialogIndex(dialog, indexKey), -1);
    /* if(pos !== -1 && pos !== newPos) {
      rootScope.dispatchEvent('dialog_order', {dialog, pos: newPos});
    } */
  }

  public dropDialogFromFolders(peerId: PeerId, topicOrSavedId?: number, keepLocal?: boolean) {
    const foundDialog = this.getDialog(peerId, undefined, topicOrSavedId, false);
    const [dialog, index] = foundDialog;
    if(dialog) {
      const filterId = this.getDialogFilterId(dialog);

      // const folder = this.getFolder(filterId);
      // folder.dialogs.splice(index, 1);
      const wasPinned = indexOfAndSplice(this.getPinnedOrders(filterId), getDialogKey(dialog)) !== undefined;

      this.processDialogForFilters(dialog, true);

      if(!keepLocal) {
        if(isForumTopic(dialog)) {
          const cache = this.getForumTopicsCache(peerId);
          cache.index.indexObject(topicOrSavedId, '');
        } else if(isSavedDialog(dialog)) {

        } else {
          this.dialogsIndex.indexObject(peerId, '');
        }
      }

      if(wasPinned) {
        this.savePinnedOrders();
      }
    }

    return foundDialog;
  }

  public dropDialog(peerId: PeerId, topicOrSavedId?: number, keepLocal?: boolean) {
    const dialog = this.getAnyDialog(peerId, topicOrSavedId);
    const foundDialog = this.dropDialogFromFolders(peerId, topicOrSavedId, keepLocal);
    if(dialog) {
      if(!keepLocal) {
        if(isForumTopic(dialog)) {
          this.getForumTopicsCache(peerId).topics.delete(topicOrSavedId);
        } else if(isSavedDialog(dialog)) {
          delete this.savedDialogs[topicOrSavedId];
        } else {
          delete this.dialogs[peerId];
        }
      }

      this.clearDialogFromState(dialog, keepLocal);
    }

    return foundDialog;
  }

  public clearDialogFromState(dialog: AnyDialog, keepLocal: boolean) {
    if(!isDialog(dialog)) {
      return;
    }

    const {peerId} = dialog;
    this.peersStorage.requestPeersForKey([], `topMessage_${peerId}`);
    this.peersStorage.releasePeer(peerId, 'dialog');
    this.storage.delete(peerId, keepLocal);
  }

  public dropDialogWithEvent(peerId: PeerId, topicOrSavedId?: number) {
    const dropped = this.dropDialog(peerId, topicOrSavedId);
    if(dropped.length) {
      this.rootScope.dispatchEvent('dialog_drop', dropped[0]);
    }

    return dropped;
  }

  /**
   * leaving chat, leaving channel, deleting private dialog
   */
  public dropDialogOnDeletion(peerId: PeerId, topicOrSavedId?: number) {
    this.dropDialogWithEvent(peerId, topicOrSavedId);

    // * drop 'you joined this channel' service message
    if(this.appPeersManager.isBroadcast(peerId)) {
      const historyStorage = this.appMessagesManager.getHistoryStorage(peerId);
      const mid = historyStorage?.channelJoinedMid;
      if(mid) {
        historyStorage.channelJoinedMid = undefined;
        this.apiUpdatesManager.processLocalUpdate({
          _: 'updateDeleteChannelMessages',
          channel_id: peerId.toChatId(),
          messages: [mid],
          pts: undefined,
          pts_count: undefined
        });
      }
    }

    this.rootScope.dispatchEvent('peer_deleted', peerId);
  }

  public applyDialogs(
    result: MessagesPeerDialogs | MessagesForumTopics | ({_: 'messages.savedDialogs', dialogs: SavedDialog[]} & Parameters<AppMessagesManager['saveApiResult']>[0]),
    peerId?: PeerId
  ) {
    // * В эту функцию попадут только те диалоги, в которых есть read_inbox_max_id и read_outbox_max_id, в отличие от тех, что будут в getTopMessages

    const isForum = result._ === 'messages.forumTopics';
    const isSaved = result._ === 'messages.savedDialogs';
    const isDialog = !isForum && !isSaved;
    const items = isForum ? result.topics : result.dialogs;
    if(isForum) {
      this.processTopics(peerId, result);
    } else if(isDialog) {
      // ! fix 'dialogFolder', maybe there is better way to do it, this only can happen by 'messages.getPinnedDialogs' by folder_id: 0
      forEachReverse(result.dialogs, (dialog, idx, arr) => {
        if(dialog._ === 'dialogFolder') {
          arr.splice(idx, 1);
        }
      });
    }

    this.appMessagesManager.saveApiResult(result);

    // this.appMessagesManager.log('applyConversation', dialogsResult);

    const updatedDialogs: BroadcastEvents['dialogs_multiupdate'] = new Map();
    const getUpdateCache = (peerId: PeerId) => {
      let cache = updatedDialogs.get(peerId);
      if(!cache) {
        updatedDialogs.set(peerId, cache = {});
      }

      return cache;
    };

    items.forEach((dialog) => {
      assumeType<AnyDialog>(dialog);
      const peerId = this.getDialogPeerId(dialog);
      let topMid = dialog.top_message;

      const {pendingTopMsgs} = this.appMessagesManager;
      let pendingTopMsgKey: keyof typeof pendingTopMsgs, dialogKey: number;
      if(isDialog) {
        pendingTopMsgKey = peerId;
      } else if(isForum) {
        dialogKey = this.appMessagesIdsManager.generateMessageId(
          (dialog as ForumTopic).id,
          this.getDialogPeerId(dialog).toChatId()
        );
        pendingTopMsgKey = `${peerId}_${dialogKey}`;
      } else {
        dialogKey = getPeerId((dialog as SavedDialog).peer);
        pendingTopMsgKey = `${peerId}_${dialogKey}`;
      }

      const topPendingMid = pendingTopMsgs[pendingTopMsgKey];
      if(topPendingMid) {
        const topPendingMessage = this.appMessagesManager.getMessageByPeer(peerId, topPendingMid) as MyMessage;
        const topMessage = this.appMessagesManager.getMessageByPeer(peerId, topMid) as MyMessage;
        if(!topMid || (topPendingMessage && (!topMessage || topPendingMessage?.date > topMessage?.date))) {
          dialog.top_message = topMid = topPendingMid;
          this.appMessagesManager.getHistoryStorage(peerId, dialogKey)._maxId = topPendingMid;
        }
      }

      if(topMid || (dialog as Dialog | ForumTopic).draft?._ === 'draftMessage') {
        if(this.saveDialog({dialog})) {
          const cache = getUpdateCache(peerId);

          if(isForum) {
            (cache.topics ??= new Map()).set(
              (dialog as ForumTopic).id,
              dialog as ForumTopic
            );
          } else if(isSaved) {
            (cache.saved ??= new Map()).set(
              (dialog as SavedDialog).savedPeerId,
              dialog as SavedDialog
            );
          } else {
            cache.dialog = dialog as Dialog;
          }
        }
      } else {
        this.dropDialogWithEvent(peerId, dialogKey);
      }

      const key = this.appMessagesManager.getUpdateAfterReloadKey(peerId, dialogKey);
      const updates = this.appMessagesManager.newUpdatesAfterReloadToHandle[key];
      if(updates !== undefined) {
        const slicedUpdates = [...updates]; // ! have to clone set, otherwise will have infinite loop if element is inserted again
        for(const update of slicedUpdates) {
          updates.delete(update);
          this.apiUpdatesManager.saveUpdate(update);
        }

        if(!updates.size) {
          delete this.appMessagesManager.newUpdatesAfterReloadToHandle[key];
        }
      }
    });

    if(updatedDialogs.size) {
      this.rootScope.dispatchEvent('dialogs_multiupdate', updatedDialogs);
    }
  }

  public applyLocalForumTopics(topics: ForumTopic[]) {
    this.dialogsStorage.applyDialogs({
      _: 'messages.forumTopics',
      topics: topics,
      count: 0,
      chats: [],
      messages: [],
      pFlags: {},
      pts: 0,
      users: []
    });
  }

  // ! do not use draft here, empty dialogs with drafts are excluded from .getDialogs response
  private getDialogOffsetDate(dialog: AnyDialog) {
    const message = this.getDialogMessageForState(dialog);
    return message?.date || 0;
  }

  private setDialogOffsetDate(folderId: number, offsetDate: number) {
    this.log('setting offset date', folderId, offsetDate);
    return this.dialogsOffsetDate[folderId] = offsetDate;
  }

  public canSaveDialog(peerId: PeerId, dialog: Dialog) {
    if(peerId.isAnyChat()) {
      const chat: Chat = this.appChatsManager.getChat(peerId.toChatId());
      // ! chatForbidden stays for chat where you're kicked
      if(
        chat._ === 'channelForbidden' ||
        // (chat as Chat.chat).pFlags.deactivated || // ! deactivated means migrated, must save them
        // || chat._ === 'chatForbidden'
        (chat as Chat.chat).pFlags.left
        // || (chat as any).pFlags.kicked
      ) {
        return false;
      }
    } else if(this.appUsersManager.isDeleted(peerId.toUserId()) && !getServerMessageId(dialog.top_message)) {
      return false;
    }

    return true;
  }

  public getDialogPeerId(dialog: AnyDialog) {
    const {peerId} = dialog;
    if(peerId) {
      return peerId;
    }

    if(isSavedDialog(dialog)) {
      return this.appPeersManager.peerId;
    }

    return this.appPeersManager.getPeerId(dialog.peer);
  }

  /**
   * Won't save migrated from peer, forbidden peers, left and kicked
   */
  /**
   * PhantomChat: the virtual MTProto server (createTwebDialog) never carries a
   * `draft` on dialogs. Stock tweb treats every incoming dialog's draft as the
   * server truth, so each getDialogs / reloadConversation re-save would DELETE
   * the locally-saved draft (silently: notify is off, so the "Draft:" preview
   * lingered while the input came back empty). An absent draft now means
   * "no server opinion — keep local"; only an explicit draft (incl.
   * draftMessageEmpty) overwrites or clears it.
   */
  public reconcileDialogDraft(dialog: {draft?: DraftMessage}, peerId: PeerId, topicId?: number) {
    if(dialog.draft === undefined) {
      return this.appDraftsManager.getDraft(peerId, topicId);
    }

    return this.appDraftsManager.saveDraft({
      peerId,
      threadId: topicId,
      draft: dialog.draft
    });
  }

  public saveDialog({
    dialog,
    folderId,
    ignoreOffsetDate,
    saveGlobalOffset
  }: {
    dialog: AnyDialog,
    folderId?: REAL_FOLDER_ID,
    ignoreOffsetDate?: boolean,
    saveGlobalOffset?: boolean
  }) {
    const isTopic = isForumTopic(dialog);
    const isSaved = isSavedDialog(dialog);
    const _isDialog = isDialog(dialog);

    const peerId = this.getDialogPeerId(dialog);
    const channelId = this.appPeersManager.isChannel(peerId) ? peerId.toChatId() : undefined;

    const savedPeerId = isSaved ? getPeerId(dialog.peer) : undefined;
    const topicId = isTopic ?
      dialog.id = this.appMessagesIdsManager.generateMessageId(dialog.id, channelId) :
      (isSaved ? savedPeerId : undefined);
    if(_isDialog) {
      folderId ??= dialog.folder_id ?? FOLDER_ID_ALL;
    }

    if(!peerId) {
      this.log.error('saveConversation no peerId???', dialog, folderId);
      return false;
    }

    if(_isDialog && dialog._ !== 'dialog'/*  || peerId === 239602833 */) {
      this.log.error('saveConversation not regular dialog', dialog, Object.assign({}, dialog));
    }

    if(_isDialog && !channelId && peerId.isAnyChat()) {
      const chat = this.appChatsManager.getChat(peerId.toChatId()) as Chat.chat;
      if(chat && chat.migrated_to && chat.pFlags.deactivated) {
        const migratedToPeer = this.appPeersManager.getPeerId(chat.migrated_to);
        this.appMessagesManager.migratedFromTo[peerId] = migratedToPeer;
        this.appMessagesManager.migratedToFrom[migratedToPeer] = peerId;
        dialog.migratedTo = migratedToPeer;
        // return;
      }
    }

    if(_isDialog && !this.canSaveDialog(peerId, dialog)) {
      return false;
    }

    // PhantomChat phantom-dialog guard: a tweb peerless contact created before
    // ownPubkey was ready ends up with `top_message: 0` and no draft. Tweb's
    // getDialogs post-processing logs "something strange with dialog" for
    // each one on every refresh, and the phantom never gets a server-side
    // top_message that would heal it. Refuse to push it through filters /
    // folder arrays so it never appears in the chat-list iteration.
    if(_isDialog && peerId.isUser() && !dialog.top_message && !(dialog as Dialog).draft && !isSaved) {
      const existing = this.dialogs[peerId];
      if(existing) {
        // Boot self-heal: an older client may have pushed this phantom into
        // folder arrays already. Drop it from there so getFolderDialogs no
        // longer iterates it. We leave `this.dialogs[peerId]` alone — that
        // map is owned by the storage cache.
        for(const folderId in this.folders) {
          const arr = this.folders[folderId].dialogs;
          const idx = arr.indexOf(existing as any);
          if(idx !== -1) arr.splice(idx, 1);
        }
      }
      return false;
    }

    if(isTopic) {
      const cache = this.getForumTopicsCache(peerId);
      cache.index.indexObject(topicId, dialog.title);
    } else if(_isDialog && !dialog.migratedTo) {
      const peerText = this.appPeersManager.getPeerSearchText(peerId);
      this.dialogsIndex.indexObject(peerId, peerText);
    }

    const wasDialogBefore = this.getAnyDialog(peerId, topicId);

    let mid: number, message: MyMessage;
    if(dialog.top_message || true) {
      mid = this.appMessagesIdsManager.generateMessageId(dialog.top_message, channelId);// dialog.top_message;

      // preserve outgoing message
      const wasTopMessage = wasDialogBefore?.top_message && this.appMessagesManager.getMessageByPeer(peerId, wasDialogBefore.top_message) as MyMessage;
      if(wasTopMessage?.pFlags?.is_outgoing && wasDialogBefore.top_message >= mid) {
        mid = wasDialogBefore.top_message;
      }

      message = this.appMessagesManager.getMessageByPeer(peerId, mid);
    }/*  else {
      mid = this.appMessagesManager.generateTempMessageId(peerId);
      message = {
        _: 'message',
        id: mid,
        mid,
        from_id: this.appPeersManager.getOutputPeer(this.appUsersManager.getSelf().id.toPeerId(false)),
        peer_id: this.appPeersManager.getOutputPeer(peerId),
        pFlags: {out: true},
        date: 0,
        message: ''
      };
      this.appMessagesManager.saveMessages([message], {isOutgoing: true});
    } */

    // if(!message?.pFlags) {
    //   this.appMessagesManager.log.error('saveConversation no message:', dialog, message);
    // }

    dialog.top_message = mid;
    // dialog.unread_count = wasDialogBefore && dialog.read_inbox_max_id === getServerMessageId(wasDialogBefore.read_inbox_max_id) ? wasDialogBefore.unread_count : dialog.unread_count;
    if(!isSaved) {
      dialog.read_inbox_max_id = this.appMessagesIdsManager.generateMessageId(wasDialogBefore && !dialog.read_inbox_max_id ? (wasDialogBefore as typeof dialog).read_inbox_max_id : dialog.read_inbox_max_id, channelId);
      dialog.read_outbox_max_id = this.appMessagesIdsManager.generateMessageId(wasDialogBefore && !dialog.read_outbox_max_id ? (wasDialogBefore as typeof dialog).read_outbox_max_id : dialog.read_outbox_max_id, channelId);
    }

    if(_isDialog && dialog.folder_id === undefined) {
      if(dialog._ === 'dialog') {
        // ! СЛОЖНО ! СМОТРИ В getTopMessages
        dialog.folder_id = wasDialogBefore ? (wasDialogBefore as typeof dialog).folder_id : folderId;
      }/*  else if(dialog._ === 'dialogFolder') {
        dialog.folder_id = dialog.folder.id;
      } */
    }

    if(!isSaved) {
      dialog.draft = this.reconcileDialogDraft(dialog, peerId, topicId);
    } else {
      dialog.savedPeerId = savedPeerId;
    }
    dialog.peerId = peerId;
    // dialog.indexes ??= {} as any;

    // * Because we saved message without dialog present
    if(!isSaved && message && message.pFlags.is_outgoing) {
      const isOut = message.pFlags.out;
      const maxId = dialog[isOut ? 'read_outbox_max_id' : 'read_inbox_max_id'];
      if(mid > maxId) {
        message.pFlags.unread = true;

        if(!dialog.unread_count && !isOut) {
          ++dialog.unread_count;
        }
      } else {
        delete message.pFlags.unread;
      }
    }

    const historyStorage = this.appMessagesManager.getHistoryStorage(peerId, topicId);
    const slice = historyStorage.history.slice;
    if(!mid) {

    } else if(!slice.length || !slice.isEnd(SliceEnd.Bottom)) {  // * second condition will probably never happen, however, if it does, then it will fix slice with top_message
      historyStorage.history.unshift(mid);
      historyStorage.count ||= historyStorage.history.length;
      if(this.appMessagesManager.mergeReplyKeyboard(historyStorage, message)) {
        this.rootScope.dispatchEvent('history_reply_markup', {peerId});
      }

      if(historyStorage.originalInsertSlice) {
        this.appMessagesManager.insertChannelJoinedService(peerId, historyStorage, historyStorage.history.slice);
      }
    } else if(_isDialog && !wasDialogBefore) {
      this.appMessagesManager.insertChannelJoinedService(peerId, historyStorage);
    }

    // * if set channel joined message
    if(_isDialog && dialog.top_message < historyStorage.history.first[0]) {
      mid = dialog.top_message = historyStorage.history.first[0];
      dialog.topMessage = this.appMessagesManager.getMessageByPeer(peerId, dialog.top_message);
    }

    historyStorage._maxId = mid;
    if(!isSaved) {
      historyStorage.readMaxId = dialog.read_inbox_max_id;
      historyStorage.readOutboxMaxId = dialog.read_outbox_max_id;

      this.appNotificationsManager.savePeerSettings({
        peerId,
        threadId: isTopic ? dialog.id : undefined,
        settings: dialog.notify_settings
      });
    }

    if(_isDialog && channelId && dialog.pts) {
      this.apiUpdatesManager.addChannelState(channelId, dialog.pts);
    }

    this.generateIndexForDialog(dialog);

    if(wasDialogBefore) {
      // fix unread count
      const releaseUnreadCount = this.dialogsStorage.prepareDialogUnreadCountModifying(wasDialogBefore);
      safeReplaceObject(wasDialogBefore, dialog);
      releaseUnreadCount();
    }

    this.pushDialog({
      dialog,
      ignoreOffsetDate,
      saveGlobalOffset
    });

    if(isTopic) {
      this.processTopicUpdate(dialog, wasDialogBefore as ForumTopic);
    }

    return true;
  }

  public processTopicUpdate(topic: ForumTopic, oldTopic?: ForumTopic) {
    if(!oldTopic) {
      return;
    }

    const {peerId, id: threadId} = topic;
    const isIconChanged = topic.icon_emoji_id !== (oldTopic as ForumTopic).icon_emoji_id;
    const isTitleChanged = topic.title !== (oldTopic as ForumTopic).title;
    const isChanged = isIconChanged || isTitleChanged;

    if(isIconChanged) {
      this.rootScope.dispatchEvent('avatar_update', {peerId, threadId});
    }

    if(isChanged) {
      this.rootScope.dispatchEvent('peer_title_edit', {peerId, threadId});
    }
  }

  public getDialogs(options: {
    query?: string,
    offsetIndex?: number,
    limit?: number,
    filterId?: number,
    skipMigrated?: boolean,
    forceLocal?: boolean,
    recursion?: boolean,
    filterType?: FilterType
  }): MaybePromise<{
    dialogs: Folder['dialogs'],
    count: number,
    isTopEnd: boolean,
    isEnd: boolean
  }> {
    const {
      query = '',
      offsetIndex,
      limit = 20,
      filterId = FOLDER_ID_ALL,
      filterType = this.getFilterType(filterId),
      skipMigrated = filterType === FilterType.Forum,
      forceLocal,
      recursion
    } = options;

    const isForum = this.isFilterIdForForum(filterId);
    const isBotforum = this.appPeersManager.isBotforum(filterId);
    const isVirtualFilter = this.isVirtualFilter(filterId);
    if(!isVirtualFilter && !REAL_FOLDERS.has(filterId)) {
      const promises: Promise<any>[] = [];

      const fillContactsResult = this.appUsersManager.fillContacts();
      if(!fillContactsResult.cached) {
        promises.push(fillContactsResult.promise);
      }

      const reloadMissingDialogsPromise = this.filtersStorage.reloadMissingPeerIds(filterId);
      if(reloadMissingDialogsPromise) {
        promises.push(reloadMissingDialogsPromise);
      }

      if(promises.length) {
        return Promise.all(promises).then(() => {
          return this.getDialogs(options);
        });
      }
    }

    // let's load only first pages by certain folderId. next pages will load without folder filtering
    const realFolderId/* : REAL_FOLDER_ID */ =
      (!REAL_FOLDERS.has(filterId) || this.getOffsetDate(filterId)) && !isVirtualFilter ?
        GLOBAL_FOLDER_ID :
        filterId/*  as REAL_FOLDER_ID */;
    let curDialogStorage = this.getFolderDialogs(filterId, skipMigrated);

    const indexKey = this.getDialogIndexKeyByFilterId(filterId);
    const isSearchSupported = filterType !== FilterType.Saved;
    const isServerSearchSupported = filterType === FilterType.Forum;

    if(TEST_NO_SAVED && filterType === FilterType.Saved) {
      throw makeError('SAVED_DIALOGS_UNSUPPORTED');
    }

    if(query && isSearchSupported) {
      if(!limit || this.cachedResults.query !== query || this.cachedResults.folderId !== filterId || recursion) {
        this.cachedResults.query = query;
        this.cachedResults.folderId = filterId;

        const index = (isForum || isBotforum) ? this.getForumTopicsCache(filterId).index : this.dialogsIndex;
        const results = index.search(query);

        const dialogs: DialogsStorage['cachedResults']['dialogs'] = [];
        if(isForum || isBotforum) for(const topicId of results) {
          const topic = this.getForumTopic(filterId, topicId);
          if(topic) {
            dialogs.push(topic);
          }
        } else for(const peerId of results) {
          const dialog = this.dialogs[peerId];
          // A query searches for a CHAT, not for a folder listing, so it
          // deliberately ignores the Chats group exclusion: asking from folder 0
          // must still find a group. The exclusion in getFolderDialogs is a
          // list/badge presentation rule only.
          if(dialog && dialog.folder_id === filterId) {
            dialogs.push(dialog);
          }
        }

        dialogs.sort((d1, d2) => this.getDialogIndex(d2, indexKey) - this.getDialogIndex(d1, indexKey));
        this.cachedResults.dialogs = dialogs;
        this.cachedResults.count = dialogs.length;
      }

      curDialogStorage = this.cachedResults.dialogs;
    } else {
      this.cachedResults.query = '';
    }

    let offset = 0;
    if(offsetIndex > 0) {
      for(let length = curDialogStorage.length; offset < length; ++offset) {
        if(offsetIndex > this.getDialogIndex(curDialogStorage[offset], indexKey)) {
          break;
        }
      }
    }

    // A locally filtered system folder (Archive, Groups, Sessions) latches its
    // own marker below. Its first page usually comes back with an offset date
    // set, which makes realFolderId the global folder, so check both.
    const loadedAll = this.isDialogsLoaded(realFolderId) ||
      (!query && LOCALLY_COMPLETE_FOLDERS.has(filterId) && this.isDialogsLoaded(filterId));
    const isEnoughDialogs = curDialogStorage.length >= (offset + limit);
    if((isServerSearchSupported ? false : query) || loadedAll || isEnoughDialogs || forceLocal) {
      const dialogs = curDialogStorage.slice(offset, offset + limit);
      return {
        dialogs,
        count: loadedAll ? curDialogStorage.length : this.getFolder(filterId).count,
        isTopEnd: curDialogStorage.length && ((dialogs[0] && dialogs[0] === curDialogStorage[0]) || this.getDialogIndex(curDialogStorage[0], indexKey) < offsetIndex),
        isEnd: ((isServerSearchSupported ? false : query) || loadedAll) && (offset + limit) >= curDialogStorage.length
      };
    }

    return this.appMessagesManager.getTopMessages({
      limit,
      folderId: realFolderId,
      query,
      offsetTopicId: isForum && query ? (curDialogStorage[curDialogStorage.length - 1] as ForumTopic)?.id : undefined,
      offsetBotforumTopic: isBotforum ? (curDialogStorage[curDialogStorage.length - 1] as ForumTopic) : undefined
    }).then((result) => {
      if(query) {
        return this.getDialogs({
          ...options,
          forceLocal: true,
          recursion: true
        });
      }

      const folder = this.getFolder(filterId);
      // Client-side filtered folders — Groups (3) and custom filter folders
      // (id >= START_LOCAL_ID) — are pFlags/filter-driven views over the
      // global dialog set: no dialog carries folder_id === filterId, so
      // getTopMessages returns the GLOBAL folder count, not the filtered
      // subset. Using result.count for these makes the virtual list allocate
      // skeleton ("ghost") rows for non-existent dialogs (issue #42). Their
      // authoritative count is the locally-filtered dialog list length.
      // FOLDER_ID_ALL (0) also builds its list locally now (it drops group
      // chats, which live in the Groups folder instead), so its count must come
      // from that list too. Same reasoning as Groups: PhantomChat persists the
      // complete dialog set locally (folder 0 is filled by the dialog backfill,
      // not by paging), so the local list is the whole population and this count
      // is exact rather than "as much as has loaded".
      //
      // One accepted consequence: appMessagesManager decides `isEnd` with
      // `dialogsLength >= count`, where dialogsLength comes from this (group-free)
      // list and count is the server's group-inclusive one. For folder 0 that
      // comparison can therefore never be satisfied. The pager then ends on the
      // first empty page, and isEnd latches setDialogsLoaded(folderId, true), so
      // no request is repeated at the end of the list.
      // FOLDER_ID_ARCHIVE (1) is a real server folder in Telegram, where
      // result.count is the archived subset. PhantomChat's virtual server is
      // not: its messages.getDialogs ignores the requested folder_id and
      // answers EVERY folder with the global dialog set (`count:
      // dialogs.length`). Taking that count for the Archive sizes the virtual
      // list to the whole account and pads the surplus with permanent ghost
      // skeleton rows under the archived chats (owner batch 14). Every folder
      // whose membership is decided locally — which is now all of them — must
      // report the locally filtered length; only virtual filters (forum /
      // saved) carry their own counts.
      // Sessions (4) is local-only too: its membership is the SESSION peer
      // class, decided here, never by the server. Without the latch the pager
      // depends on the virtual server's whole-set `isEnd` for a folder it is
      // most likely to load EMPTY (you create a session, nothing in it yet).
      const isLocalSystemFolder = filterId === FOLDER_ID_GROUPS || filterId === FOLDER_ID_SESSION;
      const isLocallyFilteredFolder = !isVirtualFilter;

      if(skipMigrated) {
        curDialogStorage = this.getFolderDialogs(filterId, skipMigrated);
      }

      folder.count = isLocallyFilteredFolder ? curDialogStorage.length : result.count;

      // The virtual server answers every getDialogs with the WHOLE local
      // dialog set, and that set is persisted and restored at boot. So once one
      // fetch has come back, a locally filtered system folder is complete.
      // Without this latch Sessions, Groups and Archived never trusted the
      // saved list: every launch with fewer than a page of rows rescanned
      // every conversation in IndexedDB while the tab showed ghost rows.
      // Later changes reach these folders as live dialog updates.
      if(LOCALLY_COMPLETE_FOLDERS.has(filterId) && !this.isDialogsLoaded(filterId)) {
        this.setDialogsLoaded(filterId, true);
      }

      offset = 0;
      if(offsetIndex > 0) {
        for(let length = curDialogStorage.length; offset < length; ++offset) {
          if(offsetIndex > this.getDialogIndex(curDialogStorage[offset], indexKey)) {
            break;
          }
        }
      }

      // this.log.warn(offset, offset + limit, curDialogStorage.dialogs.length, this.dialogs.length);

      const dialogs = curDialogStorage.slice(offset, offset + limit);
      return {
        dialogs,
        count: isLocallyFilteredFolder ? curDialogStorage.length : (result.count ?? curDialogStorage.length),
        isTopEnd: curDialogStorage.length && ((dialogs[0] && dialogs[0] === curDialogStorage[0]) || this.getDialogIndex(curDialogStorage[0], indexKey) < offsetIndex),
        // isEnd: this.isDialogsLoaded(realFolderId) && (offset + limit) >= curDialogStorage.length
        isEnd: isLocalSystemFolder || (result.isEnd && curDialogStorage[curDialogStorage.length - 1] === dialogs[dialogs.length - 1])
      };
    });
  }

  public async markFolderAsRead(folderId: number) {
    const folder = this.getFolder(folderId);
    const peerIds = [...folder.unreadPeerIds];
    // Chats (0) neither lists a group nor counts one in its badge, so "mark this
    // folder read" must not reach into Groups either. Groups still carry
    // folder_id 0 as far as the server is concerned, hence the local exclusion.
    const targets = folderId === FOLDER_ID_ALL ? peerIds.filter((peerId) => !isGroupPeer(peerId)) : peerIds;
    for(const peerId of targets) {
      await this.appMessagesManager.markDialogUnread({peerId, read: true});
    }
  }

  // * FORUMS SECTION

  public flushForumTopicsCache(peerId: PeerId) {
    const cache = this.forumTopics.get(peerId);
    if(!cache) {
      return;
    }

    const folder = this.folders[peerId];
    if(folder) {
      if(folder.dispatchUnreadTimeout) {
        clearTimeout(folder.dispatchUnreadTimeout);
      }

      delete this.allDialogsLoaded[peerId];
      delete this.pinnedOrders[peerId];
      delete this.dialogsOffsetDate[peerId];
      delete this.folders[peerId];
    }

    cache.topics.clear();
    cache.temporaryTopics.clear();

    // for permanent delete
    // this.forumTopics.delete(peerId);
  }

  public getForumTopicsCache(peerId: PeerId) {
    let forumTopics = this.forumTopics.get(peerId);
    if(!forumTopics) {
      forumTopics = {
        topics: new Map(),
        temporaryTopics: new Map(),
        deletedTopics: new Set(),
        getTopicPromises: new Map(),
        index: this.createSearchIndex()
      };

      this.forumTopics.set(peerId, forumTopics);
    }

    return forumTopics;
  }

  public getForumTopicById(peerId: PeerId, topicId?: number): Promise<ForumTopic> {
    if(!this.appPeersManager.isForum(peerId) && !this.appPeersManager.isBotforum(peerId)) {
      return Promise.reject(makeError('CHANNEL_FORUM_MISSING'));
    }

    const cache = this.getForumTopicsCache(peerId);
    let promise: CancellablePromise<ForumTopic>;
    if(topicId) {
      promise = cache.getTopicPromises.get(topicId);
      if(promise) {
        return promise;
      }

      if(cache.deletedTopics.has(topicId)) {
        return Promise.resolve(undefined);
      }

      cache.getTopicPromises.set(topicId, promise = deferredPromise());
    }

    cache.getTopicsPromise ??= pause(0).then(() => {
      const promises: {[topicId: number]: typeof promise} = {};
      const ids: number[] = [];
      for(const [topicId, promise] of cache.getTopicPromises) {
        promises[topicId] = promise;
        ids.push(getServerMessageId(topicId));
      }

      cache.getTopicPromises.clear();

      const fullfillLeft = () => {
        for(const topicId in promises) {
          promises[topicId].resolve(undefined);
          cache.deletedTopics.add(+topicId);
        }
      };

      if(this.getForumTopicsCache(peerId) !== cache) {
        fullfillLeft();
        return;
      }

      const topicsFolder = this.getFolder(peerId);

      return Promise.all([
        this.apiManager.invokeApi('messages.getForumTopicsByID', {
          peer: this.appPeersManager.getInputPeerById(peerId),
          topics: ids
        }),
        topicsFolder.count === null && this.apiManager.invokeApi('messages.getForumTopics', {
          peer: this.appPeersManager.getInputPeerById(peerId),
          offset_date: 0,
          offset_id: 0,
          limit: 1,
          offset_topic: 0
        })
      ]).then(([messagesForumTopics, allMessagesForumTopicsResult]) => {
        if(this.getForumTopicsCache(peerId) !== cache) {
          return;
        }

        this.applyDialogs(messagesForumTopics, peerId);

        if(typeof allMessagesForumTopicsResult?.count === 'number') {
          topicsFolder.count = allMessagesForumTopicsResult.count;
        }

        messagesForumTopics.topics.forEach((forumTopic) => {
          if(isForumTopic(forumTopic as ForumTopic)) {
            promises[forumTopic.id]?.resolve(forumTopic as ForumTopic);
            delete promises[forumTopic.id];
          }
        });

        return messagesForumTopics;
      }, () => {}).then(() => {
        fullfillLeft();

        cache.getTopicsPromise = undefined;
        if(cache.getTopicPromises.size) {
          this.getForumTopicById(peerId);
        }
      });
    });

    return promise || cache.getTopicsPromise;
  }

  public setTemporaryForumTopic(topic: ForumTopic) {
    const cache = this.getForumTopicsCache(topic.peerId);
    cache.temporaryTopics.set(topic.id, topic);

    return () => {
      cache.temporaryTopics.delete(topic.id);
    };
  }

  public getForumTopic(peerId: PeerId, topicId: number) {
    const forumTopics = this.forumTopics.get(peerId);
    return forumTopics?.topics?.get(topicId) || forumTopics?.temporaryTopics?.get(topicId);
  }

  public getForumTopicOrReload(peerId: PeerId, topicId: number) {
    const forumTopic = this.getForumTopic(peerId, topicId);
    if(forumTopic) {
      return forumTopic;
    }

    const cache = this.getForumTopicsCache(peerId);
    return cache?.deletedTopics?.has(topicId) ? undefined : this.getForumTopicById(peerId, topicId);
  }

  public processTopics<T extends MaybePromise<{topics: MTForumTopic[], pts?: number}>>(peerId: PeerId, result: T) {
    return callbackify(result, (result) => {
      if('pts' in result && peerId.isAnyChat()) {
        this.apiUpdatesManager.addChannelState(peerId.toChatId(), result.pts);
      }

      const peer = this.appPeersManager.getOutputPeer(peerId);
      result.topics = result.topics.map((topic) => {
        if(!isForumTopic(topic as ForumTopic)) {
          return;
        }

        (topic as ForumTopic).peer = peer;
        topic.id = this.appMessagesIdsManager.generateMessageId(topic.id, (peer as Peer.peerChannel).channel_id);
        return topic;
      }).filter(Boolean);

      return result;
    });
  }

  public processTopicsPromise<T extends Promise<Parameters<DialogsStorage['processTopics']>[1]>>(peerId: PeerId, promise: T): T {
    return promise.then((result) => {
      this.processTopics(peerId, result);
      return result;
    }) as any;
  }

  public getForumUnreadCount(peerId: PeerId, ignoreIfAsMessages?: boolean) {
    if(!this.appPeersManager.isForum(peerId)) {
      return;
    }

    if(ignoreIfAsMessages) {
      const dialog = this.getDialogOnly(peerId);
      if(dialog && dialog.pFlags.view_forum_as_messages) {
        return;
      }
    }

    const folder = this.getFolder(peerId);

    const f = folder.dialogs.length >= 20 || this.isDialogsLoaded(peerId) ?
      folder.dialogs.slice(0, 20) :
      callbackify(this.getDialogs({filterId: peerId, limit: 20}), (result) => {
        return result.dialogs;
      });

    return callbackify(f, (dialogs) => {
      assumeType<ForumTopic[]>(dialogs);
      return {
        count: dialogs.reduce((acc, v) => acc + +!!v.unread_count, 0),
        hasUnmuted: dialogs.some((dialog) => dialog.unread_count && this.isDialogUnmuted(dialog))
      };
    });
  }

  public canManageTopic(forumTopic: ForumTopic) {
    if(forumTopic.pFlags.my) {
      return true;
    }

    const peerId = forumTopic.peerId;

    // Note: currently, it doesn't matter if the user can't create the topics inside the botforum. We allow the user to manage the topics anyway.
    if(this.appPeersManager.isBotforum(peerId)) return true;

    if(!peerId.isAnyChat()) return false;

    const chatId = peerId.toChatId();
    return ((this.appChatsManager.getChat(chatId) as Chat.channel).admin_rights ? this.appChatsManager.hasRights(forumTopic.peerId.toChatId(), 'manage_topics') : false);
  }

  // * FORUMS SECTION END

  // * SAVED SECTION

  public getSavedDialogById(peerId: PeerId) {
    let promise = this.savedDialogsPromises.get(peerId);
    if(promise) {
      return promise;
    }

    const myId = this.appPeersManager.peerId;
    promise = this.apiManager.invokeApi('messages.getSavedHistory', {
      peer: this.appPeersManager.getInputPeerById(peerId),
      add_offset: 0,
      hash: 0,
      limit: 1,
      max_id: 0,
      min_id: 0,
      offset_date: 0,
      offset_id: 0
    }).then((messagesMessages) => {
      assumeType<Exclude<MessagesMessages, MessagesMessages.messagesMessagesNotModified>>(messagesMessages);

      if(this.savedDialogsPromises.get(peerId) === promise) {
        this.savedDialogsPromises.delete(peerId);
      }

      this.appMessagesManager.saveApiResult(messagesMessages);

      const messages = messagesMessages.messages;
      const message = messages[0];
      if(!message) {
        this.log('reloaded saved dialog is empty', peerId);
        this.dropDialogOnDeletion(myId, peerId);
        return;
      }

      const pinnedOrder = this.getPinnedOrders(myId);
      const dialog: SavedDialog = {
        _: 'savedDialog',
        peer: this.appPeersManager.getOutputPeer(peerId),
        pFlags: {
          pinned: pinnedOrder.includes(peerId) || undefined
        },
        top_message: message.id || 0
      };

      this.log('saving reloaded saved dialog', peerId);
      this.applyDialogs({
        _: 'messages.savedDialogs',
        dialogs: [dialog]
      });

      return dialog.peerId ? dialog : undefined;
    });
  }

  // * SAVED SECTION END

  private handleDialogTogglePinned(dialog: AnyDialog, pinned: boolean, folderId: number) {
    if(dialog) {
      if(!pinned) {
        this.handleDialogUnpinning(dialog, folderId);
      } else { // means set
        dialog.pFlags.pinned = true;
      }

      this.generateIndexForDialog(dialog);
    }

    this.appMessagesManager.scheduleHandleNewDialogs(dialog.peerId, dialog);
  }

  private handleDialogsPinned(folderId: number, order: (Dialog['peerId'] | ForumTopic['id'] | SavedDialog['savedPeerId'])[]) {
    const isForum = this.isFilterIdForForum(folderId);
    const isSaved = folderId === this.appPeersManager.peerId;
    const isVirtualFolder = isForum || isSaved;
    this.resetPinnedOrder(folderId);
    this.getPinnedOrders(folderId).push(...order);
    this.savePinnedOrders();
    order.reverse(); // index must be higher
    const newPinned: {[id: typeof order[0]]: true} = {};
    order.forEach((id) => {
      newPinned[id] = true;

      const peerId = isVirtualFolder ? folderId : id;
      const topicOrSavedId = isVirtualFolder ? id : undefined;

      const dialog = this.getAnyDialog(peerId, topicOrSavedId);
      this.appMessagesManager.scheduleHandleNewDialogs(peerId, dialog);
      if(!dialog) {
        return;
      }

      dialog.pFlags.pinned = true;
      this.generateIndexForDialog(dialog);
    });

    const dialogs = this.getFolderDialogs(folderId, false);
    for(const dialog of dialogs) {
      if(!dialog.pFlags.pinned) {
        break;
      }

      if(!newPinned[getDialogKey(dialog)]) {
        delete dialog.pFlags.pinned;
        this.generateIndexForDialog(dialog);
        this.appMessagesManager.scheduleHandleNewDialogs(dialog.peerId, dialog);
      }
    }

    // Chats (0) excludes group chats from its list by presentation rule (see
    // getFolderDialogs), but the server still pins groups in folder 0. The loop
    // above only ever visits dialogs that list returns, so a group dropped from
    // the server's pin order would keep a stale pin nobody can see or clear.
    // Sweep groups separately, off the complete local index.
    if(folderId === FOLDER_ID_ALL) {
      const groupDialogs = this.getAllPersistedDialogs().filter((dialog) =>
        dialog.folder_id === FOLDER_ID_ALL && (dialog as Dialog).pFlags?.pinned);
      for(const dialog of groupDialogs) {
        if(!isGroupPeer(dialog.peerId)) continue;
        if(!newPinned[getDialogKey(dialog)]) {
          delete (dialog as Dialog).pFlags.pinned;
          this.generateIndexForDialog(dialog);
          this.appMessagesManager.scheduleHandleNewDialogs(dialog.peerId, dialog);
        }
      }
    }
  }

  // only 0 and 1 folders
  private onUpdateFolderPeers = (update: Update.updateFolderPeers) => {
    // this.log('updateFolderPeers', update);
    const peers = update.folder_peers;

    peers.forEach((folderPeer) => {
      const {folder_id, peer} = folderPeer;

      const peerId = this.appPeersManager.getPeerId(peer);
      const dialog = this.dropDialog(peerId, undefined, true)[0] as Dialog;
      if(dialog) {
        if(dialog.pFlags?.pinned) {
          this.handleDialogUnpinning(dialog, folder_id);
        }

        (dialog as Dialog).folder_id = folder_id as REAL_FOLDER_ID;
        this.generateIndexForDialog(dialog);
        this.pushDialog({dialog}); // need for simultaneously updatePinnedDialogs
      }

      this.appMessagesManager.scheduleHandleNewDialogs(peerId, dialog);
    });
  };

  private onUpdateDialogPinned = (update: Update.updateDialogPinned | Update.updateSavedDialogPinned) => {
    const peerId = this.appPeersManager.getPeerId((update.peer as DialogPeer.dialogPeer).peer);
    let dialog: AnyDialog, folderId: number;
    if(update._ === 'updateDialogPinned') {
      folderId = update.folder_id ?? FOLDER_ID_ALL;
      // this.log('updateDialogPinned', update);
      dialog = this.getDialogOnly(peerId);
    } else {
      folderId = this.appPeersManager.peerId;
      dialog = this.getAnyDialog(this.appPeersManager.peerId, peerId);
    }

    // этот код внизу никогда не сработает, в папках за пиннед отвечает updateDialogFilter
    /* if(update.folder_id > 1) {
      const filter = this.filtersStorage.filters[update.folder_id];
      if(update.pFlags.pinned) {
        filter.pinned_peers.unshift(peerId);
      } else {
        filter.pinned_peers.findAndSplice((p) => p === peerId);
      }
    } */

    this.handleDialogTogglePinned(dialog, update.pFlags.pinned, folderId);
  };

  private onUpdatePinnedForumTopic = (update: Update.updatePinnedForumTopic) => {
    const peerId = this.appPeersManager.getPeerId(update.peer);
    const channelId = peerId.isAnyChat() ? peerId.toChatId() : undefined;
    const topicId = this.appMessagesIdsManager.generateMessageId(update.topic_id, channelId);
    const topic = this.getForumTopic(peerId, topicId);
    if(!topic) {
      return;
    }

    this.handleDialogTogglePinned(topic, update.pFlags.pinned, this.getFilterIdForForum(topic));
  };

  private onUpdatePinnedDialogs = (update: Update.updatePinnedDialogs | Update.updatePinnedSavedDialogs) => {
    const isSaved = update._ === 'updatePinnedSavedDialogs';
    let folderId: number;
    if(isSaved) {
      folderId = this.appPeersManager.peerId;
    } else {
      folderId = update.folder_id ?? FOLDER_ID_ALL;
    }

    if(update.order) {
      this.handleDialogsPinned(folderId, update.order.map((peer) => this.appPeersManager.getPeerId((peer as DialogPeer.dialogPeer).peer)));
    } else {
      type S = Modify<MessagesSavedDialogs.messagesSavedDialogs, {dialogs: Array<SavedDialog>}>;
      let promise: Promise<MessagesPeerDialogs | S>;
      if(isSaved) {
        promise = this.apiManager.invokeApi('messages.getPinnedSavedDialogs') as Promise<S>;
      } else {
        promise = this.apiManager.invokeApi('messages.getPinnedDialogs', {
          folder_id: folderId
        });
      }

      promise.then((result) => {
        // * for test reordering and rendering
        // dialogsResult.dialogs.reverse();

        this.applyDialogs(result);

        this.handleDialogsPinned(folderId, result.dialogs.map((d) => d.peerId));
      });
    }
  };

  private onUpdatePinnedForumTopics = async(update: Update.updatePinnedForumTopics) => {
    const peerId = this.appPeersManager.getPeerId(update.peer);
    const channelId = peerId.isAnyChat() ? peerId.toChatId() : undefined;
    const forumTopics = this.forumTopics.get(peerId);
    if(!forumTopics) {
      return;
    }

    const filterId = peerId;
    if(update.order) {
      const order = update.order.map((topicId) => this.appMessagesIdsManager.generateMessageId(topicId, channelId));
      this.handleDialogsPinned(filterId, order);
    } else {
      const limit = await this.apiManager.getLimit('topicPin', true);

      const promise = this.apiManager.invokeApi('messages.getForumTopics', {
        peer: this.appPeersManager.getInputPeerById(peerId),
        limit,
        offset_date: 0,
        offset_id: 0,
        offset_topic: 0
      });

      const result = await this.processTopics(peerId, promise);

      const topics = result.topics as ForumTopic[];
      const pinned = topics.filter((topic) => topic.pFlags.pinned);
      this.handleDialogsPinned(filterId, pinned.map((topic) => topic.id));
    }
  };

  private onUpdateChannelViewForumAsMessages = (update: Update.updateChannelViewForumAsMessages) => {
    const peerId = update.channel_id.toPeerId(true);
    const dialog = this.getDialogOnly(peerId);
    if(!dialog) {
      return;
    }

    if(update.enabled) dialog.pFlags.view_forum_as_messages = true;
    else delete dialog.pFlags.view_forum_as_messages;
    this.setDialogToState(dialog);
  };
}

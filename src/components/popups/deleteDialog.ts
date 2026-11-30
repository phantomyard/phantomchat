/*
 * https://github.com/morethanwords/tweb
 * Copyright (C) 2019-2021 Eduard Kuzmenko
 * https://github.com/morethanwords/tweb/blob/master/LICENSE
 */

import PopupElement from '.';
import type {PeerType} from '@appManagers/appPeersManager';
import {FormatterArguments, LangPackKey} from '@lib/langPack';
import rootScope from '@lib/rootScope';
import wrapPeerTitle from '@components/wrappers/peerTitle';
import PopupPeer, {PopupPeerButtonCallbackCheckboxes, PopupPeerOptions} from '@components/popups/peer';
import {isGroupPeer, isSessionPeer} from '@lib/phantomchat/group-types';

/**
 * A delete is final, and so is its failure: a rejected delete must never look
 * like a done one. Every delete/leave promise this popup starts goes through
 * here so a failure is logged at error level (the desktop app log keeps
 * warn/error only) and the user sees it, instead of the chat silently staying.
 */
export function reportDeleteFailure<T>(promise: Promise<T>, peerId: PeerId): Promise<T> {
  promise.catch(async(err) => {
    console.error('[PhantomChat] delete chat failed for peer', peerId, err);
    try {
      const [{toast}, {i18n}] = await Promise.all([import('@components/toast'), import('@lib/langPack')]);
      toast(i18n('DeleteChat.Failed'));
    } catch{ /* the error is logged above */ }
  });
  return promise;
}

export default class PopupDeleteDialog {
  constructor(
    private peerId: PeerId,
    // actionType: 'leave' | 'delete',
    private peerType?: PeerType,
    private onSelect?: (promise: Promise<any>) => void,
    private threadId?: number,
    private monoforumParentPeerId?: number
  ) {
    this.construct();
  }

  private async construct() {
    let {peerId, peerType, onSelect, threadId, monoforumParentPeerId} = this;

    const isSavedDialog = await rootScope.managers.appPeersManager.isSavedDialog(peerId, threadId);
    // if(isSavedDialog) {
    //   peerId = threadId;
    // }

    const peerTitleElement = await wrapPeerTitle({
      peerId: isSavedDialog ? threadId : peerId,
      threadId: isSavedDialog ? undefined : threadId,
      meAsNotes: isSavedDialog
    });

    const managers = PopupElement.MANAGERS;
    if(peerType === undefined) {
      peerType = await managers.appPeersManager.getDialogType(monoforumParentPeerId || peerId, monoforumParentPeerId ? peerId : threadId);
    }

    /* const callbackFlush = (checked: PopupPeerButtonCallbackCheckboxes) => {
      const promise = appMessagesManager.flushHistory(peerId, checkboxes ? !checked[checkboxes[0].text] : undefined);
      onSelect && onSelect(promise);
    }; */

    // PhantomChat P2P groups never reach the worker's appChatsManager.leave path
    // because tweb's `leaveChat` reads `appUsersManager.getSelf().id`, which is
    // undefined in PhantomChat mode (Worker context guard documented in CLAUDE.md).
    // Route them through GroupAPI.leaveGroupByPeerId, which broadcasts
    // `group_leave`, deletes the local store record, and cleans the mirror.
    const isP2PGroup = isGroupPeer(peerId);
    // Sessions share the group dialogs; only the wording says "session".
    const isSession = isSessionPeer(peerId);
    const groupAPI = (window as any).__phantomchatGroupAPI as {leaveGroupByPeerId?: (id: number) => Promise<void>, deleteGroupByPeerId?: (id: number) => Promise<void>} | undefined;

    // Owner batch 15: for a group-class peer the ADMIN is the owner — there is no
    // server to hand the group to — so an admin's "leave" DELETES it for every
    // member instead of orphaning it. Non-admins keep leaving. Answers false when
    // there is no record (already being torn down), which leaves the existing
    // leave path in charge.
    const isP2PGroupAdmin = async(): Promise<boolean> => {
      if(!isP2PGroup) return false;
      try {
        const ownPubkey = (window as {__phantomchatOwnPubkey?: string}).__phantomchatOwnPubkey;
        if(!ownPubkey) return false;
        const {getGroupStore} = await import('@lib/phantomchat/group-store');
        const record = await getGroupStore().getByPeerId(peerId);
        return !!record && record.adminPubkey === ownPubkey;
      } catch{
        return false;
      }
    };

    const deleteP2PGroup = (): Promise<any> => {
      const call = groupAPI?.deleteGroupByPeerId ?? groupAPI?.leaveGroupByPeerId;
      return call!.call(groupAPI, peerId).then(() => managers.appMessagesManager.flushHistory({peerId}));
    };

    const callbackLeave = (e: MouseEvent, checked: PopupPeerButtonCallbackCheckboxes, flush = checkboxes && !!checked.size) => {
      let promise: Promise<any>;
      if(isP2PGroup && groupAPI?.leaveGroupByPeerId) {
        promise = groupAPI.leaveGroupByPeerId(peerId).then(() => {
          return managers.appMessagesManager.flushHistory({peerId});
        });
      } else {
        promise = managers.appChatsManager.leave(peerId.toChatId());
        if(flush) {
          promise = promise.then(() => {
            return managers.appMessagesManager.flushHistory({peerId});
          }) as any;
        }
      }

      if(promise) reportDeleteFailure(promise, peerId);
      onSelect?.(promise);
    };

    const callbackDelete = (e: MouseEvent, checked: PopupPeerButtonCallbackCheckboxes) => {
      let promise: Promise<any>;

      if(monoforumParentPeerId) {
        promise = managers.appMessagesManager.flushHistory({peerId: monoforumParentPeerId, justClear: false, revoke: true, monoforumThreadId: peerId});
      } else if(isSavedDialog) {
        promise = managers.appMessagesManager.flushHistory({peerId, justClear: false, revoke: true, threadOrSavedId: threadId});
      } else if(threadId) {
        promise = managers.appMessagesManager.flushHistory({peerId, justClear: false, revoke: true, threadOrSavedId: threadId});
      } else if(peerId.isUser()) {
        promise = managers.appMessagesManager.flushHistory({peerId, justClear: false, revoke: checkboxes ? !!checked.size : undefined});
      } else if(isP2PGroup && groupAPI?.deleteGroupByPeerId) {
        // Owner batch 15: an admin's Delete on a P2P group tears it down for every
        // member (group_delete control) — the same path as the context menu's
        // Delete, so the popup and the menu can never disagree.
        promise = deleteP2PGroup();
      } else if(isP2PGroup && groupAPI?.leaveGroupByPeerId) {
        // A non-admin has no group to delete: "Delete" is the same as dropping
        // their own copy (local record + group_leave broadcast).
        promise = groupAPI.leaveGroupByPeerId(peerId).then(() => {
          return managers.appMessagesManager.flushHistory({peerId});
        });
      } else {
        if(checked.size) {
          promise = managers.appChatsManager.delete(peerId.toChatId());
        } else {
          return callbackLeave(e, checked);
        }
      }

      if(promise) reportDeleteFailure(promise, peerId);
      onSelect?.(promise);
    };

    let title: LangPackKey,
      titleArgs: FormatterArguments,
      description: LangPackKey,
      descriptionArgs: FormatterArguments,
      buttons: PopupPeerOptions['buttons'],
      checkboxes: PopupPeerOptions['checkboxes'];
    switch(peerType) {
      case 'channel': {
        if(/* actionType === 'delete' &&  */await managers.appChatsManager.hasRights(peerId.toChatId(), 'delete_chat')) {
          title = 'ChannelDeleteMenu';
          description = 'AreYouSureDeleteAndExitChannel';
          buttons = [{
            langKey: 'ChannelDeleteMenu',
            isDanger: true,
            callback: callbackDelete
          }];

          checkboxes = [{
            text: 'DeleteChannelForAll'
          }];
        } else {
          title = 'LeaveChannelMenu';
          description = 'ChannelLeaveAlertWithName';
          descriptionArgs = [peerTitleElement];
          buttons = [{
            langKey: 'LeaveChannel',
            isDanger: true,
            callback: callbackLeave
          }];
        }

        break;
      }

      case 'monoforum': {
        title = 'LeaveMonoforum';
        description = 'MonoforumLeaveAlertWithName';
        descriptionArgs = [peerTitleElement];
        buttons = [{
          langKey: 'LeaveMonoforum',
          isDanger: true,
          callback: callbackLeave
        }];
        break;
      }

      /* case 'megagroup': {
        title = 'Leave Group?';
        description = `Are you sure you want to leave this group?`;
        buttons = [{
          text: 'LEAVE ' + peerTitleElement,
          isDanger: true,
          callback: callbackLeave
        }];

        break;
      } */

      case 'monoforum_thread': {
        title = 'DeleteChatUser';
        description = 'AreYouSureDeleteThisChatWithUser';
        descriptionArgs = [peerTitleElement];

        buttons = [{
          langKey: 'DeleteChatUser',
          isDanger: true,
          callback: callbackDelete
        }];
        break;
      }
      case 'chat': {
        title = 'DeleteChatUser';
        description = 'AreYouSureDeleteThisChatWithUser';
        descriptionArgs = [peerTitleElement];

        buttons = [{
          langKey: 'DeleteChatUser',
          isDanger: true,
          callback: callbackDelete
        }];

        break;
      }

      case 'saved': {
        title = 'DeleteChatUser';
        description = 'AreYouSureDeleteThisChatSavedMessages';
        buttons = [{
          langKey: 'DeleteChatUser',
          isDanger: true,
          callback: callbackDelete
        }];

        break;
      }

      case 'savedDialog': {
        title = 'DeleteChatUser';
        description = 'DeleteSavedDialogDescription';
        descriptionArgs = [peerTitleElement];
        buttons = [{
          langKey: 'DeleteChatUser',
          isDanger: true,
          callback: callbackDelete
        }];

        break;
      }

      case 'megagroup':
      case 'group':
      case 'botforum_thread': {
        if(threadId) {
          title = 'DeleteTopics';
          titleArgs = [1];
          description = 'DeleteSelectedTopic';
          descriptionArgs = [peerTitleElement];
          buttons = [{
            langKey: 'Delete',
            isDanger: true,
            callback: callbackDelete
          }];
        } else if(isP2PGroup ? await isP2PGroupAdmin() : await managers.appChatsManager.hasRights(peerId.toChatId(), 'delete_chat')) {
          // Owner batch 15: `hasRights` is ALWAYS false for a group-class peer, so
          // every member — admin included — got the leave wording. The group
          // record's adminPubkey is the real answer: an admin gets the
          // delete-for-everyone dialog, everyone else keeps Leave.
          title = isSession ? 'PhantomChat.Session.DeleteMenu' : 'DeleteMegaMenu';
          description = isSession ? 'PhantomChat.Session.DeleteAndExit' : 'AreYouSureDeleteAndExit';
          buttons = [{
            langKey: title,
            isDanger: true,
            callback: callbackDelete
          }];

          // No "delete for all members" checkbox: a group-class peer has no other
          // deletion mode — an admin's delete IS for everyone.
          checkboxes = isP2PGroup ? undefined : [{
            text: 'DeleteChat.DeleteGroupForAll'
          }];
        } else {
          title = isSession ? 'PhantomChat.Session.LeaveMenu' : 'LeaveMegaMenu';
          description = isSession ? 'PhantomChat.Session.DeleteAndExitName' : 'AreYouSureDeleteAndExitName';
          descriptionArgs = [peerTitleElement];
          buttons = [{
            langKey: 'DeleteChatUser',
            isDanger: true,
            callback: (e, checkboxes) => callbackLeave(e, checkboxes, true)
          }];
        }

        break;
      }
    }

    PopupElement.createPopup(PopupPeer, 'popup-delete-chat', {
      peerId,
      threadId,
      titleLangKey: title,
      titleLangArgs: titleArgs,
      descriptionLangKey: description,
      descriptionLangArgs: descriptionArgs,
      buttons,
      checkboxes
    }).show();
  }
}

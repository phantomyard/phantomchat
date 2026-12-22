/*
 * https://github.com/morethanwords/tweb
 * Copyright (C) 2019-2021 Eduard Kuzmenko
 * https://github.com/morethanwords/tweb/blob/master/LICENSE
 */

import rootScope from '@lib/rootScope';
import PopupElement, {addCancelButton} from '.';
import PopupPeer, {PopupPeerButtonCallbackCheckboxes, PopupPeerOptions} from '@components/popups/peer';
import {ChatType} from '@components/chat/chat';
import {i18n, LangPackKey} from '@lib/langPack';
import hasRights from '@appManagers/utils/chats/hasRights';
import wrapPeerTitle from '@components/wrappers/peerTitle';
import {Message, MessageMedia} from '@layer';
import {formatFullSentTime} from '@helpers/date';
import tsNow from '@helpers/tsNow';
import PopupDeleteMegagroupMessages from '@components/popups/deleteMegagroupMessages';
import getParticipantPeerId from '@appManagers/utils/chats/getParticipantPeerId';
import namedPromises from '@helpers/namedPromises';
import {getPubkey} from '@lib/phantomchat/virtual-peers-db';
import {resolveContactKindForPeer} from '@lib/phantomchat/contact-kind';

export default class PopupDeleteMessages {
  constructor(
    private peerId: PeerId,
    private mids: number[],
    private type: ChatType,
    private onConfirm?: () => void,
    private threadId?: number
  ) {
    this.construct();
  }

  private async construct() {
    let {peerId, mids, type, onConfirm, threadId} = this;

    mids = mids.slice();

    const managers = PopupElement.MANAGERS;

    const {peerTitleElement, isBot, messages} = await namedPromises({
      peerTitleElement: wrapPeerTitle({peerId, threadId, onlyFirstName: true}),
      isBot: managers.appPeersManager.isBot(peerId).catch(() => false),
      messages: Promise.all(mids.map((mid) => managers.appMessagesManager.getMessageByPeer(peerId, mid).catch(() => undefined as Message.message)))
    });

    const isMegagroup = await managers.appPeersManager.isMegagroup(peerId).catch(() => false);
    // A PhantomChat direct chat (person or phantom). Its delete runs in VMT,
    // which sends the gift-wrapped delete-notification when `revoke` is set.
    const isP2PDirect = Number(peerId) >= 1e15;
    // Not `isBot`: the Worker's copy of a P2P user loses pFlags.bot
    // (contact-kind.ts), so the cached kind-0 profile decides.
    const isPhantom = isP2PDirect && await getPubkey(Number(peerId))
    .then((pubkey) => resolveContactKindForPeer(pubkey, isBot))
    .then(({kind}) => kind === 'phantom', () => isBot);
    if(isMegagroup && !messages.some((message) => message?.pFlags?.out)) {
      const participants = await managers.appProfileManager.getParticipants({
        id: peerId.toChatId(),
        filter: {_: 'channelParticipantsAdmins'},
        limit: 100
      });

      const foundAdmin = messages.some((message) => {
        return participants.participants.some((participant) => getParticipantPeerId(participant) === message.fromId);
      });

      if(!foundAdmin) {
        PopupElement.createPopup(PopupDeleteMegagroupMessages, {
          messages,
          onConfirm: this.onConfirm
        });
        return;
      }
    }

    const callback = (
      e: MouseEvent,
      checked: PopupPeerButtonCallbackCheckboxes,
      revoke?: boolean
    ) => {
      onConfirm?.();

      // P2P delete: the rows are in the message-store, not on a server
      const peerIdNum = Number(peerId);
      if(peerIdNum >= 1e15 || peerIdNum <= -2e15) {
        // Delete from message-store and mirrors
        import('@lib/phantomchat/virtual-mtproto-server').then(async() => {
          const server = (window as any).__phantomchatMTProtoServer;
          if(isP2PDirect) {
            // Through the Worker, which calls VMT and then drops its own copy:
            // with VMT alone the bubble comes back on the next chat render.
            // "Also delete for <peer>" must go along, or the peer never learns
            // of the delete.
            await managers.appMessagesManager.deleteMessages(peerId, mids, !!checked?.size || !!revoke);
          } else if(server) {
            // Groups have no delete protocol yet: this device only.
            await server.handleMethod('messages.deleteMessages', {id: mids});
          }
          // Remove from mirrors
          const {MOUNT_CLASS_TO} = await import('@config/debug');
          const proxy = MOUNT_CLASS_TO.apiManagerProxy;
          if(proxy) {
            const storageKey = `${Math.abs(peerIdNum)}_history`;
            const cache = proxy.mirrors.messages[storageKey];
            if(cache) mids.forEach((mid: number) => delete cache[mid]);
          }
          // Dispatch history_delete to remove bubbles from DOM
          rootScope.dispatchEvent('history_delete', {peerId, msgs: new Set(mids)});
        });
        return;
      }

      if(type === ChatType.Scheduled) {
        managers.appMessagesManager.deleteScheduledMessages(peerId, mids);
      } else {
        const needRevoke = !!checked.size || revoke;
        if(peerId.isUser() && needRevoke && canRevoke.length !== mids.length) {
          managers.appMessagesManager.deleteMessages(peerId, canRevoke, true);
          managers.appMessagesManager.deleteMessages(peerId, mids.filter((mid) => !canRevoke.includes(mid)), false);
        } else {
          managers.appMessagesManager.deleteMessages(peerId, mids, needRevoke);
        }
      }
    };

    const buttons: PopupPeerOptions['buttons'] = [{
      langKey: 'Delete',
      isDanger: true,
      callback
    }];
    const checkboxes: PopupPeerOptions['checkboxes'] = [];
    let title: LangPackKey, titleArgs: any[], description: LangPackKey, descriptionArgs: any[];
    const isSingleMessage = mids.length === 1;
    if(isSingleMessage) {
      title = 'DeleteSingleMessagesTitle';
    } else {
      title = 'DeleteMessagesTitle';
      titleArgs = [i18n('messages', [mids.length])];
    }

    if(isMegagroup) {
      description = isSingleMessage ? 'AreYouSureDeleteSingleMessageMega' : 'AreYouSureDeleteFewMessagesMega';
    } else if(isBot && !isP2PDirect) {
      description = isSingleMessage ? 'AreYouSureDeleteSingleMessageBot' : 'AreYouSureDeleteFewMessagesBot';
    } else {
      description = isSingleMessage ? 'AreYouSureDeleteSingleMessage' : 'AreYouSureDeleteFewMessages';
    }

    let canRevoke: number[] = mids.slice();
    // A Telegram bot cannot delete for both sides; a PhantomChat phantom can
    // (phantombot redacts the message from its memory), so it gets the
    // "Also delete for <phantom>" checkbox like a person does.
    if(peerId === rootScope.myId || type === ChatType.Scheduled || (isBot && !isP2PDirect)) {

    } else if(peerId.isUser()) {
      canRevoke = canRevoke.filter((mid, idx) => {
        const message = messages[idx];
        if(!message) return true; // P2P: message not in Worker, allow revoke
        const media = (message as Message.message).media;
        if(media?._ === 'messageMediaDice') {
          return false;
        }

        return true;
      });

      if(canRevoke.length === mids.length) {
        checkboxes.push({
          text: 'DeleteMessagesOptionAlso',
          textArgs: [peerTitleElement],
          // To a phantom, delete for both by default: a deleted message (a
          // pasted token) should leave the phantom's memory too.
          ...(isPhantom ? {checked: true} : {})
        });
      } else {
        description = isSingleMessage ? 'AreYouSureDeleteSingleMessageOnlyMe' : 'AreYouSureDeleteFewMessagesOnlyMe';

        if(canRevoke.length) {
          checkboxes.push({
            text: 'DeleteMessagesOption'
          });

          description = 'AreYouSureDeleteFewMessagesMixed';
          descriptionArgs = [peerTitleElement];
        }
      }
    } else {
      const chat = await managers.appChatsManager.getChat(peerId.toChatId());

      const _hasRights = hasRights(chat, 'delete_messages');
      if(chat._ === 'chat') {
        canRevoke = _hasRights ? canRevoke : canRevoke.filter((mid, idx) => {
          const message = messages[idx];
          return message.fromId === rootScope.myId;
        });

        if(canRevoke.length) {
          if(canRevoke.length === mids.length) {
            checkboxes.push({
              text: 'DeleteForAll'
            });
          } else {
            checkboxes.push({
              text: 'DeleteMessagesOption'
            });

            description = 'DeleteMessagesTextGroup';
            descriptionArgs = [i18n('messages', [canRevoke.length])];
          }
        }
      } else {
        let foundGiveaway: MessageMedia.messageMediaGiveaway;
        messages.find((message) => {
          return message &&
            (message as Message.message).media?._ === 'messageMediaGiveaway' &&
            !(message as Message.message).fwdFromId &&
            (foundGiveaway = (message as Message.message).media as MessageMedia.messageMediaGiveaway);
        });

        if(foundGiveaway && foundGiveaway.until_date >= tsNow(true)) {
          title = 'BoostingGiveawayDeleteMsgTitle';
          description = 'BoostingGiveawayDeleteMsgText';
          descriptionArgs = [formatFullSentTime(foundGiveaway.until_date, undefined, true)];
        }

        buttons[0].callback = (e, checked) => callback(e, checked, true);
      }
    }

    addCancelButton(buttons);

    const popup = PopupElement.createPopup(PopupPeer, 'popup-delete-chat', {
      peerId,
      threadId,
      titleLangKey: title,
      titleLangArgs: titleArgs,
      descriptionLangKey: description,
      descriptionLangArgs: descriptionArgs,
      buttons,
      checkboxes
    });

    popup.show();
  }
}

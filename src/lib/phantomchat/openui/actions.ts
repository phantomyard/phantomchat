/**
 * Sends a card button press / form submit back to the phantom that drew the
 * card, as the person's own message in the open chat: a readable line plus
 * the `[openui-action:…]` marker (./wire.ts). Nothing runs in the browser.
 *
 * In a group the readable line starts with the phantom's name: a human
 * message wakes the phantoms it names, so the card's author gets the action
 * even when another phantom spoke last.
 */

import appImManager from '@lib/appImManager';
import apiManagerProxy from '@lib/apiManagerProxy';
import getPeerTitle from '@components/wrappers/getPeerTitle';
import rootScope from '@lib/rootScope';
import {isGroupPeer} from '@lib/phantomchat/group-types';
import {encodeActionMarker, readableLabel, type CardActionPayload} from './wire';

export async function sendCardAction(cardEl: HTMLElement, payload: CardActionPayload, readable: string): Promise<void> {
  // Encode first: an action phantombot would drop is refused here, before
  // anything is sent, and the card says so (render.ts).
  const marker = encodeActionMarker(payload);
  const chat = appImManager.chat;
  const bubble = cardEl.closest<HTMLElement>('.bubble');
  const peerId = chat?.peerId;
  if(!chat || !peerId || !bubble) throw new Error('card is not in an open chat');
  // A card in a message I sent (pasted or forwarded source) was drawn by no
  // phantom in this chat: its actions have nowhere to go.
  if(bubble.classList.contains('is-out')) throw new Error('card in your own message has no phantom to answer');
  let line = readable;
  if(isGroupPeer(Number(peerId))) {
    const message = apiManagerProxy.getMessageByPeer(peerId, +bubble.dataset.mid) as any;
    const fromId = message?.fromId;
    if(fromId && fromId !== rootScope.myId) {
      const name = readableLabel(await getPeerTitle({peerId: fromId, plainText: true, onlyFirstName: false}) as string);
      if(name) line = `@${name} ${readable}`;
    }
  }
  await rootScope.managers.appMessagesManager.sendText({
    ...chat.getMessageSendingParams(),
    text: `${line}\n${marker}`
  });
}

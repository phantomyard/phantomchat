/**
 * "Also delete for <peer>" in a PhantomChat direct chat must reach the
 * delete with `revoke: true`, or the peer never gets the gift-wrapped delete-notification.
 * Before this fix the P2P branch of PopupDeleteMessages called VMT with
 * `{id}` only, and a phantom (kind-0 bot) never even got the checkbox: a
 * delete stayed on this device and the phantom kept the message (for
 * example a pasted token) in its memory.
 */
import 'fake-indexeddb/auto';
import '../setup';
import {describe, it, expect, vi, beforeEach} from 'vitest';

if(!(Number.prototype as any).isUser) {
  (Number.prototype as any).isUser = function() {
    return (this as number) > 0;
  };
}

const P2P_PEER = 1776497540742441; // >= 1e15: a PhantomChat direct chat
const MIDS = [101, 102];

const created: any[] = [];
const handleMethod = vi.fn().mockResolvedValue(undefined);
const deleteMessages = vi.fn().mockResolvedValue(undefined);
let isPhantom = true;
// The Worker's flag for a P2P user is often lost, so it must not decide alone.
let isBot = false;

vi.mock('@components/popups', () => {
  class PopupElementMock {
    static MANAGERS: any;
    static createPopup(_ctor: any, ...args: any[]) {
      const popup = {args, show: vi.fn()};
      created.push(popup);
      return popup;
    }
  }
  return {default: PopupElementMock, addCancelButton: vi.fn()};
});
vi.mock('@components/popups/peer', () => ({default: class {}}));
vi.mock('@components/popups/deleteMegagroupMessages', () => ({default: class {}}));
vi.mock('@components/wrappers/peerTitle', () => ({default: vi.fn().mockResolvedValue('Miles')}));
vi.mock('@lib/rootScope', () => ({default: {myId: 1, dispatchEvent: vi.fn(), addEventListener: vi.fn()}}));
vi.mock('@lib/langPack', () => ({i18n: vi.fn((key: string) => key)}));
vi.mock('@components/chat/chat', () => ({ChatType: {Chat: 'chat', Pinned: 'pinned', Discussion: 'discussion', Scheduled: 'scheduled'}}));
vi.mock('@appManagers/utils/chats/hasRights', () => ({default: vi.fn(() => false)}));
vi.mock('@appManagers/utils/chats/getParticipantPeerId', () => ({default: vi.fn()}));
vi.mock('@helpers/date', () => ({formatFullSentTime: vi.fn()}));
vi.mock('@lib/phantomchat/virtual-mtproto-server', () => ({}));
vi.mock('@lib/phantomchat/virtual-peers-db', () => ({getPubkey: vi.fn(async() => 'a'.repeat(64))}));
vi.mock('@lib/phantomchat/contact-kind', () => ({
  resolveContactKindForPeer: vi.fn(async(_pubkey: string, userIsBot: boolean) => ({kind: userIsBot || isPhantom ? 'phantom' : undefined}))
}));
vi.mock('@config/debug', () => ({MOUNT_CLASS_TO: {}, default: {MOUNT_CLASS_TO: {}}}));

async function openPopup() {
  const {default: PopupElement} = await import('@components/popups');
  (PopupElement as any).MANAGERS = {
    appPeersManager: {
      isBot: vi.fn(async() => isBot),
      isMegagroup: vi.fn(async() => false)
    },
    appMessagesManager: {
      getMessageByPeer: vi.fn(async(): Promise<undefined> => undefined),
      deleteMessages
    }
  };
  const {default: PopupDeleteMessages} = await import('@components/popups/deleteMessages');
  new PopupDeleteMessages(P2P_PEER as any, MIDS, 'chat' as any);
  await vi.waitFor(() => expect(created.length).toBe(1));
  const [, options] = created[0].args;
  return options;
}

async function clickDelete(options: any, checked: string[]) {
  const deleteButton = options.buttons.find((b: any) => b.langKey === 'Delete');
  deleteButton.callback({} as MouseEvent, new Set(checked));
  await vi.waitFor(() => expect(deleteMessages).toHaveBeenCalled());
  // VMT alone would leave the Worker's copy, and the bubble comes back.
  expect(handleMethod).not.toHaveBeenCalled();
  return deleteMessages.mock.calls[0];
}

describe('delete in a PhantomChat direct chat', () => {
  beforeEach(() => {
    created.length = 0;
    handleMethod.mockClear();
    deleteMessages.mockClear();
    (window as any).__phantomchatMTProtoServer = {handleMethod};
  });

  it('offers "Also delete for <phantom>", checked by default', async() => {
    isPhantom = true;
    const options = await openPopup();
    expect(options.checkboxes).toHaveLength(1);
    expect(options.checkboxes[0].text).toBe('DeleteMessagesOptionAlso');
    expect(options.checkboxes[0].checked).toBe(true);
    expect(options.descriptionLangKey).not.toMatch(/Bot$/);
  });

  it('uses the popup text for a phantom when the Worker does flag it as a bot', async() => {
    isPhantom = true;
    isBot = true;
    const options = await openPopup();
    isBot = false;
    expect(options.checkboxes[0].checked).toBe(true);
    expect(options.descriptionLangKey).not.toMatch(/Bot$/);
  });

  it('sends revoke when the box is ticked', async() => {
    isPhantom = true;
    const options = await openPopup();
    expect(await clickDelete(options, ['DeleteMessagesOptionAlso'])).toEqual([P2P_PEER, MIDS, true]);
  });

  it('stays local when the box is cleared', async() => {
    isPhantom = true;
    const options = await openPopup();
    expect(await clickDelete(options, [])).toEqual([P2P_PEER, MIDS, false]);
  });

  it('a person gets the same checkbox, unchecked by default, and revoke goes along', async() => {
    isPhantom = false;
    const options = await openPopup();
    expect(options.checkboxes).toHaveLength(1);
    expect(options.checkboxes[0].checked).toBeUndefined();
    expect(await clickDelete(options, ['DeleteMessagesOptionAlso'])).toEqual([P2P_PEER, MIDS, true]);
  });
});

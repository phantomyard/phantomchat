/**
 * "Also delete for <peer>" in a PhantomChat direct chat must reach VMT with
 * `revoke: true`, or the peer never gets the gift-wrapped delete-notification.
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
let isBot = true;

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
vi.mock('@config/debug', () => ({MOUNT_CLASS_TO: {}, default: {MOUNT_CLASS_TO: {}}}));

async function openPopup() {
  const {default: PopupElement} = await import('@components/popups');
  (PopupElement as any).MANAGERS = {
    appPeersManager: {
      isBot: vi.fn(async() => isBot),
      isMegagroup: vi.fn(async() => false)
    },
    appMessagesManager: {
      getMessageByPeer: vi.fn(async(): Promise<undefined> => undefined)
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
  await vi.waitFor(() => expect(handleMethod).toHaveBeenCalled());
  return handleMethod.mock.calls[0];
}

describe('delete in a PhantomChat direct chat', () => {
  beforeEach(() => {
    created.length = 0;
    handleMethod.mockClear();
    (window as any).__phantomchatMTProtoServer = {handleMethod};
  });

  it('offers "Also delete for <phantom>", checked by default', async() => {
    isBot = true;
    const options = await openPopup();
    expect(options.checkboxes).toHaveLength(1);
    expect(options.checkboxes[0].text).toBe('DeleteMessagesOptionAlso');
    expect(options.checkboxes[0].checked).toBe(true);
    expect(options.descriptionLangKey).not.toMatch(/Bot$/);
  });

  it('sends revoke to VMT when the box is ticked', async() => {
    isBot = true;
    const options = await openPopup();
    const [method, params] = await clickDelete(options, ['DeleteMessagesOptionAlso']);
    expect(method).toBe('messages.deleteMessages');
    expect(params).toEqual({id: MIDS, revoke: true});
  });

  it('stays local when the box is cleared', async() => {
    isBot = true;
    const options = await openPopup();
    const [, params] = await clickDelete(options, []);
    expect(params).toEqual({id: MIDS});
  });

  it('a person gets the same checkbox, unchecked by default, and revoke reaches VMT', async() => {
    isBot = false;
    const options = await openPopup();
    expect(options.checkboxes).toHaveLength(1);
    expect(options.checkboxes[0].checked).toBeUndefined();
    const [, params] = await clickDelete(options, ['DeleteMessagesOptionAlso']);
    expect(params).toEqual({id: MIDS, revoke: true});
  });
});

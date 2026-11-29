/**
 * Forward-with-comment regression: the comment send runs the sendText branch,
 * whose onMessageSent(true) -> clearHelper() wipes `this.forwarding` before
 * the forward block at the bottom of sendMessageInner reads it — the forward
 * was silently dropped and only the comment published. Fixed by snapshotting
 * the forward state at the top of sendMessageInner and gating the forward
 * block on the snapshot.
 *
 * Drives the real `ChatInput.sendMessage` / `sendMessageInner` /
 * `onMessageSent` against a stub composer; `clearHelper` mirrors the real
 * method's `this.forwarding = undefined` wipe, which is the mechanism under
 * test. A plain forward (empty prompt) and a plain comment stay covered so
 * the snapshot never changes those paths.
 */
import 'fake-indexeddb/auto';
import '../setup';
import '@helpers/peerIdPolyfill';
import {describe, it, expect, vi, beforeAll} from 'vitest';

vi.hoisted(() => {
  for(const name of ['IntersectionObserver', 'ResizeObserver']) {
    if(typeof (globalThis as any)[name] === 'undefined') {
      (globalThis as any)[name] = class {
        observe() {} unobserve() {} disconnect() {} takeRecords(): any[] { return []; }
      };
    }
  }
  if(typeof (globalThis as any).Worker === 'undefined') {
    (globalThis as any).Worker = class {
      addEventListener() {} postMessage() {} terminate() {}
    };
  }
  if(typeof (globalThis as any).caches === 'undefined') {
    const cache = (): any => ({match: async(): Promise<any> => undefined, put: async() => {}, delete: async() => {}, keys: async(): Promise<any[]> => []});
    (globalThis as any).caches = {open: async() => cache(), keys: async(): Promise<any[]> => [], delete: async() => {}, has: async() => false};
  }
  if(typeof (globalThis as any).matchMedia === 'undefined') {
    (globalThis as any).matchMedia = (): any => ({matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}});
  }
});

vi.mock('@lib/apiManagerProxy', () => ({
  default: {getConfig: async() => ({message_length_max: 4096})}
}));
vi.mock('@components/sidebarRight', () => ({RIGHT_COLUMN_ACTIVE_CLASSNAME: 'is-right-column-shown', default: {}}));
vi.mock('@components/sidebarLeft', () => ({LEFT_COLUMN_ACTIVE_CLASSNAME: 'is-left-column-shown', default: {}}));

let ChatInput: any;
let ChatType: any;

beforeAll(async() => {
  const {setAppStateSilent} = await import('@stores/appState');
  setAppStateSilent({accountContentSettings: {value: undefined}, appConfig: {}} as any);
  // Modules pulled in by the composer read a few managers at import time.
  const rootScope = (await import('@lib/rootScope')).default as any;
  rootScope.myId = 999003;
  rootScope.managers = {
    dialogsStorage: {getFolderDialogs: (): any[] => [], getDialogIndex: (): number => 10, getDialogOnly: async(): Promise<any> => undefined},
    apiManager: {getAccountNumber: async(): Promise<number> => 1},
    rootScope: {getPremium: async(): Promise<any> => undefined},
    appPaymentsManager: {
      getStarsStatus: async(): Promise<any> => ({balance: '0'}),
      getStarsStatusTon: async(): Promise<any> => ({balance: {amount: '0'}})
    },
    appStoriesManager: {
      getAllStories: async(): Promise<any> => ({_: 'stories.allStories', pFlags: {has_more: false}, peer_stories: [] as any[], chats: [] as any[], users: [] as any[]}),
      getPeerStories: async(): Promise<any> => undefined,
      getStealthMode: async(): Promise<any> => ({_: 'stories.stealthMode'})
    }
  };
  ChatInput = (await import('@components/chat/input')).default;
  ({ChatType} = await import('@components/chat/chat'));
}, 120_000);

function composer(comment: string) {
  // Mirrors the real clearHelper(): it tears the helper down and, crucially,
  // wipes the pending forward state. The regression under test is exactly
  // that this wipe runs between the comment send and the forward send.
  const clearHelper = vi.fn(function(this: any) {
    this.forwarding = undefined;
  });

  const inputField = document.createElement('div');
  inputField.contentEditable = 'true';
  inputField.textContent = comment;

  const input: any = Object.create(ChatInput.prototype);
  Object.assign(input, {
    chat: {
      type: ChatType.Chat,
      peerId: 77,
      threadId: undefined,
      getMessageSendingParams: () => ({})
    },
    sendingMessage: false,
    btnSend: undefined,
    editMsgId: undefined,
    forwarding: {'10': [101, 102]},
    messageInputField: {input: inputField},
    attachmentTray: {hasFiles: () => false},
    paidMessageInterceptor: {prepareStarsForPayment: vi.fn(async(): Promise<any> => undefined)},
    showSlowModeTooltipIfNeeded: vi.fn(async(): Promise<boolean> => false),
    getValueAndEntities: (): {totalEntities: any[]} => ({totalEntities: [] as any[]}),
    clearInput: vi.fn(async(): Promise<void> => {}),
    clearHelper,
    updateSendBtn: vi.fn(),
    managers: {
      appMessagesManager: {
        readAllHistory: vi.fn(),
        sendText: vi.fn(),
        forwardMessages: vi.fn(async(): Promise<any> => {}),
        getMessageByPeer: vi.fn(async(): Promise<any> => undefined),
        deleteMessageFromHistoryStorage: vi.fn()
      },
      appEmojiManager: {pushRecentEmoji: vi.fn()}
    }
  });
  return input;
}

describe('forward sent together with a comment reaches the wire', () => {
  it('publishes the comment AND the forwards', async() => {
    const input = composer('please read this');

    await input.sendMessage();

    expect(input.managers.appMessagesManager.sendText).toHaveBeenCalledTimes(1);
    const forward = input.managers.appMessagesManager.forwardMessages.mock.calls[0]?.[0];
    expect(forward).toBeDefined();
    expect(forward.fromPeerId).toBe(10);
    expect(forward.mids).toEqual([101, 102]);
    // The helper tears down as usual — the bubble disappearing is expected;
    // what was dropped before the fix is the actual forward.
    expect(input.clearHelper).toHaveBeenCalled();
    expect(input.forwarding).toBeUndefined();
  });

  it('a forward without a comment still works', async() => {
    const input = composer('');

    await input.sendMessage();

    expect(input.managers.appMessagesManager.sendText).not.toHaveBeenCalled();
    const forward = input.managers.appMessagesManager.forwardMessages.mock.calls[0]?.[0];
    expect(forward).toBeDefined();
    expect(forward.mids).toEqual([101, 102]);
  });

  it('a comment without any pending forward does not forward', async() => {
    const input = composer('just a comment');
    input.forwarding = undefined;

    await input.sendMessage();

    expect(input.managers.appMessagesManager.sendText).toHaveBeenCalledTimes(1);
    expect(input.managers.appMessagesManager.forwardMessages).not.toHaveBeenCalled();
  });
});

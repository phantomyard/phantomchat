/**
 * `/secret NAME value` to a phantom goes to its vault, not into the chat
 * (src/lib/phantomchat/vault-secret.ts, phantombot invariant 98):
 *   - the parsers and the placeholder;
 *   - every device that reads a `vault-secret` envelope keeps the placeholder;
 *   - VMT sends the envelope via ChatAPI.sendVaultSecret, paints and returns
 *     only the placeholder, and sends plain text to a known person.
 */

import '../setup';
import {describe, it, expect, vi, beforeAll, beforeEach} from 'vitest';

if(!(Number.prototype as any).toPeerId) {
  (Number.prototype as any).toPeerId = function(isChat?: boolean) {
    return isChat ? -Math.abs(this as number) : (this as number);
  };
}

const OWN_PUBKEY = '0'.repeat(64);
const PEER_PUBKEY = 'a'.repeat(64);
const PEER_ID = 1234567890123456;
const MID = 999000000001;

const dispatchEventSpy = vi.fn();
const dispatchEventSingleSpy = vi.fn();
const setMessageToStorageMock = vi.fn().mockResolvedValue(undefined);
const appendLocalHistoryMessageMock = vi.fn().mockResolvedValue(undefined);

const toastMock = vi.fn();
const deleteMessagesMock = vi.fn().mockResolvedValue(undefined);
const loadCachedPeerProfileMock = vi.fn().mockReturnValue(null);
const apiProxyStub: any = {mirrors: {messages: {}, dialogs: {}, peers: {}}};

let PhantomChatMTProtoServer: any;

beforeAll(async() => {
  // Wipe the module cache so other test files' un-mocked imports of
  // @lib/rootScope don't leak through the dynamic `await import('@lib/rootScope')`
  // calls inside virtual-mtproto-server.ts (those bypass the surface-level
  // import map mock and hit whatever was cached first). This was the root
  // cause of the vmt-outgoing-dialog flake (1 of 3 runs failed because the
  // dispatch fell through to the real, unobserved rootScope).
  vi.resetModules();
  vi.doMock('@lib/rootScope', () => ({
    default: {
      dispatchEvent: dispatchEventSpy,
      dispatchEventSingle: dispatchEventSingleSpy,
      addEventListener: vi.fn(),
      managers: {
        appMessagesManager: {
          setMessageToStorage: setMessageToStorageMock,
          deleteMessages: deleteMessagesMock,
          appendLocalHistoryMessage: appendLocalHistoryMessageMock,
          invalidateHistoryCache: vi.fn().mockResolvedValue(undefined)
        }
      }
    }
  }));

  vi.doMock('@config/debug', async() => {
    const actual: any = await vi.importActual('@config/debug');
    return {
      ...actual,
      MOUNT_CLASS_TO: {...(actual?.MOUNT_CLASS_TO || {}), apiManagerProxy: apiProxyStub}
    };
  });

  vi.doMock('@lib/phantomchat/message-store', () => {
    const store = {
      saveMessage: vi.fn().mockResolvedValue(undefined),
      getConversationId: (a: string, b: string) => [a, b].sort().join(':'),
      getMessages: vi.fn().mockResolvedValue([]),
      countUnread: vi.fn().mockResolvedValue(0),
      getAllConversations: vi.fn().mockResolvedValue([]),
      getReadCursor: vi.fn().mockResolvedValue(0),
      setReadCursor: vi.fn().mockResolvedValue(undefined),
      getByEventId: vi.fn().mockResolvedValue(undefined)
    };
    return {getMessageStore: () => store};
  });

  vi.doMock('@lib/phantomchat/virtual-peers-db', () => ({
    getPubkey: vi.fn(async(peerId: number) => peerId === PEER_ID ? PEER_PUBKEY : undefined),
    getMapping: vi.fn().mockResolvedValue({peerId: PEER_ID, pubkey: PEER_PUBKEY, displayName: 'Test Peer'}),
    getDB: vi.fn(),
    storeMapping: vi.fn(),
    getAllMappings: vi.fn().mockResolvedValue([]),
    removeMapping: vi.fn(),
    updateMappingProfile: vi.fn()
  }));

  vi.doMock('@lib/phantomchat/peer-profile-cache', () => ({
    loadCachedPeerProfile: loadCachedPeerProfileMock,
    refreshPeerProfileFromRelays: vi.fn().mockResolvedValue(undefined),
    saveCachedPeerProfile: vi.fn(),
    clearPeerProfileCache: vi.fn()
  }));

  vi.doMock('@components/toast', () => ({toast: toastMock}));

  vi.doMock('@lib/phantomchat/group-store', () => ({
    getGroupStore: () => ({getAll: vi.fn().mockResolvedValue([])})
  }));

  vi.doMock('@lib/phantomchat/phantomchat-bridge', () => ({
    PhantomChatBridge: {
      getInstance: () => ({
        mapPubkeyToPeerId: vi.fn().mockResolvedValue(PEER_ID),
        mapEventIdToMid: vi.fn().mockResolvedValue(MID)
      })
    }
  }));

  const mod = await import('@lib/phantomchat/virtual-mtproto-server');
  PhantomChatMTProtoServer = mod.PhantomChatMTProtoServer;
});

/**
 * Poll until `predicate()` returns truthy or `timeoutMs` elapses. The
 * injectOutgoingBubble dispatch chain awaits multiple dynamic imports
 * (rootScope + config/debug) before firing dialogs_multiupdate; on a
 * cold module cache or a busy host, those resolve well past a hardcoded
 * 20ms wait. Polling removes the timing flake (was: 1 of 3 runs failed
 * "expected 0 to be greater than or equal to 1").
 */
async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 1000, stepMs = 10): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while(Date.now() < deadline) {
    const value = predicate();
    if(value) return value;
    await new Promise(r => setTimeout(r, stepMs));
  }
  // Last-chance evaluation so the failing assertion shows the real state.
  return predicate() as T;
}


import {
  parseSecretCommand,
  readVaultSecretParam,
  vaultSecretContent,
  vaultSecretPlaceholder,
  vaultSecretPlaceholderForWire
} from '@lib/phantomchat/vault-secret';
import {parseMessageContent} from '@lib/phantomchat/chat-api-receive';

const SECRET = 'ghp_value_with__markdown*chars';

describe('vault-secret helpers', () => {
  it('parses a full /secret line and keeps the value as typed', () => {
    expect(parseSecretCommand(`/secret GITHUB_TOKEN ${SECRET}`)).toEqual({name: 'GITHUB_TOKEN', value: SECRET});
    expect(parseSecretCommand('  /secret@miles KEY a\nb  ')).toEqual({name: 'KEY', value: 'a\nb'});
  });

  it('leaves other text alone, including a command with no value', () => {
    expect(parseSecretCommand('/secret')).toBeNull();
    expect(parseSecretCommand('/secret KEY')).toBeNull();
    expect(parseSecretCommand('/secrets KEY v')).toBeNull();
    expect(parseSecretCommand('hi /secret KEY v')).toBeNull();
  });

  it('builds a placeholder that never carries the value', () => {
    expect(vaultSecretPlaceholder('GITHUB_TOKEN')).toBe('[secret GITHUB_TOKEN for the vault]');
    expect(vaultSecretPlaceholder('<b>x</b>')).toBe('[secret bxb for the vault]');
  });

  it('reads the Worker param only when it is well formed', () => {
    expect(readVaultSecretParam({name: 'K', value: 'v'})).toEqual({name: 'K', value: 'v'});
    expect(readVaultSecretParam({name: 'K'})).toBeNull();
    expect(readVaultSecretParam('K v')).toBeNull();
    expect(readVaultSecretParam(undefined)).toBeNull();
  });

  it('maps a vault-secret envelope to its placeholder on every receive path', () => {
    const wire = JSON.stringify({id: 'chat-1', type: 'vault-secret', content: vaultSecretContent('K', SECRET), timestamp: 1});
    expect(vaultSecretPlaceholderForWire(wire)).toBe('[secret K for the vault]');
    const parsed = parseMessageContent(wire);
    expect(parsed).toEqual({id: 'chat-1', content: '[secret K for the vault]', type: 'text'});
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
    expect(vaultSecretPlaceholderForWire('hello')).toBeNull();
    expect(vaultSecretPlaceholderForWire(JSON.stringify({type: 'text', content: 'vault-secret'}))).toBeNull();
  });
});

describe('VMT sendMessage: /secret to a phantom', () => {
  let server: any;
  let chatAPI: any;

  beforeEach(() => {
    dispatchEventSpy.mockClear();
    toastMock.mockClear();
    dispatchEventSingleSpy.mockClear();
    loadCachedPeerProfileMock.mockReset();
    loadCachedPeerProfileMock.mockReturnValue(null);
    for(const k of Object.keys(apiProxyStub.mirrors.messages)) delete apiProxyStub.mirrors.messages[k];
    server = new PhantomChatMTProtoServer();
    server.setOwnPubkey(OWN_PUBKEY);
    chatAPI = {
      getActivePeer: vi.fn().mockReturnValue(PEER_PUBKEY),
      connect: vi.fn().mockResolvedValue(undefined),
      allocateMessageId: vi.fn().mockReturnValue('event-secret-1'),
      sendText: vi.fn().mockResolvedValue('event-secret-1'),
      sendVaultSecret: vi.fn().mockResolvedValue(true)
    };
    server.setChatAPI(chatAPI);
  });

  const paintedTexts = (): string[] => dispatchEventSpy.mock.calls
  .concat(dispatchEventSingleSpy.mock.calls)
  .filter((c) => c[0] === 'history_append')
  .map((c) => c[1]?.message?.message);

  it('sends the Worker param as a vault secret and paints only the placeholder', async() => {
    loadCachedPeerProfileMock.mockReturnValue({created_at: 1, profile: {bot: true}});
    const result = await server.handleMethod('messages.sendMessage', {
      peer: {user_id: PEER_ID},
      message: '[secret GITHUB_TOKEN for the vault]',
      phantomchat_vault_secret: {name: 'GITHUB_TOKEN', value: SECRET},
      random_id: BigInt(1)
    });
    expect(chatAPI.sendVaultSecret).toHaveBeenCalledWith('GITHUB_TOKEN', SECRET, expect.objectContaining({messageId: 'event-secret-1'}));
    expect(chatAPI.sendText).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(result.phantomchatText).toBe('[secret GITHUB_TOKEN for the vault]');
    const painted = await waitFor(() => paintedTexts().length ? paintedTexts() : undefined);
    expect(painted.join('\n')).not.toContain(SECRET);
    expect(JSON.stringify(apiProxyStub.mirrors.messages)).not.toContain(SECRET);
  });

  it('treats a raw /secret line that skipped the Worker the same way (profile not cached)', async() => {
    await server.handleMethod('messages.sendMessage', {
      peer: {user_id: PEER_ID},
      message: `/secret K ${SECRET}`,
      random_id: BigInt(2)
    });
    expect(chatAPI.sendVaultSecret).toHaveBeenCalledWith('K', SECRET, expect.anything());
    expect(chatAPI.sendText).not.toHaveBeenCalled();
  });

  it('tells the user when no relay took the secret, and removes the bubble', async() => {
    chatAPI.sendVaultSecret.mockResolvedValue(false);
    const result = await server.handleMethod('messages.sendMessage', {
      peer: {user_id: PEER_ID},
      message: `/secret K ${SECRET}`,
      random_id: BigInt(5)
    });
    expect(result.phantomchatMid).toBeUndefined();
    expect(deleteMessagesMock).toHaveBeenCalledWith(PEER_ID, [MID], false);
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock.mock.calls[0][0]).toBe('Secret K was not sent. Check your connection and send it again.');
  });

  it('sends plain text to a known person', async() => {
    loadCachedPeerProfileMock.mockReturnValue({created_at: 1, profile: {name: 'Ann'}});
    const result = await server.handleMethod('messages.sendMessage', {
      peer: {user_id: PEER_ID},
      message: '[secret K for the vault]',
      phantomchat_vault_secret: {name: 'K', value: SECRET},
      random_id: BigInt(3)
    });
    expect(chatAPI.sendVaultSecret).not.toHaveBeenCalled();
    expect(chatAPI.sendText).toHaveBeenCalledWith(`/secret K ${SECRET}`, expect.anything());
    expect(result.phantomchatText).toBe(`/secret K ${SECRET}`);
  });

  it('leaves an ordinary message alone', async() => {
    const result = await server.handleMethod('messages.sendMessage', {
      peer: {user_id: PEER_ID},
      message: 'hello',
      random_id: BigInt(4)
    });
    expect(chatAPI.sendText).toHaveBeenCalledWith('hello', expect.anything());
    expect(result.phantomchatText).toBeUndefined();
  });
});

// @ts-nocheck
/**
 * "Delete chat" bounced back because it never reached PhantomChat.
 *
 * tweb's managers run in a Worker. There, ApiManager.phantomchatIntercept
 * forwards a method to VMT (main thread) ONLY if it is in
 * PHANTOMCHAT_BRIDGE_METHODS; anything else matching an action prefix such as
 * `.delete` is answered `true` by the Worker itself. `messages.deleteHistory`
 * was never listed, so Delete chat dropped the dialog from tweb's cache, wrote
 * no tombstone, wiped nothing — and the next getDialogs brought the chat back.
 *
 * These tests pin the routing for real (the actual intercept, not a copied
 * list) and make it impossible for a method VMT implements to be silently
 * swallowed by the Worker again.
 */
import 'fake-indexeddb/auto';
import {describe, it, expect, vi, beforeEach} from 'vitest';
import fs from 'fs';
import path from 'path';

const mockInvoke = vi.fn();
vi.mock('@lib/mainWorker/mainMessagePort', () => ({
  default: {getInstance: () => ({invoke: mockInvoke})}
}));

import {REQUIRED_BRIDGE_METHODS} from '@lib/phantomchat/bridge-invariants';

const readSource = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf-8');

/** Every `case '<method>':` inside VMT.handleMethod. */
function vmtHandledMethods(): string[] {
  const src = readSource('lib/phantomchat/virtual-mtproto-server.ts');
  const start = src.indexOf('async handleMethod(method: string, params: any)');
  expect(start, 'VMT.handleMethod not found').toBeGreaterThan(0);
  const body = src.slice(start, src.indexOf('\n  }\n', start));
  return [...body.matchAll(/case '([^']+)':/g)].map((m) => m[1]);
}

/**
 * VMT methods knowingly left unbridged (the Worker never reaches them). Each
 * is a non-destructive pre-existing gap. This list may only SHRINK: the test
 * below fails if an entry here becomes bridged (remove it) and a destructive
 * method can never be listed.
 */
const KNOWN_UNBRIDGED = new Set([
  'account.updateNotifySettings',
  'messages.editChatTitle'
]);

/** Anything that removes, hides or blocks. Must never be answered by the Worker. */
const DESTRUCTIVE = /\.(delete|block|leave|remove|clear|kick|discard|hide)/i;

async function workerIntercept(method: string, params: any = {}) {
  const {ApiManager} = await import('@lib/appManagers/apiManager');
  // Worker context: no VMT instance registered on this side of the port.
  const workerSelf = {phantomchatMTProtoServer: null};
  return (ApiManager.prototype as any).phantomchatIntercept.call(workerSelf, method, params);
}

describe('destructive methods reach VMT from the Worker', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockInvoke.mockResolvedValue({_: 'messages.affectedHistory', pts: 1, pts_count: 0, offset: 0});
  });

  for(const method of ['messages.deleteHistory', 'channels.deleteHistory', 'contacts.deleteContacts', 'messages.deleteMessages']) {
    it(`${method} is forwarded over the bridge, never answered locally`, async() => {
      const params = {peer: {_: 'inputPeerUser', user_id: 1e15 + 7}, max_id: 0};
      const result = await workerIntercept(method, params);
      expect(result, `${method} was answered by the Worker without reaching VMT`).not.toBe(true);
      expect(mockInvoke).toHaveBeenCalledWith('phantomchatBridge', {method, params});
    });
  }

  it('every destructive method is REQUIRED (runtime invariant), not just listed', () => {
    for(const m of ['messages.deleteHistory', 'channels.deleteHistory', 'contacts.deleteContacts', 'messages.deleteMessages']) {
      expect(REQUIRED_BRIDGE_METHODS).toContain(m);
    }
  });
});

describe('no method VMT implements is silently swallowed by the Worker', () => {
  it('every VMT-handled method is bridged, static, or a known non-destructive gap', async() => {
    const methods = vmtHandledMethods();
    expect(methods.length).toBeGreaterThan(20);

    const unreachable: string[] = [];
    for(const method of methods) {
      if(KNOWN_UNBRIDGED.has(method)) continue;
      mockInvoke.mockReset();
      mockInvoke.mockResolvedValue({});
      await workerIntercept(method, {});
      const bridged = mockInvoke.mock.calls.some(([name, payload]) => name === 'phantomchatBridge' && payload?.method === method);
      const {ApiManager} = await import('@lib/appManagers/apiManager');
      const isStatic = (ApiManager as any).PHANTOMCHAT_STATIC[method] !== undefined;
      if(!bridged && !isStatic) unreachable.push(method);
    }
    expect(unreachable, 'VMT implements these but the Worker never forwards them — add them to PHANTOMCHAT_BRIDGE_METHODS').toEqual([]);
  });

  it('every destructive VMT method is a required bridge method and never a known gap', () => {
    for(const method of vmtHandledMethods().filter((m) => DESTRUCTIVE.test(m))) {
      expect(KNOWN_UNBRIDGED.has(method), `${method} is destructive and may not be left unbridged`).toBe(false);
      expect(REQUIRED_BRIDGE_METHODS, `${method} is destructive: list it in REQUIRED_BRIDGE_METHODS`).toContain(method);
    }
  });

  it('the known-gap list only shrinks', async() => {
    for(const method of KNOWN_UNBRIDGED) {
      expect(vmtHandledMethods(), `${method} is no longer handled by VMT — drop it from KNOWN_UNBRIDGED`).toContain(method);
      mockInvoke.mockReset();
      mockInvoke.mockResolvedValue({});
      await workerIntercept(method, {});
      expect(mockInvoke, `${method} is bridged now — drop it from KNOWN_UNBRIDGED`).not.toHaveBeenCalledWith('phantomchatBridge', expect.objectContaining({method}));
    }
  });
});

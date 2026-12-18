/**
 * The Update pill on a Contacts row (components/chat/phantomUpdatePill.ts,
 * `inList`): marked as a row control so the list leaves its press alone, it
 * sends /update, and every pill shares ONE profile listener. Real trusted
 * presses through the list: phantom-update-pill-press.test.ts.
 */
import {_resetPillsForTests} from '@components/chat/phantomUpdatePill';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import PhantomUpdatePill from '@components/chat/phantomUpdatePill';

const BOT = 'a'.repeat(64);
const ME = 'b'.repeat(64);
const ME_TAG = 'e9ec79c428f250ea029f18bd4edb9c61e5a77912d6b63e3fbd2c583fd8ca7dc1';
const PEER = 1000000000000001;

const rootScopeAdd = vi.fn();
vi.mock('@lib/rootScope', () => ({default: {addEventListener: (...args: unknown[]) => rootScopeAdd(...args)}}));
vi.mock('@lib/langPack', () => ({i18n: (key: string) => {
  const span = document.createElement('span');
  span.textContent = key;
  return span;
}}));
vi.mock('@helpers/dom/clickEvent', () => ({
  attachClickEvent: (el: HTMLElement, cb: (e: MouseEvent) => void) => el.addEventListener('click', cb)
}));
vi.mock('@lib/phantomchat/bridge-invariants', () => ({isP2PPeerId: () => true}));
vi.mock('@lib/phantomchat/group-types', () => ({isGroupPeer: () => false}));
vi.mock('@lib/phantomchat/virtual-peers-db', () => ({getPubkey: async() => BOT}));
vi.mock('@lib/phantomchat/contact-kind', () => ({resolveContactKindForPeer: async() => ({kind: 'phantom'})}));
vi.mock('@lib/phantomchat/peer-profile-cache', () => ({
  loadCachedPeerProfile: () => ({profile: {name: 'Kai', bot: true, phantombot: {version: '1.1.537', channel: 'stable', principals: [ME_TAG]}}}),
  refreshPeerProfileFromRelays: async() => {}
}));
vi.mock('@lib/phantomchat/phantom-update', async(orig) => ({
  ...(await orig<typeof import('@lib/phantomchat/phantom-update')>()),
  getLatestPhantombotVersions: async() => ({stable: '1.1.540', preview: '1.1.540'})
}));

function listenerSetter() {
  return {add: () => rootScopeAdd, removeManual: vi.fn()} as any;
}

describe('Update pill on a Contacts row', () => {
  beforeEach(() => {
    localStorage.clear();
    rootScopeAdd.mockReset();
    _resetPillsForTests();
    (window as any).__phantomchatOwnPubkey = ME;
  });

  it('shows for my outdated phantom, is a row control, and sends /update', async() => {
    const send = vi.fn();
    const pill = new PhantomUpdatePill(listenerSetter(), send, {inList: true});
    const row = document.createElement('a');
    const rowClick = vi.fn();
    row.addEventListener('click', rowClick);
    row.append(pill.element);

    await pill.setPeerId(PEER as PeerId);
    expect(pill.element.classList.contains('hide')).toBe(false);
    expect(pill.element.classList.contains('is-in-list')).toBe(true);

    expect(pill.element.hasAttribute('data-row-control')).toBe(true);
    pill.element.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}));
    expect(rowClick).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(PEER, '/update');
    expect(pill.element.classList.contains('hide')).toBe(true);
    pill.destroy();
  });

  it('header and list pills share ONE profile listener', () => {
    new PhantomUpdatePill(listenerSetter(), vi.fn(), {inList: true}).destroy();
    new PhantomUpdatePill(listenerSetter(), vi.fn()).destroy();
    new PhantomUpdatePill(listenerSetter(), vi.fn(), {inList: true}).destroy();
    expect(rootScopeAdd).toHaveBeenCalledTimes(1);
    expect(rootScopeAdd).toHaveBeenCalledWith('phantomchat_peer_profile_updated', expect.any(Function));
  });

  it('the Contacts tab routes rows through the pill and tears pills down', async() => {
    const {readFileSync} = await import('node:fs');
    const src = readFileSync('src/components/sidebarLeft/tabs/contacts.ts', 'utf8');
    expect(src).toContain('{inList: true}');
    expect(src).not.toMatch(/sortedUserList\.add\(peerId\);/);
    expect(src).toContain('this.clearUpdatePills();');
  });
});

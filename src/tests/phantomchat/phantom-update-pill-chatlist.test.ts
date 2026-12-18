/**
 * The Update pill on chat list rows (mountChatListUpdatePill in
 * components/chat/phantomUpdatePill.ts, called from
 * appDialogsManager.addListDialog): one profile listener for every row,
 * a pill that is a row control, and a teardown that takes the pill out of
 * the shared listener when the virtual list evicts the row. Real trusted
 * presses through the list: phantom-update-pill-press.test.ts.
 */
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {_resetPillsForTests, mountChatListUpdatePill} from '@components/chat/phantomUpdatePill';

const h = vi.hoisted(() => ({
  listeners: [] as Array<(e: {pubkey: string, profile?: unknown}) => void>,
  isGroup: false,
  version: '1.1.537'
}));

const BOT = 'a'.repeat(64);
const ME = 'b'.repeat(64);
const ME_TAG = 'e9ec79c428f250ea029f18bd4edb9c61e5a77912d6b63e3fbd2c583fd8ca7dc1';
const PEER = 1000000000000001;

vi.mock('@lib/rootScope', () => ({default: {
  addEventListener: (_name: string, cb: (e: {pubkey: string}) => void) => h.listeners.push(cb)
}}));
vi.mock('@lib/langPack', () => ({i18n: (key: string) => {
  const span = document.createElement('span');
  span.textContent = key;
  return span;
}}));
vi.mock('@helpers/dom/clickEvent', () => ({
  attachClickEvent: (el: HTMLElement, cb: (e: MouseEvent) => void) => el.addEventListener('click', cb)
}));
vi.mock('@lib/phantomchat/bridge-invariants', () => ({isP2PPeerId: () => true}));
vi.mock('@lib/phantomchat/group-types', () => ({isGroupPeer: () => h.isGroup}));
vi.mock('@lib/phantomchat/virtual-peers-db', () => ({getPubkey: async() => BOT}));
vi.mock('@lib/phantomchat/contact-kind', () => ({resolveContactKindForPeer: async() => ({kind: 'phantom'})}));
vi.mock('@lib/phantomchat/peer-profile-cache', () => ({
  loadCachedPeerProfile: () => ({profile: {name: 'Kai', bot: true, phantombot: {version: h.version, channel: 'stable', principals: [ME_TAG]}}}),
  refreshPeerProfileFromRelays: async() => {}
}));
vi.mock('@lib/phantomchat/phantom-update', async(orig) => ({
  ...(await orig<typeof import('@lib/phantomchat/phantom-update')>()),
  getLatestPhantombotVersions: async() => ({stable: '1.1.540', preview: '1.1.540'})
}));

const settle = () => new Promise((r) => setTimeout(r, 0));

function row() {
  const li = document.createElement('a');
  const subtitle = document.createElement('div');
  li.append(subtitle);
  return {li, subtitle};
}

describe('Update pill on chat list rows', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetPillsForTests();
    h.listeners.length = 0;
    h.isGroup = false;
    h.version = '1.1.537';
    (window as any).__phantomchatOwnPubkey = ME;
  });

  it('shows for my outdated phantom as a row control; a tap sends /update', async() => {
    const {li, subtitle} = row();
    const send = vi.fn();
    const unmount = mountChatListUpdatePill(PEER as PeerId, subtitle, send);
    await settle();
    const pill = subtitle.querySelector('.phantom-update-pill') as HTMLElement;
    expect(pill.classList.contains('hide')).toBe(false);

    expect(pill.hasAttribute('data-row-control')).toBe(true);
    pill.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(send).toHaveBeenCalledWith(PEER, '/update');
    unmount();
  });

  it('shares ONE profile listener across rows, and an evicted row stops listening', async() => {
    const a = row();
    const b = row();
    const unmountA = mountChatListUpdatePill(PEER as PeerId, a.subtitle, vi.fn());
    const unmountB = mountChatListUpdatePill(PEER as PeerId, b.subtitle, vi.fn());
    await settle();
    expect(h.listeners).toHaveLength(1);

    unmountA();
    expect(a.subtitle.querySelector('.phantom-update-pill')).toBeNull();

    // The phantom updates: the profile event hides the live row's pill.
    h.version = '1.1.540';
    h.listeners[0]({pubkey: BOT, profile: {name: 'Kai', bot: true, phantombot: {version: '1.1.540', channel: 'stable', principals: [ME_TAG]}}});
    await settle();
    expect(b.subtitle.querySelector('.phantom-update-pill').classList.contains('hide')).toBe(true);
    unmountB();
    expect(h.listeners).toHaveLength(1);
  });

  it('group and session rows get no pill at all', () => {
    h.isGroup = true;
    const {subtitle} = row();
    mountChatListUpdatePill(PEER as PeerId, subtitle, vi.fn())();
    expect(subtitle.children).toHaveLength(0);
  });

  it('appDialogsManager mounts the pill on list rows and unmounts it with the row', async() => {
    const {readFileSync} = await import('node:fs');
    const src = readFileSync('src/lib/appDialogsManager.ts', 'utf8');
    expect(src).toMatch(/mountChatListUpdatePill\(options\.peerId, ret\.dom\.subtitleEl/);
    expect(src).toContain('ret.middlewareHelper.onDestroy(unmount);');
  });
});

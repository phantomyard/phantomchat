/**
 * A chat-list row mounted before a release must show the Update pill once
 * the new release is fetched (by any surface, or the shared hourly poll), not
 * only when the row is rebuilt or the phantom's profile changes.
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {_resetPillsForTests, mountChatListUpdatePill} from '@components/chat/phantomUpdatePill';
import {_resetLatestForTests, getLatestPhantombotVersions, LATEST_TTL_MS} from '@lib/phantomchat/phantom-update';

const BOT = 'a'.repeat(64);
const ME = 'b'.repeat(64);
const ME_TAG = 'e9ec79c428f250ea029f18bd4edb9c61e5a77912d6b63e3fbd2c583fd8ca7dc1';
const PEER = 1000000000000001;

const h = vi.hoisted(() => ({latest: '1.1.554'}));

vi.mock('@lib/rootScope', () => ({default: {addEventListener: () => {}}}));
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
  loadCachedPeerProfile: () => ({profile: {name: 'Robbie', bot: true, phantombot: {version: '1.1.554', channel: 'preview', principals: [ME_TAG]}}}),
  refreshPeerProfileFromRelays: async() => {}
}));

const fetchMock = vi.fn(async(url: string) => ({
  ok: true,
  json: async() => url.endsWith('/latest') ? {tag_name: 'v1.1.550'} : [{tag_name: `v${h.latest}`, draft: false}]
}));

const settle = async() => {
  for(let i = 0; i < 10; ++i) await Promise.resolve();
};

describe('Update pill re-judges on a new release', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetPillsForTests();
    _resetLatestForTests();
    h.latest = '1.1.554';
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    (window as any).__phantomchatOwnPubkey = ME;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a row mounted while current shows Update when another surface fetches the newer release', async() => {
    const subtitle = document.createElement('div');
    const unmount = mountChatListUpdatePill(PEER as PeerId, subtitle, vi.fn());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await getLatestPhantombotVersions(); // the mount's fetch has landed
    await settle();
    const pill = subtitle.querySelector('.phantom-update-pill') as HTMLElement;
    expect(pill.classList.contains('hide')).toBe(true);

    // 1.1.555 is published; an hour later the header fetches it.
    h.latest = '1.1.555';
    await getLatestPhantombotVersions(Date.now() + LATEST_TTL_MS);
    await vi.waitFor(() => expect(pill.classList.contains('hide')).toBe(false));
    unmount();
  });

  it('the shared hourly poll fetches the release with no other surface open', async() => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'Date']});
    const subtitle = document.createElement('div');
    const unmount = mountChatListUpdatePill(PEER as PeerId, subtitle, vi.fn());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await getLatestPhantombotVersions();
    const pill = subtitle.querySelector('.phantom-update-pill') as HTMLElement;
    await settle();
    expect(pill.classList.contains('hide')).toBe(true);

    h.latest = '1.1.555';
    vi.advanceTimersByTime(LATEST_TTL_MS + 5_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(pill.classList.contains('hide')).toBe(false));
    unmount();
  });
});

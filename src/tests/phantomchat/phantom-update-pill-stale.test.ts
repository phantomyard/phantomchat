/**
 * The Update pill must not trust a stale saved profile: when the saved copy
 * says a phantom is outdated, the pill re-reads it from the relays (through
 * the profile cache's cooldown, never forced), and a newer profile hides it.
 */
import {beforeEach, describe, expect, it, vi} from 'vitest';

const BOT = 'a'.repeat(64);
const ME = 'b'.repeat(64);
const ME_TAG = 'e9ec79c428f250ea029f18bd4edb9c61e5a77912d6b63e3fbd2c583fd8ca7dc1';
const PEER = 1000000000000001;

const listeners: Array<(e: any) => void> = [];
const saved = {current: '1.1.544'};
const refresh = vi.fn();

vi.mock('@lib/rootScope', () => ({default: {addEventListener: (_: string, cb: (e: any) => void) => listeners.push(cb)}}));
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
const profileOf = (version: string) => ({name: 'Kai', bot: true, phantombot: {version, channel: 'stable', principals: [ME_TAG]}});
vi.mock('@lib/phantomchat/peer-profile-cache', () => ({
  loadCachedPeerProfile: () => ({profile: profileOf(saved.current)}),
  refreshPeerProfileFromRelays: (...args: unknown[]) => refresh(...args)
}));
vi.mock('@lib/phantomchat/phantom-update', async(orig) => ({
  ...(await orig<typeof import('@lib/phantomchat/phantom-update')>()),
  getLatestPhantombotVersions: async() => ({stable: '1.1.546', preview: '1.1.546'})
}));

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('Update pill re-reads a stale "outdated" profile', () => {
  beforeEach(async() => {
    const {_resetPillsForTests} = await import('@components/chat/phantomUpdatePill');
    _resetPillsForTests();
    listeners.length = 0;
    refresh.mockReset();
    refresh.mockResolvedValue(undefined);
    saved.current = '1.1.544';
    (window as any).__phantomchatOwnPubkey = ME;
  });

  it('asks the relays (not forced) and hides once the newer profile arrives', async() => {
    const {default: PhantomUpdatePill} = await import('@components/chat/phantomUpdatePill');
    const pill = new PhantomUpdatePill(undefined, vi.fn(), {inList: true});
    await pill.setPeerId(PEER as PeerId);
    expect(pill.element.classList.contains('hide')).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(BOT, PEER);

    // The relays had 1.1.546: the profile cache saves it and fires the event.
    listeners.forEach((cb) => cb({pubkey: BOT, profile: profileOf('1.1.546')}));
    await settle();
    await settle();
    expect(pill.element.classList.contains('hide')).toBe(true);
    // Up to date now: no further relay query.
    expect(refresh).toHaveBeenCalledTimes(1);
    pill.destroy();
  });

  it('never queries the relays for a phantom that is already current', async() => {
    saved.current = '1.1.546';
    const {default: PhantomUpdatePill} = await import('@components/chat/phantomUpdatePill');
    const pill = new PhantomUpdatePill(undefined, vi.fn(), {inList: true});
    await pill.setPeerId(PEER as PeerId);
    expect(pill.element.classList.contains('hide')).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    pill.destroy();
  });

  it('a failed relay re-read keeps the pill and never throws', async() => {
    refresh.mockRejectedValue(new Error('relays down'));
    const {default: PhantomUpdatePill} = await import('@components/chat/phantomUpdatePill');
    const pill = new PhantomUpdatePill(undefined, vi.fn(), {inList: true});
    await pill.setPeerId(PEER as PeerId);
    await settle();
    expect(pill.element.classList.contains('hide')).toBe(false);
    pill.destroy();
  });
});

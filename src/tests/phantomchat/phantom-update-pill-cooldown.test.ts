/**
 * The Update pill's stale-profile re-read goes through the REAL profile
 * cache: when its first read is swallowed by the 5-minute cooldown (another
 * consumer just queried), one shared retry after the cooldown must still
 * reach the relays and clear the pill. Bounded, and cancelled on unmount.
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const BOT = 'a'.repeat(64);
const ME = 'b'.repeat(64);
const ME_TAG = 'e9ec79c428f250ea029f18bd4edb9c61e5a77912d6b63e3fbd2c583fd8ca7dc1';
const PEER = 1000000000000001;

const listeners: Array<(e: any) => void> = [];
const relay = {version: '1.1.544', created_at: 100};
const query = vi.fn(async() => ({profile: profileOf(relay.version), created_at: relay.created_at}));

vi.mock('@lib/rootScope', () => ({default: {
  addEventListener: (_: string, cb: (e: any) => void) => listeners.push(cb),
  dispatchEventSingle: (_: string, e: any) => listeners.forEach((cb) => cb(e)),
  dispatchEvent: () => {}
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
vi.mock('@lib/phantomchat/group-types', () => ({isGroupPeer: () => false}));
vi.mock('@lib/phantomchat/virtual-peers-db', () => ({getPubkey: async() => BOT, updateMappingProfile: async() => {}}));
vi.mock('@lib/phantomchat/contact-kind', () => ({resolveContactKindForPeer: async() => ({kind: 'phantom'})}));
vi.mock('@lib/phantomchat/nostr-relay-pool', () => ({DEFAULT_RELAYS: [{url: 'wss://relay.test'}]}));
vi.mock('@lib/phantomchat/blossom-servers', () => ({isSafeAvatarUrl: () => true}));
vi.mock('@lib/phantomchat/nostr-profile', () => ({queryRelayForProfileWithMeta: (...a: unknown[]) => query(...(a as []))}));
vi.mock('@lib/phantomchat/phantom-update', async(orig) => ({
  ...(await orig<typeof import('@lib/phantomchat/phantom-update')>()),
  getLatestPhantombotVersions: async() => ({stable: '1.1.546', preview: '1.1.546'})
}));
function profileOf(version: string) {
  return {name: 'Kai', bot: true, phantombot: {version, channel: 'stable', principals: [ME_TAG]}};
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const MIN = 60_000;

describe('Update pill retries a cooldown-suppressed re-read (real cache)', () => {
  beforeEach(async() => {
    vi.useFakeTimers();
    const {_resetPillsForTests} = await import('@components/chat/phantomUpdatePill');
    const {clearPeerProfileCache, saveCachedPeerProfile} = await import('@lib/phantomchat/peer-profile-cache');
    _resetPillsForTests();
    clearPeerProfileCache();
    listeners.length = 0;
    query.mockClear();
    relay.version = '1.1.544';
    relay.created_at = 100;
    saveCachedPeerProfile(BOT, {profile: profileOf('1.1.544') as any, created_at: 100});
    (window as any).__phantomchatOwnPubkey = ME;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function mountDuringCooldown() {
    const {refreshPeerProfileFromRelays} = await import('@lib/phantomchat/peer-profile-cache');
    // Another consumer (getFullUser) reads the old profile: cooldown starts.
    await refreshPeerProfileFromRelays(BOT, PEER as PeerId);
    expect(query).toHaveBeenCalledTimes(1);
    // The phantom updates and republishes.
    relay.version = '1.1.546';
    relay.created_at = 200;
    const {default: PhantomUpdatePill} = await import('@components/chat/phantomUpdatePill');
    const pill = new PhantomUpdatePill(undefined, vi.fn(), {inList: true});
    await pill.setPeerId(PEER as PeerId);
    await flush();
    expect(pill.isShown).toBe(true);
    // Swallowed by the cooldown: still one relay query.
    expect(query).toHaveBeenCalledTimes(1);
    return pill;
  }

  it('re-reads after the cooldown and hides once current', async() => {
    const pill = await mountDuringCooldown();
    await vi.advanceTimersByTimeAsync(6 * MIN);
    await flush();
    expect(query).toHaveBeenCalledTimes(2);
    expect(pill.isShown).toBe(false);
    // Current now: no more relay queries.
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(query).toHaveBeenCalledTimes(2);
    pill.destroy();
  });

  it('several pills for one phantom share ONE retry chain', async() => {
    const pill = await mountDuringCooldown();
    const {default: PhantomUpdatePill} = await import('@components/chat/phantomUpdatePill');
    const other = new PhantomUpdatePill(undefined, vi.fn());
    await other.setPeerId(PEER as PeerId);
    await vi.advanceTimersByTimeAsync(6 * MIN);
    await flush();
    expect(query).toHaveBeenCalledTimes(2);
    expect(pill.isShown).toBe(false);
    expect(other.isShown).toBe(false);
    pill.destroy();
    other.destroy();
  });

  it('is bounded while the relays keep returning the old profile', async() => {
    const pill = await mountDuringCooldown();
    relay.version = '1.1.544';
    relay.created_at = 100;
    await vi.advanceTimersByTimeAsync(120 * MIN);
    await flush();
    expect(pill.isShown).toBe(true);
    expect(query).toHaveBeenCalledTimes(1 + 6);
    pill.destroy();
  });

  it('stops when the last pill unmounts', async() => {
    const pill = await mountDuringCooldown();
    pill.destroy();
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
  _resetLatestForTests,
  fetchLatestFromGitHub,
  getLatestPhantombotVersions,
  isOlderVersion,
  isUpdatePending,
  flushUpdateCaches,
  LATEST_CACHE_KEY,
  PENDING_CACHE_KEY,
  markUpdatePending,
  parseVersion,
  PENDING_MS,
  principalTag,
  shouldShowUpdatePill,
  type UpdatePillInput
} from '@lib/phantomchat/phantom-update';

const BOT = 'a'.repeat(64);
const ME = 'b'.repeat(64);
// Same vector as phantombot tests/channels-phantomchat-profile-info.test.ts.
const ME_TAG = 'e9ec79c428f250ea029f18bd4edb9c61e5a77912d6b63e3fbd2c583fd8ca7dc1';

function input(over: Partial<UpdatePillInput> = {}): UpdatePillInput {
  return {
    isPhantom: true,
    isProvider: false,
    profile: {name: 'Kai', bot: true, phantombot: {version: '1.1.540', channel: 'stable', embedded: false, principals: [ME_TAG]}} as any,
    botHex: BOT,
    ownPubkey: ME,
    latest: {stable: '1.1.541', preview: '1.1.545'},
    pending: false,
    ...over
  };
}

function withBlock(block: Record<string, unknown>) {
  return {name: 'Kai', bot: true, phantombot: block} as any;
}

describe('versions', () => {
  it('parses X.Y.Z with or without v, rejects dev builds', () => {
    expect(parseVersion('1.1.541')).toEqual([1, 1, 541]);
    expect(parseVersion('v1.1.541')).toEqual([1, 1, 541]);
    expect(parseVersion('0.1.0-dev')).toBeNull();
    expect(parseVersion(42)).toBeNull();
  });

  it('compares numerically, not as strings', () => {
    expect(isOlderVersion('1.1.99', '1.1.100')).toBe(true);
    expect(isOlderVersion('1.1.541', '1.1.541')).toBe(false);
    expect(isOlderVersion('1.2.0', '1.1.999')).toBe(false);
    expect(isOlderVersion('0.1.0-dev', '1.1.541')).toBe(false);
  });
});

describe('principal tag', () => {
  it('matches the tag phantombot publishes (pinned vector)', () => {
    expect(principalTag(BOT, ME)).toBe(ME_TAG);
    expect(principalTag(BOT.toUpperCase(), ME.toUpperCase())).toBe(ME_TAG);
  });
});

describe('shouldShowUpdatePill', () => {
  it('shows for my phantom behind its ring', () => {
    expect(shouldShowUpdatePill(input())).toBe(true);
  });

  it('hides when the phantom is up to date or ahead', () => {
    expect(shouldShowUpdatePill(input({profile: withBlock({version: '1.1.541', channel: 'stable', principals: [ME_TAG]})}))).toBe(false);
    expect(shouldShowUpdatePill(input({profile: withBlock({version: '1.1.542', channel: 'stable', principals: [ME_TAG]})}))).toBe(false);
  });

  it('compares a preview phantom with the preview ring', () => {
    expect(shouldShowUpdatePill(input({profile: withBlock({version: '1.1.541', channel: 'preview', principals: [ME_TAG]})}))).toBe(true);
    expect(shouldShowUpdatePill(input({profile: withBlock({version: '1.1.545', channel: 'preview', principals: [ME_TAG]})}))).toBe(false);
  });

  it('hides for a bot with no phantombot block (PhantomOps agent, other bots, pre-#849)', () => {
    // The exact kind-0 a PhantomOps agent publishes (backend/phantomchat/gateway.py).
    const pops = {name: 'Rene', display_name: 'Rene', bot: true, about: 'PhantomOps agent'} as any;
    expect(shouldShowUpdatePill(input({profile: pops}))).toBe(false);
    expect(shouldShowUpdatePill(input({profile: {name: 'Old', bot: true} as any}))).toBe(false);
  });

  it('hides for someone else\'s phantom', () => {
    expect(shouldShowUpdatePill(input({ownPubkey: 'c'.repeat(64)}))).toBe(false);
    expect(shouldShowUpdatePill(input({ownPubkey: null}))).toBe(false);
    expect(shouldShowUpdatePill(input({profile: withBlock({version: '1.1.1', channel: 'stable', principals: []})}))).toBe(false);
  });

  it('hides for the built-in engine, humans, providers, a pending update and an unknown profile', () => {
    expect(shouldShowUpdatePill(input({profile: withBlock({version: '1.1.1', channel: 'stable', embedded: true, principals: [ME_TAG]})}))).toBe(false);
    expect(shouldShowUpdatePill(input({isPhantom: false}))).toBe(false);
    expect(shouldShowUpdatePill(input({isProvider: true}))).toBe(false);
    expect(shouldShowUpdatePill(input({pending: true}))).toBe(false);
    expect(shouldShowUpdatePill(input({profile: null}))).toBe(false);
  });

  it('hides for a dev build or when the ring\'s latest is unknown', () => {
    expect(shouldShowUpdatePill(input({profile: withBlock({version: '0.1.0-dev', channel: 'stable', principals: [ME_TAG]})}))).toBe(false);
    expect(shouldShowUpdatePill(input({latest: {}}))).toBe(false);
  });
});

function res(status: number, body: unknown): Response {
  return {ok: status >= 200 && status < 300, status, json: async() => body} as Response;
}

describe('latest releases', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetLatestForTests();
  });

  it('stable = /releases/latest; preview = newest non-draft vX.Y.Z, skipping app-v*', async() => {
    const fetchImpl = vi.fn(async(url: string) => url.endsWith('/latest') ?
      res(200, {tag_name: 'v1.1.540'}) :
      res(200, [
        {tag_name: 'app-v1.0.9', draft: false},
        {tag_name: 'v1.1.546', draft: true},
        {tag_name: 'v1.1.543', draft: false},
        {tag_name: 'v1.1.540', draft: false}
      ]));
    expect(await fetchLatestFromGitHub(fetchImpl as any)).toEqual({stable: '1.1.540', preview: '1.1.543'});
  });

  it('ignores a non-phantombot "latest" and never puts preview below stable', async() => {
    const fetchImpl = vi.fn(async(url: string) => url.endsWith('/latest') ?
      res(200, {tag_name: 'app-v1.0.9'}) :
      res(200, []));
    expect(await fetchLatestFromGitHub(fetchImpl as any)).toEqual({});
    const f2 = vi.fn(async(url: string) => url.endsWith('/latest') ?
      res(200, {tag_name: 'v1.1.540'}) :
      res(500, null));
    expect(await fetchLatestFromGitHub(f2 as any)).toEqual({stable: '1.1.540', preview: '1.1.540'});
  });

  it('caches for an hour and keeps the last answer when GitHub fails', async() => {
    const ok = vi.fn(async(url: string) => url.endsWith('/latest') ? res(200, {tag_name: 'v1.1.540'}) : res(200, []));
    expect(await getLatestPhantombotVersions(1000, ok as any)).toEqual({stable: '1.1.540', preview: '1.1.540'});
    expect(await getLatestPhantombotVersions(1000 + 30 * 60_000, ok as any)).toMatchObject({stable: '1.1.540'});
    expect(ok).toHaveBeenCalledTimes(2);
    const bad = vi.fn(async() => res(500, null));
    expect(await getLatestPhantombotVersions(1000 + 2 * 3600_000, bad as any)).toMatchObject({stable: '1.1.540'});
    flushUpdateCaches();
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.parse(localStorage.getItem(LATEST_CACHE_KEY)!).stable).toBe('1.1.540');
  });

  it('answers cache hits and pending checks from memory, never from storage', async() => {
    const ok = vi.fn(async(url: string) => url.endsWith('/latest') ? res(200, {tag_name: 'v1.1.540'}) : res(200, []));
    await getLatestPhantombotVersions(1000, ok as any);
    markUpdatePending(BOT, '1.1.540', 1000);
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    try {
      for(let i = 0; i < 50; i++) {
        await getLatestPhantombotVersions(2000, ok as any);
        isUpdatePending(BOT, withBlock({version: '1.1.540'}), 2000);
      }
      expect(getItem).not.toHaveBeenCalled();
    } finally {
      getItem.mockRestore();
    }
  });

  it('hydrates once from storage after a reload, then persists off the render path', async() => {
    localStorage.setItem(LATEST_CACHE_KEY, JSON.stringify({stable: '1.1.540', preview: '1.1.541', fetchedAt: 1000}));
    localStorage.setItem(PENDING_CACHE_KEY, JSON.stringify({[BOT]: {at: 1000, from: '1.1.540'}}));
    const never = vi.fn();
    expect(await getLatestPhantombotVersions(2000, never as any)).toMatchObject({preview: '1.1.541'});
    expect(never).not.toHaveBeenCalled();
    expect(isUpdatePending(BOT, withBlock({version: '1.1.540'}), 2000)).toBe(true);

    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    try {
      markUpdatePending('c'.repeat(64), null, 3000);
      expect(setItem).not.toHaveBeenCalled();
      await new Promise((r) => setTimeout(r, 10));
      expect(setItem).toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
    expect(Object.keys(JSON.parse(localStorage.getItem(PENDING_CACHE_KEY)!))).toHaveLength(2);
  });
});

describe('pending /update', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetLatestForTests();
  });

  it('holds while the profile still shows the old version, clears on a new one or after the window', () => {
    const old = withBlock({version: '1.1.540'});
    markUpdatePending(BOT, '1.1.540', 1000);
    expect(isUpdatePending(BOT, old, 2000)).toBe(true);
    expect(isUpdatePending(BOT, withBlock({version: '1.1.541'}), 2000)).toBe(false);
    markUpdatePending(BOT, '1.1.540', 1000);
    expect(isUpdatePending(BOT, old, 1000 + PENDING_MS)).toBe(false);
  });

  it('a pre-#849 phantom stays pending until it publishes a block', () => {
    markUpdatePending(BOT, null, 1000);
    expect(isUpdatePending(BOT, {name: 'Old', bot: true} as any, 2000)).toBe(true);
    expect(isUpdatePending(BOT, withBlock({version: '1.1.541'}), 2000)).toBe(false);
  });
});

/**
 * Fast new-client restore — the pool must not wait for its slowest relay.
 *
 *  1. History walks STREAM: each page reaches the receive pump as it lands,
 *     so a fast relay's newest history shows while a slow relay is still
 *     walking. The watermark is HELD until the walk's evidence is in — a
 *     streamed message must never advance it over a range a truncated walk
 *     did not finish (the #154 / "advanced past an unclosed gap" class).
 *  2. Raw queries can settle early (`settleAfterFirstEventMs`) once one relay
 *     answered WITH an event; an empty answer never settles early, because
 *     "nothing there" is an authoritative absence callers seed from.
 *  3. requestOlderHistory pulls the next history pages on demand (scroll to
 *     the top of a chat), throttled, and is a no-op once history is complete.
 */

import 'fake-indexeddb/auto';
import '../setup';

import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest';

interface MockMsg {
  id: string;
  from: string;
  content: string;
  timestamp: number;
}

type Walk = {
  pages: MockMsg[][];
  outcome: 'exhausted' | 'truncated' | 'unknown';
  oldestReached?: number;
  // Each gate[i], when present, is awaited BEFORE page i is served.
  gates?: Array<Promise<void> | undefined>;
};

const {mockRelayInstances, MockNostrRelayClass} = vi.hoisted(() => {
  const instances: any[] = [];

  class MockRelay {
    url: string;
    connectionState = 'disconnected';
    messageHandler: ((msg: any) => void) | null = null;
    walk: Walk = {pages: [], outcome: 'exhausted'};
    pagedCalls: {since?: number; until?: number}[] = [];
    rawAnswer: (() => Promise<any[]>) = async() => [];

    constructor(url: string) {
      this.url = url;
      instances.push(this);
    }

    async initialize(): Promise<void> {}
    connect(): void { this.connectionState = 'connected'; }
    disconnect(): void { this.connectionState = 'disconnected'; }
    resetReconnectBackoff(): void {}

    async getMessagesPaged(since?: number, until?: number, onPage?: (m: MockMsg[]) => void) {
      this.pagedCalls.push({since, until});
      const walk = this.walk;
      this.walk = {pages: [], outcome: 'exhausted'};
      const messages: MockMsg[] = [];
      for(let i = 0; i < walk.pages.length; i++) {
        const gate = walk.gates?.[i];
        if(gate) await gate;
        messages.push(...walk.pages[i]);
        if(walk.pages[i].length) onPage?.(walk.pages[i]);
      }
      return {messages, outcome: walk.outcome, oldestReached: walk.oldestReached};
    }

    async queryRawEvents(_filter: Record<string, unknown>): Promise<any[]> {
      return this.rawAnswer();
    }

    subscribeMessages(): void {}
    unsubscribeMessages(): void {}
    onMessage(handler: (msg: any) => void): void { this.messageHandler = handler; }
    setEventDedup(): void {}
    setEventRelease(): void {}
    setEventCommit(): void {}
    getPublicKey(): string { return 'abcd1234pubkey'; }
    getState(): string { return this.connectionState; }
    getLatency(): number { return -1; }
    sendRawEvent(): void {}
  }

  return {mockRelayInstances: instances, MockNostrRelayClass: MockRelay};
});

vi.mock('@lib/phantomchat/nostr-relay', () => ({NostrRelay: MockNostrRelayClass}));
vi.mock('@lib/rootScope', () => ({default: {dispatchEvent: vi.fn()}}));
vi.mock('@lib/phantomchat/nip65', () => ({
  buildNip65Event: vi.fn().mockReturnValue({kind: 10002, tags: [], content: '', id: 'm', sig: 's'})
}));
vi.mock('@lib/phantomchat/key-storage', () => ({
  loadEncryptedIdentity: vi.fn().mockResolvedValue(null),
  loadBrowserKey: vi.fn().mockResolvedValue(null),
  decryptKeys: vi.fn().mockResolvedValue({seed: ''}),
  saveEncryptedIdentity: vi.fn().mockResolvedValue(undefined),
  saveBrowserKey: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('@lib/logger', () => ({
  logger: () => {
    const log = (..._a: unknown[]) => {};
    log.warn = (..._a: unknown[]) => {};
    log.error = (..._a: unknown[]) => {};
    log.debug = (..._a: unknown[]) => {};
    return log;
  },
  Logger: class {},
  LogTypes: {None: 0, Error: 1, Warn: 2, Log: 4, Debug: 8}
}));

import {NostrRelayPool, OLDER_HISTORY_PULL_MIN_INTERVAL_MS} from '@lib/phantomchat/nostr-relay-pool';
import rootScope from '@lib/rootScope';

const RELAYS = [
  {url: 'wss://fast.test', read: true, write: true},
  {url: 'wss://slow.test', read: true, write: true}
];
const T0 = 1_800_000_000;

function msg(id: string, timestamp: number): MockMsg {
  return {id, from: 'kai-pubkey-hex', content: 'hi', timestamp};
}

function deferred(): {promise: Promise<void>; resolve: () => void} {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return {promise, resolve};
}

const flush = async(n = 20) => { for(let i = 0; i < n; i++) await Promise.resolve(); };

async function bootPool(onMessage = vi.fn()) {
  const pool = new NostrRelayPool({relays: [...RELAYS], onMessage});
  await pool.initialize();
  pool.subscribeMessages();
  // Let the (empty) startup walk finish so each test drives its own walk.
  await (pool as any).startupWalk;
  const [fast, slow] = mockRelayInstances;
  return {pool, onMessage, fast, slow};
}

describe('fast new-client restore', () => {
  beforeEach(() => {
    mockRelayInstances.length = 0;
    localStorage.clear();
    vi.mocked(rootScope.dispatchEvent).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('streamed history walks', () => {
    it('delivers a fast relay\'s history while a slow relay is still walking', async() => {
      const {pool, onMessage, fast, slow} = await bootPool();
      const slowGate = deferred();
      fast.walk = {pages: [[msg('fast-1', T0 + 100)]], outcome: 'exhausted'};
      slow.walk = {pages: [[msg('slow-1', T0 + 200)]], outcome: 'exhausted', gates: [slowGate.promise]};

      const walk = (pool as any).backfill();
      await flush();

      // Before the slow relay answered at all, the fast one is on screen...
      expect(onMessage.mock.calls.map((c) => c[0].id)).toEqual(['fast-1']);
      // ...with a per-page progress signal for the chat list...
      expect(rootScope.dispatchEvent).toHaveBeenCalledWith('phantomchat_backfill_progress', {delivered: 1});
      // ...but the watermark has NOT moved: the walk's outcome is unknown yet.
      expect((pool as any).lastSeenTimestamp).toBe(0);

      slowGate.resolve();
      await walk;
      expect(onMessage.mock.calls.map((c) => c[0].id)).toEqual(['fast-1', 'slow-1']);
      // Both walks exhausted: the parked claim lands.
      expect((pool as any).lastSeenTimestamp).toBe(T0 + 200);
      expect(localStorage.getItem('phantomchat-last-seen-timestamp')).toBe(String(T0 + 200));
    });

    it('delivers page 1 (newest) before page 2 of the same walk has been fetched', async() => {
      const {pool, onMessage, fast} = await bootPool();
      const page2Gate = deferred();
      fast.walk = {
        pages: [[msg('newest', T0 + 900)], [msg('older', T0 + 500)]],
        outcome: 'exhausted',
        gates: [undefined, page2Gate.promise]
      };

      const walk = (pool as any).backfill();
      await flush();
      expect(onMessage.mock.calls.map((c) => c[0].id)).toEqual(['newest']);

      page2Gate.resolve();
      await walk;
      expect(onMessage.mock.calls.map((c) => c[0].id)).toEqual(['newest', 'older']);
    });

    it('a streamed walk that truncates never advances the watermark (gap stays open)', async() => {
      const {pool, onMessage, fast} = await bootPool();
      fast.walk = {pages: [[msg('newest', T0 + 900)]], outcome: 'truncated', oldestReached: T0 + 500};

      await (pool as any).backfill();

      expect(onMessage).toHaveBeenCalledTimes(1); // delivered as it landed...
      expect((pool as any).lastSeenTimestamp).toBe(0); // ...but no claim made
      expect((pool as any).backfillGapOpen).toBe(true);
      expect((pool as any).backfillCursor).toBe(T0 + 500);
    });

    it('a slow relay that truncates AFTER a fast one exhausted still holds the watermark', async() => {
      // The race streaming introduces: the fast relay's messages are delivered
      // (and would have moved the watermark) long before the slow relay reports
      // its walk ran out of pages.
      const {pool, fast, slow} = await bootPool();
      const slowGate = deferred();
      fast.walk = {pages: [[msg('fast-new', T0 + 900)]], outcome: 'exhausted'};
      slow.walk = {pages: [[msg('slow-old', T0 + 600)]], outcome: 'truncated', oldestReached: T0 + 500, gates: [slowGate.promise]};

      const walk = (pool as any).backfill();
      await flush();
      expect((pool as any).lastSeenTimestamp).toBe(0);
      slowGate.resolve();
      await walk;

      expect((pool as any).lastSeenTimestamp).toBe(0);
      expect((pool as any).backfillGapOpen).toBe(true);
    });

    it('a live message during an in-flight walk keeps the pre-streaming rule; the walk never releases it', async() => {
      // Live claims are NOT parked on a walk: a walk may only release
      // timestamps it fetched (#522 review). With no gap open the live
      // message claims at once, exactly as before streaming; the truncated
      // walk then discards only its OWN claim.
      const {pool, onMessage, slow} = await bootPool();
      const slowGate = deferred();
      slow.walk = {pages: [[msg('old', T0 + 100)]], outcome: 'truncated', oldestReached: T0 + 50, gates: [slowGate.promise]};

      const walk = (pool as any).backfill();
      await flush();
      await (pool as any).handleIncomingMessage(msg('live', T0 + 1000));
      expect(onMessage.mock.calls.map((c) => c[0].id)).toContain('live');
      expect((pool as any).lastSeenTimestamp).toBe(T0 + 1000);

      slowGate.resolve();
      await walk;
      expect((pool as any).backfillGapOpen).toBe(true);
      expect((pool as any).lastSeenTimestamp).toBe(T0 + 1000);
    });

    it('a resumed walk releases only its OWN claims, never a live timestamp above its range (#522 review)', async() => {
      // Watermark t0, gap open with resume cursor t0+500. The resumed walk
      // covers (.., t0+500] only. A live t0+2000 arriving meanwhile is not
      // covered by it: releasing it would put the next poll's floor above an
      // unpushed t0+1000 wrap.
      const {pool, slow} = await bootPool();
      (pool as any).lastSeenTimestamp = T0;
      (pool as any).backfillGapOpen = true;
      (pool as any).backfillCursor = T0 + 500;
      const gate = deferred();
      slow.walk = {pages: [[msg('resumed', T0 + 400)]], outcome: 'exhausted', gates: [gate.promise]};

      const walk = (pool as any).backfill();
      await flush();
      expect(slow.pagedCalls.at(-1)?.until).toBe(T0 + 500);
      await (pool as any).handleIncomingMessage(msg('live', T0 + 2000));
      gate.resolve();
      await walk;

      expect((pool as any).backfillGapOpen).toBe(false);
      expect((pool as any).lastSeenTimestamp).toBe(T0 + 400);
    });

    it('an exhausting walk never lands an overlapping TRUNCATED walk\'s claim (#522 review)', async() => {
      // Backfill exhausts but is still delivering; meanwhile a reconnect walk
      // truncates at t0+2000 (raising the gap) and finishes first. When the
      // backfill releases and clears the gap, the truncated claim must not
      // ride along — it was made over a range nobody finished.
      const {pool, fast, slow} = await bootPool();
      (pool as any).lastSeenTimestamp = T0;
      const gate = deferred();
      fast.walk = {pages: [[]], outcome: 'exhausted', gates: [gate.promise]};

      const backfill = (pool as any).backfill();
      await flush();
      // The backfill already took the slow relay's (empty, exhausted) walk;
      // script the reconnect walk that overlaps it.
      slow.walk = {pages: [[msg('reconnect-new', T0 + 2000)]], outcome: 'truncated', oldestReached: T0 + 1500};
      await (pool as any).backfillRelay((pool as any).relayEntries[1]);
      expect((pool as any).backfillGapOpen).toBe(true);
      expect((pool as any).lastSeenTimestamp).toBe(T0);

      gate.resolve();
      await backfill;
      expect((pool as any).lastSeenTimestamp).toBe(T0);
    });

    it('inbox catch-up streams too and still reports its evidence', async() => {
      const {pool, onMessage, fast, slow} = await bootPool();
      const slowGate = deferred();
      fast.walk = {pages: [[msg('a', T0 + 10)]], outcome: 'exhausted'};
      slow.walk = {pages: [[msg('b', T0 + 20)]], outcome: 'truncated', oldestReached: T0 + 5, gates: [slowGate.promise]};

      const run = pool.catchUpInbox(T0);
      await flush();
      expect(onMessage.mock.calls.map((c) => c[0].id)).toEqual(['a']);
      slowGate.resolve();
      const result = await run;

      expect(result).toEqual({delivered: 2, completed: 1, responded: 2, queried: 2});
      expect((pool as any).backfillGapOpen).toBe(true);
      expect((pool as any).lastSeenTimestamp).toBe(0);
    });
  });

  describe('queryRawEventsWithMeta early settle', () => {
    it('settles shortly after the first relay answers with an event, dropping the straggler', async() => {
      const {pool, fast, slow} = await bootPool();
      fast.rawAnswer = async() => [{id: 'e1', kind: 30078, created_at: 1, content: 'x', tags: [] as string[][]}];
      slow.rawAnswer = () => new Promise<any[]>(() => {}); // never answers

      const res = await pool.queryRawEventsWithMeta({kinds: [30078]}, {settleAfterFirstEventMs: 5});
      expect(res.events.map((e) => e.id)).toEqual(['e1']);
      expect(res).toMatchObject({responded: 1, queried: 2, partial: true});
    });

    it('an EMPTY first answer never settles early: absence needs every relay', async() => {
      const {pool, fast, slow} = await bootPool();
      const slowGate = deferred();
      fast.rawAnswer = async(): Promise<any[]> => [];
      slow.rawAnswer = async() => { await slowGate.promise; return [{id: 'e2', kind: 30078, created_at: 2, content: 'y', tags: [] as string[][]}]; };

      let settled = false;
      const run = pool.queryRawEventsWithMeta({kinds: [30078]}, {settleAfterFirstEventMs: 5}).then((r) => { settled = true; return r; });
      await new Promise((r) => setTimeout(r, 30));
      expect(settled).toBe(false);

      slowGate.resolve();
      const res = await run;
      expect(res.events.map((e) => e.id)).toEqual(['e2']);
      expect(res).toMatchObject({responded: 2, partial: false});
    });

    it('without the option it still waits for every relay (folders / publish paths unchanged)', async() => {
      const {pool, fast, slow} = await bootPool();
      const slowGate = deferred();
      fast.rawAnswer = async() => [{id: 'e1', kind: 30078, created_at: 1, content: 'x', tags: [] as string[][]}];
      slow.rawAnswer = async() => { await slowGate.promise; return [{id: 'e9', kind: 30078, created_at: 9, content: 'z', tags: [] as string[][]}]; };

      let settled = false;
      const run = pool.queryRawEventsWithMeta({kinds: [30078]}).then((r) => { settled = true; return r; });
      await new Promise((r) => setTimeout(r, 30));
      expect(settled).toBe(false);
      slowGate.resolve();
      const res = await run;
      expect(res.events.map((e) => e.id).sort()).toEqual(['e1', 'e9']);
      expect(res.partial).toBe(false);
    });

    it('a straggler answering after the settle does not mutate the returned result', async() => {
      const {pool, fast, slow} = await bootPool();
      const slowGate = deferred();
      fast.rawAnswer = async() => [{id: 'e1', kind: 30078, created_at: 1, content: 'x', tags: [] as string[][]}];
      slow.rawAnswer = async() => { await slowGate.promise; return [{id: 'late', kind: 30078, created_at: 9, content: 'z', tags: [] as string[][]}]; };

      const res = await pool.queryRawEventsWithMeta({kinds: [30078]}, {settleAfterFirstEventMs: 5});
      slowGate.resolve();
      await flush();
      expect(res.events.map((e) => e.id)).toEqual(['e1']);
      expect(res.responded).toBe(1);
    });
  });

  describe('requestOlderHistory (load on scroll)', () => {
    it('pulls the next history pages now, then throttles a scroll burst', async() => {
      const {pool} = await bootPool();
      const spy = vi.spyOn(pool as any, 'backfillRecent').mockResolvedValue(undefined);
      (pool as any).deepWalkCompleted = false;

      expect(pool.requestOlderHistory(1_000_000)).toBe(true);
      expect(pool.requestOlderHistory(1_000_000 + 10)).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(pool.requestOlderHistory(1_000_000 + OLDER_HISTORY_PULL_MIN_INTERVAL_MS)).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('is a no-op once a walk reached the bottom of history and no gap is open', async() => {
      const {pool} = await bootPool();
      const spy = vi.spyOn(pool as any, 'backfillRecent').mockResolvedValue(undefined);
      (pool as any).deepWalkCompleted = true;
      (pool as any).backfillGapOpen = false;

      expect(pool.requestOlderHistory()).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    });

    it('still pulls when an open gap remains below the cursor', async() => {
      const {pool} = await bootPool();
      const spy = vi.spyOn(pool as any, 'backfillRecent').mockResolvedValue(undefined);
      (pool as any).deepWalkCompleted = true;
      (pool as any).backfillGapOpen = true;

      expect(pool.requestOlderHistory()).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });
});

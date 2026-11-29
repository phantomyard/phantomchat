import {describe, it, expect, vi} from 'vitest';
import {CrdtSync, MAX_SNAPSHOT_PLAINTEXT_BYTES, shardMap, type LocalAdapter} from '@lib/phantomchat/crdt-sync';
import {liveEntry, type SyncMap} from '@lib/phantomchat/sync-crdt';
import {mergeReadStateMaps, type ReadStateData} from '@lib/phantomchat/read-state-sync-adapter';

/**
 * #514 follow-up: nip44 refuses a plaintext over 65535 bytes, so a CRDT map with
 * one entry per conversation stopped publishing entirely ("invalid plaintext
 * size: must be between 1 and 65535 bytes") once the account was busy. These
 * tests cover the sharded publish/read path that replaces it.
 */

type Item = {id: string, payload: string};

const VERSION = 1;
const D_TAG = 'phantomchat.chat/test';

function bytes(str: string) {
  return new TextEncoder().encode(str).length;
}

/** Relay stand-in that models replaceable per-d-tag slots. */
class FakeRelay {
  slots = new Map<string, {kind: number, created_at: number, content: string, tags: any[]}>();
  publishes: any[] = [];
  failTaggedQuery = false;

  publishEvent = vi.fn(async(ev: any) => {
    this.publishes.push(ev);
    const d = ev.tags.find((t: any) => t[0] === 'd')?.[1] ?? '';
    this.slots.set(d, {kind: ev.kind, created_at: ev.created_at, content: ev.content, tags: ev.tags});
  });

  queryLatestEvent = vi.fn(async(filter: {['#d']?: string[]}) => {
    const d = filter['#d']?.[0] ?? '';
    const slot = this.slots.get(d);
    return slot ? {kind: slot.kind, created_at: slot.created_at, content: slot.content} : null;
  });

  queryTaggedEvents = vi.fn(async(_kind: number, tag: string) => {
    if(this.failTaggedQuery) throw new Error('relay down');
    return [...this.slots.values()]
      .filter((slot) => slot.tags.some((t: any) => t[0] === 't' && t[1] === tag))
      .map((slot) => ({content: slot.content, created_at: slot.created_at, tags: slot.tags}));
  });

  shardEvents() {
    return this.publishes.filter((ev) => ev.tags.some((t: any) => t[0] === 't'));
  }
}

function makeAdapter<T = Item>(initial: SyncMap<T> = {}) {
  const state = {map: initial};
  const adapter: LocalAdapter<T> = {
    read: async() => ({...state.map}),
    apply: async(merged) => {
      state.map = merged;
    }
  };
  return {adapter, state};
}

function makeSync(relay: FakeRelay, adapter: LocalAdapter<any>, opts: {shard?: boolean, merge?: any} = {}) {
  return new CrdtSync<any>({
    dTag: D_TAG,
    version: VERSION,
    shard: opts.shard,
    merge: opts.merge,
    chatAPI: relay as any,
    adapter,
    encrypt: (s) => s,
    decrypt: (s) => s,
    nowSeconds: () => 1000
  });
}

function bigMap(count: number): SyncMap<Item> {
  const map: SyncMap<Item> = {};
  for(let i = 0; i < count; i++) {
    const id = `conversation-${String(i).padStart(4, '0')}-` + 'x'.repeat(120);
    map[id] = liveEntry(id, {id, payload: 'y'.repeat(120)}, 0);
  }
  return map;
}

describe('shardMap', () => {
  it('keeps every chunk under the byte budget', () => {
    const map = bigMap(60);
    const budget = (chunk: SyncMap<Item>) => bytes(JSON.stringify({version: VERSION, items: chunk}));
    const chunks = shardMap(map, budget);

    expect(chunks.length).toBeGreaterThan(1);
    for(const chunk of chunks) expect(budget(chunk)).toBeLessThanOrEqual(MAX_SNAPSHOT_PLAINTEXT_BYTES);
  });

  it('loses no entry, whatever the packing', () => {
    const map = bigMap(60);
    const budget = (chunk: SyncMap<Item>) => bytes(JSON.stringify({version: VERSION, items: chunk}));
    const merged = shardMap(map, budget).reduce((acc, chunk) => ({...acc, ...chunk}), {} as SyncMap<Item>);

    expect(Object.keys(merged).sort()).toEqual(Object.keys(map).sort());
  });

  it('gives an oversized single entry its own chunk instead of dropping it', () => {
    const huge = 'z'.repeat(MAX_SNAPSHOT_PLAINTEXT_BYTES * 2);
    const map: SyncMap<Item> = {
      small: liveEntry('small', {id: 'small', payload: 'a'}, 0),
      [huge]: liveEntry(huge, {id: huge, payload: 'b'}, 0)
    };
    const budget = (chunk: SyncMap<Item>) => bytes(JSON.stringify({version: VERSION, items: chunk}));
    const chunks = shardMap(map, budget);

    expect(chunks.length).toBe(2);
    const merged = chunks.reduce((acc, chunk) => ({...acc, ...chunk}), {} as SyncMap<Item>);
    expect(Object.keys(merged).sort()).toEqual(Object.keys(map).sort());
  });
});

describe('CrdtSync sharded publish', () => {
  it('still publishes one legacy snapshot at the bare d-tag while the map fits', async() => {
    const relay = new FakeRelay();
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', payload: 'x'}, 0)});
    const sync = makeSync(relay, adapter, {shard: true});

    expect(await sync.publish()).toBe(true);
    expect(relay.shardEvents()).toHaveLength(0);
    expect(relay.slots.has(D_TAG)).toBe(true);
  });

  it('shards an oversized map instead of throwing the nip44 plaintext-size error', async() => {
    const relay = new FakeRelay();
    const {adapter} = makeAdapter(bigMap(60));
    const sync = makeSync(relay, adapter, {shard: true});

    expect(await sync.publish()).toBe(true);

    const shards = relay.shardEvents();
    expect(shards.length).toBeGreaterThan(1);
    expect(relay.slots.has(D_TAG)).toBe(false);

    for(const ev of shards) {
      const d = ev.tags.find((t: any) => t[0] === 'd')[1];
      expect(d.startsWith(`${D_TAG}/shard/`)).toBe(true);
      expect(ev.tags.some((t: any) => t[0] === 't' && t[1] === D_TAG)).toBe(true);
      expect(bytes(ev.content)).toBeLessThanOrEqual(MAX_SNAPSHOT_PLAINTEXT_BYTES);
    }
  });

  it('reassembles every entry when a second device reads the shards', async() => {
    const relay = new FakeRelay();
    const source = bigMap(60);
    const writer = makeSync(relay, makeAdapter(source).adapter, {shard: true});
    expect(await writer.publish()).toBe(true);

    const {adapter, state} = makeAdapter({});
    const reader = makeSync(relay, adapter, {shard: true});
    expect(await reader.reconcile()).toBe('merged-applied');

    expect(Object.keys(state.map).sort()).toEqual(Object.keys(source).sort());
  });

  it('treats an undecryptable shard as unavailable and never publishes over it', async() => {
    const relay = new FakeRelay();
    const writer = makeSync(relay, makeAdapter(bigMap(60)).adapter, {shard: true});
    expect(await writer.publish()).toBe(true);

    const victimD = relay.shardEvents()[0].tags.find((t: any) => t[0] === 'd')[1];
    relay.slots.get(victimD)!.content = 'not-a-snapshot';
    relay.publishes.length = 0;

    const {adapter} = makeAdapter(bigMap(60));
    const sync = makeSync(relay, adapter, {shard: true});

    expect(await sync.publish()).toBe(false);
    expect(relay.publishes).toHaveLength(0);
  });

  it('falls back to the legacy snapshot when no shards are on the relay yet', async() => {
    const relay = new FakeRelay();
    relay.slots.set(D_TAG, {
      kind: 30078,
      created_at: 1,
      tags: [['d', D_TAG]],
      content: JSON.stringify({version: VERSION, items: {legacy: liveEntry('legacy', {id: 'legacy', payload: 'x'}, 0)}})
    });

    const {adapter, state} = makeAdapter({});
    const sync = makeSync(relay, adapter, {shard: true});

    expect(await sync.reconcile()).toBe('merged-applied');
    expect(state.map.legacy).toBeTruthy();
  });

  it('a stale higher-index shard can only assert an older cursor, so a shrunk map is still safe', async() => {
    const relay = new FakeRelay();
    const reader = makeSync(relay, makeAdapter({}).adapter, {shard: true});

    const cursor = (mid: number): SyncMap<ReadStateData> => ({
      'conv-1': {id: 'conv-1', updatedAt: 0, data: {lastReadMid: mid}}
    });

    // Two generations of merge fold exactly as the engine folds shards.
    const folded = (a: SyncMap<ReadStateData>, b: SyncMap<ReadStateData>) => mergeReadStateMaps(a, b);

    relay.slots.set(`${D_TAG}/shard/0`, {
      kind: 30078, created_at: 1, tags: [['d', `${D_TAG}/shard/0`], ['t', D_TAG]],
      content: JSON.stringify({version: VERSION, items: cursor(500)})
    });
    relay.slots.set(`${D_TAG}/shard/1`, {
      kind: 30078, created_at: 1, tags: [['d', `${D_TAG}/shard/1`], ['t', D_TAG]],
      content: JSON.stringify({version: VERSION, items: cursor(900)})
    });

    // A newer, smaller publish left shard/1 behind carrying the older fact.
    relay.slots.set(`${D_TAG}/shard/0`, {
      kind: 30078, created_at: 2, tags: [['d', `${D_TAG}/shard/0`], ['t', D_TAG]],
      content: JSON.stringify({version: VERSION, items: cursor(1200)})
    });

    const shards = await relay.queryTaggedEvents(30078, D_TAG);
    const merged = shards
      .map((s) => JSON.parse(s.content).items as SyncMap<ReadStateData>)
      .reduce(folded, {} as SyncMap<ReadStateData>);

    expect(merged['conv-1'].data.lastReadMid).toBe(1200);
    expect(reader).toBeTruthy();
  });
});

describe('mixed-version migration: shards AND the legacy bare-d snapshot (#515 review)', () => {
  /** One read-state entry, as the domain merge folds it. */
  const cursor = (mid: number): SyncMap<ReadStateData> => ({
    'conv-1': {id: 'conv-1', updatedAt: 0, data: {lastReadMid: mid}}
  });

  const putShard = (relay: FakeRelay, index: number, mid: number) => relay.slots.set(`${D_TAG}/shard/${index}`, {
    kind: 30078,
    created_at: index + 1,
    tags: [['d', `${D_TAG}/shard/${index}`], ['t', D_TAG]],
    content: JSON.stringify({version: VERSION, items: cursor(mid)})
  });

  const putLegacy = (relay: FakeRelay, content: string, created_at = 9) => relay.slots.set(D_TAG, {
    kind: 30078,
    created_at,
    tags: [['d', D_TAG]],
    content
  });

  it('does not ignore a newer read cursor published by a still-running pre-shard device', async() => {
    const relay = new FakeRelay();
    putShard(relay, 0, 500);
    // The older device never learned about shards: it keeps writing the bare
    // d-tag, and it has read up to 1200 since.
    putLegacy(relay, JSON.stringify({version: VERSION, items: cursor(1200)}));

    const {adapter, state} = makeAdapter<ReadStateData>({});
    const sync = makeSync(relay, adapter, {shard: true, merge: mergeReadStateMaps});

    expect(await sync.reconcile()).toBe('merged-applied');
    expect(state.map['conv-1'].data.lastReadMid).toBe(1200);
  });

  it('lets the shard cursor win when the legacy snapshot is the older one', async() => {
    const relay = new FakeRelay();
    putShard(relay, 0, 1200);
    putLegacy(relay, JSON.stringify({version: VERSION, items: cursor(500)}), 1);

    const {adapter, state} = makeAdapter<ReadStateData>({});
    const sync = makeSync(relay, adapter, {shard: true, merge: mergeReadStateMaps});

    expect(await sync.reconcile()).toBe('merged-applied');
    expect(state.map['conv-1'].data.lastReadMid).toBe(1200);
  });

  it('keeps entries that only the legacy snapshot still carries', async() => {
    const relay = new FakeRelay();
    putShard(relay, 0, 500);
    putLegacy(relay, JSON.stringify({version: VERSION, items: {
      'conv-1': cursor(900)['conv-1'],
      'conv-2': {id: 'conv-2', updatedAt: 0, data: {lastReadMid: 42}}
    }}));

    const {adapter, state} = makeAdapter<ReadStateData>({});
    const sync = makeSync(relay, adapter, {shard: true, merge: mergeReadStateMaps});

    expect(await sync.reconcile()).toBe('merged-applied');
    expect(state.map['conv-1'].data.lastReadMid).toBe(900);
    expect(state.map['conv-2'].data.lastReadMid).toBe(42);
  });

  it('still treats an unreadable legacy snapshot as unavailable while shards exist', async() => {
    const relay = new FakeRelay();
    putShard(relay, 0, 500);
    putLegacy(relay, 'not-a-snapshot');
    relay.publishes.length = 0;

    const {adapter} = makeAdapter(bigMap(60));
    const sync = makeSync(relay, adapter, {shard: true, merge: mergeReadStateMaps});

    expect(await sync.publish()).toBe(false);
    expect(relay.publishes).toHaveLength(0);
  });
});

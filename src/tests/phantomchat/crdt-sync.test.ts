import {describe, it, expect, beforeEach, vi} from 'vitest';
import {CrdtSync, RECONCILE_FAST_READ_SETTLE_MS, type LocalAdapter} from '@lib/phantomchat/crdt-sync';
import {liveEntry, tombstone, type SyncMap} from '@lib/phantomchat/sync-crdt';

type Item = {id: string, name: string};

const VERSION = 1;
const D_TAG = 'phantomchat.chat/test';

/** In-memory stand-in for the relay's replaceable-event slot. */
class FakeRelay {
  event: {kind: number, created_at: number, content: string} | null = null;
  publishes = 0;
  failQuery = false;

  publishEvent = vi.fn(async(ev: any) => {
    this.publishes++;
    this.event = {kind: ev.kind, created_at: ev.created_at, content: ev.content};
  });

  queryLatestEvent = vi.fn(async(_filter?: any, _opts?: any) => {
    if(this.failQuery) throw new Error('relay down');
    return this.event;
  });

  /** Seed the relay with a plaintext snapshot (encrypt === identity here). */
  seed(items: SyncMap<Item>, version = VERSION) {
    this.event = {
      kind: 30078,
      created_at: 1,
      content: JSON.stringify({version, items})
    };
  }

  decoded(): {version: number, items: SyncMap<Item>} {
    return JSON.parse(this.event!.content);
  }
}

/** Adapter over a plain in-memory map, recording what got applied. */
function makeAdapter(initial: SyncMap<Item> = {}) {
  const state: {map: SyncMap<Item>, applied: SyncMap<Item>[]} = {
    map: initial,
    applied: []
  };
  const adapter: LocalAdapter<Item> = {
    // Snapshot, like the real adapter: a pass that already read local must NOT
    // see a mutation that lands while it is still in flight — otherwise tests
    // for the in-flight race (#155) pass trivially.
    read: async() => ({...state.map}),
    apply: async(merged) => {
      state.applied.push(merged);
      state.map = merged;
    }
  };
  return {adapter, state};
}

function makeSync(relay: FakeRelay, adapter: LocalAdapter<Item>, now = 1000) {
  return new CrdtSync<Item>({
    dTag: D_TAG,
    version: VERSION,
    chatAPI: relay as any,
    adapter,
    encrypt: (s) => s,
    decrypt: (s) => s,
    nowSeconds: () => now
  });
}

let relay: FakeRelay;
beforeEach(() => {
  relay = new FakeRelay();
});

describe('CrdtSync.reconcile', () => {
  it('seeds an empty relay from local', async() => {
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});
    const out = await makeSync(relay, adapter).reconcile();

    expect(out).toBe('no-remote-published-local');
    expect(relay.publishes).toBe(1);
    expect(Object.keys(relay.decoded().items)).toEqual(['a']);
  });

  it('does nothing when both relay and local are empty', async() => {
    const {adapter} = makeAdapter({});
    expect(await makeSync(relay, adapter).reconcile()).toBe('no-remote-nothing-local');
    expect(relay.publishes).toBe(0);
  });

  it('unions concurrent adds from two devices and republishes', async() => {
    relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});
    const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    const out = await makeSync(relay, adapter).reconcile();

    expect(out).toBe('merged-applied-and-published');
    expect(Object.keys(state.map).sort()).toEqual(['a', 'b']);
    expect(Object.keys(relay.decoded().items).sort()).toEqual(['a', 'b']);
  });

  it('applies a remote delete locally', async() => {
    relay.seed({a: tombstone<Item>('a', 200)});
    const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    await makeSync(relay, adapter).reconcile();
    expect(state.map.a.deleted).toBe(true);
  });

  it('reports in-sync and never publishes when both sides already agree', async() => {
    const map: SyncMap<Item> = {a: liveEntry('a', {id: 'a', name: 'A'}, 100)};
    relay.seed(map);
    const {adapter, state} = makeAdapter({...map});

    expect(await makeSync(relay, adapter).reconcile()).toBe('in-sync');
    expect(relay.publishes).toBe(0);
    expect(state.applied).toHaveLength(0);
  });

  it('applies locally without publishing when local was merely behind', async() => {
    relay.seed({
      a: liveEntry('a', {id: 'a', name: 'A'}, 100),
      b: liveEntry('b', {id: 'b', name: 'B'}, 200)
    });
    const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    expect(await makeSync(relay, adapter).reconcile()).toBe('merged-applied');
    expect(relay.publishes).toBe(0);
    expect(Object.keys(state.map).sort()).toEqual(['a', 'b']);
  });

  it('keeps ancient tombstones in the published map — no GC (a dropped tombstone is a resurrection on a timer)', async() => {
    const now = 100 * 24 * 60 * 60; // 100 days past the tombstone's stamp
    relay.seed({old: tombstone<Item>('old', 1)});
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, now - 5)});

    await makeSync(relay, adapter, now).reconcile();
    expect(Object.keys(relay.decoded().items).sort()).toEqual(['a', 'old']);
    expect(relay.decoded().items['old'].deleted).toBe(true);
  });

  describe('a missing remote is never mistaken for an authoritative empty one', () => {
    it('aborts without publishing when the relay query throws', async() => {
      relay.failQuery = true;
      const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

      // A transient relay failure must NOT seed local over a remote we simply
      // couldn't read — that remote may be newer than what we hold.
      expect(await makeSync(relay, adapter).reconcile()).toBe('failed');
      expect(relay.publishes).toBe(0);
      expect(state.map.a.deleted).toBeUndefined();
    });

    it('aborts without publishing when the remote snapshot version is unknown', async() => {
      relay.seed({}, 999);
      const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

      // A present-but-incompatible snapshot is the dangerous case: it exists,
      // may be newer, and we must never overwrite it with stale local data.
      expect(await makeSync(relay, adapter).reconcile()).toBe('failed');
      expect(relay.publishes).toBe(0);
      expect(state.map.a.deleted).toBeUndefined();
      expect(Object.keys(state.map)).toEqual(['a']);
    });

    it('#180: a v2 instance reading a v1 snapshot merges it and REPUBLISHES at v2 (acceptedVersions)', async() => {
      // Without acceptance, the first upgraded device would treat the
      // existing relay snapshot as unreadable and never republish — wedging
      // sync until every device upgraded simultaneously.
      const relay2 = new FakeRelay();
      relay2.seed({a: liveEntry('a', {id: 'a', name: 'A'}, 100)}, 1);
      const {adapter, state} = makeAdapter({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});

      const sync = new CrdtSync<Item>({
        dTag: D_TAG,
        version: 2,
        acceptedVersions: [1, 2],
        chatAPI: relay2 as any,
        adapter,
        encrypt: (s) => s,
        decrypt: (s) => s,
        nowSeconds: () => 1000
      });
      expect(await sync.reconcile()).toBe('merged-applied-and-published');
      expect(Object.keys(state.map).sort()).toEqual(['a', 'b']);
      // The relay snapshot is now v2 — v1-only stale clients can no longer
      // read it (unknown version) and can never publish over it: the poison
      // source is quarantined until it updates.
      expect(relay2.decoded().version).toBe(2);
      expect(Object.keys(relay2.decoded().items).sort()).toEqual(['a', 'b']);
    });

    it('#185: an EQUAL-CONTENT v1 snapshot is still republished at v2 — the quarantine must activate', async() => {
      // The common upgrade case: local already matches the relay item-for-item.
      // Without carrying the fetched version through, reconcile returned
      // in-sync and the relay stayed v1 — writable by stale clients forever.
      const relay2 = new FakeRelay();
      relay2.seed({a: liveEntry('a', {id: 'a', name: 'A'}, 100)}, 1);
      const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

      const sync = new CrdtSync<Item>({
        dTag: D_TAG,
        version: 2,
        acceptedVersions: [1, 2],
        chatAPI: relay2 as any,
        adapter,
        encrypt: (s) => s,
        decrypt: (s) => s,
        nowSeconds: () => 1000
      });
      expect(await sync.reconcile()).toBe('merged-applied-and-published');
      // Nothing to apply locally (maps identical) — but the relay MUST be v2.
      expect(state.applied.length).toBe(0);
      expect(relay2.publishes).toBe(1);
      expect(relay2.decoded().version).toBe(2);
      expect(Object.keys(relay2.decoded().items)).toEqual(['a']);
    });

    it('#185: publish() also republishes an equal-content v1 snapshot at v2', async() => {
      const relay2 = new FakeRelay();
      relay2.seed({a: liveEntry('a', {id: 'a', name: 'A'}, 100)}, 1);
      const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

      const sync = new CrdtSync<Item>({
        dTag: D_TAG,
        version: 2,
        acceptedVersions: [1, 2],
        chatAPI: relay2 as any,
        adapter,
        encrypt: (s) => s,
        decrypt: (s) => s,
        nowSeconds: () => 1000
      });
      // Previously returned true ("relay already current") leaving the
      // relay at v1 — the exact hole the quarantine relied on closing.
      expect(await sync.publish()).toBe(true);
      expect(relay2.publishes).toBe(1);
      expect(relay2.decoded().version).toBe(2);
    });

    it('#185: a v2 write that never lands is NOT confirmed while the relay serves an equal-map v1', async() => {
      // Regression pin on the verify gate: with identical maps, `differs`
      // alone would call a still-v1 relay "confirmed" after a failed write.
      const relay2 = new FakeRelay();
      relay2.seed({a: liveEntry('a', {id: 'a', name: 'A'}, 100)}, 1);
      // Relay that accepts publishes but keeps serving the stale v1 event
      // (e.g. read-replica lag / write dropped).
      const staleEvent = relay2.event!;
      relay2.queryLatestEvent = vi.fn(async() => staleEvent);

      const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});
      const sync = new CrdtSync<Item>({
        dTag: D_TAG,
        version: 2,
        acceptedVersions: [1, 2],
        chatAPI: relay2 as any,
        adapter,
        encrypt: (s) => s,
        decrypt: (s) => s,
        nowSeconds: () => 1000
      });
      expect(await sync.publish()).toBe(false);
      expect(relay2.publishes).toBeGreaterThan(0);
    });

    it('#180: a v2 instance still rejects a snapshot from the FUTURE (v3)', async() => {
      const relay2 = new FakeRelay();
      relay2.seed({}, 3);
      const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

      const sync = new CrdtSync<Item>({
        dTag: D_TAG,
        version: 2,
        acceptedVersions: [1, 2],
        chatAPI: relay2 as any,
        adapter,
        encrypt: (s) => s,
        decrypt: (s) => s,
        nowSeconds: () => 1000
      });
      expect(await sync.reconcile()).toBe('failed');
      expect(relay2.publishes).toBe(0);
    });

    it('#180: a stale client (v1 instance) can no longer publish once the relay holds v2', async() => {
      // The quarantine, from the stale client's side: v2 is an unknown version
      // → `unavailable` → publish is skipped, so its auto-minted live entries
      // can never clobber the fixed snapshot again.
      const relay2 = new FakeRelay();
      relay2.seed({a: tombstone<Item>('a', 100)}, 2);
      const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'Ghost'}, 999)});

      const stale = new CrdtSync<Item>({
        dTag: D_TAG,
        version: 1,
        chatAPI: relay2 as any,
        adapter,
        encrypt: (s) => s,
        decrypt: (s) => s,
        nowSeconds: () => 1000
      });
      expect(await stale.publish()).toBe(false);
      expect(relay2.publishes).toBe(0);
      expect(relay2.decoded().items.a.deleted).toBe(true); // delete intact
    });

    it('aborts without publishing when the remote content is undecryptable garbage', async() => {
      relay.event = {kind: 30078, created_at: 1, content: '{{{not json'};
      const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

      expect(await makeSync(relay, adapter).reconcile()).toBe('failed');
      expect(relay.publishes).toBe(0);
      expect(Object.keys(state.map)).toEqual(['a']);
    });

    it('publish() does not clobber a remote it could not read', async() => {
      // Relay holds b; this device only knows a. A transient read failure on
      // publish must abort, or the debounced write erases b.
      relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});
      relay.failQuery = true;
      const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

      await makeSync(relay, adapter).publish();
      expect(relay.publishes).toBe(0);
      expect(Object.keys(relay.decoded().items)).toEqual(['b']);
    });
  });

  it('drops individually-corrupt remote entries but keeps the good ones', async() => {
    relay.event = {
      kind: 30078,
      created_at: 1,
      content: JSON.stringify({
        version: VERSION,
        items: {
          good: {id: 'good', updatedAt: 200, data: {id: 'good', name: 'G'}},
          bad: {id: 'bad', updatedAt: 'NaN', data: {id: 'bad', name: 'B'}}
        }
      })
    };
    const {adapter, state} = makeAdapter({});

    await makeSync(relay, adapter).reconcile();
    expect(Object.keys(state.map)).toEqual(['good']);
  });

  it('surfaces failure instead of publishing when the local read throws', async() => {
    const adapter: LocalAdapter<Item> = {
      read: async() => { throw new Error('idb dead'); },
      apply: async() => {}
    };
    expect(await makeSync(relay, adapter).reconcile()).toBe('failed');
    expect(relay.publishes).toBe(0);
  });
});

describe('CrdtSync.publish', () => {
  it('re-fetches and unions before publishing, so it cannot clobber a remote add', async() => {
    // The relay learned about `b` after this device last reconciled. A naive
    // "publish my local map" would replace the event and erase b.
    relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    await makeSync(relay, adapter).publish();

    expect(Object.keys(relay.decoded().items).sort()).toEqual(['a', 'b']);
  });

  it('skips the write when the relay is already current', async() => {
    const map: SyncMap<Item> = {a: liveEntry('a', {id: 'a', name: 'A'}, 100)};
    relay.seed(map);
    const {adapter} = makeAdapter({...map});

    await makeSync(relay, adapter).publish();
    expect(relay.publishes).toBe(0);
  });

  it('publishes local as-is when the relay has nothing', async() => {
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});
    await makeSync(relay, adapter).publish();
    expect(relay.publishes).toBe(1);
  });

  it('does not publish while a remote apply is in flight', async() => {
    // reconcile() sets `applying` across the await inside adapter.apply; a
    // publish triggered by the events that apply fires must be a no-op,
    // otherwise the device echoes the remote state straight back.
    relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});

    let sync: CrdtSync<Item>;
    const adapter: LocalAdapter<Item> = {
      read: async() => ({a: liveEntry('a', {id: 'a', name: 'A'}, 100)}),
      apply: async() => { await sync.publish(); }
    };
    sync = makeSync(relay, adapter);

    await sync.reconcile();
    // exactly one publish: the reconcile's own, not the re-entrant one
    expect(relay.publishes).toBe(1);
  });

  it('reports unconfirmed (false) when the relay is unavailable and writes nothing', async() => {
    relay.failQuery = true;
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    expect(await makeSync(relay, adapter).publish()).toBe(false);
    expect(relay.publishes).toBe(0);
  });

  it('applies the merged view locally, so a publishing device converges too', async() => {
    // #155: publish used to converge only the relay. A device holding a stale
    // live entry kept re-merging it over the remote tombstone it had just
    // helped publish, resurrecting the contact from its own local state.
    relay.seed({a: tombstone<Item>('a', 200), b: liveEntry('b', {id: 'b', name: 'B'}, 150)});
    const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    expect(await makeSync(relay, adapter).publish()).toBe(true);
    expect(state.map.a.deleted).toBe(true);          // remote tombstone applied locally
    expect(state.map.b.data!.name).toBe('B');         // remote add applied locally
    expect(relay.publishes).toBe(0);                  // relay already current
  });

  it('re-runs when a second publish lands mid-pass, so no mutation is dropped', async() => {
    // #155 in-flight race: the old code returned immediately while a pass was
    // in flight, silently dropping the second call's mutation because the
    // in-flight pass had read the local view BEFORE it.
    const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    // Gate the relay query so pass 1 is still in flight when pass 2 lands.
    let releaseQuery: () => void = () => {};
    const queryGate = new Promise<void>((r) => { releaseQuery = r; });
    const origQuery = relay.queryLatestEvent;
    let gated = true;
    relay.queryLatestEvent = vi.fn(async() => {
      if(gated) {
        gated = false;
        await queryGate;
      }
      return origQuery();
    });

    const sync = makeSync(relay, adapter);
    const p1 = sync.publish();
    const p2 = sync.publish();          // lands while pass 1 is querying the relay
    state.map.b = liveEntry('b', {id: 'b', name: 'B'}, 200); // the mutation that scheduled p2
    releaseQuery();

    expect(await p2).toBe(true);
    await p1;

    // Pass 1 published the pre-mutation view; the queued re-run published b.
    // Old behavior: relay held only `a` and the delete/add was lost.
    expect(Object.keys(relay.decoded().items).sort()).toEqual(['a', 'b']);
  });
});

describe('CrdtSync.publishWithRetry', () => {
  it('retries a publish whose relay query hiccuped, until the relay confirms', async() => {
    // #155 fire-once publish: a transient relay hiccup used to silently
    // swallow a delete's tombstone — no retry, nothing rescheduled.
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});
    relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});

    const origQuery = relay.queryLatestEvent;
    let failsLeft = 2;
    relay.queryLatestEvent = vi.fn(async() => {
      if(failsLeft-- > 0) throw new Error('relay down');
      return origQuery();
    });
    const sleeps: number[] = [];

    const ok = await makeSync(relay, adapter).publishWithRetry({
      backoffMs: 10,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }
    });

    expect(ok).toBe(true);
    expect(sleeps).toEqual([10, 20]);                 // backoff scaled per attempt
    expect(Object.keys(relay.decoded().items).sort()).toEqual(['a', 'b']);
  });

  it('treats a write the relay never exposes as unconfirmed (enqueue != stored)', async() => {
    // Review blocker on #156: ChatAPI.publishEvent resolves once the event is
    // HANDED OFF to the write relays — the pool records success at send and
    // its verifyStored read-back is a background warning, never a gate. A
    // relay that ACKs but never stores (or a cold socket that merely buffers)
    // therefore used to make publish() return true after attempt one, and
    // publishWithRetry stopped — the exact #155 failure. The regression: the
    // publish call resolves, but the relay slot still serves the pre-write
    // snapshot, so every attempt must count as unconfirmed.
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});
    relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});
    const origPublish = relay.publishEvent;
    relay.publishEvent = vi.fn(async(ev: any) => {
      await origPublish(ev);                    // resolves like a real ACK...
      relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)}); // ...but the relay never stores it
    });

    const ok = await makeSync(relay, adapter).publishWithRetry({
      maxAttempts: 3,
      sleep: () => Promise.resolve()
    });

    expect(ok).toBe(false);
    expect(relay.publishes).toBe(3);                   // retried, not stopped after one
    expect(Object.keys(relay.decoded().items)).toEqual(['b']); // tombstone never landed
  });

  it('gives up after maxAttempts and reports unconfirmed without writing', async() => {
    relay.failQuery = true;
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    const sleeps: number[] = [];
    const ok = await makeSync(relay, adapter).publishWithRetry({
      maxAttempts: 3,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }
    });

    expect(ok).toBe(false);
    expect(sleeps).toHaveLength(2);                    // no sleep after the last attempt
    expect(relay.publishes).toBe(0);
  });
});


it('re-reads local mutations made while the relay query is suspended', async() => {
  const relay = new FakeRelay();
  relay.seed({remote: liveEntry('remote', {id: 'remote', name: 'Remote'}, 100)});
  const {adapter, state} = makeAdapter({local: liveEntry('local', {id: 'local', name: 'Old'}, 50)});
  let release: () => void;
  relay.queryLatestEvent.mockImplementationOnce(() => new Promise<typeof relay.event>((resolve) => { release = () => resolve(relay.event); }));
  const sync = makeSync(relay, adapter);
  const pass = sync.reconcile();
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  state.map.local = liveEntry('local', {id: 'local', name: 'Edited while fetching'}, 200);
  release();
  await pass;
  expect(state.map.local.data.name).toBe('Edited while fetching');
});

it('an aborted remote read cannot apply or publish its late snapshot', async() => {
  const {adapter, state} = makeAdapter({cached: liveEntry('cached', {id: 'cached', name: 'Keep'}, 1)});
  const sync = makeSync(relay, adapter);
  let release: (value: any) => void;
  relay.queryLatestEvent.mockImplementationOnce(() => new Promise<typeof relay.event>((resolve) => { release = resolve; }));
  const controller = new AbortController();
  const first = sync.reconcile(controller.signal);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  controller.abort();
  await expect(first).rejects.toThrow('abandoned');
  relay.seed({fresh: liveEntry('fresh', {id: 'fresh', name: 'New'}, 2)});
  await sync.reconcile();
  const applied = state.applied.length;
  const published = relay.publishes;
  release({kind: 30078, content: JSON.stringify({version: 1, items: {}})});
  await Promise.resolve(); await Promise.resolve();
  expect(state.applied).toHaveLength(applied);
  expect(relay.publishes).toBe(published);
  expect(state.map.cached).toBeDefined();
  expect(state.map.fresh).toBeDefined();
});

describe('CrdtSync.reconcile fast read (splash: do not wait for the slowest relay)', () => {
  it('reads with a straggler cutoff for the local apply', async() => {
    relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});
    const {adapter, state} = makeAdapter({});

    expect(await makeSync(relay, adapter).reconcile()).toBe('merged-applied');
    expect(relay.queryLatestEvent).toHaveBeenCalledTimes(1);
    expect((relay.queryLatestEvent.mock.calls[0] as any[])[1]).toEqual({
      settleAfterFirstEventMs: RECONCILE_FAST_READ_SETTLE_MS
    });
    expect(Object.keys(state.map)).toEqual(['b']);
  });

  it('never publishes what a fast read saw: a slow relay holding a NEWER snapshot keeps its entries', async() => {
    // The fast read is answered by a relay holding an OLD snapshot {b}; a slow
    // relay (only reached by a full read) holds the newest {b, c} — `c` was
    // added on another device. Local has {a}, so reconcile must publish. A
    // blind publish of merge(local, fastRemote) = {a, b} would replace {b, c}
    // and drop `c`.
    const oldSnap = JSON.stringify({version: VERSION, items: {b: liveEntry('b', {id: 'b', name: 'B'}, 200)}});
    relay.seed({
      b: liveEntry('b', {id: 'b', name: 'B'}, 200),
      c: liveEntry('c', {id: 'c', name: 'C'}, 300)
    });
    relay.queryLatestEvent.mockImplementation(async(_filter: any, opts?: any) => {
      if(opts?.settleAfterFirstEventMs !== undefined) return {kind: 30078, created_at: 1, content: oldSnap};
      return relay.event;
    });
    const {adapter, state} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});

    const out = await makeSync(relay, adapter).reconcile();

    expect(out).toBe('merged-applied-and-published');
    expect(Object.keys(relay.decoded().items).sort()).toEqual(['a', 'b', 'c']);
    expect(Object.keys(state.map).sort()).toEqual(['a', 'b', 'c']);
  });

  it('reports failed (so boot retries) when the full-read publish cannot be confirmed', async() => {
    relay.seed({b: liveEntry('b', {id: 'b', name: 'B'}, 200)});
    const {adapter} = makeAdapter({a: liveEntry('a', {id: 'a', name: 'A'}, 100)});
    relay.queryLatestEvent.mockImplementation(async(_filter: any, opts?: any) => {
      if(opts?.settleAfterFirstEventMs !== undefined) return relay.event;
      throw new Error('relay down');
    });

    expect(await makeSync(relay, adapter).reconcile()).toBe('failed');
    expect(relay.publishes).toBe(0);
  });
});

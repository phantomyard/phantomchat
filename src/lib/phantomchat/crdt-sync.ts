import {syncStep} from './session-sync-recovery';
/**
 * CrdtSync — the transport + reconcile engine shared by contacts-sync and
 * groups-sync.
 *
 * Shape mirrors FoldersSync (kind 30078, self-addressed encrypted replaceable
 * event, d-tag per domain) but the merge is union-with-tombstones rather than
 * whole-blob last-write-wins. See sync-crdt.ts for why.
 *
 * The engine knows nothing about contacts or groups. A domain plugs in a
 * `LocalAdapter` that can (a) read the local world as a SyncMap and (b) apply
 * a merged SyncMap back onto the local world.
 */
import {
  mergeMaps,
  sanitizeMap,
  differs,
  type SyncMap
} from './sync-crdt';

export type CrdtSyncEvent = {
  kind: number;
  created_at: number;
  tags: any[];
  content: string;
};

/**
 * Max plaintext bytes per published snapshot for a SHARDED domain.
 * nip44 refuses a plaintext over 65535 bytes, so a map carrying one entry per
 * conversation dies there at a few hundred conversations. 24 000 leaves
 * headroom for the JSON envelope and matches the account-catalog shard budget.
 */
export const MAX_SNAPSHOT_PLAINTEXT_BYTES = 24000;

/** Options a fast (straggler-tolerant) relay read passes to the transport. */
export type FastReadOptions = {settleAfterFirstEventMs?: number};

/**
 * How long reconcile's read waits for slower relays once ONE relay has
 * answered with a snapshot. Boot holds the splash on the first reconcile, so
 * the slowest relay (up to its 10s query timeout) used to set the splash time.
 *
 * Safe ONLY because of what reconcile does with that read: merge it into the
 * local view and apply LOCALLY. The merge is a union with durable tombstones
 * (mergeMaps; #180 rule 12) or max-wins (read-state), so a possibly-older
 * remote copy can add facts but never remove one. Anything reconcile then
 * PUBLISHES goes through publish(), which re-reads every relay in full before
 * writing — a fast read never decides what replaces a relay's snapshot. An
 * empty answer never settles early either (see RawQueryOptions), so `absent`
 * (which seeds the relay from local) is still a full read.
 */
export const RECONCILE_FAST_READ_SETTLE_MS = 1_500;
/** Shard cap: a map needing more than this is a bug, not a busy account. */
export const MAX_SHARDS = 64;

function utf8Bytes(str: string): number {
  return new TextEncoder().encode(str).length;
}

/**
 * Pack map entries, in stable key order, into as few chunks as fit `budget()`.
 * A single oversized entry gets its own chunk rather than being dropped: a read
 * cursor is one conversation and losing it is worse than an event the transport
 * refuses (which the publish path now reports instead of throwing silently).
 */
export function shardMap<T>(
  items: SyncMap<T>,
  budget: (chunk: SyncMap<T>) => number,
  max = MAX_SNAPSHOT_PLAINTEXT_BYTES
): Array<SyncMap<T>> {
  const chunks: Array<SyncMap<T>> = [];
  let chunk: SyncMap<T> = {};
  for(const key of Object.keys(items).sort()) {
    if(Object.keys(chunk).length) {
      const candidate = {...chunk, [key]: items[key]};
      if(budget(candidate) > max) {
        chunks.push(chunk);
        chunk = {};
      }
    }
    chunk[key] = items[key];
  }
  if(Object.keys(chunk).length) chunks.push(chunk);
  return chunks;
}

export type CrdtSyncDeps<T> = {
  /** Nostr d-tag identifying this domain, e.g. 'phantomchat.chat/contacts'. */
  dTag: string;
  /** Snapshot schema version this instance PUBLISHES (always the newest). */
  version: number;
  /**
   * Remote snapshot versions this instance will READ (merged under current
   * semantics and republished at `version`). Defaults to `[version]`.
   *
   * #180: the payload gained `deliberateAddAt` and the merge rule changed
   * (a fresh `updatedAt` alone no longer clears a tombstone), so both domains
   * publish v2 while still reading v1 — otherwise the first upgraded device
   * would treat the existing relay snapshot as unreadable and NEVER republish,
   * wedging sync until every device happens to publish simultaneously. A v1
   * entry simply carries no stamp, which the v2 merge rule interprets
   * conservatively (cannot clear a durable delete) — exactly the defense.
   *
   * Side effect, deliberate: once a v2 snapshot lands on the relay, v1-only
   * (stale) clients see an unknown version on read — `unavailable` — and
   * therefore never apply it and never publish over it. The poison source is
   * quarantined until it updates.
   *
   * ROLLBACK NOTE: the quarantine also binds a deliberate rollback. A build
   * rolled back to a pre-#180 binary reads the v2 relay snapshot as an
   * unknown version and stops syncing contacts/groups entirely until it is
   * rolled forward again — it neither applies nor publishes. Local state is
   * not lost (IndexedDB is untouched); only cross-device sync pauses. Do not
   * "fix" this by widening `acceptedVersions` to accept and republish v1:
   * republishing a v1 snapshot strips every stamp and re-opens the
   * resurrection hole #180 closed.
   */
  acceptedVersions?: number[];
  kind?: number;

  chatAPI: {
    publishEvent: (event: CrdtSyncEvent) => Promise<void>;
    /**
     * Resolve the latest matching event, or `null` for a CONFIRMED absence (a
     * relay answered, nothing there). MUST reject/throw on transport failure
     * (init failure or no live relay) — fetchRemote maps a throw to
     * `unavailable` and a `null` to `absent`, and only `absent` seeds from local.
     */
    queryLatestEvent: (
      filter: {kinds: number[], '#d': string[], limit: number},
      opts?: FastReadOptions
    ) => Promise<{kind: number, created_at: number, content: string} | null>;
    /**
     * Every event of `kind` carrying tag `['t', tag]` from this user — the read
     * side of a sharded domain. MUST throw when no relay answered: an empty
     * array means "nothing published yet", which is a different fact.
     */
    queryTaggedEvents?: (
      kind: number,
      tag: string,
      limit?: number,
      opts?: FastReadOptions
    ) => Promise<Array<{content: string, created_at: number, tags: string[][]}>>;
  };

  /**
   * Publish as index-addressed shards when one snapshot would exceed the
   * transport's per-event plaintext cap (nip44 refuses >65535 bytes). Without
   * this, a map with one entry per conversation stops syncing entirely once the
   * account is busy: the encrypt throws, the write never lands, and every
   * publish after it fails the same way.
   *
   * ONLY enable this for a domain whose merge is monotonic-max and which has no
   * tombstones (read-state). Shards are addressed by index, so a later, smaller
   * map leaves higher-index shards on the relay; a max-wins merge treats those
   * as older facts and they are harmless, whereas an LWW/tombstone domain would
   * resurrect whatever a stale shard still asserts.
   */
  shard?: boolean;

  adapter: LocalAdapter<T>;

  /**
   * Domain-specific merge override. Defaults to the generic union merge
   * (`mergeMaps` from sync-crdt.ts: per-item LWW + tombstones).
   *
   * Only domains whose payload is NOT an LWW register need this — read-state
   * is one: its value is a monotonic counter (the read cursor) where the
   * MAXIMUM must win regardless of which device wrote last, or a device that
   * read less far but later would drag every sibling's cursor backwards.
   *
   * A custom merge MUST be commutative, associative and idempotent (devices
   * fold snapshots in arbitrary orders) and should return entries taken
   * WHOLESALE from one input so `differs` sees genuine no-ops as no-ops.
   * Tombstone semantics are up to the domain.
   */
  merge?: (local: SyncMap<T>, remote: SyncMap<T>) => SyncMap<T>;

  encrypt: (plaintext: string) => string;
  decrypt: (ciphertext: string) => string;
  nowSeconds: () => number;
  logPrefix?: string;
};

export type LocalAdapter<T> = {
  /** Read the local world (live items + tombstones) as a SyncMap. */
  read: () => Promise<SyncMap<T>>;
  /**
   * Apply the merged map to the local world. Receives the merged map and the
   * pre-merge local map so it can compute the minimal delta — only items that
   * actually changed get materialized, which matters because materializing a
   * contact is expensive (Worker IPC + relay connect).
   */
  apply: (merged: SyncMap<T>, before: SyncMap<T>) => Promise<void>;
};

export const CRDT_SYNC_KIND = 30078;

type Snapshot<T> = {
  version: number;
  items: SyncMap<T>;
};

export type ReconcileOutcome =
  | 'no-remote-published-local'
  | 'no-remote-nothing-local'
  | 'merged-applied-and-published'
  | 'merged-applied'
  | 'in-sync'
  | 'failed';

/** Options for {@link CrdtSync.publishWithRetry}. */
export type PublishRetryOptions = {
  maxAttempts?: number;
  backoffMs?: number;
  /** Injectable for tests — defaults to a real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Result of reading the remote snapshot. The three states must stay distinct:
 * conflating them is how a transient relay hiccup silently overwrites a newer
 * remote snapshot with stale local data.
 *
 *  - `ok`          — a snapshot was fetched, decrypted and version-matched.
 *                    Carries the fetched `version` so callers can detect a
 *                    readable-but-older snapshot (e.g. v1 while we publish
 *                    v2) and force a republish even when the item maps are
 *                    identical — otherwise the stale-client quarantine
 *                    never activates (#185 review blocker).
 *  - `absent`      — the relay answered and there is genuinely no snapshot.
 *                    Only this state permits seeding the relay from local.
 *  - `unavailable` — the relay query failed, OR a snapshot exists but is
 *                    unreadable (bad ciphertext / garbage JSON / unknown
 *                    version). We must NOT publish over it — it may well be
 *                    newer than what we hold. Abort and let the retry try again.
 */
type RemoteFetch<T> =
  | {status: 'ok', map: SyncMap<T>, version: number}
  | {status: 'absent'}
  | {status: 'unavailable'};

export class CrdtSync<T> {
  private applying = false;
  /** The in-flight publish pass, or null. Re-entrant publishes queue on it. */
  private publishing: Promise<boolean> | null = null;
  /** A publish arrived while a pass was in flight — run one more after. */
  private rerunPending = false;

  constructor(private deps: CrdtSyncDeps<T>) {}

  private get tag() {
    return this.deps.logPrefix || `[CrdtSync:${this.deps.dTag}]`;
  }

  private get kind() {
    return this.deps.kind ?? CRDT_SYNC_KIND;
  }

  /**
   * Boot-time reconcile: fetch remote, union-merge with local, apply the
   * result locally, and republish if the merged view is richer than what the
   * relay had.
   *
   * Note this is symmetric — unlike FoldersSync there is no "remote wins" or
   * "local wins" branch, because with tombstones there is nothing to lose.
   * Both sides always converge on the same union.
   */
  async reconcile(signal?: AbortSignal): Promise<ReconcileOutcome> {
    const step = <V>(work: Promise<V>) => signal ? syncStep(work, signal) : work;
    // NOTE: adapter.read() is a WRITER — the adapters' resurrection self-heal
    // tears store records down inside read() (see groups/contacts-sync-adapter).
    // It runs on every reconcile() AND every publishOnce(); call sites should
    // not assume a read is side-effect free.
    let local: SyncMap<T>;
    try {
      local = await step(this.deps.adapter.read());
    } catch(err) {
      console.warn(this.tag, 'local read failed', err);
      return 'failed';
    }

    // Fast read (see RECONCILE_FAST_READ_SETTLE_MS): used ONLY for the local
    // apply below; every publish from here re-reads in full via publish().
    const remote = await step(this.fetchRemote({settleAfterFirstEventMs: RECONCILE_FAST_READ_SETTLE_MS}));

    if(remote.status === 'unavailable') {
      // Relay unreachable, or a snapshot exists but we couldn't read it.
      // Publishing local now could clobber a newer remote we simply failed to
      // fetch — so bail without writing. The boot retry loop will try again.
      return 'failed';
    }

    try {
      local = await step(this.deps.adapter.read());
    } catch(err) {
      console.warn(this.tag, 'local refresh failed', err);
      return 'failed';
    }

    signal?.throwIfAborted();
    if(remote.status === 'absent') {
      // Relay confirmed there is no snapshot. Safe to seed it from local if we
      // have anything worth publishing.
      if(Object.keys(local).length === 0) return 'no-remote-nothing-local';
      await this.publishMap(local);
      return 'no-remote-published-local';
    }

    const remoteMap = remote.map;
    // No garbage collection: tombstones persist forever. An expired tombstone
    // is a resurrection on a timer — exactly the bug class this engine exists
    // to prevent.
    const merged = (this.deps.merge ?? mergeMaps)(local, remoteMap);

    const localChanged = differs(merged, local);
    const remoteChanged = differs(merged, remoteMap);
    // Equal-map older snapshot: the relay holds identical items at v1. Without
    // this flag reconcile returns in-sync and never republishes, leaving the
    // relay writable by stale v1 clients — the quarantine would never
    // activate (#185 review blocker: migration only works if v1 is rewritten).
    const versionChanged = remote.version !== this.deps.version;

    if(!localChanged && !remoteChanged && !versionChanged) return 'in-sync';

    if(localChanged) {
      this.applying = true;
      try {
        await this.deps.adapter.apply(merged, local);
      } catch(err) {
        console.warn(this.tag, 'apply failed', err);
        return 'failed';
      } finally {
        this.applying = false;
      }
    }

    signal?.throwIfAborted();
    if(remoteChanged || versionChanged) {
      // NOT publishMap(merged): `remoteMap` came from a fast read that may
      // have skipped a slow relay holding a newer snapshot, and a blind
      // write would replace it there. publish() re-reads EVERY relay, merges
      // again and verifies — the same path a local edit takes.
      return (await this.publish()) ? 'merged-applied-and-published' : 'failed';
    }

    return 'merged-applied';
  }

  /**
   * Publish the current local view, union-merged with whatever the relay holds.
   *
   * Re-fetching before publishing is what stops a device from clobbering an
   * add it never saw: without it, a debounced publish triggered by a local
   * edit would overwrite the replaceable event with a map missing the other
   * device's concurrent change.
   *
   * Returns whether the relay was brought up to date with this device's view
   * (`true` = published or confirmed already current, `false` = could not
   * confirm — relay unavailable or the write failed). Callers that must not
   * lose a write use {@link publishWithRetry}; a fire-once publish whose relay
   * query happened to hiccup is how a tombstone silently never reached the
   * relay and a deleted contact resurrected (#155).
   *
   * The merged view is also applied LOCALLY when it differs: a publishing
   * device must converge, not just write — otherwise it keeps a stale live
   * entry that outranks the tombstone it just published.
   *
   * Re-entrancy: a call landing while a pass is in flight cannot be dropped —
   * the in-flight pass read the local view BEFORE this call's mutation, so
   * dropping it silently loses the mutation (the in-flight race of #155).
   * Instead the call queues one more pass and awaits the outcome. A call
   * landing during reconcile's apply() stays a no-op: apply fires the very
   * events that trigger publishes, and reconcile republishes the merged view
   * itself.
   */
  async publish(): Promise<boolean> {
    if(this.applying) return false;

    if(this.publishing) {
      this.rerunPending = true;
      return this.publishing;
    }

    this.publishing = this.publishOnce();
    try {
      let ok = await this.publishing;
      while(this.rerunPending) {
        this.rerunPending = false;
        this.publishing = this.publishOnce();
        ok = await this.publishing;
      }
      return ok;
    } finally {
      this.publishing = null;
    }
  }

  /**
   * Publish until the relay confirms our view, backing off between attempts.
   * A single failed attempt is a transient relay hiccup; giving up there is
   * how deletes were lost (#155). Capped so a dead relay doesn't spin forever
   * — after the cap, the periodic reconcile (and the next mutation) retries.
   */
  async publishWithRetry(opts: PublishRetryOptions = {}): Promise<boolean> {
    const maxAttempts = opts.maxAttempts ?? 6;
    const backoffMs = opts.backoffMs ?? 4000;
    const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    for(let attempt = 1; attempt <= maxAttempts; attempt++) {
      if(await this.publish()) return true;
      if(attempt === maxAttempts) break;
      await sleep(backoffMs * attempt);
    }
    console.warn(this.tag, 'publish unconfirmed after', maxAttempts, 'attempts — local changes are NOT on the relay; the periodic reconcile will retry');
    return false;
  }

  private async publishOnce(): Promise<boolean> {
    // NOTE: adapter.read() may mutate the store (resurrection teardown) —
    // see the note on reconcile() above.
    let local: SyncMap<T>;
    try {
      local = await this.deps.adapter.read();
    } catch(err) {
      console.warn(this.tag, 'publish aborted: local read failed', err);
      return false;
    }

    const remote = await this.fetchRemote();

    // Transient read failure (or an unreadable snapshot): do NOT publish. A
    // debounced local edit must not overwrite a remote we couldn't fetch —
    // that's exactly how a concurrent add on another device gets lost.
    if(remote.status === 'unavailable') {
      console.warn(this.tag, 'publish skipped: relay unavailable (unconfirmed)');
      return false;
    }

    try {
      local = await this.deps.adapter.read();
    } catch(err) {
      console.warn(this.tag, 'publish local refresh failed', err);
      return false;
    }

    const remoteMap = remote.status === 'ok' ? remote.map : null;
    // Same rule as reconcile(): an equal-map older snapshot still must be
    // rewritten at the current version, or the v2 quarantine never lands.
    const versionChanged = remote.status === 'ok' && remote.version !== this.deps.version;
    const merged = remoteMap ? (this.deps.merge ?? mergeMaps)(local, remoteMap) : local;

    // Converge locally too: the remote may hold entries this device has not
    // seen (an add from another device, or a tombstone for a contact that
    // resurrected here). Without this, the device keeps its stale live entry
    // and its next publish re-merges the same remote delta forever (#155).
    if(remoteMap && differs(merged, local)) {
      this.applying = true;
      try {
        await this.deps.adapter.apply(merged, local);
      } catch(err) {
        // The relay write below still converges the merged view; a failed
        // local apply heals on the next reconcile rather than aborting the
        // publish (local and relay disagree is strictly better than neither
        // side learning the other's tombstone).
        console.warn(this.tag, 'apply during publish failed', err);
      } finally {
        this.applying = false;
      }
    }

    if(remoteMap && !versionChanged && !differs(merged, remoteMap)) return true; // relay already current (same version)
    try {
      await this.publishMap(merged);
    } catch(err) {
      console.warn(this.tag, 'publish write failed (unconfirmed)', err);
      return false;
    }

    // publishEvent resolving only means the event was HANDED OFF to the
    // write relays: the pool records success at send (or buffers on a cold
    // socket) and its verifyStored read-back is a background warning, never a
    // gate. So the write is UNCONFIRMED until the relay actually serves our
    // merged view back. Re-query the d-tag and confirm; anything else — relay
    // still absent, still serving the pre-write map, or unreadable — is a
    // failed attempt the caller (publishWithRetry) must see as `false`, or a
    // fire-once publisher would again believe a tombstone reached the relay
    // when it never did (#155, review blocker: enqueue != stored).
    const verify = await this.fetchRemote();
    // The version gate matters as much as the map gate: after a failed v2
    // write the relay still serves the old v1 snapshot, and with equal maps
    // `differs` alone would call that "confirmed" (#185).
    if(verify.status !== 'ok' || verify.version !== this.deps.version || differs(merged, verify.map)) {
      console.warn(this.tag, 'publish not observable on relay yet (unconfirmed)');
      return false;
    }
    return true;
  }

  private async publishMap(items: SyncMap<T>): Promise<void> {
    const snapshot: Snapshot<T> = {version: this.deps.version, items};
    const plaintext = JSON.stringify(snapshot);
    const createdAt = this.deps.nowSeconds();

    if(!this.deps.shard || utf8Bytes(plaintext) <= MAX_SNAPSHOT_PLAINTEXT_BYTES) {
      await this.deps.chatAPI.publishEvent({
        kind: this.kind,
        created_at: createdAt,
        tags: [['d', this.deps.dTag]],
        content: this.deps.encrypt(plaintext)
      });
      return;
    }

    if(!this.deps.chatAPI.queryTaggedEvents) {
      throw new Error(`${this.tag}: snapshot is ${utf8Bytes(plaintext)} bytes and the transport cannot shard`);
    }

    const chunks = shardMap(items, (chunk) => utf8Bytes(JSON.stringify({version: this.deps.version, items: chunk})));
    if(chunks.length > MAX_SHARDS) {
      throw new Error(`${this.tag}: map needs ${chunks.length} shards (max ${MAX_SHARDS})`);
    }

    // One replaceable address per shard, so concurrent writers on this device
    // can never replace each other's only durable copy. See `shard` in the deps
    // for why stale higher-index shards are safe in a max-wins domain.
    await Promise.all(chunks.map((chunk, index) => this.deps.chatAPI.publishEvent({
      kind: this.kind,
      created_at: createdAt,
      tags: [['d', `${this.deps.dTag}/shard/${index}`], ['t', this.deps.dTag]],
      content: this.deps.encrypt(JSON.stringify({version: this.deps.version, items: chunk}))
    })));
  }

  /**
   * Fetch + decrypt + validate the remote map, returning a three-state result
   * (see RemoteFetch). The critical distinction: a relay that *answers with no
   * event* (`absent`) is authoritative and lets us seed from local, but a relay
   * that *fails to answer* — or answers with a snapshot we can't read (bad
   * ciphertext / garbage JSON / unknown version) — is `unavailable`, and the
   * caller must never publish over it. A present-but-unreadable snapshot is the
   * most dangerous case: it may be newer than ours, so treat it as unavailable
   * and leave it untouched rather than clobber it with stale local data.
   */
  private async fetchRemote(fast?: FastReadOptions): Promise<RemoteFetch<T>> {
    const merge = this.deps.merge ?? mergeMaps;
    let map: SyncMap<T> = {};
    let version: number | undefined;
    let found = false;

    if(this.deps.shard && this.deps.chatAPI.queryTaggedEvents) {
      let shards;
      try {
        shards = fast ?
          await this.deps.chatAPI.queryTaggedEvents(this.kind, this.deps.dTag, undefined, fast) :
          await this.deps.chatAPI.queryTaggedEvents(this.kind, this.deps.dTag);
      } catch(err) {
        console.warn(this.tag, 'relay shard query failed', err);
        return {status: 'unavailable'};
      }

      for(const shard of shards) {
        const snap = this.decodeSnapshot(shard.content);
        if(!snap) return {status: 'unavailable'};
        map = merge(map, snap.map);
        version = version === undefined ? snap.version : Math.max(version, snap.version);
        found = true;
      }
    }

    // ALWAYS consult the legacy single-snapshot address, even once shards
    // exist. A device still running a pre-shard build keeps publishing only
    // there; returning the shard map alone would ignore its read-cursor
    // advances forever, leaving newly-read messages unread across devices
    // (#515 review blocker). Folding both sources is safe: for a max-wins,
    // tombstone-free domain (read-state) it is order-free, and for mergeMaps
    // a stale live entry cannot clear a durable delete without a
    // `deliberateAddAt`, so a stale legacy snapshot can only assert an OLDER
    // fact.
    let ev;
    try {
      const filter = {
        'kinds': [this.kind],
        '#d': [this.deps.dTag],
        'limit': 1
      };
      ev = fast ?
        await this.deps.chatAPI.queryLatestEvent(filter, fast) :
        await this.deps.chatAPI.queryLatestEvent(filter);
    } catch(err) {
      console.warn(this.tag, 'relay query failed', err);
      return {status: 'unavailable'};
    }

    if(ev) {
      const snap = this.decodeSnapshot(ev.content);
      if(!snap) return {status: 'unavailable'};
      map = merge(map, snap.map);
      version = version === undefined ? snap.version : Math.max(version, snap.version);
      found = true;
    }

    if(!found) return {status: 'absent'};
    return {status: 'ok', map, version: version as number};
  }

  /**
   * Decrypt + validate one published snapshot. `null` means unreadable: a
   * present-but-unreadable snapshot may be newer than ours, so the caller must
   * treat it as `unavailable` and never clobber it with stale local data.
   */
  private decodeSnapshot(content: string): {map: SyncMap<T>, version: number} | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.deps.decrypt(content));
    } catch(err) {
      console.warn(this.tag, 'decrypt/parse failed', err);
      return null;
    }

    if(!parsed || typeof parsed !== 'object') return null;
    const snap = parsed as Snapshot<T>;
    const accepted = this.deps.acceptedVersions ?? [this.deps.version];
    if(!accepted.includes(snap.version)) {
      console.warn(this.tag, 'unknown snapshot version', snap.version);
      return null;
    }

    return {map: sanitizeMap<T>(snap.items), version: snap.version};
  }
}

/**
 * A reconcile outcome that says nothing about remote state: the relay failed, or
 * it answered empty on a store that is also empty (possibly just a cold socket).
 */
export function isInconclusiveReconcile(outcome: string): boolean {
  return outcome === 'failed' || outcome === 'no-remote-nothing-local';
}

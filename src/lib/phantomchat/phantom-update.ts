/*
 * PhantomChat.chat — Update pill for phantoms that are behind
 *
 * phantombot (#849) publishes a `phantombot` block in its kind-0 profile:
 *
 *   {"version": "1.1.541", "channel": "stable", "embedded": false,
 *    "principals": ["<sha256 hex>", ...]}
 *
 * The chat header shows a blue Update pill when that phantom runs an older
 * version than the newest phantombot release on its ring, and tapping it sends
 * `/update`.
 *
 * Who gets the pill: only the phantom's principal. A principal is published
 * as a tag, sha256("phantombot-principal-v1:<botHex>:<principalHex>"), never as
 * a pubkey, so we hash our own key and look for it.
 *
 * No block, no pill. A bot without one is either not a phantombot at all (a
 * PhantomOps agent, any other NIP-24 bot: `/update` means nothing to it) or a
 * phantombot from before #849, which cannot say who runs it and updates itself
 * on its ring anyway. Only a phantom that says it is a phantombot is judged.
 *
 * Never a pill for: humans, the desktop app's built-in engine (a Provider
 * contact, or `embedded: true` — it updates with the app), a dev build whose
 * version is not X.Y.Z, or a phantom whose /update was sent in the last
 * PENDING_MS and has not republished yet.
 */

import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex} from '@noble/hashes/utils.js';
import LocalStorageController from '@lib/localStorage';
import type {NostrProfile} from './nostr-profile';

export const PRINCIPAL_TAG_DOMAIN = 'phantombot-principal-v1';

export type PhantombotRing = 'stable' | 'preview';

export interface PhantombotProfileBlock {
  version?: unknown;
  channel?: unknown;
  embedded?: unknown;
  principals?: unknown;
}

export interface LatestPhantombotVersions {
  stable?: string;
  preview?: string;
}

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+$/;

/** `1.1.541` / `v1.1.541` → [1, 1, 541]; anything else (dev builds) → null. */
export function parseVersion(v: unknown): [number, number, number] | null {
  if(typeof v !== 'string') return null;
  const m = VERSION_RE.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `a` is strictly older than `b`. False if either is unparseable. */
export function isOlderVersion(a: unknown, b: unknown): boolean {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if(!pa || !pb) return false;
  for(let i = 0; i < 3; ++i) {
    if(pa[i] !== pb[i]) return pa[i] < pb[i];
  }
  return false;
}

/** Same tag phantombot computes in src/channels/phantomchat/profileInfo.ts. */
export function principalTag(botHex: string, principalHex: string): string {
  const input = `${PRINCIPAL_TAG_DOMAIN}:${botHex.toLowerCase()}:${principalHex.toLowerCase()}`;
  return bytesToHex(sha256(new TextEncoder().encode(input)));
}

export function phantombotBlock(profile: NostrProfile | null | undefined): PhantombotProfileBlock | null {
  const block = (profile as {phantombot?: unknown} | null | undefined)?.phantombot;
  return block && typeof block === 'object' && !Array.isArray(block) ? block as PhantombotProfileBlock : null;
}

export interface UpdatePillInput {
  /** The contact is a phantom (kind-0 bot flag or stored kind). */
  isPhantom: boolean;
  /** A Provider contact: this app's built-in engine. */
  isProvider: boolean;
  /** Cached kind-0 profile; null when none has been fetched yet. */
  profile: NostrProfile | null;
  botHex: string;
  ownPubkey: string | null | undefined;
  latest: LatestPhantombotVersions;
  /** An /update was sent recently and the phantom has not republished yet. */
  pending: boolean;
}

/** Whether the chat header should show the Update pill for this contact. */
export function shouldShowUpdatePill(input: UpdatePillInput): boolean {
  if(!input.isPhantom || input.isProvider || input.pending) return false;
  // No profile yet: we know nothing, so no pill rather than a flash.
  if(!input.profile) return false;
  const block = phantombotBlock(input.profile);
  // No block: not a phantombot (PhantomOps, other bots) or one from before
  // phantombot #849. Neither can be judged, so no pill.
  if(!block) return false;
  if(block.embedded === true) return false;
  if(Array.isArray(block.principals)) {
    const own = input.ownPubkey;
    if(!own) return false;
    const tag = principalTag(input.botHex, own);
    if(!block.principals.includes(tag)) return false;
  } else {
    return false;
  }
  const ring: PhantombotRing = block.channel === 'preview' ? 'preview' : 'stable';
  const latest = input.latest[ring];
  return !!latest && isOlderVersion(block.version, latest);
}

// ----- newest release per ring (GitHub) -----

const REPO = 'phantomyard/phantombot';
export const LATEST_CACHE_KEY = 'phantomchat-phantombot-latest';
export const PENDING_CACHE_KEY = 'phantomchat-update-pending';
export const LATEST_TTL_MS = 60 * 60 * 1000;
const LATEST_RETRY_MS = 10 * 60 * 1000;

interface LatestCache extends LatestPhantombotVersions {
  fetchedAt: number;
}

interface PendingUpdate {
  at: number;
  /** The profile version when /update was sent; null for a pre-#849 profile. */
  from: string | null;
}

type UpdateStorageValues = {
  [LATEST_CACHE_KEY]?: LatestCache;
  [PENDING_CACHE_KEY]?: Record<string, PendingUpdate>;
};

// ----- in-memory caches (AGENTS.md rule 5) -----
//
// Every pill — one per mounted chat-list and Contacts row, plus the header —
// asks these on mount and while the list scrolls. They answer from memory:
// storage is read once (hydrate, async, through LocalStorageController) and
// written off the render path (scheduleFlush, idle time).

const updateStorage = new LocalStorageController<UpdateStorageValues>();

let latestMemo: LatestCache | null = null;
const pendingMemo = new Map<string, PendingUpdate>();
let hydratePromise: Promise<void> | null = null;
let flushHandle: ReturnType<typeof setTimeout> | undefined;

/** One storage read per page load; every later call returns the same promise. */
export function hydrateUpdateCaches(): Promise<void> {
  return hydratePromise ??= (async() => {
    try {
      const [latest, pending] = await Promise.all([
        updateStorage.get(LATEST_CACHE_KEY, false),
        updateStorage.get(PENDING_CACHE_KEY, false)
      ]);
      // Memory written while hydrating (a fetch or a press) is newer: keep it.
      if(!latestMemo && latest && typeof latest.fetchedAt === 'number') latestMemo = latest;
      if(pending && typeof pending === 'object') {
        for(const [hex, entry] of Object.entries(pending)) {
          if(!pendingMemo.has(hex) && entry && typeof entry.at === 'number') pendingMemo.set(hex, entry);
        }
      }
    } catch{}
  })();
}

function scheduleFlush(): void {
  if(flushHandle !== undefined) return;
  flushHandle = setTimeout(() => {
    flushHandle = undefined;
    flushUpdateCaches();
  }, 0);
}

/** Persist both caches in one write; runs from a deferred timer, never inline. */
export function flushUpdateCaches(): void {
  if(flushHandle !== undefined) {
    clearTimeout(flushHandle);
    flushHandle = undefined;
  }
  const values: UpdateStorageValues = {[PENDING_CACHE_KEY]: Object.fromEntries(pendingMemo)};
  if(latestMemo) values[LATEST_CACHE_KEY] = latestMemo;
  updateStorage.set(values).catch(() => {});
}

let inFlight: Promise<LatestPhantombotVersions> | null = null;
let lastFailureAt = 0;

/**
 * Told when a fetch brings a different newest release than the one we had,
 * so every mounted pill re-judges itself: a long-lived chat-list row decided
 * once, against the old release, and nothing else would ask it again.
 */
const latestListeners = new Set<() => void>();
export function onLatestVersionsChanged(cb: () => void): () => void {
  latestListeners.add(cb);
  return () => latestListeners.delete(cb);
}

/**
 * Stable = GitHub's `/releases/latest` (promote.yml moves it; a rollback moves
 * it back), used only when it is a phantombot `vX.Y.Z` tag — the same rule the
 * fleet's own updater applies. Preview = the newest non-draft `vX.Y.Z` in the
 * release list, prereleases included; `app-v*` desktop releases are skipped.
 */
export async function fetchLatestFromGitHub(fetchImpl: typeof fetch = fetch): Promise<LatestPhantombotVersions> {
  const headers = {Accept: 'application/vnd.github+json'};
  const [latestRes, listRes] = await Promise.all([
    fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {headers}),
    fetchImpl(`https://api.github.com/repos/${REPO}/releases?per_page=30`, {headers})
  ]);
  const out: LatestPhantombotVersions = {};
  if(latestRes.ok) {
    const body = await latestRes.json() as {tag_name?: unknown};
    if(typeof body.tag_name === 'string' && RELEASE_TAG_RE.test(body.tag_name)) out.stable = body.tag_name.slice(1);
  }
  if(listRes.ok) {
    const list = await listRes.json() as Array<{tag_name?: unknown, draft?: unknown}>;
    if(Array.isArray(list)) {
      for(const r of list) {
        if(r?.draft === true || typeof r?.tag_name !== 'string' || !RELEASE_TAG_RE.test(r.tag_name)) continue;
        const v = r.tag_name.slice(1);
        if(!out.preview || isOlderVersion(out.preview, v)) out.preview = v;
      }
    }
  }
  if(!latestRes.ok && !listRes.ok) throw new Error(`GitHub releases: ${latestRes.status}/${listRes.status}`);
  // A preview host is never offered an older build than Stable.
  if(out.stable && (!out.preview || isOlderVersion(out.preview, out.stable))) out.preview = out.stable;
  return out;
}

/**
 * Newest release per ring, cached for an hour (one fetch for every contact;
 * unauthenticated GitHub allows 60 calls an hour). Served from memory after
 * the one-time hydrate. A failed fetch keeps the last good answer and retries
 * after ten minutes.
 */
export async function getLatestPhantombotVersions(now = Date.now(), fetchImpl?: typeof fetch): Promise<LatestPhantombotVersions> {
  if(!latestMemo) await hydrateUpdateCaches();
  const cached = latestMemo;
  if(cached && now - cached.fetchedAt < LATEST_TTL_MS) return cached;
  if(lastFailureAt && now - lastFailureAt < LATEST_RETRY_MS) return cached ?? {};
  if(inFlight) return inFlight;
  inFlight = fetchLatestFromGitHub(fetchImpl).then((latest) => {
    const changed = cached?.stable !== latest.stable || cached?.preview !== latest.preview;
    latestMemo = {...latest, fetchedAt: now};
    scheduleFlush();
    if(changed) latestListeners.forEach((cb) => cb());
    return latest;
  }, (): LatestPhantombotVersions => {
    lastFailureAt = now;
    return cached ?? {};
  }).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

// ----- /update sent, waiting for the phantom to come back -----

export const PENDING_MS = 15 * 60 * 1000;

export function markUpdatePending(botHex: string, fromVersion: string | null, now = Date.now()): void {
  pendingMemo.set(botHex, {at: now, from: fromVersion});
  scheduleFlush();
}

/**
 * True while an /update is in flight: sent less than PENDING_MS ago and the
 * profile still shows the version it was sent from. A changed profile clears
 * it at once; after PENDING_MS a phantom that did not update gets its pill back.
 * Memory only — call hydrateUpdateCaches() first after a page load.
 */
export function isUpdatePending(botHex: string, profile: NostrProfile | null, now = Date.now()): boolean {
  const pending = pendingMemo.get(botHex);
  if(!pending) return false;
  const block = phantombotBlock(profile);
  const current = typeof block?.version === 'string' ? block.version : null;
  if(now - pending.at >= PENDING_MS || current !== pending.from) {
    pendingMemo.delete(botHex);
    scheduleFlush();
    return false;
  }
  return true;
}

export function _resetLatestForTests(): void {
  latestListeners.clear();
  inFlight = null;
  lastFailureAt = 0;
  latestMemo = null;
  pendingMemo.clear();
  hydratePromise = null;
  if(flushHandle !== undefined) clearTimeout(flushHandle);
  flushHandle = undefined;
}

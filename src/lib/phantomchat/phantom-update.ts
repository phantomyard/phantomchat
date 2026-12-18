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
 * `/update`. A phantom whose profile has NO block runs a build from before
 * #849, so it is out of date too.
 *
 * Who gets the pill: only the phantom's principal. A principal is published
 * as a tag, sha256("phantombot-principal-v1:<botHex>:<principalHex>"), never as
 * a pubkey, so we hash our own key and look for it. An old phantom (no block)
 * cannot say who runs it; it gets the pill, and a stranger's phantom just
 * answers `/update` as plain text.
 *
 * Never a pill for: humans, the desktop app's built-in engine (a Provider
 * contact, or `embedded: true` — it updates with the app), a dev build whose
 * version is not X.Y.Z, or a phantom whose /update was sent in the last
 * PENDING_MS and has not republished yet.
 */

import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex} from '@noble/hashes/utils.js';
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
  // A bot profile without the block is from a build before phantombot #849.
  if(!block) return true;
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
const LATEST_TTL_MS = 60 * 60 * 1000;
const LATEST_RETRY_MS = 10 * 60 * 1000;

interface LatestCache extends LatestPhantombotVersions {
  fetchedAt: number;
}

let inFlight: Promise<LatestPhantombotVersions> | null = null;
let lastFailureAt = 0;

function readLatestCache(): LatestCache | null {
  try {
    const raw = localStorage.getItem(LATEST_CACHE_KEY);
    if(!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.fetchedAt === 'number' ? parsed as LatestCache : null;
  } catch{
    return null;
  }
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
 * Newest release per ring, cached for an hour in localStorage (one fetch for
 * every contact; unauthenticated GitHub allows 60 calls an hour). A failed
 * fetch keeps the last good answer and retries after ten minutes.
 */
export function getLatestPhantombotVersions(now = Date.now(), fetchImpl?: typeof fetch): Promise<LatestPhantombotVersions> {
  const cached = readLatestCache();
  if(cached && now - cached.fetchedAt < LATEST_TTL_MS) return Promise.resolve(cached);
  if(lastFailureAt && now - lastFailureAt < LATEST_RETRY_MS) return Promise.resolve(cached ?? {});
  if(inFlight) return inFlight;
  inFlight = fetchLatestFromGitHub(fetchImpl).then((latest) => {
    try {
      localStorage.setItem(LATEST_CACHE_KEY, JSON.stringify({...latest, fetchedAt: now}));
    } catch{}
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

const PENDING_PREFIX = 'phantomchat-update-pending:';
export const PENDING_MS = 15 * 60 * 1000;

interface PendingUpdate {
  at: number;
  /** The profile version when /update was sent; null for a pre-#849 profile. */
  from: string | null;
}

export function markUpdatePending(botHex: string, fromVersion: string | null, now = Date.now()): void {
  try {
    localStorage.setItem(PENDING_PREFIX + botHex, JSON.stringify({at: now, from: fromVersion} as PendingUpdate));
  } catch{}
}

/**
 * True while an /update is in flight: sent less than PENDING_MS ago and the
 * profile still shows the version it was sent from. A changed profile clears
 * it at once; after PENDING_MS a phantom that did not update gets its pill back.
 */
export function isUpdatePending(botHex: string, profile: NostrProfile | null, now = Date.now()): boolean {
  let pending: PendingUpdate | null = null;
  try {
    const raw = localStorage.getItem(PENDING_PREFIX + botHex);
    pending = raw ? JSON.parse(raw) : null;
  } catch{}
  if(!pending || typeof pending.at !== 'number') return false;
  const block = phantombotBlock(profile);
  const current = typeof block?.version === 'string' ? block.version : null;
  if(now - pending.at >= PENDING_MS || current !== pending.from) {
    try {
      localStorage.removeItem(PENDING_PREFIX + botHex);
    } catch{}
    return false;
  }
  return true;
}

export function _resetLatestForTests(): void {
  inFlight = null;
  lastFailureAt = 0;
}

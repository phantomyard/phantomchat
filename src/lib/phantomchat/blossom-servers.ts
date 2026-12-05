/**
 * Canonical Blossom server list.
 *
 * Served as a static file at `/blossom.json` — same pattern as `/relays.json`.
 * The PWA fetches it on demand; phantombot should fetch the same URL so both
 * sides stay on one list. Hardcoded DEFAULT_BLOSSOM_SERVERS below is the
 * disaster net only (offline / 404 / malformed).
 *
 * Shape: `{ "servers": ["https://...", ...] }`
 *
 * Solid free public set (live write-probe 2026-07-17):
 *   nostr.download / ditto.pub / data.haus
 * Expanded 2026-07-21 with two vetted spares (liveness-probed same day) so one
 * soft server can't drop us to the BLOSSOM_MIRROR_MIN floor:
 *   blossom-01.uid.ovh / cdn.hzrd149.com
 * Requirement: NIP-24242 + application/octet-stream (encrypted media) upload 2xx
 * and hash-matched GET. Dropped: primal (now mime-filters octet-stream),
 * band / nostr.build (mime wall), nostrmedia (paid), satellite (auth/flaky).
 * Remaining spares if any go soft: dreamith.to, almond.slidestr.net,
 * upload.iris.to, blossom-02.uid.ovh.
 */

export const DEFAULT_BLOSSOM_SERVERS: readonly string[] = [
  'https://phantom.blossomca764977f0f5.phantombot.bot',
  'https://nostr.download',
  'https://blossom.ditto.pub',
  'https://blossom.data.haus',
  'https://blossom-01.uid.ovh',
  'https://cdn.hzrd149.com'
];

// ─── Avatar URL allowlist ─────────────────────────────────────────

/**
 * Allowlisted avatar URLs. Two untrusted, passively-fetched surfaces feed
 * this gate: group_info_update carries a URL every member's client fetches
 * when rendering the group avatar, and a peer's kind-0 `picture` is cached
 * from public relays and fetched by every client that renders that contact.
 * Without the gate either one lets an attacker make all peers beacon an
 * arbitrary host. Restrict to Blossom hosts: the hardcoded canonical list
 * unioned with the live /blossom.json servers (see avatarAllowedHosts).
 * Blossom URLs are content-addressed, so mirrors add nothing here; the app's
 * own upload path (uploadToBlossom) only ever produces these hosts, so every
 * app-created avatar still renders. Kept in this dependency-free module so
 * the receive path (group-api) and the render paths (avatarNew,
 * peer-profile-cache) can import it without cycles or bundle bloat.
 */
function avatarAllowedHosts(): ReadonlySet<string> {
  // Union the hardcoded defaults with the live /blossom.json list: the
  // avatar upload surface uses getBlossomServers() so /blossom.json can
  // rotate hosts without a client release, and this receive-path check
  // must accept whatever the upload path can legitimately produce. The
  // two lists are load-bearing together — see the BlossomClient note in
  // phantomchatGroupEdit.
  const hosts = new Set<string>();
  const add = (server: string) => {
    try {
      hosts.add(new URL(server).hostname);
    } catch{
      hosts.add(server.replace(/^https?:\/\//, ''));
    }
  };
  DEFAULT_BLOSSOM_SERVERS.forEach(add);
  getBlossomServersSync().forEach(add);
  return hosts;
}

export function isSafeAvatarUrl(url: string | undefined | null): boolean {
  if(!url) return true; // absent avatar is not an attack
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && avatarAllowedHosts().has(parsed.hostname);
  } catch{
    return false;
  }
}

/** Prefer ≥2 successful totals so a single CDN dying mid-day cannot brick the note. */
export const BLOSSOM_MIRROR_MIN = 2;

/** 1h TTL — /blossom.json is served no-cache so the list can drift without a build. */
const CACHE_TTL_MS = 60 * 60 * 1000;
let cached: readonly string[] | null = null;
let cachedAt = 0;
let inflight: Promise<readonly string[]> | null = null;

function isHttpsBlossomUrl(u: unknown): u is string {
  return typeof u === 'string' && u.startsWith('https://') && u.length > 'https://x'.length;
}

function normalizeServer(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Test hook. When set (string or string[]), loadCanonicalBlossomServers /
 * getBlossomServers skip the network and return the override.
 * Mirror of window.__phantomchatTestBlossom used by e2e MockBlossom.
 */
function testOverride(): readonly string[] | null {
  try {
    const w: any = typeof window !== 'undefined' ? window : null;
    const override = w?.__phantomchatTestBlossom;
    if(typeof override === 'string' && override) return [normalizeServer(override)];
    if(Array.isArray(override) && override.length > 0) {
      return override.filter(isHttpsBlossomUrl).map(normalizeServer);
    }
  } catch{ /* ignore */ }
  return null;
}

/**
 * Fetch `/blossom.json`. Returns null on any failure so callers fall back to
 * DEFAULT_BLOSSOM_SERVERS. Never throws.
 */
export async function loadCanonicalBlossomServers(): Promise<readonly string[] | null> {
  if(testOverride()) return null;
  try {
    const res = await fetch('/blossom.json', {cache: 'no-cache'});
    if(!res.ok) return null;
    const data = await res.json();
    const servers: unknown = data?.servers;
    if(!Array.isArray(servers)) return null;
    const valid = servers.filter(isHttpsBlossomUrl).map(normalizeServer);
    // de-dupe, keep order
    const seen = new Set<string>();
    const out: string[] = [];
    for(const s of valid) {
      if(seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out.length > 0 ? out : null;
  } catch{
    return null;
  }
}

/**
 * Resolve the server list with a short session cache (CACHE_TTL_MS). Always
 * returns ≥1 URL — website list, test override, or the disaster-net default.
 * Refetch honours the no-cache /blossom.json header so a host can go dark and
 * be replaced without forcing a PWA relaunch. On fetch failure we keep the
 * last good list rather than degrading.
 */
export async function getBlossomServers(): Promise<readonly string[]> {
  const override = testOverride();
  if(override) return override;
  if(cached && Date.now() - cachedAt < CACHE_TTL_MS) return cached;
  if(!inflight) {
    const previous = cached;
    inflight = (async() => {
      const fetched = await loadCanonicalBlossomServers();
      if(fetched && fetched.length > 0) {
        cached = fetched;
        cachedAt = Date.now();
        return cached;
      }
      // Hold last good list on network/parse failure; only fall to disaster-net
      // when we have nothing cached yet.
      if(previous && previous.length > 0) {
        cachedAt = Date.now(); // back-off another TTL before retrying
        return previous;
      }
      cached = DEFAULT_BLOSSOM_SERVERS;
      cachedAt = Date.now();
      return cached;
    })().finally(() => { inflight = null; });
  }
  return inflight;
}

/** Sync snapshot (used by tests / callers that can't await). Prefers cache. */
export function getBlossomServersSync(): readonly string[] {
  const override = testOverride();
  if(override) return override;
  return cached ?? DEFAULT_BLOSSOM_SERVERS;
}

/** Test-only: clear the session cache so subsequent calls re-fetch. */
export function __resetBlossomServersCacheForTests(): void {
  cached = null;
  cachedAt = 0;
  inflight = null;
}

/**
 * Build a hash-addressed mirror URL on a given server for a known sha256.
 * Blossom is content-addressed: GET {server}/{sha256} returns the same blob
 * on any server that has it (BUD-01).
 */
export function blossomHashUrl(server: string, sha256: string): string {
  return `${normalizeServer(server)}/${sha256.toLowerCase()}`;
}

/**
 * Expand a primary URL + optional mirror list + global server set into an
 * ordered unique candidate list for receive: primary → listed mirrors →
 * hash GETs on our known servers.
 */
export function expandBlossomFetchUrls(
  primaryUrl: string,
  sha256: string | undefined,
  mirrors: readonly string[] | undefined,
  knownServers: readonly string[] = getBlossomServersSync()
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (u: string | undefined) => {
    if(!u || typeof u !== 'string') return;
    const n = u.trim();
    if(!n || seen.has(n)) return;
    seen.add(n);
    out.push(n);
  };

  add(primaryUrl);
  if(mirrors) {
    for(const m of mirrors) add(m);
  }
  if(sha256 && /^[0-9a-fA-F]{64}$/.test(sha256)) {
    for(const s of knownServers) add(blossomHashUrl(s, sha256));
  }
  return out;
}

# Private relay activation (#517)

This change prepends the deployed **production** endpoints to the existing
canonical arrays and bundled PWA defaults. Every public fallback keeps its
relative order. The v2 endpoints are used only by isolated acceptance probes;
they are not published in the shared lists. No protocol, schema or storage
format changes. The four changed runtime/configuration files have exact
Stable/Preview compatibility hashes; independent content approval is required.

## Distribution and rollback

PhantomChat fetches origin-root `/relays.json` on initialization. Blossom lists
have a one-hour in-process cache; the static JSON responses already require
revalidation. Both loaders preserve their existing fallback behavior. The
Preview build also fetches the root canonical URLs, so publishing only Preview
is **not** evidence that the shared lists changed. Activate through the existing
explicit PWA Stable promotion; verify the served root files afterward. Electron
bundles the updated disaster-net constants only in a release containing this
change; no native-shell behavior changes.

PhantomOps `backend/phantomchat/endpoints.py` fetches the canonical
`https://chat.phantomyard.ai/{relays,blossom}.json` with a 600-second cache and
supports explicit environment overrides. Its gateway refreshes endpoint state;
verify active connections after refresh. Phantombot loads relay configuration at
startup; explicit persisted overrides can supersede website defaults. Its
Blossom loader has a one-hour successful-fetch cache and a five-second fetch
timeout. Restart a test instance after publication to establish which list it
actually loaded. This configuration PR does not change either server product.

Rollback restores the previous arrays by reverting this change and using the
same PWA promotion path. Reload PhantomChat / restart test phantombot instances;
allow PhantomOps ten minutes and successful cached Blossom consumers up to an
hour, or restart their test processes. Existing encrypted blobs/events on the
private services remain readable after rollback. Failed list fetches and local
overrides mean cache timing alone cannot prove convergence: inspect each real
consumer's resolved list and private connections.

## Selection and privacy

Relay pools connect/read/write across their configured set; index zero does
not imply exclusive routing or guaranteed cross-relay replication. Confirmed
storage depends on successful publish and read-back at each endpoint.

PhantomChat media uploads run in parallel against the first two Blossom hosts
by default. The private host plus `nostr.download` therefore form the initial
pair. One successful upload is the existing minimum; additional list entries
are receive-side fallbacks, not automatic extra upload replicas. The signed
message carries successful mirror URLs and the decryption material. Public
fallbacks receive ciphertext for encrypted attachments. A missing blob can only
be recovered from a server that actually stored that hash.

The existing avatar helper uploads plaintext images and tries hosts in order.
The private server deliberately returns 415 for these; avatars continue through
the existing public fallback path. This change does not convert avatar privacy
or promise that avatars are stored on the private service. Private access uses
valid signed identities, not an operator-managed key allowlist; invalid auth
rejection is not proof of per-key revocation support.

## Evidence and activation gates (2026-12-05)

- V2 and production public signed WSS and encrypted HTTPS flows, including
  100,000,000-byte uploads, passed before this change.
- V2 cold snapshots restored both 10 GiB volumes into an isolated namespace
  without public ingress. Original ciphertext SHA-256 and signed-event API
  reads passed; all three SQLite integrity checks returned `ok`. Original v2
  fixtures also survived source pod replacement. Restore resources were removed;
  retained source backups were preserved.
- Native Chromium using this checkout's media encryption and signed XHR uploader
  passed v2 upload/download/decrypt, rendered the recovered image, and owner-deleted
  the synthetic blob. Focused canonical-list/auth/fallback tests: 89/89 pass.
- The first CI backup run failed because its runner lacks kubectl. The fix is
  [kubernetes-apps #94](https://bitbucket.org/manconsulting/kubernetes-apps/pull-requests/94);
  its merged-main backup execution remains a gate.
- A real v2 Nostr outage fired `PhantomRelayReplicasUnavailable` after its
  five-minute hold, reached Alertmanager, and resolved after recovery. Both v2
  services are healthy again. Alertmanager routes everything to `null`, so
  human delivery remains blocked until an approved receiver is configured.
- Native Chromium private-upload outage testing used the existing public
  `nostr.download` fallback and passed encrypted upload/download/decrypt/render
  and owner deletion. A client prerequisite discovered during Nostr testing
  is [PhantomChat #529](https://github.com/phantomyard/phantomchat/pull/529),
  retrying auth-rejected reads after successful NIP-42 authentication;
  native v2 send/read/reconnect/decrypt passed with that separate fix.
- Release a client build containing #529 before publishing the root canonical
  lists; a Preview-only code release does not upgrade existing Stable clients.
- Pending before production activation: merge/rebase the read-auth prerequisite,
  exact-head independent reviews/CI, actual PBOT and
  POPS test-build resolved-list/use evidence, configured alert delivery, then
  explicit production promotion approval. This document does not claim that
  these pending checks passed or that the lists are already live.

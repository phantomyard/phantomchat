# Release & Deployment

This repository publishes the PWA only. The Electron app is retired: its
workflows are gone, and the desktop app now ships from the phantombot repository.
The full artifact/storage contract is in [RELEASE-CHANNELS.md](RELEASE-CHANNELS.md).

## Pipeline

The Actions sidebar lists three pipelines, each named for what it does and how
it starts:

- **PR checks — automatic on every PR** (`ci.yml`). PRs targeting `main` run `typecheck` and `test`, including
  release regression checks.
- **PWA 1. Build + deploy to Preview — automatic on merge** (`deploy.yml`). Builds/validates Preview
  and its promotion-ready Stable variant. Publishes the combined site to GitHub
  Pages while preserving the last published Stable bytes. Also has Run workflow
  for a reviewed branch.
- **PWA 2. Promote Preview to Stable — manual** (`pwa-promote.yml`). Optional `release`; blank
  selects newest successfully published PWA Preview. Verifies checksummed assets,
  publishes the prepared Stable variant and preserves current Preview. No rebuild.

The last Electron release, `phantomchat-v1.1.158`, **must stay published**: it is
the update that moves people still on the old app to the new Phantomyard Desktop.
Its code stays in `electron/` until everyone has moved. If that update ever needs a
fix, restore `app-release.yml` and `app-promote.yml` from git history under the same
file names (versions come from the workflow's run number).

First merge the workflow definitions onto the default branch so GitHub offers
these buttons. The selected branch must contain the updated workflow. Dispatch
only reviewed branches: the selected code runs with publication/signing access.
Andrew owns publication and promotion; merging a PR publishes PWA Preview only.

## Versioning

PWA uses `1.0.<deploy workflow run_number>`. The retired Electron app used
`1.1.<app-release workflow run_number>`. Do not hand-edit package.json or tags to ship.

Vite embeds APP_VERSION and emits `/version` and `/version.json` (separately
under `/preview/`). The installed PWA refreshes through its service worker and
in-app update prompt after a Pages publication. Local Preview builds
without APP_VERSION use the pinned Stable version plus `-preview-local`.

## No bare tags

Old Electron Preview installs still read the public `releases.atom` feed. An entry
without every desktop update feed/payload can poison Preview with 404s.
Only the existing `phantomchat-v*` desktop releases belong in that public feed.

PWA builds live in **GitHub Packages** (`ghcr.io/phantomyard/phantomchat-pwa`),
never on the Releases page, and never as git tags. Each build is one OCI
artifact tagged `pwa-v1.0.N` (or `pwa-v1.0.N-stable-<run>` for a promotion):
a digest-checked full-site snapshot plus the prepared Stable bundle, with the
JSON record in a manifest annotation. A record becomes eligible for selection
only after successful Pages publication, which also moves the `live` tag (the
deployed site) and, for a Preview, the `preview` tag. Failed/unpublished
candidates are ignored. Each publication prunes the package to `live`,
`preview` and the newest five builds; promote or roll back only to those.
The workflows use `github.token` with `packages: write`; no extra secret.

The first run on an empty package imports the deployed site and newest
Preview from the legacy draft releases, then never reads drafts again; the
drafts can be deleted once that run has published. That one-off import needs
a token that can see draft releases, which is a workflow permission
(`contents: write`), not a secret: a read token sees none of them and the run
fails with "no importable release was found". The import has run, so
`deploy.yml` is back on `contents: read`. The bootstrap lookup reads
404, and also 401/403 (what a token without a grant on an absent package may
get), as "not created yet", and the import's push creates the package; any
other lookup failure fails the run instead of re-importing over `live`. A
401/403 on an existing package is still safe: the import reads its pushed tag
back before moving any tag, the same denied token fails there, and `live` is
never re-pointed.

The release namespace tests guard workflow tag creation and PWA build isolation;
`publish-release.sh` validates the desktop namespace. Missing/corrupt assets or
unsafe archive paths fail before publication. No promotion rebuilds app code.

## Hosting and concurrency

Pages source is GitHub Actions. The custom domain in public/CNAME remains
https://chat.phantomyard.ai with Stable `/` and Preview `/preview/index.html`.
Both share identity and local databases. PWA publication/promotion serialize in
one concurrency group.

PWA jobs need `pages:write`, `id-token:write` and `contents:write` for private
archive management.
Preview publication retries a failed Pages deployment once after a 20-second
artifact-metadata settling window, inside the same run. The second attempt must
succeed before publication is recorded; it does not rebuild or recreate the
immutable archive. A fresh workflow dispatch is still required if both attempts
fail after the archive has been created.

No repository settings or live deployments are changed by merging the workflows.

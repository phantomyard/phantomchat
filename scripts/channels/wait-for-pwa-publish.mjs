// The Electron smokes load the LIVE PWA (electron/frontendProxy.ts fetches
// every file from the published origin on demand). A Preview deploy replaces
// /preview/ wholesale, so a smoke that runs while one is publishing loads the
// old index and then gets a 404 for the lazy chunk behind Settings > Updates:
// the click lands and nothing opens. That is what failed app-release
// 47829702083 (macOS Intel, 12-07): deploy.yml published 13:23:59-13:24:06Z,
// the smoke clicked Updates at ~13:24:12Z and waited out its 30s.
//
// The usual trigger is ours: merge a PR (deploy.yml starts) and dispatch
// app-release straight after. So before any smoke, wait until no PWA
// publication is queued or running, then give the CDN a moment.
//
// Needs GITHUB_TOKEN (actions: read) and GITHUB_REPOSITORY. Fails OPEN on API
// errors: this is a guard against a known race, not a release gate.
const WORKFLOWS = ['deploy.yml', 'pwa-promote.yml'];
const POLL_MS = 15_000;
const MAX_WAIT_MS = 15 * 60_000;
const SETTLE_MS = 30_000;

const {GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo} = process.env;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function activePublications(fetchImpl = fetch) {
  const active = [];
  for(const workflow of WORKFLOWS) {
    for(const status of ['queued', 'in_progress', 'waiting', 'pending']) {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?status=${status}&per_page=20`, {
        headers: {'authorization': `Bearer ${token}`, 'accept': 'application/vnd.github+json', 'x-github-api-version': '2022-11-28'}
      });
      if(!res.ok) throw new Error(`${workflow} ${status}: HTTP ${res.status}`);
      for(const run of (await res.json()).workflow_runs ?? []) active.push(`${workflow} run ${run.id} (${run.status}, ${run.head_sha.slice(0, 7)})`);
    }
  }
  return active;
}

async function main() {
  if(!token || !repo) {
    console.log('wait-for-pwa-publish: no GITHUB_TOKEN/GITHUB_REPOSITORY — skipping (local run)');
    return;
  }
  const started = Date.now();
  let waited = false;
  for(;;) {
    let active;
    try {
      active = await activePublications();
    } catch(err) {
      console.log(`::warning::wait-for-pwa-publish: GitHub API failed (${err.message}); continuing without the guard`);
      return;
    }
    if(!active.length) break;
    if(Date.now() - started > MAX_WAIT_MS) {
      console.log(`::warning::wait-for-pwa-publish: still publishing after ${MAX_WAIT_MS / 60000} min: ${active.join(', ')}; continuing`);
      return;
    }
    waited = true;
    console.log(`waiting for PWA publication to finish: ${active.join(', ')}`);
    await sleep(POLL_MS);
  }
  if(waited) {
    console.log(`publication finished; letting the CDN settle for ${SETTLE_MS / 1000}s`);
    await sleep(SETTLE_MS);
  }
  console.log('wait-for-pwa-publish: no PWA publication in flight');
}

if(import.meta.url === `file://${process.argv[1]}`) await main();

# Startup performance — local-first boot

What a returning user waits for between tapping the icon and a chat list they
can read and tap, why it took three times longer than it had to on a phone
(longer still with the relays unreachable), what was changed, and how to
measure it again.

## The contract

The boot splash lifts as soon as **the cached chat list is on screen with its
message previews** — from IndexedDB, with nothing network-bound in the way.
Relays connect, history backfills, read state and contacts/groups sync behind
a usable list and repaint rows in place, like Telegram or WhatsApp do.

* The ready gate (`phantomchat-ready-gate.ts`) waits for one local signal,
  `'previews'`: the top rows painted with previews (`watchChatListPaint`,
  checked every frame), or the launch-dialogs preview refresh (which also
  covers an empty or blank-preview list). `READY_TIMEOUT_MS` (4 s) bounds it.
* Nothing on the path to the list awaits a relay or the `/relays.json`
  fetch. Connection state is reported in the header, not on the splash.
* Work the list does not need waits for the launch to settle
  (`whenBootSettled`: gate open + splash fade + idle, bounded).

**Changed from #217.** The gate used to also wait for `'read-state'` — the
first cross-device read-state settle from the relays — so unread badges were
account-true before the splash lifted, at the cost of a relay round trip on
every launch (and of the 10 s cap on a dead network). Badges now paint from
local data — the cached rows first, then the counts the preview refresh
derives from the local read cursors — and a relay correction repaints them in
place (`applyRemoteReadState`). A chat read on *another* device may show its
badge for the moment it takes the relay to answer.

## Where the time went

Found with Chrome traces and CPU profiles of the benchmark below (mobile 4G
profile, 4× CPU throttle). Times are from those runs unless marked as a bound
taken from the code.

| On the path to the list | Before | Now |
|---|---|---|
| Ready gate also held for the relays' first read-state settle | a relay round trip + reconcile on every launch; 10 s cap (code) on a dead network | gate is local-only, 4 s cap |
| `await whenSubscribed(5000)` before the chat page mounted | 5 s bound (code); on a fresh pool it answered at once, its relay entries not existing yet | removed: relays connect in the background; the NIP-65 publish stays queued in the pool, as before |
| `await fetch('/relays.json')` before the relay pool, no timeout | 1 RTT; unbounded on a captive network | last fetched list (or the build's defaults) at once, revalidated in the background |
| Identity import from the BIP-39 seed (PBKDF2 2048 × HMAC-SHA512 + BIP-32) at boot **and at every relay socket open** | ~10 ms per import on a desktop core, ~4× that throttled | nsec route verified against the account npub: ~0.3 ms (`importStoredAccount`) |
| v2 symmetric-key warm: one synchronous ECDH per contact on the main thread, before the first relay dial | ~250 ms long task (40 contacts) | worker warms first; the main-thread fallback copy is never derived at boot — the first fallback unwrap derives it for all peers in one batch and awaits it before decrypting |
| Preview refresh: each per-peer reload batch read every conversation from IndexedDB | reads ∝ peers × batches | peers filtered before any per-conversation read |
| Dialogs placeholder shimmer: a full-size canvas redrawn every frame under the opaque splash | a canvas commit every frame | not drawn while the splash covers it |
| rlottie worker preload 200 ms after the list mounts | competes with the list paint | after the boot settles |

## Usable sooner: what that exposed

* **Switching chats while one is still loading.** A newer chat cancels the
  load in flight by design: it rejects with the `PEER_CHANGED_ERROR`
  singleton, and that rejection travels up whatever chain started the load.
  Most of those are awaited by no one (a row click, the chat opened at
  launch on desktop), so each cancellation surfaced as an unhandled rejection
  (`pageerror: peer changed`) — rare when the list appeared after ~5 s,
  routine once it appears in under 2 s. The signal is now declared once
  (`declareCancellationSignal`, `unhandled-rejection-diagnostics.ts`) and
  dropped by identity; any other rejection, including a different error with
  the same message, is reported as before. Hammering the chat list raised
  30–42 page errors per pass on `main` and raises none now
  (`--switch-stress 1`, 10 passes each), and a tap from the first frame of the fade on
  (0–300 ms, 1× and 4× CPU) raises none either.
* **The phone wallpaper stays under the splash.** Painting it as the splash
  lifted saved ~100 ms (within noise) and made the first opened chat wait
  longer for its pattern. Not worth it: it is painted at construction, as
  before. A chat's pattern is rendered when the chat opens, so right after
  launch it shares the thread with the sync: over 10 rounds on the 3G
  profile it showed 0.4–1.6 s after the chat (median 0.55 s), against
  0.15–2.7 s (median 0.24 s) on `main`, where the tap comes 6.5 s later
  (`wallpaperMs`). It never failed to show on either build.
* **The first tap competes with the sync.** Relays now connect and backfill
  behind a usable list, so a tap in the first seconds shares the main thread
  and IndexedDB with that work. On desktop, tap → first message goes from
  116 ms to 433 ms because the tap lands at 1.9 s, inside the sync, instead
  of at 5.5 s; launch → chat open still drops from 5.6 s to 2.3 s. On phones
  the tap varies by run: 0.8–0.9 s against 1.0–1.6 s here, 0.5–1.0 s against
  0.7–0.8 s in the later three-round run. Once the launch has settled the tap
  costs the same on both builds. This change vs `main`: 153 vs 123 ms on
  desktop 4 s after usable (phone: 1.3 vs 1.6 s), 103 vs 104 ms after 10 s
  (`--tap-delay`, medians of 5).

## Results

Production build, golden profile (40 contacts, 6 000 messages, 6 groups),
static server on localhost, relay replaying the profile's events with the
network shape below. Two warm-up boots per run (HTTP cache, like a phone that
opened the app before), then one measured boot. Five interleaved A/B rounds
per scenario, so drift hits both builds alike. Medians, `main` (74474f4) →
this change:

| Scenario | Splash lifts (usable) | Launch → first chat open | Tap → first message | Blocking time to usable |
|---|---|---|---|---|
| Phone, 4G (4× CPU slowdown) | 10.7 s → **3.7 s** (−66 %) | 12.4 s → **4.6 s** (−63 %) | 1.6 s → **903 ms** (−43 %) | 2.2 s → **951 ms** (−57 %) |
| Phone, slow relay (3G) | 10.8 s → **3.8 s** (−65 %) | 11.9 s → **4.7 s** (−61 %) | 1.0 s → **770 ms** (−24 %) | 2.2 s → **1.0 s** (−53 %) |
| Phone, relay never answers | 12.9 s → **3.7 s** (−71 %) | 14.2 s → **4.5 s** (−68 %) | 1.1 s → **881 ms** (−21 %) | 2.1 s → **1.1 s** (−48 %) |
| Desktop, LAN | 5.5 s → **1.9 s** (−66 %) | 5.6 s → **2.3 s** (−59 %) | 116 → **433 ms** (+273 %) | 400 → **200 ms** (−50 %) |

Absolute times vary from run to run. A later three-round run of the
same comparison gave 5.9 → 1.8 s, 6.8 → 1.8 s, 11.4 → 1.8 s and
3.9 → 0.7 s for the first column (−70 to −85 %).

* Splash lifts (`splash`) — the splash starts fading; the list is usable.
* Launch → first chat open — `usable` + `openChat` of the same boot: a tap
  on a chat the moment the list is usable, until its first message shows.
* Tap → first message (`openChat`) — see the first-tap note above.
* Blocking time to usable (`tbtBoot`) — main-thread long-task time beyond
  50 ms each, from navigation to usable. In the 5 s after usable
  (`tbtAfter`) it moves by −55 to +472 ms on phones and from 34 to 143 ms
  on desktop: the sync that used to run under the splash runs there now.

The list itself paints 12–36 % sooner (`list`); on `main` it then sat behind
the splash for another 3.5–8.1 s.

All 40 measured boots (20 per build) had all 18 visible rows painted with
previews and both unread badges **at the moment the splash lifted**, no page
errors and no timeouts. The first opened chat showed its wallpaper within
2 s in 39 of them (one boot of this change on the 3G profile: later; see the
wallpaper note above).

## Measuring

```bash
pnpm start &                                          # dev server, for seeding only
node_modules/.bin/tsx scripts/perf/seed-startup-profile.ts   # → .perf/golden
# stop the dev server: the benchmark serves builds on :8080 too
NODE_ENV=production node_modules/.bin/vite build --mode production --outDir /tmp/dist-new
scripts/perf/ab.sh .perf/ab 5 mobile-4g,mobile-3g,mobile-dead,desktop-lan \
  base=/tmp/dist-base new=/tmp/dist-new
node scripts/perf/ab-summary.mjs .perf/ab base new
```

`EXTRA="--tap-delay 4000" scripts/perf/ab.sh …` moves the tap to a settled
launch; `--switch-stress 1` adds rapid chat switching after it (desktop).
`startup-bench.ts --trace 1` adds per-phase logs, long tasks and Virtual
MTProto calls to the result file; `--chrometrace <dir>` writes a Chrome trace
per run (open in `chrome://tracing` or Perfetto), `--cpuprofile <dir>` a V8 CPU
profile. Scenarios: `mobile-4g`, `mobile-3g` (slow relay), `mobile-dead`
(relay never completes the upgrade), `desktop-lan`.

Scope: the benchmark covers a returning user's launch and blocks the
service worker for every build alike, so scripts are parsed and compiled on
every boot (no V8 code cache) — costs a phone with the app installed mostly
does not pay. Absolute times here are therefore on the high side; the deltas
are what to read.

## Guarding it

* `phantomchat-ready-gate.test.ts` — local-only gate, cap, `whenBootSettled`.
* `onboarding-ready-gate-wiring.test.ts` — nothing network-bound before the
  gate; the gate is wired to the paint watcher.
* `chat-list-paint.test.ts`, `dialogsPlaceholderBootSplash.test.ts`,
  `v2-crypto.test.ts` (lazy fallback warm), `nostr-identity.test.ts`
  (verified nsec fast path), `relays-json.test.ts` (cached list, defaults kept
  identical to `public/relays.json`), `virtual-mtproto-server.test.ts`
  (per-peer reload reads only its peers).
* `unhandled-rejection-diagnostics.test.ts` — a declared cancellation signal
  is dropped, a look-alike error is not. `e2e-sidebar-message-search.ts` — no
  `pageerror` while switching chats. The benchmark records page errors per
  boot (`errors`) and under `--switch-stress 1` (`switchErrors`).
* Before adding an `await` to the boot path in
  `phantomchat-onboarding-integration.ts`, measure it with the benchmark.

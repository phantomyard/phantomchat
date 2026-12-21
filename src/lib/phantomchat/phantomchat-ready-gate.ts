/**
 * phantomchat-ready-gate — the cold-start paint gate (#217, local-first).
 *
 * The bug #217 fixed: on load the chat list painted with empty summaries
 * first, then a populate → sync → backfill dance.
 *
 * The contract: on cold start the boot splash stays up until the chat list
 * can be shown as it is, from LOCAL data:
 *
 *   'previews' — the chat list is on screen with its message previews
 *                (chat-list-paint.ts), or every cached preview has been
 *                refreshed from the local store (launch-dialogs), whichever
 *                lands first.
 *
 * Nothing that needs the network holds the splash. Relay connect, the
 * cross-device read-state settle, contacts/groups reconcile and history
 * catch-up all run behind a usable chat list — the way Telegram and WhatsApp
 * open: the cached list is there at once, the header reports the connection
 * ("Connecting…" / "Updating…", ConnectionStatusComponent), and whatever sync
 * corrects (an unread badge read on another device, a newer preview)
 * repaints in place (applyRemoteReadState, dialog updates). Holding the
 * splash for the read-state settle cost every boot a relay round trip plus
 * the reconcile, and a dead or captive network the whole hold: the "loads
 * for seconds on mobile" bug.
 *
 * HARD CAP — slow or broken local work must never wedge the UI either:
 * `whenChatListReady` resolves on the signal OR after `READY_TIMEOUT_MS`,
 * whichever comes first. Late signals are ignored (first resolution wins).
 */

/** Upper bound on the splash hold, counted from the mount. The chat list
 * paints from IndexedDB well under this even on a slow phone; this is the
 * "local work is stuck" escape hatch so the app always becomes usable. */
export const READY_TIMEOUT_MS = 4_000;

let ready = false;
const waiters: Array<() => void> = [];

/** The chat list is ready to show ('previews', see above). Idempotent: the
 * preview refresh landing after the paint watcher is a no-op. */
export function markChatListReady(): void {
  if(ready) return;
  ready = true;
  for(const resolve of waiters.splice(0, waiters.length)) resolve();
}

/** Resolve once the list is ready, or after `timeoutMs` (default
 * READY_TIMEOUT_MS) — whichever comes first. Never rejects. */
export function whenChatListReady(timeoutMs: number = READY_TIMEOUT_MS): Promise<void> {
  if(ready) return Promise.resolve();
  return new Promise<void>((resolve) => {
    waiters.push(resolve);
    if(typeof setTimeout !== 'undefined') {
      setTimeout(resolve, timeoutMs);
    }
  });
}

/** After the gate opens, the boot splash still fades out (300 ms, index.html). */
export const SPLASH_FADE_MS = 350;
/** Longest wait for an idle moment once the launch is over. */
export const SETTLE_IDLE_TIMEOUT_MS = 2_000;

/**
 * The launch is over: the chat list is up (or the gate's cap passed), the
 * boot splash has lifted, and the main thread has an idle moment — or
 * SETTLE_IDLE_TIMEOUT_MS passed without one. For work the first screen does
 * not need (warming a cache, preloading workers): run as the gate opens, it
 * lands on the frame that lifts the splash and on the user's first tap.
 * Never rejects.
 */
export function whenBootSettled(): Promise<void> {
  return whenChatListReady().then(() => new Promise<void>((resolve) => {
    setTimeout(() => {
      const requestIdle = (globalThis as any).requestIdleCallback as undefined |
        ((cb: () => void, opts?: {timeout: number}) => number);
      if(typeof requestIdle === 'function') {
        requestIdle(() => resolve(), {timeout: SETTLE_IDLE_TIMEOUT_MS});
      } else {
        resolve();
      }
    }, SPLASH_FADE_MS);
  }));
}

/** Test hook — drops all signal state so a suite (or a re-login) re-gates its
 * own boot from scratch. Pending waiters resolve rather than hang. */
export function resetChatListReady(): void {
  ready = false;
  waiters.splice(0, waiters.length).forEach((resolve) => resolve());
}

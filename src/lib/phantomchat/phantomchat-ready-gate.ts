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

export type ReadySignal = 'previews';

/** Every signal the splash waits on. Local work only — never the network. */
export const READY_SIGNALS: readonly ReadySignal[] = ['previews'];

/** Upper bound on the splash hold, counted from the mount. The chat list
 * paints from IndexedDB well under this even on a slow phone; this is the
 * "local work is stuck" escape hatch so the app always becomes usable. */
export const READY_TIMEOUT_MS = 4_000;

const landed = new Set<ReadySignal>();
const waiters: Array<() => void> = [];

function allLanded(): boolean {
  return READY_SIGNALS.every((s) => landed.has(s));
}

/** Record that a readiness signal has landed. Idempotent; extra calls (e.g.
 * the preview refresh after the paint watcher already marked) are no-ops. */
export function markChatListReady(signal: ReadySignal): void {
  if(landed.has(signal)) return;
  landed.add(signal);
  if(allLanded()) {
    const pending = waiters.splice(0, waiters.length);
    for(const resolve of pending) resolve();
  }
}

/** Resolve when every signal has landed, or after `timeoutMs` (default
 * READY_TIMEOUT_MS) — whichever comes first. Never rejects. */
export function whenChatListReady(timeoutMs: number = READY_TIMEOUT_MS): Promise<void> {
  if(allLanded()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if(done) return;
      done = true;
      resolve();
    };
    waiters.push(finish);
    if(typeof setTimeout !== 'undefined') {
      setTimeout(finish, timeoutMs);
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
  landed.clear();
  waiters.splice(0, waiters.length).forEach((resolve) => resolve());
}

/**
 * Activity bubble state, per chat (peerId). One phantom turn per chat at a
 * time is what the UI draws; a newer turn id replaces an older one.
 *
 * Lifetimes, because the events are ephemeral and a phantom can die mid-turn:
 * - a LIVE turn with no update for LIVE_STALE_MS is dropped (the phantom
 *   refreshes every 2s while it works);
 * - a DONE turn stays as its collapsed summary for DONE_VISIBLE_MS.
 */
import type {ActivityPayload} from './wire';

export const LIVE_STALE_MS = 45_000;
export const DONE_VISIBLE_MS = 30_000;

export interface ActivityEntry {
  /** Who is working (64-hex pubkey). */
  from: string;
  payload: ActivityPayload;
  updatedAt: number;
}

type Listener = (peerId: number) => void;

export class ActivityStore {
  private readonly byPeer = new Map<number, ActivityEntry>();
  private readonly listeners = new Set<Listener>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Apply one update. Returns false when it was older than what we hold. */
  apply(peerId: number, from: string, payload: ActivityPayload): boolean {
    const prev = this.byPeer.get(peerId);
    if(prev && prev.from === from && prev.payload.id === payload.id) {
      if(payload.seq <= prev.payload.seq) return false;
      // A late live event must not reopen a finished turn.
      if(prev.payload.done && !payload.done) return false;
    }
    this.byPeer.set(peerId, {from, payload, updatedAt: this.now()});
    this.arm(peerId, payload.done ? DONE_VISIBLE_MS : LIVE_STALE_MS);
    this.emit(peerId);
    return true;
  }

  get(peerId: number): ActivityEntry | undefined {
    const e = this.byPeer.get(peerId);
    if(!e) return undefined;
    const ttl = e.payload.done ? DONE_VISIBLE_MS : LIVE_STALE_MS;
    if(this.now() - e.updatedAt > ttl) {
      this.clear(peerId);
      return undefined;
    }
    return e;
  }

  clear(peerId: number): void {
    const t = this.timers.get(peerId);
    if(t) clearTimeout(t);
    this.timers.delete(peerId);
    if(this.byPeer.delete(peerId)) this.emit(peerId);
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private arm(peerId: number, ms: number): void {
    const t = this.timers.get(peerId);
    if(t) clearTimeout(t);
    this.timers.set(peerId, setTimeout(() => this.clear(peerId), ms));
  }

  private emit(peerId: number): void {
    for(const fn of this.listeners) {
      try {
        fn(peerId);
      } catch(err) {
        console.debug('[PhantomChatActivity] listener threw:', (err as Error)?.message);
      }
    }
  }
}

export const activityStore = new ActivityStore();

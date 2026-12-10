/**
 * Activity bubble state, per chat (peerId). One phantom turn per chat at a
 * time is what the UI draws; a newer turn id replaces an older one.
 *
 * Lifetimes, because the events are ephemeral and a phantom can die mid-turn:
 * - a LIVE turn with no update for LIVE_STALE_MS is dropped (the phantom
 *   re-sends an unchanged state every 15s while it works);
 * - a DONE turn is removed at once: the answer bubble takes its place, so
 *   nothing is left behind (no post-turn summary).
 *
 * Relays do not promise order, so a late event from an OLDER turn must not
 * bring that turn back over the current one: once a newer turn from the same
 * author replaces a turn id, that id is retired, and a different-id event
 * whose created_at is older than the current turn's is dropped too.
 */
import type {ActivityPayload} from './wire';

export const LIVE_STALE_MS = 45_000;
/** Retired turn ids remembered per author (oldest forgotten first). */
export const RETIRED_IDS_MAX = 64;

export interface ActivityEntry {
  /** Who is working (64-hex pubkey). */
  from: string;
  payload: ActivityPayload;
  updatedAt: number;
  /** Event created_at (seconds) of the update now drawn, when known. */
  createdAt?: number;
}

function scopeKey(peerId: number, from: string): string {
  return `${peerId}:${from}`;
}

type Listener = (peerId: number) => void;

export class ActivityStore {
  private readonly byPeer = new Map<number, ActivityEntry>();
  private readonly listeners = new Set<Listener>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  /**
   * Per chat + author: turn ids a newer turn has replaced. Survives expiry.
   * Scoped to the chat because one phantom can run turns in a DM and a group
   * at once; ordering in one chat says nothing about the other.
   */
  private readonly retired = new Map<string, string[]>();
  /** Per chat + author: created_at of the newest finished turn (seconds). */
  private readonly finishedAt = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Apply one update. `createdAt` is the event's created_at (seconds). Returns
   * false when it was older than what we hold, or belongs to a retired turn.
   */
  apply(peerId: number, from: string, payload: ActivityPayload, createdAt?: number): boolean {
    const key = scopeKey(peerId, from);
    if(this.retired.get(key)?.includes(payload.id)) return false;
    // With the finished turn gone, an unseen turn older than it is a late event.
    const floor = this.finishedAt.get(key);
    if(createdAt !== undefined && floor !== undefined && createdAt < floor) return false;
    const prev = this.byPeer.get(peerId);
    if(prev && prev.from === from) {
      if(prev.payload.id === payload.id) {
        if(payload.seq <= prev.payload.seq) return false;
      } else {
        // A different turn that is older than the one drawn is a late event.
        if(createdAt !== undefined && prev.createdAt !== undefined && createdAt < prev.createdAt) return false;
        this.retire(key, prev.payload.id);
      }
    }
    if(payload.done) {
      // The answer lands now; the bubble goes with no summary. Retiring the id
      // keeps a late live update from reopening it.
      this.retire(key, payload.id);
      if(createdAt !== undefined) this.finishedAt.set(key, Math.max(floor ?? 0, createdAt));
      // Only the turn that finished leaves; another author's live bubble stays.
      if(prev && prev.from === from && prev.payload.id === payload.id) this.clear(peerId);
      return true;
    }
    this.byPeer.set(peerId, {from, payload, updatedAt: this.now(), createdAt});
    this.arm(peerId, LIVE_STALE_MS);
    this.emit(peerId);
    return true;
  }

  private retire(key: string, id: string): void {
    const ids = this.retired.get(key) ?? [];
    if(!ids.includes(id)) ids.push(id);
    if(ids.length > RETIRED_IDS_MAX) ids.splice(0, ids.length - RETIRED_IDS_MAX);
    this.retired.set(key, ids);
  }

  get(peerId: number): ActivityEntry | undefined {
    const e = this.byPeer.get(peerId);
    if(!e) return undefined;
    if(this.now() - e.updatedAt > LIVE_STALE_MS) {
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

/**
 * PhantomChat activity bubble: the wire contract, with no dependencies.
 *
 * Full contract (shared with phantombot): phantombot
 * docs/how-to/phantomchat-activity.md.
 *
 * - CAPABILITY: every message this app sends lists `activity:1` in its
 *   `["caps", …]` rumor tag (see ../openui/wire.ts capsTag). A phantom then
 *   shows its tool steps here instead of sending narration messages.
 * - EVENT: an EPHEMERAL kind-20002 event per reader, `#p` = us, optional
 *   `["group", id]`, content NIP-44 encrypted to us. Each event carries the
 *   WHOLE state of the phantom's current turn (ActivityPayload), so a dropped
 *   one is healed by the next.
 */

export const ACTIVITY_CAP = 'activity:1';
export const NOSTR_KIND_ACTIVITY = 20002;

export type ActivityLineKind = 'tool' | 'note' | 'decision';

export interface ActivityLine {
  k: ActivityLineKind;
  t: string;
  n?: number;
}

export interface ActivityPayload {
  v: 1;
  id: string;
  seq: number;
  done: boolean;
  lines: ActivityLine[];
  steps: number;
  decisions: number;
  ms: number;
}

/** Limits a well-behaved phantom keeps; anything beyond is cut, not trusted. */
const MAX_LINES = 12;
const MAX_LINE_CHARS = 140;
const KINDS: ReadonlySet<string> = new Set(['tool', 'note', 'decision']);

const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;

/** Parse and validate decrypted content. Returns undefined for anything off-contract. */
export function parseActivityPayload(json: string): ActivityPayload | undefined {
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch{
    return undefined;
  }
  if(!raw || typeof raw !== 'object' || raw.v !== 1) return undefined;
  if(typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 64) return undefined;
  if(!isCount(raw.seq) || typeof raw.done !== 'boolean' || !Array.isArray(raw.lines)) return undefined;
  if(!isCount(raw.steps) || !isCount(raw.decisions) || !isCount(raw.ms)) return undefined;
  const lines: ActivityLine[] = [];
  for(const l of raw.lines.slice(-MAX_LINES)) {
    if(!l || typeof l !== 'object' || !KINDS.has(l.k) || typeof l.t !== 'string') continue;
    const t = l.t.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_CHARS);
    if(!t) continue;
    lines.push({k: l.k, t, ...(isCount(l.n) && l.n > 1 ? {n: Math.floor(l.n)} : {})});
  }
  return {
    v: 1,
    id: raw.id,
    seq: Math.floor(raw.seq),
    done: raw.done,
    lines,
    steps: Math.floor(raw.steps),
    decisions: Math.floor(raw.decisions),
    ms: Math.floor(raw.ms)
  };
}

function formatDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if(s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
}

/** "4 steps · 1 decision · 12s" */
export function activitySummary(p: Pick<ActivityPayload, 'steps' | 'decisions' | 'ms'>): string {
  const parts = [`${p.steps} ${p.steps === 1 ? 'step' : 'steps'}`];
  if(p.decisions > 0) parts.push(`${p.decisions} ${p.decisions === 1 ? 'decision' : 'decisions'}`);
  parts.push(formatDuration(p.ms));
  return parts.join(' · ');
}

/** The glyph a line is drawn with. A finished turn's tool steps are ticked. */
export function lineGlyph(k: ActivityLineKind, done: boolean): string {
  if(k === 'decision') return '◆';
  if(k === 'note') return '›';
  return done ? '✓' : '⟳';
}

/** One line's text, with its repeat count. */
export function lineText(l: ActivityLine): string {
  return l.n && l.n > 1 ? `${l.t} ×${l.n}` : l.t;
}

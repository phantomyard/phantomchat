/**
 * PhantomChat cards (OpenUI): the wire contract, with no dependencies so the
 * service worker and the crypto layer can import it.
 *
 * Full contract (shared with phantombot and PhantomOps):
 * phantombot docs/how-to/phantomchat-cards.md.
 *
 * - CAPABILITY: every message this app sends carries `["caps", "openui:1"]` on
 *   its INNER (encrypted) rumor. A phantom writes a card only when the latest
 *   message of every human reader carried it, so an older app never gets one.
 * - CARD: a plain-text summary, then a fenced ```openui block (OpenUI Lang,
 *   "phantom cards v1"). Drawn by ./render.ts, lazy-loaded.
 * - ACTION: a card button/form sends a normal message from the person: a
 *   readable line, then a LAST line `[openui-action:<base64 json>]`. It rides
 *   in the text because the text is the one thing every send path (relay, P2P,
 *   offline queue) carries verbatim; this app hides the line when displaying.
 *   The phantom runs any tool, never the browser.
 */

export const OPENUI_CAP = 'openui:1';
export const OPENUI_LANGUAGE = 'openui';

/** The rumor tag this app adds to every message it sends. */
export function capsTag(): string[] {
  return ['caps', OPENUI_CAP];
}

export type CardActionPayload = {
  v: 1;
  kind: 'button' | 'form';
  action: string;
  label?: string;
  card?: string;
  values?: Record<string, string | boolean>;
};

const ACTION_MARKER_RE = /\n?\[openui-action:([A-Za-z0-9+/=]{4,8192})\][ \t]*$/;

function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for(let i = 0; i < bytes.length; ++i) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToUtf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for(let i = 0; i < bin.length; ++i) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * Limits phantombot applies to an action (`src/channels/openui.ts`): it drops
 * a payload over 4096 bytes of JSON outright, and reads at most 32 values of
 * at most 1000 chars. The app keeps under them, so a sent action is always one
 * the phantom acts on, never a silent no-op.
 */
export const MAX_ACTION_JSON_BYTES = 4096;
export const MAX_ACTION_VALUES = 32;
export const MAX_ACTION_VALUE_CHARS = 1000;

/** An action that cannot be cut down to fit (`fitActionPayload`). */
export class CardActionTooLargeError extends Error {
  constructor() {
    super('Too long to send. Shorten your answers and try again.');
    this.name = 'CardActionTooLargeError';
  }
}

const jsonBytes = (o: unknown) => new TextEncoder().encode(JSON.stringify(o)).length;

/**
 * The action as phantombot will accept it: at most 32 values of at most 1000
 * chars, then the longest text values trimmed until the JSON fits in 4096
 * bytes. Undefined when even that cannot fit (the ids/labels alone are too big).
 */
export function fitActionPayload(action: CardActionPayload): CardActionPayload | undefined {
  let out: CardActionPayload = action;
  if(action.values) {
    const values: Record<string, string | boolean> = {};
    for(const [k, v] of Object.entries(action.values).slice(0, MAX_ACTION_VALUES)) {
      values[k] = typeof v === 'string' ? Array.from(v).slice(0, MAX_ACTION_VALUE_CHARS).join('') : v;
    }
    out = {...action, values};
  }
  let size = jsonBytes(out);
  for(let guard = 0; size > MAX_ACTION_JSON_BYTES && out.values && guard < 10000; ++guard) {
    let longest: string | undefined;
    let len = 0;
    for(const [k, v] of Object.entries(out.values)) {
      if(typeof v === 'string' && v.length > len) {
        longest = k;
        len = v.length;
      }
    }
    if(longest === undefined) break;
    const chars = Array.from(out.values[longest] as string);
    // Each char cut saves at least one byte of JSON; cut the excess (and at
    // least a few) from the longest answer, then measure again.
    const cut = Math.max(8, size - MAX_ACTION_JSON_BYTES);
    out = {...out, values: {...out.values, [longest]: chars.slice(0, Math.max(0, chars.length - cut)).join('')}};
    size = jsonBytes(out);
  }
  return size <= MAX_ACTION_JSON_BYTES ? out : undefined;
}

/**
 * The marker line for an action, cut down to phantombot's limits
 * (`fitActionPayload`). Throws CardActionTooLargeError when it cannot fit,
 * so the card can say so instead of sending a marker the phantom would drop.
 */
export function encodeActionMarker(action: CardActionPayload): string {
  const fitted = fitActionPayload(action);
  if(!fitted) throw new CardActionTooLargeError();
  return `[openui-action:${utf8ToBase64(JSON.stringify(fitted))}]`;
}

/** Remove a trailing action marker line for display. Text without one is returned as-is. */
export function stripActionMarker(text: string): string {
  if(!text || !text.includes('[openui-action:')) return text;
  const m = ACTION_MARKER_RE.exec(text);
  return m ? text.slice(0, m.index).trimEnd() : text;
}

/** Read the action a message carries (tests, debugging). Undefined when none/invalid. */
export function decodeActionMarker(text: string): CardActionPayload | undefined {
  const m = text && ACTION_MARKER_RE.exec(text);
  if(!m) return undefined;
  try {
    const o = JSON.parse(base64ToUtf8(m[1]));
    return o && o.v === 1 && (o.kind === 'button' || o.kind === 'form') && typeof o.action === 'string' ? o : undefined;
  } catch{
    return undefined;
  }
}

const CARD_FENCE_RE = /(^|\n)[ \t]*(```|~~~)[ \t]*openui[ \t]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;

/** Does this text hold a card? */
export function hasCard(text: string): boolean {
  if(!text || !text.includes('openui')) return false;
  CARD_FENCE_RE.lastIndex = 0;
  const hit = CARD_FENCE_RE.test(text);
  CARD_FENCE_RE.lastIndex = 0;
  return hit;
}

/**
 * The text a place that cannot draw a card shows (a notification, a chat
 * preview): the summary the phantom wrote, with the card and any action marker
 * removed. A card with no summary reads as "Card".
 */
export function summaryText(text: string): string {
  if(!text) return text;
  let out = stripActionMarker(text);
  if(hasCard(out)) {
    out = out.replace(CARD_FENCE_RE, (_m, lead: string) => lead).replace(/\n{3,}/g, '\n\n').trim();
    if(!out) out = '📊 Card';
  }
  return out;
}

/**
 * Make a label safe as the readable line of an action message: the app's
 * Markdown parser runs on outgoing text, so strip its markers and keep it to
 * one short line.
 */
export function readableLabel(s: string): string {
  return String(s ?? '').replace(/[`*_~|[\]\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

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
 * - FORWARD: forwarding re-sends the text, so a forwarded card's fence is
 *   relabelled ```openui-forwarded (markCardsForwarded). Every app draws it
 *   with its buttons and form OFF: its actions belong to the phantom that drew
 *   it in the original chat, never to whoever is in the chat it lands in.
 */

export const OPENUI_CAP = 'openui:1';
export const OPENUI_LANGUAGE = 'openui';
/** Fence language of a FORWARDED card: drawn, but its actions are off. */
export const OPENUI_FORWARDED_LANGUAGE = 'openui-forwarded';

/**
 * The rumor tag this app adds to every message it sends: cards, and the live
 * activity bubble (../activity/wire.ts, kept in sync by hand: this file stays
 * dependency-free for the service worker).
 */
export function capsTag(): string[] {
  return ['caps', OPENUI_CAP, 'activity:1'];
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

const enc = new TextEncoder();
const jsonBytes = (o: unknown) => enc.encode(JSON.stringify(o)).length;
/** Bytes a string adds inside JSON (escapes included, quotes excluded). */
const valueBytes = (s: string) => jsonBytes(s) - 2;
const ELLIPSIS = '\u2026';
const ELLIPSIS_BYTES = 3;
/** Fewest bytes of a shortened answer we keep (plus the ellipsis); below this we refuse. */
const MIN_KEPT_BYTES = 16;

/** Longest code-point-safe prefix of `s` that adds at most `budget` JSON bytes. */
function prefixWithin(s: string, budget: number): string {
  let out = '';
  let used = 0;
  for(const ch of s) {
    const b = valueBytes(ch);
    if(used + b > budget) break;
    out += ch;
    used += b;
  }
  return out;
}

/** `s` cut to at most `units` UTF-16 units, code-point safe, ending in an ellipsis. */
function clipUnits(s: string, units: number): string {
  let out = '';
  for(const ch of s) {
    if(out.length + ch.length > units - 1) break;
    out += ch;
  }
  return out + ELLIPSIS;
}

export type FittedAction = {payload: CardActionPayload, shortened: boolean};

/**
 * The action as phantombot will accept it: at most 32 values of at most 1000
 * UTF-16 units (its own clip), then — if the JSON is still over 4096 bytes —
 * every long answer is cut to one shared byte cap, so the loss is spread
 * across the longest answers instead of wiping one. A shortened answer always
 * keeps text and ends in "…", and `shortened` says so, so neither the phantom
 * nor the person is told a partial answer is whole. Undefined when even that
 * cannot fit (the ids/labels alone are too big, or the cap would leave less
 * than a few bytes of an answer).
 */
export function fitAction(action: CardActionPayload): FittedAction | undefined {
  let out: CardActionPayload = action;
  let shortened = false;
  if(action.values) {
    const entries = Object.entries(action.values);
    if(entries.length > MAX_ACTION_VALUES) shortened = true;
    const values: Record<string, string | boolean> = {};
    for(const [k, v] of entries.slice(0, MAX_ACTION_VALUES)) {
      if(typeof v === 'string' && v.length > MAX_ACTION_VALUE_CHARS) {
        values[k] = clipUnits(v, MAX_ACTION_VALUE_CHARS);
        shortened = true;
      } else values[k] = v;
    }
    out = {...action, values};
  }
  const size = jsonBytes(out);
  if(size <= MAX_ACTION_JSON_BYTES) return {payload: out, shortened};
  if(!out.values) return undefined;

  // Water-fill: the largest per-answer cap `cap` (JSON bytes) such that every
  // answer longer than `cap` cut to `cap` makes the whole action fit.
  const strings = Object.entries(out.values).filter(([, v]) => typeof v === 'string') as [string, string][];
  const lens = new Map(strings.map(([k, v]) => [k, valueBytes(v)]));
  let total = 0;
  lens.forEach((b) => total += b);
  const available = MAX_ACTION_JSON_BYTES - (size - total);
  const cost = (cap: number) => {
    let c = 0;
    lens.forEach((b) => c += Math.min(b, cap));
    return c;
  };
  let lo = MIN_KEPT_BYTES + ELLIPSIS_BYTES;
  if(cost(lo) > available) return undefined;
  let hi = Math.max(...lens.values());
  while(lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if(cost(mid) <= available) lo = mid;
    else hi = mid - 1;
  }
  const cap = lo;
  const values = {...out.values};
  for(const [k, v] of strings) {
    if(lens.get(k)! > cap) {
      values[k] = prefixWithin(v.endsWith(ELLIPSIS) ? v.slice(0, -1) : v, cap - ELLIPSIS_BYTES) + ELLIPSIS;
      shortened = true;
    }
  }
  out = {...out, values};
  return jsonBytes(out) <= MAX_ACTION_JSON_BYTES ? {payload: out, shortened} : undefined;
}

/** `fitAction`, payload only. */
export function fitActionPayload(action: CardActionPayload): CardActionPayload | undefined {
  return fitAction(action)?.payload;
}

/** True when sending this action would shorten one of the person's answers. */
export function isActionShortened(action: CardActionPayload): boolean {
  return fitAction(action)?.shortened ?? false;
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

/**
 * parseMarkdown's MARKDOWN_REG_EXP (lib/richTextProcessor/index.ts), copied
 * because this module runs in the service worker and the crypto worker, where
 * that index (and its emoji regex) is not wanted. A test pins the two
 * identical, so a parser change fails CI here instead of drifting.
 */
export const CARD_MARKDOWN_REG_EXP = /(^|\s|\n)(````?)([\s\S]+?)(````?)([\s\n\.,:?!;]|$)|(^|\s|\x01)(`|~~|\*\*|__|_-_|\|\|)([^\n]+?)\7([\x01\s\.,:?!;]|$)|@(\d+)\s*\((.+?)\)|(\[(.+?)\]\((.+?)\))/m;

/** A card fence as the app's Markdown parser sees it (offsets into the raw text). */
type CardFence = {start: number, end: number, languageStart: number, language: string};

/**
 * Every card fence in `text`, found by walking it EXACTLY as parseMarkdown
 * does (same regex, same advance), so this agrees with what the renderer
 * draws: a fence opened mid-line after the summary ("Summary ```openui"), a
 * four-backtick fence, and whatever else the parser accepts. A second
 * hand-written fence regex here drifted from the parser once (PR #525 review);
 * do not reintroduce one.
 */
function findCardFences(text: string): CardFence[] {
  const out: CardFence[] = [];
  if(!text || !text.includes('openui')) return out;
  let raw = text, base = 0, match: RegExpMatchArray | null;
  while(raw && (match = raw.match(CARD_MARKDOWN_REG_EXP))) {
    const ws = match[1] || '';
    const at = (match.index ?? 0) + ws.length;
    const value = match[0].slice(ws.length);
    if(match[3] && !/^`*$/.test(match[3])) {
      const language = match[3].match(/(.*?)\n/)?.[1] || '';
      if(language === OPENUI_LANGUAGE || language === OPENUI_FORWARDED_LANGUAGE) {
        const start = base + at;
        out.push({
          start,
          end: start + match[2].length + match[3].length + match[4].length,
          languageStart: start + match[2].length,
          language
        });
      }
    }
    const advance = at + value.length;
    if(advance <= 0) break;
    raw = raw.slice(advance);
    base += advance;
  }
  return out;
}

/** Does this text hold a card? */
export function hasCard(text: string): boolean {
  return findCardFences(text).length > 0;
}

/**
 * Relabel every live card fence in `text` as forwarded, so the copy that lands
 * in another chat is drawn with its buttons and form off. Already-forwarded
 * fences and all other text are left as they are.
 */
export function markCardsForwarded(text: string): string {
  const live = findCardFences(text).filter((f) => f.language === OPENUI_LANGUAGE);
  let out = text;
  for(let i = live.length - 1; i >= 0; --i) {
    const at = live[i].languageStart;
    out = out.slice(0, at) + OPENUI_FORWARDED_LANGUAGE + out.slice(at + OPENUI_LANGUAGE.length);
  }
  return out;
}

/**
 * The text a place that cannot draw a card shows (a notification, a chat
 * preview): the summary the phantom wrote, with the card and any action marker
 * removed. A card with no summary reads as "Card".
 */
export function summaryText(text: string): string {
  if(!text) return text;
  let out = stripActionMarker(text);
  const fences = findCardFences(out);
  if(fences.length) {
    for(let i = fences.length - 1; i >= 0; --i) out = out.slice(0, fences[i].start) + out.slice(fences[i].end);
    out = out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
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

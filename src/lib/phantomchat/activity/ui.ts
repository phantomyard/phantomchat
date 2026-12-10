/**
 * The activity bubble: one quiet, tinted bubble per chat that shows what a
 * phantom is doing while it works, and disappears when the answer lands.
 *
 * It renders INLINE as the last row of the message list (left-aligned like an
 * incoming reply in progress), so it scrolls with the chat instead of floating
 * over it. It is not a tweb message: no message id, no history, nothing to
 * delete — just a foreign row kept at the end of `bubbles-inner`. Every string
 * goes in through textContent.
 */
import {activityStore, type ActivityStore} from './store';
import {lineGlyph, lineText} from './wire';

/** Lines shown while the bubble is not expanded. */
export const LIVE_VISIBLE_LINES = 3;

export interface ActivityBubbleHost {
  /** The current message list (tweb replaces it on every chat switch). */
  list: () => HTMLElement | undefined;
  /** Whether the chat is scrolled to the bottom right now. */
  isAtBottom?: () => boolean;
  /** Scroll the chat to the bottom. */
  scrollToBottom?: () => void;
}

export function mountActivityBubble(
  host: ActivityBubbleHost,
  peer: () => number,
  onPeerChange?: (fn: () => void) => () => void,
  store: ActivityStore = activityStore
): () => void {
  const el = document.createElement('div');
  el.className = 'phantom-activity';
  el.hidden = true;
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'phantom-activity-head';
  const lines = document.createElement('div');
  lines.className = 'phantom-activity-lines';
  el.append(head, lines);

  let expanded = false;
  let shownTurn = '';
  let observed: HTMLElement | undefined;
  // tweb inserts new date groups into the list; keep the bubble the last row.
  const observer = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(() => {
    if(!el.hidden && observed && observed.lastElementChild !== el) observed.append(el);
  });

  const place = (): void => {
    const list = host.list();
    if(!list) {
      el.remove();
      return;
    }
    if(list !== observed) {
      observer?.disconnect();
      observed = list;
      observer?.observe(list, {childList: true});
    }
    if(list.lastElementChild !== el) list.append(el);
  };

  const render = () => {
    const entry = store.get(peer());
    if(!entry || entry.payload.lines.length === 0) {
      el.hidden = true;
      lines.replaceChildren();
      el.remove();
      return;
    }
    const wasAtBottom = host.isAtBottom?.() ?? false;
    const p = entry.payload;
    // A new turn starts collapsed.
    if(p.id !== shownTurn) {
      shownTurn = p.id;
      expanded = false;
    }
    el.hidden = false;
    el.classList.toggle('is-expanded', expanded);
    const more = p.lines.length - LIVE_VISIBLE_LINES;
    head.textContent = more > 0 ?
      `Working… ${expanded ? '▾' : `▸ +${more}`}` :
      'Working…';
    head.setAttribute('aria-expanded', String(expanded));

    const visible = expanded ? p.lines : p.lines.slice(-LIVE_VISIBLE_LINES);
    lines.replaceChildren(...visible.map((l) => {
      const row = document.createElement('div');
      row.className = `phantom-activity-line is-${l.k}`;
      const glyph = document.createElement('span');
      glyph.className = 'phantom-activity-glyph';
      glyph.textContent = lineGlyph(l.k, false);
      const text = document.createElement('span');
      text.textContent = l.k === 'decision' ? `Decided: ${lineText(l)}` : lineText(l);
      row.append(glyph, text);
      return row;
    }));
    place();
    if(wasAtBottom) host.scrollToBottom?.();
  };

  head.addEventListener('click', () => {
    expanded = !expanded;
    render();
  });

  const unsubscribe = store.subscribe((peerId) => {
    if(peerId === peer()) render();
  });
  const offPeer = onPeerChange?.(render);
  render();
  return () => {
    unsubscribe();
    offPeer?.();
    observer?.disconnect();
    el.remove();
  };
}

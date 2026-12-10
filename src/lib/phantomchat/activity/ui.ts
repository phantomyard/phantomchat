/**
 * The activity bubble: one quiet, tinted bubble per chat that shows what a
 * phantom is doing while it works, then collapses to a one-line summary.
 *
 * Floats over the bottom-left of the message list, just above the input, so it
 * never enters tweb's bubble DOM (no message id, no history, nothing to
 * delete). Every string goes in through textContent.
 */
import {activityStore, type ActivityStore} from './store';
import {activitySummary, lineGlyph, lineText} from './wire';

/** Lines shown while a turn is live and the bubble is not expanded. */
export const LIVE_VISIBLE_LINES = 3;

export function mountActivityBubble(
  host: HTMLElement,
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
  const list = document.createElement('div');
  list.className = 'phantom-activity-lines';
  el.append(head, list);
  host.append(el);

  let expanded = false;
  let shownTurn = '';

  const render = () => {
    const entry = store.get(peer());
    if(!entry || entry.payload.lines.length === 0) {
      el.hidden = true;
      list.replaceChildren();
      return;
    }
    const p = entry.payload;
    // A new turn starts collapsed.
    if(p.id !== shownTurn) {
      shownTurn = p.id;
      expanded = false;
    }
    el.hidden = false;
    el.classList.toggle('is-done', p.done);
    el.classList.toggle('is-expanded', expanded);
    head.textContent = p.done ?
      `${expanded ? '▾' : '▸'} ${activitySummary(p)}` :
      `Working… ${activitySummary(p)}`;
    head.setAttribute('aria-expanded', String(expanded));

    const visible = expanded ? p.lines : p.done ? [] : p.lines.slice(-LIVE_VISIBLE_LINES);
    list.replaceChildren(...visible.map((l) => {
      const row = document.createElement('div');
      row.className = `phantom-activity-line is-${l.k}`;
      const glyph = document.createElement('span');
      glyph.className = 'phantom-activity-glyph';
      glyph.textContent = lineGlyph(l.k, p.done);
      const text = document.createElement('span');
      text.textContent = l.k === 'decision' ? `Decided: ${lineText(l)}` : lineText(l);
      row.append(glyph, text);
      return row;
    }));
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
    el.remove();
  };
}

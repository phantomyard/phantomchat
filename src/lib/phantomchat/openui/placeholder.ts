/**
 * The synchronous half of card rendering, called from wrapRichText for a
 * ```openui block. It returns at once with the card's SOURCE shown as a plain
 * code block, then lazy-loads the renderer (the OpenUI parser is ~100 KB gzip
 * and only chats with cards should pay for it) and swaps the card in. If the
 * source does not parse, the code block simply stays.
 */

import type {CardActionPayload} from './wire';

export function buildCardPlaceholder(source: string, opts: {forwarded?: boolean} = {}): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.classList.add('openui-card-host');
  const pre = document.createElement('pre');
  pre.classList.add('openui-card-source');
  pre.textContent = source;
  wrapper.append(pre);

  void Promise.all([import('./render'), import('./actions'), import('./confirmLink')]).then(([{renderCard, FORWARDED_NOTE}, {sendCardAction}, {confirmLinkOpen}]) => {
    const card = renderCard(source, {
      onAction: (payload: CardActionPayload, readable: string) => sendCardAction(wrapper, payload, readable),
      confirmOpen: confirmLinkOpen,
      ...(opts.forwarded ? {inert: FORWARDED_NOTE} : {})
    });
    if(card) {
      wrapper.replaceChildren(card);
      watchWidth(wrapper);
    }
  }).catch((e) => {
    console.warn('[openui] card renderer failed to load', e);
  });

  return wrapper;
}

/** Below this width (px) a card uses its narrow, phone layout. */
export const NARROW_CARD_PX = 352;

/** Toggle `.is-narrow` from the card's OWN width (the bubble), not the window's. */
function watchWidth(host: HTMLElement): void {
  const apply = (w: number) => host.classList.toggle('is-narrow', w > 0 && w < NARROW_CARD_PX);
  if(typeof ResizeObserver === 'undefined') {
    requestAnimationFrame?.(() => apply(host.getBoundingClientRect().width));
    return;
  }
  const ro = new ResizeObserver((entries) => {
    if(!host.isConnected && entries.length) {
      // Bubble gone (chat closed/virtualised): stop watching.
      ro.disconnect();
      return;
    }
    for(const e of entries) apply(e.contentRect.width);
  });
  ro.observe(host);
}

/** What a place that does no formatting (a chat preview) shows for a card. */
export function cardPreviewText(): string {
  return '📊 Card';
}

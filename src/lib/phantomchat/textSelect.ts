/*
 * "Select text" from the message menu (touch devices).
 *
 * On a phone a long-press opens the message menu (touchPress.ts), so the
 * platform's own long-press text selection is not reachable on a bubble. The
 * menu's "Select text" gives it back for ONE message:
 *
 *   - Android / other touch browsers: the bubble becomes selectable, its whole
 *     text is selected, and the phone's own handles + Copy/Share bar take over.
 *     A tap outside that bubble ends it.
 *   - iPhone / iPad: iOS Safari does not reliably show handles for a selection
 *     a page makes itself, so the text opens in a sheet where the person's own
 *     long-press selects it natively.
 *
 * Card buttons and inputs stay unselectable (_openuiCard.scss); only text is.
 */

import {hasCard, summaryText} from '@lib/phantomchat/openui/wire';

export const TEXT_SELECTING_CLASS = 'pc-text-selecting';

let endCurrent: (() => void) | undefined;

/** Is this target inside a bubble that is in "Select text" mode? */
export function isInTextSelection(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : (target as Node | null)?.parentElement;
  return !!element?.closest(`.${TEXT_SELECTING_CLASS}`);
}

/** End any in-bubble text selection (another message, chat closed, ...). */
export function endTextSelection(): void {
  endCurrent?.();
}

/**
 * Make `bubble`'s text selectable and select all of it. Returns false when the
 * bubble has no text element (the caller falls back to the sheet).
 */
export function startBubbleTextSelection(bubble: HTMLElement, doc: Document = document): boolean {
  const textEl = bubble.querySelector<HTMLElement>('.message');
  if(!textEl || !textEl.textContent?.trim()) return false;
  endTextSelection();

  bubble.classList.add(TEXT_SELECTING_CLASS);
  const onOutside = (e: Event) => {
    if(e.target instanceof Node && bubble.contains(e.target)) return;
    end();
  };
  const end = () => {
    bubble.classList.remove(TEXT_SELECTING_CLASS);
    doc.removeEventListener('pointerdown', onOutside, true);
    if(endCurrent === end) endCurrent = undefined;
  };
  endCurrent = end;
  // Registered after this tap (the menu item's) has finished bubbling.
  setTimeout(() => doc.addEventListener('pointerdown', onOutside, true), 0);

  const select = () => {
    if(!bubble.classList.contains(TEXT_SELECTING_CLASS)) return;
    doc.getSelection()?.selectAllChildren(textEl);
  };
  // Select after the menu closes and the new user-select rule applies.
  (doc.defaultView?.requestAnimationFrame ?? ((f: FrameRequestCallback) => setTimeout(f, 16)))(() => select());
  return true;
}

/** What never goes into "Select text": controls, the forwarded note,
 * chart drawings, and the bubble's own time/reactions. */
const NOT_SELECTABLE = [
  'button', 'input', 'select', 'textarea', 'option', 'svg', 'script', 'style',
  '.time', '.reactions', '.bubble-name-rank', '.openui-card-inert-note'
].join(',');
const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'TR', 'TABLE', 'FIGURE', 'FIGCAPTION', 'PRE', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'FORM', 'LABEL', 'SECTION', 'HEADER', 'FOOTER', 'UL', 'OL']);
const CELL_TAGS = new Set(['TD', 'TH']);

/**
 * The text a person can see in a rendered message: the summary AND the card's
 * text (titles, stats, badges, table cells, field labels), without buttons,
 * inputs, chart drawings or the timestamp. Reads the DOM, so it is exactly
 * what is on screen, not the card's source. Block elements become new lines,
 * table cells are tab-separated.
 */
export function visibleMessageText(textEl: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if(node.nodeType === 3) {
      parts.push(node.nodeValue || '');
      return;
    }
    if(!(node instanceof Element)) return;
    if(node.matches(NOT_SELECTABLE)) return;
    if(node.tagName === 'BR') {
      parts.push('\n');
      return;
    }
    const block = BLOCK_TAGS.has(node.tagName);
    const cell = CELL_TAGS.has(node.tagName);
    if(block) parts.push('\n');
    node.childNodes.forEach(walk);
    if(block) parts.push('\n');
    else if(cell) parts.push('\t');
  };
  textEl.childNodes.forEach(walk);
  return parts.join('')
  .replace(/[ \t]+\n/g, '\n')
  .replace(/\n[ \t]+/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();
}

/** The bubble's visible text for the sheet; `fallback` when there is none. */
export function bubbleSelectableText(bubble: Element | null | undefined, fallback: string): string {
  const textEl = bubble?.querySelector('.message');
  const text = textEl ? visibleMessageText(textEl) : '';
  return text || fallback;
}

/** iOS: show `text` in a sheet where native long-press selection works. */
export function openTextSelectSheet(text: string, doc: Document = document): HTMLElement {
  endTextSelection();
  const sheet = doc.createElement('div');
  sheet.className = 'pc-text-sheet';
  const panel = doc.createElement('div');
  panel.className = 'pc-text-sheet-panel';
  const close = doc.createElement('button');
  close.type = 'button';
  close.className = 'pc-text-sheet-close';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Close');
  const body = doc.createElement('div');
  body.className = 'pc-text-sheet-text';
  body.textContent = text;
  panel.append(close, body);
  sheet.append(panel);
  const remove = () => sheet.remove();
  close.addEventListener('click', remove);
  sheet.addEventListener('click', (e) => {
    if(e.target === sheet) remove();
  });
  doc.body.append(sheet);
  return sheet;
}

/**
 * What the menu's Copy puts on the clipboard for a card message: the visible
 * text (summary + card text), never the ```openui source. `undefined` for a
 * message with no card, so the normal copy path runs.
 */
export function cardCopyText(messageText: string | undefined, bubble: Element | null | undefined): string | undefined {
  if(!messageText || !hasCard(messageText)) return undefined;
  return bubbleSelectableText(bubble, summaryText(messageText));
}

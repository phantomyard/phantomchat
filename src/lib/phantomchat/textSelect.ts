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

/*
 * PhantomChat touch press model (mobile / touch devices).
 *
 * Upstream tweb opened the message menu on a plain TAP of a bubble and turned
 * a LONG-PRESS into multi-select mode (checkbox "radio" bubbles). That made
 * interactive bubble content — phantom cards' buttons, selects and inputs —
 * unusable: every tap also opened the menu. PhantomChat's rule instead:
 *
 *   - a tap does what the tapped thing does (button, link, field) — never a menu
 *   - a long-press anywhere on a bubble opens the message menu (Reply, Copy,
 *     Forward, Select, ...), cards included
 *   - multi-select is reached only from the menu's "Select" item
 *   - text selection is reached from the menu's "Select text" item
 *     (textSelect.ts); while it is on, long-press on that bubble is the
 *     phone's own selection again
 *
 * Long-press is still left alone on editable controls, where the platform's
 * own long-press (caret placement, paste) is what the person wants.
 */

import {isInTextSelection} from './textSelect';

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

export function shouldLongPressOpenMessageMenu(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : (target as Node | null)?.parentElement;
  if(!element) return false;
  // In "Select text" mode the phone's own selection gestures own the bubble.
  if(isInTextSelection(element)) return false;
  return !element.closest(EDITABLE_SELECTOR);
}

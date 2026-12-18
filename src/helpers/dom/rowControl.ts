/*
 * PhantomChat.chat — controls inside a dialog-list row that handle their own
 * press (the phantom Update pill). AppDialogsManager.setListClickListener
 * opens a row on a capture-phase mousedown and cancels the link click in the
 * capture phase too, so without this check a control inside the row never
 * sees its click and the row opens instead.
 */

export const ROW_CONTROL_ATTRIBUTE = 'data-row-control';

/** True when a list press landed on (or inside) a row control. */
export function isRowControlTarget(target: EventTarget | null): boolean {
  return !!(target as Element | null)?.closest?.(`[${ROW_CONTROL_ATTRIBUTE}]`);
}

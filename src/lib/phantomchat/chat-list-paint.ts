/**
 * chat-list-paint — "the cached chat list is on screen" (#217, local-first).
 *
 * The cold-start splash lifts once the chat list can be shown as it is: its
 * top rows are rendered and each carries its message preview. On a warm boot
 * tweb restores the list from its persisted dialogs, so this lands as soon as
 * the rows paint — well before the boot-time preview refresh (a reload of
 * every dialog through the worker) completes. The refresh remains the other
 * way to satisfy the gate: when cached previews are missing (cold profile,
 * restored list) rows paint blank, this never fires, and only the refresh
 * can complete them.
 *
 * Polled once per frame from the mount until the gate resolves. Deliberately
 * not a MutationObserver on the static tweb wrappers (#auth-pages,
 * #main-columns, #page-chats): those exist before any data and would fire on
 * the first microtask (see CLAUDE.md, 0.14.0 splash bug). A row only counts
 * once its own preview text is in place, so an empty wireframe never passes.
 */

/** Rows checked from the top: about one phone screen of chats. */
export const PAINT_ROWS_CHECKED = 8;

export interface ChatRowPaint {
  hasPreview: boolean;
}

/** True once the top rows of the list are on screen with their previews. An
 * empty list never counts here: the preview refresh settles that case. */
export function isChatListPainted(rows: readonly ChatRowPaint[]): boolean {
  if(!rows.length) return false;
  return rows.slice(0, PAINT_ROWS_CHECKED).every((row) => row.hasPreview);
}

/** The visible rows of the chat list, top first (DOM order is list order).
 * Rows of a hidden folder tab are skipped. */
export function readChatRows(root: ParentNode = document): ChatRowPaint[] {
  const out: ChatRowPaint[] = [];
  const rows = root.querySelectorAll<HTMLElement>('#folders-container .chatlist-chat');
  for(const row of rows) {
    if(row.offsetParent === null) continue;
    const preview = row.querySelector('.dialog-subtitle .row-subtitle');
    out.push({hasPreview: !!preview?.textContent?.trim()});
    if(out.length >= PAINT_ROWS_CHECKED) break;
  }
  return out;
}

/**
 * Call `onPainted` once, on the first frame the chat list is painted. The
 * caller owns the time bound (the ready gate): this only stops when it fires
 * or when the returned cancel function runs.
 */
export function watchChatListPaint(
  onPainted: () => void,
  opts: {
    read?: () => readonly ChatRowPaint[];
    frame?: (cb: () => void) => unknown;
  } = {}
): () => void {
  const read = opts.read ?? (() => readChatRows());
  const frame = opts.frame ?? ((cb: () => void) => requestAnimationFrame(cb));
  let stopped = false;
  const tick = () => {
    if(stopped) return;
    if(isChatListPainted(read())) {
      stopped = true;
      onPainted();
      return;
    }
    frame(tick);
  };
  frame(tick);
  return () => {
    stopped = true;
  };
}

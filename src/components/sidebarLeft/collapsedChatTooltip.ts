/*
 * Collapsed chat list hover bubble.
 *
 * When the left sidebar is collapsed to avatars, hovering a chat, group or
 * session row shows a themed bubble beside the avatar with the row's title
 * (contact / group / session name) and its one-line last-message summary.
 * The text is read from the row's own (hidden) title and subtitle, so it is
 * always what the expanded list would show. Pointer-only: touch never hovers.
 */

const ROW_SELECTOR = '.chatlist-chat';
const SHOW_DELAY = 250;
const GAP = 8;
const TITLE_BADGE_SELECTOR = '.p2p-badge';

export function getCollapsedChatTooltipText(row: HTMLElement) {
  // The row title also holds the transport badge ("P2P"), whose text stays in
  // textContent even while CSS hides it — read the title without it.
  const titleEl = row.querySelector<HTMLElement>('.row-title:not(.row-title-right)');
  let title = '';
  if(titleEl) {
    const copy = titleEl.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(TITLE_BADGE_SELECTOR).forEach((el) => el.remove());
    title = copy.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  }
  const subtitle = row.querySelector<HTMLElement>('.row-subtitle:not(.row-subtitle-right)')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  return {title, subtitle};
}

export default function attachCollapsedChatTooltip(
  sidebarEl: HTMLElement,
  isCollapsed: () => boolean
) {
  let bubble: HTMLDivElement;
  let titleEl: HTMLDivElement;
  let subtitleEl: HTMLDivElement;
  let currentRow: HTMLElement;
  let timer: number;

  const ensureBubble = () => {
    if(bubble) return;
    bubble = document.createElement('div');
    bubble.className = 'collapsed-chat-tooltip';
    bubble.setAttribute('role', 'tooltip');
    titleEl = document.createElement('div');
    titleEl.className = 'collapsed-chat-tooltip-title';
    subtitleEl = document.createElement('div');
    subtitleEl.className = 'collapsed-chat-tooltip-subtitle';
    bubble.append(titleEl, subtitleEl);
  };

  const hide = () => {
    clearTimeout(timer);
    currentRow = undefined;
    bubble?.remove();
  };

  const show = (row: HTMLElement) => {
    if(!row.isConnected || !isCollapsed()) return;
    const {title, subtitle} = getCollapsedChatTooltipText(row);
    if(!title && !subtitle) return;

    ensureBubble();
    titleEl.textContent = title;
    subtitleEl.textContent = subtitle;
    subtitleEl.classList.toggle('hide', !subtitle);
    document.body.append(bubble);

    const rowRect = row.getBoundingClientRect();
    const avatarRect = (row.querySelector('.avatar') as HTMLElement)?.getBoundingClientRect() ?? rowRect;
    const bubbleRect = bubble.getBoundingClientRect();
    const isRTL = document.documentElement.dir === 'rtl';
    const left = isRTL ?
      Math.max(GAP, avatarRect.left - GAP - bubbleRect.width) :
      Math.min(window.innerWidth - GAP - bubbleRect.width, avatarRect.right + GAP);
    const centerY = avatarRect.top + avatarRect.height / 2;
    const top = Math.max(GAP, Math.min(window.innerHeight - GAP - bubbleRect.height, centerY - bubbleRect.height / 2));
    bubble.style.left = left + 'px';
    bubble.style.top = top + 'px';
    bubble.style.setProperty('--arrow-y', (centerY - top) + 'px');
  };

  const onOver = (e: MouseEvent) => {
    if(!isCollapsed()) return hide();
    const row = (e.target as HTMLElement).closest?.(ROW_SELECTOR) as HTMLElement;
    if(!row || row === currentRow || !sidebarEl.contains(row)) return;
    hide();
    currentRow = row;
    timer = window.setTimeout(() => show(row), SHOW_DELAY);
  };

  const onOut = (e: MouseEvent) => {
    if(!currentRow) return;
    const to = e.relatedTarget as Node;
    if(to && currentRow.contains(to)) return;
    hide();
  };

  sidebarEl.addEventListener('mouseover', onOver);
  sidebarEl.addEventListener('mouseout', onOut);
  sidebarEl.addEventListener('mousedown', hide, true);
  sidebarEl.addEventListener('wheel', hide, {passive: true, capture: true});
  window.addEventListener('blur', hide);

  return {
    hide,
    destroy: () => {
      hide();
      sidebarEl.removeEventListener('mouseover', onOver);
      sidebarEl.removeEventListener('mouseout', onOut);
      sidebarEl.removeEventListener('mousedown', hide, true);
      sidebarEl.removeEventListener('wheel', hide, true);
      window.removeEventListener('blur', hide);
    }
  };
}

import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest';
import attachCollapsedChatTooltip, {getCollapsedChatTooltipText} from '@components/sidebarLeft/collapsedChatTooltip';

function makeRow(title: string, subtitle: string) {
  const row = document.createElement('a');
  row.className = 'chatlist-chat';
  row.innerHTML = `<div class="avatar"></div>` +
    `<div class="row-title-row"><div class="row-title"><span class="peer-title"></span></div><div class="row-title row-title-right">12:00</div></div>` +
    `<div class="row-subtitle-row"><div class="row-subtitle"></div><div class="row-subtitle row-subtitle-right"><span class="badge">3</span></div></div>`;
  row.querySelector('.peer-title').textContent = title;
  row.querySelector('.row-subtitle:not(.row-subtitle-right)').textContent = subtitle;
  return row;
}

const bubble = () => document.querySelector('.collapsed-chat-tooltip');

describe('collapsed chat list hover bubble', () => {
  let sidebar: HTMLElement;
  let collapsed: boolean;
  let row: HTMLElement;
  let tooltip: ReturnType<typeof attachCollapsedChatTooltip>;

  beforeEach(() => {
    vi.useFakeTimers();
    sidebar = document.createElement('div');
    document.body.append(sidebar);
    row = makeRow('Aquaponics United emails', 'Max:   I\'ve put it\n on your radar');
    sidebar.append(row);
    collapsed = true;
    tooltip = attachCollapsedChatTooltip(sidebar, () => collapsed);
  });

  afterEach(() => {
    tooltip.destroy();
    sidebar.remove();
    vi.useRealTimers();
  });

  it('reads the title and a one-line summary, not the time or badges', () => {
    expect(getCollapsedChatTooltipText(row)).toEqual({
      title: 'Aquaponics United emails',
      subtitle: 'Max: I\'ve put it on your radar'
    });
  });

  it('leaves the hidden transport badge out of the title', () => {
    const badge = document.createElement('span');
    badge.className = 'p2p-badge p2p-badge--row';
    badge.textContent = 'P2P';
    row.querySelector('.row-title:not(.row-title-right)').append(badge);
    row.querySelector('.peer-title').textContent = 'Kai';
    expect(getCollapsedChatTooltipText(row).title).toBe('Kai');
    expect(row.querySelector('.p2p-badge')).not.toBeNull();
  });

  it('shows the bubble after hover when collapsed', () => {
    row.querySelector('.avatar').dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
    expect(bubble()).toBeNull();
    vi.advanceTimersByTime(300);
    expect(bubble().querySelector('.collapsed-chat-tooltip-title').textContent).toBe('Aquaponics United emails');
    expect(bubble().querySelector('.collapsed-chat-tooltip-subtitle').textContent).toBe('Max: I\'ve put it on your radar');
  });

  it('hides on leaving the row and on click', () => {
    row.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
    vi.advanceTimersByTime(300);
    row.dispatchEvent(new MouseEvent('mouseout', {bubbles: true, relatedTarget: sidebar}));
    expect(bubble()).toBeNull();

    row.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
    vi.advanceTimersByTime(300);
    row.dispatchEvent(new MouseEvent('mousedown', {bubbles: true}));
    expect(bubble()).toBeNull();
  });

  it('stays hidden while the list is expanded', () => {
    collapsed = false;
    row.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
    vi.advanceTimersByTime(300);
    expect(bubble()).toBeNull();
  });

  it('cancels a pending show when the pointer leaves first', () => {
    row.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
    row.dispatchEvent(new MouseEvent('mouseout', {bubbles: true, relatedTarget: sidebar}));
    vi.advanceTimersByTime(300);
    expect(bubble()).toBeNull();
  });
});

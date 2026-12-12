/**
 * chat-list-paint — the local "chat list is on screen" signal that lifts the
 * cold-start splash (#217, local-first). A row only counts once its preview
 * text is painted, so empty wireframes or rows still waiting for their top
 * message never lift the splash early.
 */
import {describe, it, expect, vi} from 'vitest';
import {
  isChatListPainted,
  readChatRows,
  watchChatListPaint,
  PAINT_ROWS_CHECKED,
  type ChatRowPaint
} from '@lib/phantomchat/chat-list-paint';

const rows = (...previews: boolean[]): ChatRowPaint[] => previews.map((hasPreview) => ({hasPreview}));

describe('isChatListPainted', () => {
  it('is false with no rows (an empty list is settled by the preview refresh)', () => {
    expect(isChatListPainted([])).toBe(false);
  });

  it('is true once every top row carries its preview', () => {
    expect(isChatListPainted(rows(true))).toBe(true);
    expect(isChatListPainted(rows(true, true, true))).toBe(true);
  });

  it('is false while any top row is still blank', () => {
    expect(isChatListPainted(rows(true, false, true))).toBe(false);
    expect(isChatListPainted(rows(false))).toBe(false);
  });

  it('only looks at one screen of rows', () => {
    const list = rows(...new Array(PAINT_ROWS_CHECKED).fill(true), false);
    expect(isChatListPainted(list)).toBe(true);
  });
});

describe('readChatRows', () => {
  function row(preview: string, visible = true): string {
    return `<a class="chatlist-chat" data-visible="${visible}"><div class="dialog-subtitle">` +
      `<span class="row-subtitle">${preview}</span><span class="dialog-subtitle-badge">3</span></div></a>`;
  }

  it('reads the preview line only (an unread badge is not a preview)', () => {
    const root = document.createElement('div');
    root.innerHTML = `<div id="folders-container">${row('hello')}${row('')}</div>`;
    // jsdom has no layout: offsetParent is null for everything. Model "visible".
    for(const el of root.querySelectorAll<HTMLElement>('.chatlist-chat')) {
      Object.defineProperty(el, 'offsetParent', {get: () => el.dataset.visible === 'true' ? root : null});
    }
    expect(readChatRows(root)).toEqual(rows(true, false));
  });

  it('skips rows of hidden folder tabs', () => {
    const root = document.createElement('div');
    root.innerHTML = `<div id="folders-container">${row('', false)}${row('hi')}</div>`;
    for(const el of root.querySelectorAll<HTMLElement>('.chatlist-chat')) {
      Object.defineProperty(el, 'offsetParent', {get: () => el.dataset.visible === 'true' ? root : null});
    }
    expect(readChatRows(root)).toEqual(rows(true));
  });

  it('ignores rows outside the chat list', () => {
    const root = document.createElement('div');
    root.innerHTML = `<div class="search">${row('result')}</div>`;
    expect(readChatRows(root)).toEqual([]);
  });
});

describe('watchChatListPaint', () => {
  it('fires once, on the first frame the list is painted', () => {
    const frames: Array<() => void> = [];
    let state = rows();
    const onPainted = vi.fn();
    watchChatListPaint(onPainted, {read: () => state, frame: (cb) => frames.push(cb)});

    frames.shift()!();
    expect(onPainted).not.toHaveBeenCalled();
    state = rows(true, false);
    frames.shift()!();
    expect(onPainted).not.toHaveBeenCalled();
    state = rows(true, true);
    frames.shift()!();
    expect(onPainted).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(0); // stops polling once fired
  });

  it('stops polling when cancelled (the gate resolved another way)', () => {
    const frames: Array<() => void> = [];
    const onPainted = vi.fn();
    const cancel = watchChatListPaint(onPainted, {read: () => rows(true), frame: (cb) => frames.push(cb)});
    cancel();
    frames.shift()!();
    expect(onPainted).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
  });
});

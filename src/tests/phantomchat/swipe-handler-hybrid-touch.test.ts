/**
 * Touchscreen laptops (IS_TOUCH_SUPPORTED + a mouse/touchpad): SwipeHandler
 * used to bind touch events only, so the mouse could not drag the chat-list
 * resize handle (it turned blue and never moved). It must take both inputs
 * there, ignore the browser's compatibility mousedown after a tap, and stay
 * touch-only on phones (no fine pointer).
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@environment/touchSupport', () => ({default: true}));

const h = vi.hoisted(() => ({fine: true}));
vi.mock('@environment/finePointerSupport', () => ({default: () => h.fine}));

import SwipeHandler from '@components/swipeHandler';

function mouse(type: string, target: EventTarget, x: number) {
  const e = new MouseEvent(type, {bubbles: true, cancelable: true, clientX: x, clientY: 10, button: 0});
  target.dispatchEvent(e);
}

function touch(type: string, target: EventTarget, x: number) {
  const e = new Event(type, {bubbles: true, cancelable: true});
  const point = {clientX: x, clientY: 10, pageX: x, pageY: 10, target};
  Object.defineProperty(e, 'touches', {value: type === 'touchend' ? [] : [point]});
  target.dispatchEvent(e);
}

describe('SwipeHandler on touchscreen laptops', () => {
  let el: HTMLDivElement;
  let handler: SwipeHandler;
  let swipes: number[];
  let resets: number;

  const make = () => {
    handler = new SwipeHandler({
      element: el,
      onSwipe: (x) => { swipes.push(x); },
      onReset: () => { resets++; },
      cursor: 'col-resize'
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    el = document.createElement('div');
    document.body.append(el);
    swipes = [];
    resets = 0;
  });

  afterEach(() => {
    handler?.removeListeners();
    el.remove();
    vi.useRealTimers();
    h.fine = true;
  });

  it('drags with the mouse when a fine pointer exists', () => {
    make();
    mouse('mousedown', el, 100);
    mouse('mousemove', document, 140);
    mouse('mousemove', document, 160);
    expect(swipes).toEqual([40, 60]);
    expect(el.style.cursor).toBe('col-resize');
    mouse('mouseup', document, 160);
    expect(resets).toBe(1);
    expect(el.style.cursor).toBe('');
    mouse('mousemove', document, 200);
    expect(swipes).toEqual([40, 60]);
  });

  it('still drags with touch', () => {
    make();
    touch('touchstart', el, 100);
    touch('touchmove', document, 130);
    expect(swipes).toEqual([30]);
    // a touch drag does not follow the mouse
    mouse('mousemove', document, 300);
    expect(swipes).toEqual([30]);
    touch('touchend', document, 130);
    expect(resets).toBe(1);
  });

  it('ignores the compatibility mousedown right after a tap', () => {
    make();
    touch('touchstart', el, 100);
    touch('touchend', document, 100);
    mouse('mousedown', el, 100);
    mouse('mousemove', document, 150);
    expect(swipes).toEqual([]);

    vi.advanceTimersByTime(1500);
    mouse('mousedown', el, 100);
    mouse('mousemove', document, 150);
    expect(swipes).toEqual([50]);
  });

  it('stays touch-only on phones (no fine pointer)', () => {
    h.fine = false;
    make();
    mouse('mousedown', el, 100);
    mouse('mousemove', document, 150);
    expect(swipes).toEqual([]);
    touch('touchstart', el, 100);
    touch('touchmove', document, 120);
    expect(swipes).toEqual([20]);
  });
});

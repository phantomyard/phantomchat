import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest';
import rootScope from '@lib/rootScope';
import mediaSizes from '@helpers/mediaSizes';
import DialogsPlaceholder from '@helpers/dialogsPlaceholder';

// Regression: switching Day/Night froze the desktop app while a chat-list
// placeholder was alive. onThemeChange removed and re-added its own listener
// during dispatch; EventListenerBase iterates a live Set, so the re-added entry
// was visited again, for ever, each pass allocating a full-size canvas.

// jsdom has no canvas backend: hand out a do-nothing 2D context whose methods
// return do-nothing objects (gradients, patterns, ...).
const anything: any = new Proxy(function() {}, {
  get: () => anything,
  apply: () => anything
});

function fakeContext(canvas: HTMLCanvasElement): any {
  return new Proxy({canvas}, {
    get(target: any, prop) {
      if(prop in target) return target[prop];
      return anything;
    },
    set(target: any, prop, value) {
      target[prop] = value;
      return true;
    }
  });
}

const PASS_CAP = 50;

describe('DialogsPlaceholder theme/resize change', () => {
  let patternCanvases = 0;
  let placeholder: DialogsPlaceholder;
  const realCreateElement = document.createElement.bind(document);

  beforeEach(() => {
    patternCanvases = 0;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function(this: HTMLCanvasElement) {
      return fakeContext(this);
    } as any);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, opts?: any) => {
      if(tag === 'canvas' && ++patternCanvases > PASS_CAP) {
        // Break the would-be infinite loop so the test fails instead of hanging.
        throw new Error('pattern redraw runaway');
      }
      return realCreateElement(tag, opts);
    }) as any);

    placeholder = new DialogsPlaceholder();
    const container = realCreateElement('div');
    placeholder.attach({container, rect: {width: 300, height: 600}});
    patternCanvases = 0;
  });

  afterEach(() => {
    placeholder.remove();
    vi.restoreAllMocks();
  });

  it('redraws exactly once per theme_changed and stays subscribed', () => {
    rootScope.dispatchEventSingle('theme_changed');
    expect(patternCanvases).toBe(1);

    rootScope.dispatchEventSingle('theme_changed');
    expect(patternCanvases).toBe(2);
  });

  it('redraws exactly once per real resize', () => {
    let height = 700;
    (placeholder as any).getRectFrom = () => ({width: 300, height: height++});
    mediaSizes.dispatchEvent('resize');
    expect(patternCanvases).toBe(1);
  });

  it('stops listening once removed', () => {
    placeholder.remove();
    rootScope.dispatchEventSingle('theme_changed');
    expect(patternCanvases).toBe(0);
  });
});

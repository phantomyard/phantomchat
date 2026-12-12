import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest';
import DialogsPlaceholder from '@helpers/dialogsPlaceholder';
import Shimmer from '@helpers/canvas/shimmer';
import isBootSplashCovering from '@helpers/dom/isBootSplashCovering';
import liteMode from '@helpers/liteMode';

// The chat-list skeleton is a full-screen canvas redrawn every frame. Under the
// boot splash nobody sees it, and those frames are the ones the first chat list
// is built in, so it draws nothing until the splash lifts.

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

describe('DialogsPlaceholder under the boot splash', () => {
  let frames: FrameRequestCallback[] = [];
  let draws: ReturnType<typeof vi.spyOn>;
  let splash: HTMLElement;
  let container: HTMLElement;
  let placeholder: DialogsPlaceholder;
  let removed: number;

  const flushFrame = () => {
    const current = frames;
    frames = [];
    current.forEach((cb) => cb(performance.now()));
  };

  const attach = () => {
    removed = 0;
    placeholder = new DialogsPlaceholder();
    container = document.createElement('div');
    placeholder.attach({container, rect: {width: 300, height: 600}, onRemove: () => ++removed});
  };

  beforeEach(() => {
    frames = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function(this: HTMLCanvasElement) {
      return fakeContext(this);
    } as any);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    draws = vi.spyOn(Shimmer.prototype, 'on');
    // Animations on, as on a device without lite mode.
    vi.spyOn(liteMode, 'isAvailable').mockReturnValue(true);

    splash = document.createElement('div');
    splash.id = 'phantomchat-boot-splash';
    document.body.append(splash);
  });

  afterEach(() => {
    placeholder?.remove();
    // Let the animation loop see it was stopped, so no frame callback leaks
    // into the next test through the shared fastRaf batch.
    flushFrame();
    splash.remove();
    vi.restoreAllMocks();
  });

  it('isBootSplashCovering follows the splash: present, fading, gone', () => {
    expect(isBootSplashCovering()).toBe(true);
    splash.classList.add('fade-out');
    expect(isBootSplashCovering()).toBe(false);
    splash.remove();
    expect(isBootSplashCovering()).toBe(false);
  });

  it('draws nothing while the splash covers the app', () => {
    attach();
    flushFrame();
    flushFrame();
    expect(draws).not.toHaveBeenCalled();
    expect(container.querySelector('canvas')).not.toBeNull();
  });

  it('starts drawing on the first frame after the splash starts to fade', () => {
    attach();
    flushFrame();
    expect(draws).not.toHaveBeenCalled();

    splash.classList.add('fade-out');
    flushFrame();
    expect(draws).toHaveBeenCalledTimes(1);
    flushFrame();
    expect(draws).toHaveBeenCalledTimes(2);
  });

  it('a skeleton the list replaced under the splash goes away at once, unseen', () => {
    attach();
    placeholder.detach(5);
    flushFrame();
    expect(draws).not.toHaveBeenCalled();
    expect(container.querySelector('canvas')).toBeNull();
    expect(removed).toBe(1);
  });

  it('with animations off, draws its one static frame once the splash lifts', () => {
    vi.mocked(liteMode.isAvailable).mockReturnValue(false);
    attach();
    flushFrame();
    expect(draws).not.toHaveBeenCalled();

    splash.classList.add('fade-out');
    flushFrame();
    expect(draws).toHaveBeenCalledTimes(1);
    flushFrame();
    expect(draws).toHaveBeenCalledTimes(1);
  });

  it('without a splash it draws from attach on, as before', () => {
    splash.remove();
    attach();
    expect(draws).toHaveBeenCalledTimes(1);
    flushFrame();
    expect(draws).toHaveBeenCalledTimes(2);
  });
});

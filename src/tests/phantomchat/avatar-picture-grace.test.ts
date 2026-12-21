import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// A contact's kind-0 picture comes from a Blossom host, and every chat row
// awaits its avatar before a page of rows replaces the loading skeleton. A
// slow host must not hold the row past the grace period (ghost chat list).
let decode: {done: (width: number) => void};

vi.mock('@helpers/dom/renderImageFromUrl', () => ({
  renderImageFromUrlPromise: (img: HTMLImageElement) => new Promise<void>((resolve) => {
    decode = {done: (width) => {
      Object.defineProperty(img, 'naturalWidth', {value: width});
      resolve();
    }};
  })
}));

import {paintPeerPicture, PEER_PICTURE_GRACE_MS} from '@lib/phantomchat/peer-picture';

describe('paintPeerPicture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The fallback (sigil) render resolves when the test says so, like the real
  // contact-prefs read + dicebear decode.
  function start(fallbackMs = 0) {
    const img = document.createElement('img');
    const sigil = document.createElement('img');
    const painted: HTMLElement[] = [];
    let result: boolean | 'pending' = 'pending';
    paintPeerPicture(img, 'https://nostr.download/a.png', true, (el) => painted.push(el), async() => {
      if(fallbackMs) await new Promise((r) => setTimeout(r, fallbackMs));
      return () => painted.push(sigil);
    }).then((r) => result = r);
    return {img, sigil, painted, result: () => result};
  }

  it('paints the sigil, not ghosts, when the host is slower than the grace period', async() => {
    const {sigil, painted, result} = start();
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS - 1);
    expect(result()).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(result()).toBe(true);
    expect(painted).toEqual([sigil]);
  });

  it('paints a late picture over the sigil once it decodes', async() => {
    const {img, sigil, painted} = start();
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS * 10);
    decode.done(64);
    await vi.advanceTimersByTimeAsync(0);
    expect(painted).toEqual([sigil, img]);
  });

  it('keeps a picture that lands while the sigil is still rendering', async() => {
    const {img, painted, result} = start(400);
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS + 70);
    decode.done(64);
    await vi.advanceTimersByTimeAsync(400);
    expect(result()).toBe(true);
    expect(painted).toEqual([img]);
  });

  it('never paints a late picture that fails to decode', async() => {
    const {sigil, painted} = start();
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS * 10);
    decode.done(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(painted).toEqual([sigil]);
  });

  it('uses a picture that decodes inside the grace period directly', async() => {
    const {img, painted, result} = start();
    await vi.advanceTimersByTimeAsync(20);
    decode.done(64);
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS);
    expect(result()).toBe(true);
    expect(painted).toEqual([img]);
  });

  it('falls back to the sigil when the picture fails inside the grace period', async() => {
    const {sigil, painted} = start();
    decode.done(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(painted).toEqual([sigil]);
  });
});

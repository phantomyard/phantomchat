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

import {loadPeerPicture, PEER_PICTURE_GRACE_MS} from '@lib/phantomchat/peer-picture';

describe('loadPeerPicture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function start() {
    const onLate = vi.fn();
    let result: boolean | undefined | 'pending' = 'pending';
    loadPeerPicture(document.createElement('img'), 'https://nostr.download/a.png', true, onLate)
    .then((r) => result = r);
    return {onLate, result: () => result};
  }

  it('answers "still loading" when the host is slower than the grace period', async() => {
    const {result, onLate} = start();
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS - 1);
    expect(result()).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(result()).toBeUndefined();
    expect(onLate).not.toHaveBeenCalled();
  });

  it('hands a late picture to onLate once it decodes', async() => {
    const {onLate} = start();
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS * 10);
    decode.done(64);
    await vi.advanceTimersByTimeAsync(0);
    expect(onLate).toHaveBeenCalledOnce();
  });

  it('never calls onLate for a late picture that fails to decode', async() => {
    const {onLate} = start();
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS * 10);
    decode.done(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(onLate).not.toHaveBeenCalled();
  });

  it('uses a picture that decodes inside the grace period directly', async() => {
    const {result, onLate} = start();
    await vi.advanceTimersByTimeAsync(20);
    decode.done(64);
    await vi.advanceTimersByTimeAsync(0);
    expect(result()).toBe(true);
    await vi.advanceTimersByTimeAsync(PEER_PICTURE_GRACE_MS);
    expect(onLate).not.toHaveBeenCalled();
  });

  it('reports a picture that fails inside the grace period as failed', async() => {
    const {result} = start();
    decode.done(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(result()).toBe(false);
  });
});

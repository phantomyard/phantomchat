import {describe, it, expect, beforeEach, vi, afterEach} from 'vitest';
import {
  markChatListReady,
  whenChatListReady,
  resetChatListReady,
  READY_SIGNALS,
  READY_TIMEOUT_MS,
  whenBootSettled,
  SPLASH_FADE_MS,
  SETTLE_IDLE_TIMEOUT_MS
} from '@lib/phantomchat/phantomchat-ready-gate';

describe('phantomchat-ready-gate (#217 cold-start paint gate, local-first)', () => {
  beforeEach(() => {
    resetChatListReady();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetChatListReady();
  });

  it('waits on local readiness only — no network signal can hold the splash', () => {
    // 'read-state' (the cross-device relay settle) used to be a second signal:
    // every boot paid a relay round trip plus the reconcile, and a dead or
    // captive network the whole bound. Sync now converges behind the list.
    expect([...READY_SIGNALS]).toEqual(['previews']);
  });

  it('stays pending until the chat list is ready, then resolves every waiter', async() => {
    let first = false;
    let second = false;
    const gateA = whenChatListReady().then(() => { first = true; });
    const gateB = whenChatListReady().then(() => { second = true; });

    await Promise.resolve();
    expect(first).toBe(false);
    expect(second).toBe(false);

    markChatListReady('previews');
    await Promise.all([gateA, gateB]);
    expect(first).toBe(true);
    expect(second).toBe(true);
  });

  it('resolves immediately once the signal already landed', async() => {
    markChatListReady('previews');
    await expect(whenChatListReady()).resolves.toBeUndefined();
  });

  it('repeated signals are no-ops (the paint watcher and the refresh both mark)', async() => {
    markChatListReady('previews');
    markChatListReady('previews');
    await expect(whenChatListReady()).resolves.toBeUndefined();
  });

  it('breaks the hold on its own timeout so stuck local work can never wedge the UI', async() => {
    vi.useFakeTimers();
    const gate = whenChatListReady();
    let ready = false;
    void gate.then(() => { ready = true; });

    vi.advanceTimersByTime(READY_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(ready).toBe(false);

    vi.advanceTimersByTime(1);
    await gate;
    expect(ready).toBe(true);
  });

  it('keeps the bound short: the hold is local work, not a relay wait', () => {
    expect(READY_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });

  it('honours an explicit timeout argument', async() => {
    vi.useFakeTimers();
    const gate = whenChatListReady(50);
    let ready = false;
    void gate.then(() => { ready = true; });
    vi.advanceTimersByTime(50);
    await gate;
    expect(ready).toBe(true);
  });

  describe('whenBootSettled — deferred launch work', () => {
    const flush = async() => {
      for(let i = 0; i < 5; i++) await Promise.resolve();
    };

    afterEach(() => {
      delete (globalThis as any).requestIdleCallback;
    });

    it('waits for the list, then the splash fade, then an idle moment', async() => {
      vi.useFakeTimers();
      const idle: Array<() => void> = [];
      const requested: Array<{timeout: number}> = [];
      (globalThis as any).requestIdleCallback = (cb: () => void, opts: {timeout: number}) => {
        idle.push(cb);
        requested.push(opts);
        return idle.length;
      };
      let settled = false;
      void whenBootSettled().then(() => { settled = true; });

      await flush();
      expect(settled).toBe(false); // list not up yet

      markChatListReady('previews');
      await flush();
      vi.advanceTimersByTime(SPLASH_FADE_MS - 1);
      await flush();
      expect(settled).toBe(false); // splash still fading
      expect(idle).toHaveLength(0);

      vi.advanceTimersByTime(1);
      await flush();
      expect(idle).toHaveLength(1); // now asks for an idle moment, bounded
      expect(requested[0].timeout).toBe(SETTLE_IDLE_TIMEOUT_MS);
      expect(settled).toBe(false);

      idle[0]();
      await flush();
      expect(settled).toBe(true);
    });

    it('settles even if the list never reports ready (gate cap) and without requestIdleCallback', async() => {
      vi.useFakeTimers();
      let settled = false;
      void whenBootSettled().then(() => { settled = true; });
      vi.advanceTimersByTime(READY_TIMEOUT_MS);
      await flush();
      expect(settled).toBe(false);
      vi.advanceTimersByTime(SPLASH_FADE_MS);
      await flush();
      expect(settled).toBe(true);
    });
  });

  it('resolves pending waiters on reset (logout) instead of hanging them', async() => {
    const gate = whenChatListReady();
    resetChatListReady();
    await gate; // must not hang
    // And the gate is fresh afterwards: it waits for the signal again.
    let ready = false;
    void whenChatListReady().then(() => { ready = true; });
    await Promise.resolve();
    expect(ready).toBe(false);
    markChatListReady('previews');
    await Promise.resolve();
    expect(ready).toBe(true);
  });
});

/**
 * Tests for NIP-42 relay AUTH + publish read-back verification (issue #130,
 * mirror of phantombot #370).
 *
 * Covers:
 *  - answering an ["AUTH", challenge] frame with a signed kind-22242 event
 *  - retrying publishes rejected with `auth-required:` after the handshake
 *  - giving up (loudly) after one retry
 *  - read-back verification confirming an ACK'd event was actually stored
 *  - read-back warning naming the relay when the event never landed
 *  - ephemeral events skipping read-back
 *  - re-authentication after reconnect (challenge is per-connection)
 */

import '../setup';
import {NostrRelay, NOSTR_KIND_AUTH, NostrEvent, LIVE_REARM_BASE_MS, LIVE_REARM_MAX_MS} from '@lib/phantomchat/nostr-relay';
import {generateSecretKey, getPublicKey, finalizeEvent, verifyEvent} from 'nostr-tools/pure';
import {bytesToHex} from 'nostr-tools/utils';

// Track last created WebSocket instance for test inspection
let lastMockWs: MockWebSocket | null = null;

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  sentMessages: string[] = [];
  url: string;

  constructor(url: string) {
    this.url = url;
    setTimeout(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.(new Event('open'));
    }, 10);
    lastMockWs = this;
  }

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new CloseEvent('close'));
  }

  simulateMessage(message: unknown): void {
    this.onmessage?.(new MessageEvent('message', {data: JSON.stringify(message)}));
  }
}

(global as any).WebSocket = MockWebSocket;

const RELAY_URL = 'wss://auth-test.relay';
const testPriv = generateSecretKey();
const testPubHex = getPublicKey(testPriv);

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/** A relay with identity wired in, connected against the mock socket. */
async function makeConnectedRelay(): Promise<{relay: NostrRelay; ws: MockWebSocket}> {
  const relay = new NostrRelay(RELAY_URL);
  (relay as any).privateKey = new Uint8Array(testPriv);
  (relay as any).publicKey = testPubHex;
  relay.connect();
  await sleep(30); // let the mock onopen fire
  const ws = lastMockWs;
  if(!ws) throw new Error('mock ws not created');
  return {relay, ws};
}

function sentFrames(ws: MockWebSocket, type: string): unknown[][] {
  return ws.sentMessages
    .map(m => JSON.parse(m))
    .filter(m => Array.isArray(m) && m[0] === type);
}

function makeStoredEvent(content = 'test'): NostrEvent {
  return finalizeEvent({
    kind: 1059,
    created_at: Math.floor(Date.now() / 1000),
    tags: [],
    content,
  }, testPriv) as NostrEvent;
}

describe('NIP-42 AUTH (issue #130)', () => {
  test('answers an AUTH challenge with a signed kind-22242 event scoped to the relay', async () => {
    const {ws} = await makeConnectedRelay();

    ws.simulateMessage(['AUTH', 'challenge-abc']);

    const authFrames = sentFrames(ws, 'AUTH');
    expect(authFrames.length).toBe(1);
    const authEvent = authFrames[0][1] as NostrEvent & {id: string; sig: string};
    expect(authEvent.kind).toBe(NOSTR_KIND_AUTH);
    expect(authEvent.tags).toContainEqual(['relay', RELAY_URL]);
    expect(authEvent.tags).toContainEqual(['challenge', 'challenge-abc']);
    expect(verifyEvent(authEvent as any)).toBe(true);
    expect(authEvent.pubkey).toBe(testPubHex);
  });

  test('warns and does not answer AUTH when no identity is loaded', async () => {
    const relay = new NostrRelay(RELAY_URL);
    const warns: unknown[][] = [];
    (relay as any).log.warn = (...args: unknown[]) => warns.push(args);
    relay.connect();
    await sleep(30);
    const ws = lastMockWs!;

    ws.simulateMessage(['AUTH', 'challenge-abc']);

    expect(sentFrames(ws, 'AUTH').length).toBe(0);
    expect(warns.length).toBe(1);
  });

  test('retries an auth-required rejected publish after the AUTH handshake', async () => {
    const {relay, ws} = await makeConnectedRelay();
    const event = makeStoredEvent();

    relay.publishRawEvent(event);
    expect(sentFrames(ws, 'EVENT').length).toBe(1);

    // Relay rejects: needs auth first.
    ws.simulateMessage(['OK', event.id, false, 'auth-required: we only accept events from authenticated users']);
    // Relay then challenges (nostr-rs-relay sends AUTH at connect; either order works).
    ws.simulateMessage(['AUTH', 'challenge-xyz']);

    expect(sentFrames(ws, 'AUTH').length).toBe(1);
    const eventFrames = sentFrames(ws, 'EVENT');
    expect(eventFrames.length).toBe(2); // original + retry
    expect((eventFrames[1][1] as NostrEvent).id).toBe(event.id);
  });

  test('retries immediately when already authed on this connection', async () => {
    const {relay, ws} = await makeConnectedRelay();

    ws.simulateMessage(['AUTH', 'challenge-1']);
    expect(sentFrames(ws, 'AUTH').length).toBe(1);

    const event = makeStoredEvent();
    relay.publishRawEvent(event);
    ws.simulateMessage(['OK', event.id, false, 'auth-required: still want auth']);

    // No second challenge needed — the queued publish retries immediately.
    expect(sentFrames(ws, 'EVENT').length).toBe(2);
  });

  test('gives up after one retry — a second auth-required rejection does not loop', async () => {
    const {relay, ws} = await makeConnectedRelay();
    const warns: unknown[][] = [];
    const origWarn = (relay as any).log.warn.bind((relay as any).log);
    (relay as any).log.warn = (...args: unknown[]) => {
      warns.push(args);
      origWarn(...args);
    };

    const event = makeStoredEvent();
    relay.publishRawEvent(event);
    ws.simulateMessage(['OK', event.id, false, 'auth-required: need auth']);
    ws.simulateMessage(['AUTH', 'challenge-1']);
    expect(sentFrames(ws, 'EVENT').length).toBe(2); // retried once

    // Relay rejects AGAIN — must not requeue.
    ws.simulateMessage(['OK', event.id, false, 'auth-required: still no']);
    expect(sentFrames(ws, 'EVENT').length).toBe(2);
    expect(warns.some(w => String(w[0]).includes('giving up'))).toBe(true);
  });

  test('re-authenticates after reconnect (challenge is per-connection)', async () => {
    const {relay, ws} = await makeConnectedRelay();

    ws.simulateMessage(['AUTH', 'challenge-conn-1']);
    expect(sentFrames(ws, 'AUTH').length).toBe(1);

    // Simulate a dropped socket and a fresh dial.
    ws.readyState = MockWebSocket.CLOSED;
    (relay as any).connectionState = 'disconnected';
    relay.connect();
    await sleep(30);
    const ws2 = lastMockWs!;
    expect(ws2).not.toBe(ws);

    ws2.simulateMessage(['AUTH', 'challenge-conn-2']);
    const authFrames = sentFrames(ws2, 'AUTH');
    expect(authFrames.length).toBe(1);
    expect((authFrames[0][1] as NostrEvent).tags).toContainEqual(['challenge', 'challenge-conn-2']);
  });
});

describe('publish read-back verification (issue #130)', () => {
  test('resolves true when the relay returns the published event', async () => {
    const {relay, ws} = await makeConnectedRelay();
    const event = makeStoredEvent('readback-ok');

    const verifyPromise = relay.verifyStored(event, {settleMs: 5, timeoutMs: 500});
    await sleep(20); // let the REQ go out

    const reqs = sentFrames(ws, 'REQ');
    expect(reqs.length).toBe(1);
    const [, subId, filter] = reqs[0] as [string, string, {ids: string[]}];
    expect(filter.ids).toEqual([event.id]);

    // Relay answers: event found, then EOSE.
    ws.simulateMessage(['EVENT', subId, event]);
    ws.simulateMessage(['EOSE', subId]);

    await expect(verifyPromise).resolves.toBe(true);
  });

  test('warns naming the relay when an ACKed event is never stored', async () => {
    const {relay, ws} = await makeConnectedRelay();
    const warns: unknown[][] = [];
    const origWarn = (relay as any).log.warn.bind((relay as any).log);
    (relay as any).log.warn = (...args: unknown[]) => {
      warns.push(args);
      origWarn(...args);
    };
    const event = makeStoredEvent('readback-missing');

    const verifyPromise = relay.verifyStored(event, {settleMs: 5, timeoutMs: 100});
    await expect(verifyPromise).resolves.toBe(false);

    // The read-back REQ still went out.
    expect(sentFrames(ws, 'REQ').length).toBe(1);
    const dropWarn = warns.find(w => String(w[0]).includes('NOT confirmed stored'));
    expect(dropWarn).toBeDefined();
    expect(dropWarn).toContain(RELAY_URL);
  });

  test('skips ephemeral events (kinds 20000–29999) — relays do not store them', async () => {
    const {relay, ws} = await makeConnectedRelay();
    const typingEvent = {
      kind: 20001,
      id: bytesToHex(generateSecretKey()),
    };

    const result = await relay.verifyStored(typingEvent, {settleMs: 5, timeoutMs: 100});

    expect(result).toBe(true);
    expect(sentFrames(ws, 'REQ').length).toBe(0);
  });

  test('read-back runs for live publishes (fire-and-forget, no throw)', async () => {
    const {relay, ws} = await makeConnectedRelay();
    (relay as any).readBackSettleMs = 5;
    (relay as any).readBackTimeoutMs = 100;

    const event = makeStoredEvent('readback-live');
    relay.publishRawEvent(event);

    await sleep(30);
    const reqs = sentFrames(ws, 'REQ');
    expect(reqs.length).toBe(1);
    const [, , filter] = reqs[0] as [string, string, {ids: string[]}];
    expect(filter.ids).toEqual([event.id]);
  });
});

// A read denied before AUTH is not an empty history: NIP-42 relays terminate
// that REQ with CLOSED, and the original filter must be issued again.
describe('NIP-42 authenticated reads', () => {
  function answerAuth(ws: MockWebSocket, accepted = true): void {
    ws.simulateMessage(['AUTH', 'read-challenge']);
    const auth = sentFrames(ws, 'AUTH').at(-1)![1] as NostrEvent;
    ws.simulateMessage(['OK', auth.id, accepted, accepted ? '' : 'restricted: denied']);
  }

  test.each(['before', 'after'])('retries a raw query closed %s AUTH acceptance, preserving its filter', async(order) => {
    const {relay, ws} = await makeConnectedRelay();
    const filter = {kinds: [30078], '#d': ['catalog'], limit: 3};
    const pending = relay.queryRawEvents(filter);
    const id = sentFrames(ws, 'REQ')[0][1] as string;
    if(order === 'after') answerAuth(ws);
    ws.simulateMessage(['CLOSED', id, order === 'before' ? 'ERROR: auth-required: requested filter requires authentication' : 'auth-required: authenticate']);
    if(order === 'before') {
      expect(sentFrames(ws, 'REQ')).toHaveLength(1);
      ws.simulateMessage(['AUTH', 'read-challenge']);
      expect(sentFrames(ws, 'REQ')).toHaveLength(1);
      const auth = sentFrames(ws, 'AUTH').at(-1)![1] as NostrEvent;
      ws.simulateMessage(['OK', auth.id, true, '']);
    }
    expect(sentFrames(ws, 'REQ')).toEqual([['REQ', id, filter], ['REQ', id, filter]]);
    const event = makeStoredEvent();
    ws.simulateMessage(['EVENT', id, event]);
    ws.simulateMessage(['EOSE', id]);
    expect(await pending).toEqual([JSON.parse(JSON.stringify(event))]);
    relay.disconnect();
  });

  test('recovers the live subscription without replacing its readiness waiter', async() => {
    const {relay, ws} = await makeConnectedRelay();
    relay.subscribeMessages();
    const ready = relay.whenSubscribed(500);
    const request = sentFrames(ws, 'REQ')[0];
    ws.simulateMessage(['CLOSED', request[1], 'auth-required: authenticate']);
    answerAuth(ws);
    expect(sentFrames(ws, 'REQ')).toEqual([request, request]);
    ws.simulateMessage(['EOSE', request[1]]);
    expect(await ready).toBe(true);
    relay.disconnect();
  });

  test('does not retry after rejected or unrelated authentication acknowledgments', async() => {
    const {relay, ws} = await makeConnectedRelay();
    relay.subscribeMessages();
    const id = sentFrames(ws, 'REQ')[0][1];
    ws.simulateMessage(['CLOSED', id, 'auth-required: authenticate']);
    answerAuth(ws, false);
    ws.simulateMessage(['OK', 'unrelated', true, '']);
    expect(sentFrames(ws, 'REQ')).toHaveLength(1);
    relay.disconnect();
  });

  test('never loops on a second rejection or retries permanent access failures', async() => {
    const {relay, ws} = await makeConnectedRelay();
    relay.subscribeMessages();
    const id = sentFrames(ws, 'REQ')[0][1];
    ws.simulateMessage(['CLOSED', id, 'auth-required: authenticate']);
    answerAuth(ws);
    ws.simulateMessage(['CLOSED', id, 'auth-required: still denied']);
    answerAuth(ws);
    expect(sentFrames(ws, 'REQ')).toHaveLength(2);
    relay.disconnect();
    const next = await makeConnectedRelay();
    next.relay.subscribeMessages();
    next.ws.simulateMessage(['CLOSED', sentFrames(next.ws, 'REQ')[0][1], 'restricted: denied']);
    answerAuth(next.ws);
    expect(sentFrames(next.ws, 'REQ')).toHaveLength(1);
    next.relay.disconnect();
  });

  test.each([
    ['a second auth-required', ['auth-required: still denied'], true],
    ['a non-auth CLOSED', ['error: shutting down'], false]
  ])('re-arms the live subscription after %s on an open socket', async(_label, [reason], authFirst) => {
    const {relay, ws} = await makeConnectedRelay();
    vi.useFakeTimers();
    try {
      relay.subscribeMessages();
      const request = sentFrames(ws, 'REQ')[0];
      if(authFirst) {
        ws.simulateMessage(['CLOSED', request[1], 'auth-required: authenticate']);
        answerAuth(ws);
      }
      const before = sentFrames(ws, 'REQ').length;
      ws.simulateMessage(['CLOSED', request[1], reason]);
      expect(sentFrames(ws, 'REQ')).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(LIVE_REARM_BASE_MS);
      const reqs = sentFrames(ws, 'REQ');
      expect(reqs).toHaveLength(before + 1);
      expect(reqs.at(-1)![2]).toEqual(request[2]);
      // The fresh REQ is live again and gets its own auth retry.
      ws.simulateMessage(['CLOSED', reqs.at(-1)![1], 'auth-required: authenticate']);
      answerAuth(ws);
      expect(sentFrames(ws, 'REQ')).toHaveLength(before + 2);
    } finally {
      relay.disconnect();
      vi.useRealTimers();
    }
  });

  test('backs off re-arms and resets the backoff on EOSE', async() => {
    const {relay, ws} = await makeConnectedRelay();
    vi.useFakeTimers();
    try {
      relay.subscribeMessages();
      ws.simulateMessage(['CLOSED', sentFrames(ws, 'REQ')[0][1], 'error: busy']);
      await vi.advanceTimersByTimeAsync(LIVE_REARM_BASE_MS);
      expect(sentFrames(ws, 'REQ')).toHaveLength(2);
      ws.simulateMessage(['CLOSED', sentFrames(ws, 'REQ')[1][1], 'error: busy']);
      await vi.advanceTimersByTimeAsync(LIVE_REARM_BASE_MS);
      expect(sentFrames(ws, 'REQ')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(LIVE_REARM_BASE_MS);
      expect(sentFrames(ws, 'REQ')).toHaveLength(3);
      ws.simulateMessage(['EOSE', sentFrames(ws, 'REQ')[2][1]]);
      ws.simulateMessage(['CLOSED', sentFrames(ws, 'REQ')[2][1], 'error: busy']);
      await vi.advanceTimersByTimeAsync(LIVE_REARM_BASE_MS);
      expect(sentFrames(ws, 'REQ')).toHaveLength(4);
    } finally {
      relay.disconnect();
      vi.useRealTimers();
    }
  });

  test('a rejected AUTH re-arms the parked live REQ and signs the next challenge afresh', async() => {
    const {relay, ws} = await makeConnectedRelay();
    vi.useFakeTimers();
    try {
      relay.subscribeMessages();
      ws.simulateMessage(['CLOSED', sentFrames(ws, 'REQ')[0][1], 'auth-required: authenticate']);
      answerAuth(ws, false);
      expect(sentFrames(ws, 'REQ')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(LIVE_REARM_BASE_MS);
      expect(sentFrames(ws, 'REQ')).toHaveLength(2);
      // strfry re-sends the SAME challenge string; we must answer it again.
      ws.simulateMessage(['CLOSED', sentFrames(ws, 'REQ')[1][1], 'auth-required: authenticate']);
      answerAuth(ws);
      expect(sentFrames(ws, 'AUTH')).toHaveLength(2);
      expect(sentFrames(ws, 'REQ')).toHaveLength(3);
    } finally {
      relay.disconnect();
      vi.useRealTimers();
    }
  });

  test.each([
    ['unsubscribeMessages', (r: NostrRelay) => r.unsubscribeMessages()],
    ['disconnect', (r: NostrRelay) => r.disconnect()],
    ['clearIdentity', (r: NostrRelay) => r.clearIdentity()]
  ])('a pending re-arm never fires after %s alone', async(_label, teardown) => {
    const {relay, ws} = await makeConnectedRelay();
    vi.useFakeTimers();
    try {
      relay.subscribeMessages();
      ws.simulateMessage(['CLOSED', sentFrames(ws, 'REQ')[0][1], 'error: busy']);
      teardown(relay);
      await vi.advanceTimersByTimeAsync(LIVE_REARM_MAX_MS);
      expect(sentFrames(ws, 'REQ')).toHaveLength(1);
      expect(relay.pendingSubscribe).toBe(false);
    } finally {
      relay.disconnect();
      vi.useRealTimers();
    }
  });

  test('a reconnect after unsubscribe during backoff does not re-subscribe', async() => {
    const {relay, ws} = await makeConnectedRelay();
    vi.useFakeTimers();
    try {
      relay.subscribeMessages();
      const live = sentFrames(ws, 'REQ')[0];
      const liveReqs = (socket: MockWebSocket) =>
        sentFrames(socket, 'REQ').filter((f) => JSON.stringify(f[2]) === JSON.stringify(live[2]));
      ws.simulateMessage(['CLOSED', live[1], 'error: busy']);
      relay.unsubscribeMessages();
      ws.close();
      await vi.advanceTimersByTimeAsync(LIVE_REARM_MAX_MS);
      expect(lastMockWs).not.toBe(ws); // the reconnect really happened
      expect(liveReqs(lastMockWs)).toHaveLength(0);
      expect(liveReqs(ws)).toHaveLength(1);
    } finally {
      relay.disconnect();
      vi.useRealTimers();
    }
  });

  test('a rejected AUTH that arrives BEFORE the auth-required CLOSED still re-arms', async() => {
    const {relay, ws} = await makeConnectedRelay();
    vi.useFakeTimers();
    try {
      relay.subscribeMessages();
      answerAuth(ws, false);
      ws.simulateMessage(['CLOSED', sentFrames(ws, 'REQ')[0][1], 'auth-required: authenticate']);
      expect(sentFrames(ws, 'REQ')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(LIVE_REARM_BASE_MS);
      expect(sentFrames(ws, 'REQ')).toHaveLength(2);
      // The fresh REQ draws the challenge again; an accepted AUTH recovers it.
      ws.simulateMessage(['CLOSED', sentFrames(ws, 'REQ')[1][1], 'auth-required: authenticate']);
      answerAuth(ws);
      expect(sentFrames(ws, 'AUTH')).toHaveLength(2);
      expect(sentFrames(ws, 'REQ')).toHaveLength(3);
    } finally {
      relay.disconnect();
      vi.useRealTimers();
    }
  });

  test('completed reads cannot be replayed by a late CLOSED and AUTH', async() => {
    const {relay, ws} = await makeConnectedRelay();
    const pending = relay.queryRawEvents({kinds: [30078]});
    const id = sentFrames(ws, 'REQ')[0][1];
    ws.simulateMessage(['EOSE', id]);
    await pending;
    ws.simulateMessage(['CLOSED', id, 'auth-required: late']);
    answerAuth(ws);
    expect(sentFrames(ws, 'REQ')).toHaveLength(1);
    relay.disconnect();
  });

  test('discarded identity requests cannot be replayed under the next account', async() => {
    const {relay, ws} = await makeConnectedRelay();
    relay.subscribeMessages();
    const old = sentFrames(ws, 'REQ')[0];
    ws.simulateMessage(['CLOSED', old[1], 'auth-required: authenticate']);
    const key = generateSecretKey();
    relay.setIdentity({publicKey: getPublicKey(key), privateKey: key});
    answerAuth(ws);
    const reqs = sentFrames(ws, 'REQ');
    expect(reqs).toHaveLength(2);
    expect((reqs[1][2] as Record<string, unknown>)['#p']).toEqual([getPublicKey(key)]);
    relay.disconnect();
  });

  test('retries paginated history without reporting an unauthenticated empty range', async() => {
    const {relay, ws} = await makeConnectedRelay();
    const pending = relay.getMessagesPaged();
    const request = sentFrames(ws, 'REQ')[0];
    ws.simulateMessage(['CLOSED', request[1], 'auth-required: authenticate']);
    answerAuth(ws);
    expect(sentFrames(ws, 'REQ')).toEqual([request, request]);
    ws.simulateMessage(['EOSE', request[1]]);
    expect((await pending).outcome).toBe('exhausted');
    relay.disconnect();
  });

  test('timed-out requests are never resurrected by later authentication', async() => {
    const {relay, ws} = await makeConnectedRelay();
    vi.useFakeTimers();
    try {
      const pending = relay.queryRawEvents({kinds: [30078]});
      const id = sentFrames(ws, 'REQ')[0][1];
      ws.simulateMessage(['CLOSED', id, 'auth-required: authenticate']);
      await vi.advanceTimersByTimeAsync(10001);
      expect(await pending).toEqual([]);
      answerAuth(ws);
      expect(sentFrames(ws, 'REQ')).toHaveLength(1);
    } finally {
      relay.disconnect();
      vi.useRealTimers();
    }
  });


  test('answers a repeated challenge once and preserves its successful authentication', async() => {
    const {relay, ws} = await makeConnectedRelay();
    relay.subscribeMessages();
    const id = sentFrames(ws, 'REQ')[0][1];
    answerAuth(ws);
    ws.simulateMessage(['AUTH', 'read-challenge']);
    expect(sentFrames(ws, 'AUTH')).toHaveLength(1);
    const auth = sentFrames(ws, 'AUTH')[0][1] as NostrEvent;
    ws.simulateMessage(['OK', auth.id, false, 'error: already authenticated']);
    ws.simulateMessage(['CLOSED', id, 'ERROR: auth-required: requested filter requires authentication']);
    expect(sentFrames(ws, 'REQ')).toHaveLength(2);
    relay.disconnect();
  });

});

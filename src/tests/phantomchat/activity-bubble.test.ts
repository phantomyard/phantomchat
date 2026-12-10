// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import {describe, it, expect, beforeEach, vi} from 'vitest';
import {finalizeEvent, generateSecretKey, getPublicKey} from 'nostr-tools/pure';
import {getConversationKey, nip44Encrypt} from '@lib/phantomchat/nostr-crypto';
import {activitySummary, lineGlyph, parseActivityPayload, NOSTR_KIND_ACTIVITY, type ActivityPayload} from '@lib/phantomchat/activity/wire';
import {ActivityStore, LIVE_STALE_MS} from '@lib/phantomchat/activity/store';
import {PhantomChatActivityReceive} from '@lib/phantomchat/activity/receive';
import {mountActivityBubble} from '@lib/phantomchat/activity/ui';

const payload = (over: Partial<ActivityPayload> = {}): ActivityPayload => ({
  v: 1, id: 't1', seq: 1, done: false,
  lines: [{k: 'tool', t: 'Running a command'}, {k: 'decision', t: 'hold prod'}],
  steps: 1, decisions: 1, ms: 4200,
  ...over
});

describe('activity wire', () => {
  it('parses a valid payload and rejects off-contract ones', () => {
    expect(parseActivityPayload(JSON.stringify(payload()))).toEqual(payload());
    expect(parseActivityPayload('nope')).toBeUndefined();
    expect(parseActivityPayload(JSON.stringify({...payload(), v: 2}))).toBeUndefined();
    expect(parseActivityPayload(JSON.stringify({...payload(), id: ''}))).toBeUndefined();
    expect(parseActivityPayload(JSON.stringify({...payload(), steps: -1}))).toBeUndefined();
  });

  it('drops unknown line kinds and clips long lines and long lists', () => {
    const p = parseActivityPayload(JSON.stringify(payload({
      lines: [
        {k: 'evil', t: 'x'} as any,
        ...Array.from({length: 20}, (_, i) => ({k: 'tool' as const, t: `step ${i} ${'y'.repeat(300)}`}))
      ]
    })))!;
    expect(p.lines).toHaveLength(12);
    expect(p.lines.every((l) => l.k === 'tool' && l.t.length <= 140)).toBe(true);
  });

  it('summarises', () => {
    expect(activitySummary({steps: 4, decisions: 1, ms: 12_000})).toBe('4 steps · 1 decision · 12s');
    expect(activitySummary({steps: 1, decisions: 0, ms: 95_000})).toBe('1 step · 1m 35s');
    expect(lineGlyph('tool', false)).toBe('⟳');
    expect(lineGlyph('tool', true)).toBe('✓');
  });
});

describe('activity store', () => {
  it('ignores older seq and never reopens a finished turn', () => {
    const s = new ActivityStore();
    expect(s.apply(5, 'a', payload({seq: 2}))).toBe(true);
    expect(s.apply(5, 'a', payload({seq: 1}))).toBe(false);
    expect(s.apply(5, 'a', payload({seq: 3, done: true}))).toBe(true);
    // Done removes the bubble at once (no summary), and stays closed.
    expect(s.get(5)).toBeUndefined();
    expect(s.apply(5, 'a', payload({seq: 4, done: false}))).toBe(false);
    expect(s.get(5)).toBeUndefined();
    // A new turn replaces it.
    expect(s.apply(5, 'a', payload({id: 't2', seq: 1}))).toBe(true);
    expect(s.get(5)!.payload.id).toBe('t2');
  });

  it('a late event from a replaced turn never brings it back', () => {
    const s = new ActivityStore();
    expect(s.apply(5, 'a', payload({id: 't1', seq: 1}), 100)).toBe(true);
    expect(s.apply(5, 'a', payload({id: 't2', seq: 1}), 110)).toBe(true);
    // Delayed t1 update, even with a higher seq and a fresh timestamp: retired.
    expect(s.apply(5, 'a', payload({id: 't1', seq: 9}), 120)).toBe(false);
    expect(s.apply(5, 'a', payload({id: 't1', seq: 9, done: true}), 120)).toBe(false);
    expect(s.get(5)!.payload.id).toBe('t2');
    // An unseen older turn (created before the drawn one) is dropped as well.
    expect(s.apply(5, 'a', payload({id: 't0', seq: 5}), 105)).toBe(false);
    expect(s.get(5)!.payload.id).toBe('t2');
    // Retirement survives the bubble expiring.
    s.clear(5);
    expect(s.apply(5, 'a', payload({id: 't1', seq: 10}), 130)).toBe(false);
    // A newer turn still replaces normally.
    expect(s.apply(5, 'a', payload({id: 't3', seq: 1}), 130)).toBe(true);
  });

  it('a finished turn never clears another author\'s live bubble', () => {
    const s = new ActivityStore();
    expect(s.apply(5, 'a', payload({id: 'a1', seq: 1}), 100)).toBe(true);
    expect(s.apply(5, 'b', payload({id: 'b1', seq: 1}), 110)).toBe(true);
    expect(s.apply(5, 'a', payload({id: 'a1', seq: 2, done: true}), 120)).toBe(true);
    expect(s.get(5)?.payload.id).toBe('b1');
  });

  it('a turn finishing in one chat does not block the same phantom in another chat', () => {
    const s = new ActivityStore();
    expect(s.apply(5, 'a', payload({id: 'group-turn', seq: 1}), 100)).toBe(true);
    expect(s.apply(6, 'a', payload({id: 'dm-turn', seq: 1, done: true}), 120)).toBe(true);
    expect(s.apply(5, 'a', payload({id: 'group-turn', seq: 2}), 110)).toBe(true);
    expect(s.get(5)?.payload.seq).toBe(2);
    // An unseen turn in chat 5 is not held back by chat 6's floor either.
    expect(s.apply(5, 'b', payload({id: 'x', seq: 1}), 115)).toBe(true);
  });

  it('expires a silent live turn; a finished turn leaves nothing behind', () => {
    let now = 1_000;
    const s = new ActivityStore(() => now);
    s.apply(1, 'a', payload());
    s.apply(2, 'a', payload({done: true}));
    expect(s.get(2)).toBeUndefined();
    now += LIVE_STALE_MS - 1;
    expect(s.get(1)).toBeDefined();
    now += 2;
    expect(s.get(1)).toBeUndefined();
  });

  it('after a turn finishes, a late event from an older unseen turn stays out', () => {
    const s = new ActivityStore();
    expect(s.apply(5, 'a', payload({id: 't2', seq: 1}), 110)).toBe(true);
    expect(s.apply(5, 'a', payload({id: 't2', seq: 2, done: true}), 120)).toBe(true);
    expect(s.apply(5, 'a', payload({id: 't1', seq: 3}), 105)).toBe(false);
    expect(s.get(5)).toBeUndefined();
    // The next real turn still shows.
    expect(s.apply(5, 'a', payload({id: 't3', seq: 1}), 130)).toBe(true);
  });
});

describe('activity receive', () => {
  const ourSk = generateSecretKey();
  const ourHex = getPublicKey(ourSk);
  const botSk = generateSecretKey();
  const botHex = getPublicKey(botSk);

  const event = (content: string, tags: string[][] = [['p', ourHex]], sk = botSk) => finalizeEvent({
    kind: NOSTR_KIND_ACTIVITY,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content
  }, sk);
  const enc = (p: unknown) => nip44Encrypt(JSON.stringify(p), getConversationKey(botSk, ourHex));

  let store: ActivityStore;
  let rx: PhantomChatActivityReceive;
  beforeEach(() => {
    store = new ActivityStore();
    rx = new PhantomChatActivityReceive(store);
    rx.setOwnPubkey(ourHex);
    rx.setPeerResolver(async() => 77);
    rx.setGroupResolver(async() => -99);
  });

  it('decrypts a DM update into the sender chat', async() => {
    expect(await rx.onActivity(event(enc(payload())) as any, ourSk)).toBe(77);
    expect(store.get(77)!.payload.lines[1]).toEqual({k: 'decision', t: 'hold prod'});
  });

  it('routes a group update into the group chat', async() => {
    expect(await rx.onActivity(event(enc(payload()), [['group', 'g1'], ['p', ourHex]]) as any, ourSk)).toBe(-99);
  });

  it('drops tampered, unaddressed, stale and plaintext events', async() => {
    const good = event(enc(payload())) as any;
    expect(await rx.onActivity({...good, content: good.content.slice(0, -4) + 'AAAA'}, ourSk)).toBeUndefined();
    expect(await rx.onActivity(event(enc(payload()), [['p', 'c'.repeat(64)]]) as any, ourSk)).toBeUndefined();
    expect(await rx.onActivity({...good, created_at: good.created_at - 120}, ourSk)).toBeUndefined();
    expect(await rx.onActivity(event(JSON.stringify(payload())) as any, ourSk)).toBeUndefined();
    expect(store.get(77)).toBeUndefined();
  });

  it('cannot be forged by a third party: content encrypted by someone else does not decrypt', async() => {
    const mallorySk = generateSecretKey();
    const forged = nip44Encrypt(JSON.stringify(payload()), getConversationKey(mallorySk, ourHex));
    // Signed by the bot key but encrypted by Mallory: the shared key differs.
    expect(await rx.onActivity(event(forged) as any, ourSk)).toBeUndefined();
  });
});

describe('activity bubble UI', () => {
  const mkHost = () => {
    const list = document.createElement('div');
    list.className = 'bubbles-inner';
    list.append(document.createElement('section'));
    return {list, host: {list: () => list}};
  };

  it('renders inline as the last row, shows the last three lines, expands on tap, leaves when done', () => {
    vi.useFakeTimers();
    const store = new ActivityStore();
    const {list, host} = mkHost();
    let peer = 1;
    const dispose = mountActivityBubble(host, () => peer, undefined, store);
    expect(list.querySelector('.phantom-activity')).toBeNull();

    const lines = [
      {k: 'note' as const, t: 'Checking the pipeline'},
      {k: 'tool' as const, t: 'Running a command', n: 2},
      {k: 'decision' as const, t: 'hold prod'},
      {k: 'tool' as const, t: 'Reading app.ts'}
    ];
    store.apply(1, 'a', payload({lines, steps: 3}));
    const el = list.querySelector('.phantom-activity') as HTMLElement;
    expect(el.hidden).toBe(false);
    expect(list.lastElementChild).toBe(el);
    const rows = () => [...el.querySelectorAll('.phantom-activity-line')].map((r) => r.textContent);
    expect(rows()).toEqual(['⟳Running a command ×2', '◆Decided: hold prod', '⟳Reading app.ts']);
    const head = el.querySelector('.phantom-activity-head') as HTMLButtonElement;
    expect(head.textContent).toBe('Working… ▸ +1');
    head.click();
    expect(rows()).toHaveLength(4);

    // Done: gone from the list, no summary row left behind.
    store.apply(1, 'a', payload({lines, steps: 3, seq: 2, done: true, ms: 12_000}));
    expect(list.querySelector('.phantom-activity')).toBeNull();

    // Another chat shows nothing.
    peer = 2;
    store.apply(1, 'a', payload({id: 't9', lines, seq: 1}));
    dispose();
    expect(list.querySelector('.phantom-activity')).toBeNull();
    vi.useRealTimers();
  });

  it('stays the last row when the chat appends messages, and follows a chat switch', async() => {
    const store = new ActivityStore();
    let list = document.createElement('div');
    const host = {list: () => list};
    mountActivityBubble(host, () => 1, undefined, store);
    store.apply(1, 'a', payload({lines: [{k: 'tool', t: 'Reading app.ts'}]}));
    list.append(document.createElement('section'));
    await Promise.resolve();
    expect(list.lastElementChild?.className).toBe('phantom-activity');

    list = document.createElement('div');
    store.apply(1, 'a', payload({seq: 2, lines: [{k: 'tool', t: 'Reading b.ts'}]}));
    expect(list.lastElementChild?.className).toBe('phantom-activity');
  });

  it('keeps the chat pinned to the bottom only when it already was', () => {
    const store = new ActivityStore();
    const {host} = mkHost();
    let atBottom = true;
    const scrollToBottom = vi.fn();
    mountActivityBubble({...host, isAtBottom: () => atBottom, scrollToBottom}, () => 1, undefined, store);
    store.apply(1, 'a', payload({lines: [{k: 'tool', t: 'a'}]}));
    expect(scrollToBottom).toHaveBeenCalledTimes(1);
    atBottom = false;
    store.apply(1, 'a', payload({seq: 2, lines: [{k: 'tool', t: 'b'}]}));
    expect(scrollToBottom).toHaveBeenCalledTimes(1);
  });

  it('never interprets line text as HTML', () => {
    const store = new ActivityStore();
    const {list, host} = mkHost();
    mountActivityBubble(host, () => 1, undefined, store);
    store.apply(1, 'a', payload({lines: [{k: 'note', t: '<img src=x onerror=alert(1)>'}]}));
    expect(list.querySelector('img')).toBeNull();
  });
});

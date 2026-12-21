/**
 * A group's "created the group" service row must sort before every message of
 * its own second.
 *
 * mids are `timestamp * 1e6 + slot`. The create row used the legacy hash slot
 * (anything in 0..999_999), so a first message sent in the same second as the
 * create (its slot is `ms * 1000 + hash % 1000`) sorted BELOW the create row
 * about half the time: the chat list kept "created the group" as the preview
 * and the chat showed the create after the message (the flaky tail of
 * e2e-chatlist-typing-contrast). The create row now takes millisecond slot 0.
 */

import '../setup';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {StoredMessage} from '@lib/phantomchat/message-store';

const saved: StoredMessage[] = [];

vi.mock('@lib/phantomchat/message-store', () => ({
  getMessageStore: () => ({
    saveMessage: async(row: StoredMessage) => { saved.push(row); }
  })
}));

import {PhantomChatBridge} from '@lib/phantomchat/phantomchat-bridge';
import {writeGroupCreateServiceMessage} from '@lib/phantomchat/group-service-messages';

const SECOND = 1_765_000_000;
const ADMIN = 'a'.repeat(64);

const createRow = (groupId: string) => writeGroupCreateServiceMessage({
  groupId,
  peerId: -1234,
  timestamp: SECOND,
  adminPubkey: ADMIN,
  title: 'Group',
  isOutgoing: true
});

describe('group create service row ordering', () => {
  beforeEach(() => {
    saved.length = 0;
  });

  it('keeps the create row in its own second, in the lowest millisecond slot', async() => {
    for(let i = 0; i < 50; i++) {
      const {mid} = await createRow(`group-${i}`);
      expect(Math.floor(mid / 1_000_000)).toBe(SECOND);
      expect(mid % 1_000_000).toBeLessThan(1000);
    }
  });

  it('sorts before a message sent later in the same second, whatever the ids hash to', async() => {
    const bridge = PhantomChatBridge.getInstance();
    for(let i = 0; i < 50; i++) {
      const {mid: createMid} = await createRow(`group-${i}`);
      const eventId = i.toString(16).padStart(2, '0').repeat(32);
      // The earliest a real message can follow the create: one millisecond on.
      const messageMid = await bridge.mapEventIdToMid(eventId, SECOND, 1);
      expect(messageMid).toBeGreaterThan(createMid);
    }
  });

  it('stores the row under the mid it returns', async() => {
    const {mid, eventId} = await createRow('group-stored');
    expect(saved).toHaveLength(1);
    expect(saved[0].mid).toBe(mid);
    expect(saved[0].eventId).toBe(eventId);
    expect(saved[0].serviceType).toBe('chatCreate');
  });
});

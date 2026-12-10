/**
 * Activity bubble receiver: kind-20002 (NIP-16 ephemeral) events → the store.
 *
 * Same checks as the typing receiver (phantomchat-typing-receive.ts): addressed
 * to us, not from us, near-now, signature valid. Then the content is NIP-44
 * decrypted with the key we share with its author, so only the author can
 * have written it, and parsed against the contract (wire.ts). Anything that
 * fails is dropped silently: this is a progress hint, never a message.
 */
import {verifyEvent} from 'nostr-tools/pure';
import {getConversationKey, nip44Decrypt} from '../nostr-crypto';
import {PhantomChatPeerMapper} from '../phantomchat-peer-mapper';
import {groupIdToPeerId} from '../group-types';
import {intendedGroupKind} from '../group-class-reconcile';
import type {GroupKind} from '../group-types';
import {getGroupStore} from '../group-store';
import {activityStore, type ActivityStore} from './store';
import {NOSTR_KIND_ACTIVITY, parseActivityPayload} from './wire';

/** Drop events whose created_at is older than this (seconds). */
const STALE_SECONDS = 30;

interface NostrEventLite {
  id: string;
  kind: number;
  pubkey: string;
  created_at: number;
  tags: any[][];
  content: string;
  sig?: string;
}

type PeerResolver = (pubkey: string) => Promise<number>;
type GroupResolver = (groupId: string) => Promise<number>;

export class PhantomChatActivityReceive {
  private ownPubkey = '';
  private mapper = new PhantomChatPeerMapper();
  private resolver: PeerResolver = (pubkey) => this.mapper.mapPubkey(pubkey);
  private groupResolver: GroupResolver = async(groupId) => {
    let kind: GroupKind | undefined;
    try {
      const record = await getGroupStore().get(groupId);
      if(record) kind = intendedGroupKind(record);
    } catch{
      // store unavailable — use the classic class
    }
    return groupIdToPeerId(groupId, kind ?? 'group');
  };
  private verify = (event: NostrEventLite): boolean => {
    try {
      return verifyEvent(event as any);
    } catch{
      return false;
    }
  };

  constructor(private store: ActivityStore = activityStore) {}

  setOwnPubkey(pk: string) { this.ownPubkey = pk; }
  /** Test seams. */
  setPeerResolver(r: PeerResolver) { this.resolver = r; }
  setGroupResolver(r: GroupResolver) { this.groupResolver = r; }
  setSignatureVerifier(v: (e: NostrEventLite) => boolean) { this.verify = v; }

  /** Returns the chat peerId the update landed in, or undefined if dropped. */
  async onActivity(event: NostrEventLite, ourSecretKey: Uint8Array | undefined): Promise<number | undefined> {
    if(event.kind !== NOSTR_KIND_ACTIVITY || !ourSecretKey) return;
    if(this.ownPubkey && event.pubkey === this.ownPubkey) return;
    const pTags = event.tags.filter((t) => t[0] === 'p');
    if(this.ownPubkey && !pTags.some((t) => t[1] === this.ownPubkey)) return;
    if(Math.floor(Date.now() / 1000) - event.created_at > STALE_SECONDS) return;
    if(!this.verify(event)) return;

    let payload;
    try {
      payload = parseActivityPayload(nip44Decrypt(event.content, getConversationKey(ourSecretKey, event.pubkey)));
    } catch{
      return;
    }
    if(!payload) return;

    let peerId: number;
    try {
      const groupTag = event.tags.find((t) => t[0] === 'group' && typeof t[1] === 'string' && t[1].length > 0);
      peerId = groupTag ? await this.groupResolver(groupTag[1]) : await this.resolver(event.pubkey);
    } catch{
      return;
    }
    return this.store.apply(peerId, event.pubkey, payload, event.created_at) ? peerId : undefined;
  }
}

export const phantomchatActivityReceive = new PhantomChatActivityReceive();

/*
 * PhantomChat.chat — the chat header's Update pill for a phantom that is behind
 * its phantombot release ring. Decision logic: lib/phantomchat/phantom-update.ts.
 */

import rootScope from '@lib/rootScope';
import {i18n} from '@lib/langPack';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import type ListenerSetter from '@helpers/listenerSetter';
import {isP2PPeerId} from '@lib/phantomchat/bridge-invariants';
import {isGroupPeer} from '@lib/phantomchat/group-types';
import {getPubkey} from '@lib/phantomchat/virtual-peers-db';
import {loadCachedPeerProfile, refreshPeerProfileFromRelays} from '@lib/phantomchat/peer-profile-cache';
import {resolveContactKindForPeer} from '@lib/phantomchat/contact-kind';
import {
  getLatestPhantombotVersions,
  isUpdatePending,
  markUpdatePending,
  PENDING_MS,
  phantombotBlock,
  shouldShowUpdatePill
} from '@lib/phantomchat/phantom-update';

/** Re-read the profile after an /update: a restart usually takes a minute or two. */
const RECHECK_AFTER_MS = [60_000, 180_000, 600_000, PENDING_MS + 5_000];

export default class PhantomUpdatePill {
  public readonly element: HTMLButtonElement;
  private peerId: PeerId;
  private pubkey: string | null = null;
  private generation = 0;
  private timers: number[] = [];

  constructor(
    listenerSetter: ListenerSetter,
    private send: (peerId: PeerId, text: string) => void
  ) {
    const el = this.element = document.createElement('button');
    el.type = 'button';
    el.classList.add('phantom-update-pill', 'hide');
    el.append(i18n('PhantomUpdate.Pill'));
    el.title = i18n('PhantomUpdate.Title').textContent || '';
    attachClickEvent(el, (e) => {
      e.stopPropagation();
      this.press();
    }, {listenerSetter});

    listenerSetter.add(rootScope)('phantomchat_peer_profile_updated', ({pubkey}) => {
      if(pubkey && pubkey === this.pubkey) void this.refresh();
    });
  }

  public async setPeerId(peerId: PeerId): Promise<void> {
    const generation = ++this.generation;
    this.clearTimers();
    this.peerId = peerId;
    this.pubkey = null;
    this.toggle(false);
    const id = Number(peerId);
    if(!isP2PPeerId(id) || isGroupPeer(id)) return;
    let pubkey: string | null = null;
    try {
      pubkey = await getPubkey(id);
    } catch{}
    if(generation !== this.generation || !pubkey) return;
    this.pubkey = pubkey;
    await this.refresh();
  }

  private async refresh(): Promise<void> {
    const generation = this.generation;
    const pubkey = this.pubkey;
    if(!pubkey) return;
    try {
      const profile = loadCachedPeerProfile(pubkey)?.profile ?? null;
      const [{kind}, latest] = await Promise.all([
        resolveContactKindForPeer(pubkey, false),
        getLatestPhantombotVersions()
      ]);
      if(generation !== this.generation) return;
      this.toggle(shouldShowUpdatePill({
        isPhantom: kind === 'phantom',
        isProvider: kind === 'provider',
        profile,
        botHex: pubkey,
        ownPubkey: (window as {__phantomchatOwnPubkey?: string}).__phantomchatOwnPubkey,
        latest,
        pending: isUpdatePending(pubkey, profile)
      }));
    } catch{
      if(generation === this.generation) this.toggle(false);
    }
  }

  private press(): void {
    const pubkey = this.pubkey;
    if(!pubkey || this.element.classList.contains('hide')) return;
    const version = phantombotBlock(loadCachedPeerProfile(pubkey)?.profile)?.version;
    markUpdatePending(pubkey, typeof version === 'string' ? version : null);
    this.toggle(false);
    this.send(this.peerId, '/update');
    const peerId = this.peerId;
    const generation = this.generation;
    this.timers = RECHECK_AFTER_MS.map((ms) => window.setTimeout(() => {
      if(generation !== this.generation) return;
      void refreshPeerProfileFromRelays(pubkey, peerId, {force: true}).then(() => this.refresh());
    }, ms));
  }

  private toggle(show: boolean): void {
    this.element.classList.toggle('hide', !show);
  }

  private clearTimers(): void {
    this.timers.forEach((t) => clearTimeout(t));
    this.timers = [];
  }
}

/*
 * PhantomChat.chat — the Update pill for a phantom that is behind its
 * phantombot release ring, in the chat header, on Contacts rows and on chat
 * list rows. Decision
 * logic: lib/phantomchat/phantom-update.ts.
 */

import rootScope from '@lib/rootScope';
import {i18n} from '@lib/langPack';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import {ROW_CONTROL_ATTRIBUTE} from '@helpers/dom/rowControl';
import type ListenerSetter from '@helpers/listenerSetter';
import {isP2PPeerId} from '@lib/phantomchat/bridge-invariants';
import {isGroupPeer} from '@lib/phantomchat/group-types';
import {getPubkey} from '@lib/phantomchat/virtual-peers-db';
import type {NostrProfile} from '@lib/phantomchat/nostr-profile';
import {loadCachedPeerProfile, refreshPeerProfileFromRelays} from '@lib/phantomchat/peer-profile-cache';
import {resolveContactKindForPeer} from '@lib/phantomchat/contact-kind';
import {
  getLatestPhantombotVersions,
  hydrateUpdateCaches,
  isUpdatePending,
  LATEST_TTL_MS,
  markUpdatePending,
  onLatestVersionsChanged,
  PENDING_MS,
  phantombotBlock,
  shouldShowUpdatePill
} from '@lib/phantomchat/phantom-update';

/** Re-read the profile after an /update: a restart usually takes a minute or two. */
const RECHECK_AFTER_MS = [60_000, 180_000, 600_000, PENDING_MS + 5_000];

/**
 * Every live pill, so a press hides the same phantom's pill everywhere it is
 * mounted (header, Contacts row, chat-list row) at once, and one profile
 * listener serves them all. Pills leave in destroy().
 */
const livePills = new Set<PhantomUpdatePill>();

/**
 * Profiles the pills have read, so a row mounting again while the list
 * scrolls never goes back to the profile cache's storage (AGENTS.md rule 5).
 * The profile-updated event carries the new profile and refreshes it.
 */
const profileMemo = new Map<string, NostrProfile | null>();

/**
 * Stale-profile re-reads, ONE chain per phantom however many pills show it.
 * A pill's first re-read can be swallowed by the profile cache's 5-minute
 * per-pubkey cooldown (another consumer just queried) or return the same old
 * profile, and nothing else would ask again: so while any mounted pill still
 * says "outdated", re-read once more after the cooldown has certainly
 * expired, at most STALE_RETRY_MAX times. Never forced, so the cache's
 * cooldown and in-flight dedup still hold. Cancelled when no pill for that
 * phantom is showing (it came current, was pressed, or every pill unmounted).
 */
const STALE_RETRY_MS = 5 * 60_000 + 5_000;
const STALE_RETRY_MAX = 6;
const staleRetries = new Map<string, {timer: number | null, left: number}>();

function outdatedPillShown(pubkey: string): PhantomUpdatePill | undefined {
  for(const pill of livePills) {
    if(pill.currentPubkey === pubkey && pill.isShown) return pill;
  }
}

function requestStaleReread(pubkey: string, peerId: PeerId): void {
  void refreshPeerProfileFromRelays(pubkey, peerId).catch(() => {});
  if(!staleRetries.has(pubkey)) scheduleStaleRetry(pubkey, STALE_RETRY_MAX);
}

function scheduleStaleRetry(pubkey: string, left: number): void {
  const entry = {timer: null as number | null, left};
  staleRetries.set(pubkey, entry);
  // Out of retries: keep the entry so remounts in the meantime don't restart
  // the chain; it goes when the last pill for this phantom hides.
  if(left <= 0) return;
  entry.timer = window.setTimeout(() => {
    entry.timer = null;
    if(staleRetries.get(pubkey) !== entry) return;
    const pill = outdatedPillShown(pubkey);
    if(!pill) {
      staleRetries.delete(pubkey);
      return;
    }
    void refreshPeerProfileFromRelays(pubkey, pill.currentPeerId).catch(() => {}).then(() => {
      if(staleRetries.get(pubkey) !== entry) return;
      if(outdatedPillShown(pubkey)) scheduleStaleRetry(pubkey, left - 1);
      else staleRetries.delete(pubkey);
    });
  }, STALE_RETRY_MS);
}

function cancelStaleRetryIfUnused(pubkey: string | null): void {
  if(!pubkey || outdatedPillShown(pubkey)) return;
  const entry = staleRetries.get(pubkey);
  if(!entry) return;
  if(entry.timer !== null) clearTimeout(entry.timer);
  staleRetries.delete(pubkey);
}

let profileListening = false;
let stopLatestListening: (() => void) | null = null;
function listenForProfiles(): void {
  if(profileListening) return;
  profileListening = true;
  rootScope.addEventListener('phantomchat_peer_profile_updated', ({pubkey, profile}) => {
    if(!pubkey) return;
    profileMemo.set(pubkey, profile ?? null);
    livePills.forEach((pill) => pill.onProfileUpdated(pubkey));
  });
  // A new release: every pill re-judges, not only the ones mounted after it.
  stopLatestListening = onLatestVersionsChanged(() => livePills.forEach((pill) => pill.onLatestChanged()));
}

/**
 * While any pill is mounted, ask for the newest release once per cache
 * lifetime. The answer comes from memory until it expires, so this is at most
 * one GitHub fetch an hour; a changed answer re-judges every pill. Without it
 * a chat-list row left on screen never learns of a release unless a header or
 * the Contacts tab happens to fetch one.
 */
const LATEST_POLL_MS = LATEST_TTL_MS + 5_000;
let latestPoll: number | null = null;
function syncLatestPoll(): void {
  if(livePills.size && latestPoll === null) {
    latestPoll = window.setInterval((): void => {
      void getLatestPhantombotVersions().catch((): void => {});
    }, LATEST_POLL_MS);
  } else if(!livePills.size && latestPoll !== null) {
    clearInterval(latestPoll);
    latestPoll = null;
  }
}

function cachedProfile(pubkey: string): NostrProfile | null {
  if(!profileMemo.has(pubkey)) profileMemo.set(pubkey, loadCachedPeerProfile(pubkey)?.profile ?? null);
  return profileMemo.get(pubkey);
}

export default class PhantomUpdatePill {
  public readonly element: HTMLButtonElement;
  private peerId: PeerId;
  private pubkey: string | null = null;
  private generation = 0;
  private timers: number[] = [];

  /**
   * Every pill is marked as a row control, so a dialog list does not open the
   * row or cancel the click (helpers/dom/rowControl). The pill never stops
   * mousedown itself: the click helper records the mousedown target at
   * document level to tell a click from a drag. `inList` only styles it and
   * keeps the click listener on the element, so it goes with the row.
   */
  constructor(
    listenerSetter: ListenerSetter,
    private send: (peerId: PeerId, text: string) => void,
    options: {inList?: boolean} = {}
  ) {
    const el = this.element = document.createElement('button');
    el.type = 'button';
    el.classList.add('phantom-update-pill', 'hide');
    el.setAttribute(ROW_CONTROL_ATTRIBUTE, '');
    if(options.inList) el.classList.add('is-in-list');
    el.append(i18n('PhantomUpdate.Pill'));
    el.title = i18n('PhantomUpdate.Title').textContent || '';
    // List rows: an element-local listener goes with the row, nothing piles up
    // in the tab's ListenerSetter across list rebuilds.
    attachClickEvent(el, (e) => {
      // The row is an <a>: keep the press from following or bubbling to it.
      e.preventDefault();
      e.stopPropagation();
      this.press();
    }, {listenerSetter: options.inList ? undefined : listenerSetter});
    livePills.add(this);
    listenForProfiles();
    syncLatestPoll();
  }

  public get currentPubkey(): string | null {
    return this.pubkey;
  }

  public get currentPeerId(): PeerId {
    return this.peerId;
  }

  public get isShown(): boolean {
    return !this.element.classList.contains('hide');
  }

  public onProfileUpdated(pubkey: string | undefined): void {
    if(pubkey && pubkey === this.pubkey) void this.refresh();
  }

  public onLatestChanged(): void {
    if(this.pubkey) void this.refresh();
  }

  /** Stop the post-/update re-reads (the row or header went away). */
  public destroy(): void {
    ++this.generation;
    this.clearTimers();
    livePills.delete(this);
    syncLatestPoll();
    cancelStaleRetryIfUnused(this.pubkey);
  }

  public async setPeerId(peerId: PeerId): Promise<void> {
    const generation = ++this.generation;
    this.clearTimers();
    this.peerId = peerId;
    this.toggle(false);
    this.pubkey = null;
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
      await hydrateUpdateCaches();
      if(generation !== this.generation) return;
      const profile = cachedProfile(pubkey);
      const [{kind}, latest] = await Promise.all([
        resolveContactKindForPeer(pubkey, false),
        getLatestPhantombotVersions()
      ]);
      if(generation !== this.generation) return;
      const show = shouldShowUpdatePill({
        isPhantom: kind === 'phantom',
        isProvider: kind === 'provider',
        profile,
        botHex: pubkey,
        ownPubkey: (window as {__phantomchatOwnPubkey?: string}).__phantomchatOwnPubkey,
        latest,
        pending: isUpdatePending(pubkey, profile)
      });
      this.toggle(show);
      // The saved profile says "outdated", but it may simply be old: the
      // phantom could have updated and republished since we last read it
      // (chat-list rows otherwise only re-read it when the chat is opened).
      // Re-read it from the relays; a newer profile fires
      // phantomchat_peer_profile_updated and this pill re-judges itself.
      // Not forced, so the profile cache's per-pubkey cooldown (5 min) and
      // in-flight dedup hold: at most one relay query per phantom per 5 min,
      // however many rows and headers show it. That first read can be
      // swallowed by the cooldown, so a shared, bounded retry follows it.
      if(show) requestStaleReread(pubkey, this.peerId);
    } catch{
      if(generation === this.generation) this.toggle(false);
    }
  }

  private press(): void {
    const pubkey = this.pubkey;
    if(!pubkey || this.element.classList.contains('hide')) return;
    const profile = cachedProfile(pubkey);
    // Another pill for this phantom (header, Contacts, chat list) may have
    // sent /update already: the shared pending state is the one gate.
    if(isUpdatePending(pubkey, profile)) {
      this.toggle(false);
      return;
    }
    const version = phantombotBlock(profile)?.version;
    markUpdatePending(pubkey, typeof version === 'string' ? version : null);
    livePills.forEach((pill) => {
      if(pill.pubkey === pubkey) pill.toggle(false);
    });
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
    if(!show) cancelStaleRetryIfUnused(this.pubkey);
  }

  private clearTimers(): void {
    this.timers.forEach((t) => clearTimeout(t));
    this.timers = [];
  }
}

/**
 * Give a chat-list row the Update pill. Humans, groups, sessions, threads,
 * other people's phantoms and current phantoms keep it hidden (the same
 * decision as the header). Returns the teardown for the row's destroy hook.
 */
export function mountChatListUpdatePill(
  peerId: PeerId,
  subtitleEl: HTMLElement,
  send: (peerId: PeerId, text: string) => void
): () => void {
  const id = Number(peerId);
  if(!isP2PPeerId(id) || isGroupPeer(id)) return () => {};
  const pill = new PhantomUpdatePill(undefined, send, {inList: true});
  subtitleEl.append(pill.element);
  void pill.setPeerId(peerId);
  return () => {
    pill.destroy();
    pill.element.remove();
  };
}

export function _resetPillsForTests(): void {
  livePills.clear();
  syncLatestPoll();
  profileMemo.clear();
  staleRetries.forEach((e) => e.timer !== null && clearTimeout(e.timer));
  staleRetries.clear();
  profileListening = false;
  stopLatestListening?.();
  stopLatestListening = null;
}

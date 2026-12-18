/**
 * Pressing the Update pill (components/chat/phantomUpdatePill.ts) with the
 * REAL click helper (helpers/dom/clickEvent) and trusted events, inside a
 * list wired like AppDialogsManager.setListClickListener (capture-phase
 * mousedown opens the row, capture-phase click cancels the link, both skip
 * row controls — helpers/dom/rowControl). Also: every pill of one phantom
 * shares the pending state, so a second pill never sends a second /update.
 */
import {beforeEach, describe, expect, it, vi} from 'vitest';
import PhantomUpdatePill, {_resetPillsForTests} from '@components/chat/phantomUpdatePill';
import {isRowControlTarget} from '@helpers/dom/rowControl';
import cancelEvent from '@helpers/dom/cancelEvent';
import {_resetLatestForTests} from '@lib/phantomchat/phantom-update';
import ListenerSetter from '@helpers/listenerSetter';
import {CLICK_EVENT_NAME} from '@helpers/dom/clickEvent';

const h = vi.hoisted(() => ({
  listeners: [] as Array<(e: {pubkey: string, profile?: unknown}) => void>,
  loads: 0
}));

const BOT = 'a'.repeat(64);
const ME = 'b'.repeat(64);
const ME_TAG = 'e9ec79c428f250ea029f18bd4edb9c61e5a77912d6b63e3fbd2c583fd8ca7dc1';
const PEER = 1000000000000001;

vi.mock('@environment/touchSupport', () => ({default: false}));
vi.mock('@lib/rootScope', () => ({default: {
  addEventListener: (_name: string, cb: (e: {pubkey: string}) => void) => h.listeners.push(cb)
}}));
vi.mock('@lib/langPack', () => ({i18n: (key: string) => {
  const span = document.createElement('span');
  span.textContent = key;
  return span;
}}));
vi.mock('@lib/phantomchat/bridge-invariants', () => ({isP2PPeerId: () => true}));
vi.mock('@lib/phantomchat/group-types', () => ({isGroupPeer: () => false}));
vi.mock('@lib/phantomchat/virtual-peers-db', () => ({getPubkey: async() => BOT}));
vi.mock('@lib/phantomchat/contact-kind', () => ({resolveContactKindForPeer: async() => ({kind: 'phantom'})}));
vi.mock('@lib/phantomchat/peer-profile-cache', () => ({
  loadCachedPeerProfile: () => {
    h.loads++;
    return {profile: {name: 'Kai', bot: true, phantombot: {version: '1.1.537', channel: 'stable', principals: [ME_TAG]}}};
  },
  refreshPeerProfileFromRelays: async() => {}
}));
vi.mock('@lib/phantomchat/phantom-update', async(orig) => ({
  ...(await orig<typeof import('@lib/phantomchat/phantom-update')>()),
  getLatestPhantombotVersions: async() => ({stable: '1.1.540', preview: '1.1.540'})
}));

const settle = () => new Promise((r) => setTimeout(r, 20));

/** A Contacts-style row pill (sidebarLeft/tabs/contacts.ts mounts it this way). */
function mountRowPill(peerId: PeerId, subtitleEl: HTMLElement, send: (peerId: PeerId, text: string) => void): () => void {
  const pill = new PhantomUpdatePill(undefined, send, {inList: true});
  subtitleEl.append(pill.element);
  void pill.setPeerId(peerId);
  return () => {
    pill.destroy();
    pill.element.remove();
  };
}

const IMPL = (o: object) => (o as any)[Object.getOwnPropertySymbols(o).find((s) => String(s) === 'Symbol(impl)')];

/**
 * Dispatch a TRUSTED mouse event, as a real pointer would. dispatchEvent()
 * always resets isTrusted, so this goes through jsdom's own internal
 * dispatch, the path its user-agent events (fireAnEvent) take.
 */
function fireTrusted(target: EventTarget, type: string): void {
  const e = new MouseEvent(type, {bubbles: true, cancelable: true, button: 0});
  const impl = IMPL(e);
  impl.isTrusted = true;
  IMPL(target)._dispatch(impl);
}

/** A real pointer press: mousedown then click on the same target. */
function pressLikeAUser(target: Element): void {
  fireTrusted(target, 'mousedown');
  fireTrusted(target, 'mouseup');
  fireTrusted(target, 'click');
}

/** A dialog list wired like setListClickListener: both listeners capture-phase. */
function dialogList() {
  const list = document.createElement('ul');
  const row = document.createElement('a');
  const subtitle = document.createElement('div');
  row.append(subtitle);
  list.append(row);
  document.body.append(list);
  const openRow = vi.fn();
  list.addEventListener('mousedown', (e) => {
    if(e.button !== 0 || isRowControlTarget(e.target)) return;
    openRow();
  }, {capture: true});
  list.addEventListener('click', (e) => {
    if(isRowControlTarget(e.target)) {
      if(e.button === 0) e.preventDefault();
      return;
    }
    if(e.button === 0) cancelEvent(e);
  }, {capture: true});
  return {list, row, subtitle, openRow};
}

describe('Update pill press with the real click helper', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    h.listeners.length = 0;
    h.loads = 0;
    _resetPillsForTests();
    _resetLatestForTests();
    localStorage.clear();
    (window as any).__phantomchatOwnPubkey = ME;
  });

  it('runs the desktop click path with trusted events', () => {
    expect(CLICK_EVENT_NAME).toBe('click');
    let seen: boolean;
    document.body.addEventListener('click', (e) => seen = e.isTrusted, {once: true});
    fireTrusted(document.body, 'click');
    expect(seen).toBe(true);
  });

  it('a trusted press on a list row pill sends /update once and does not open the row', async() => {
    const {subtitle, openRow} = dialogList();
    const send = vi.fn();
    const unmount = mountRowPill(PEER as PeerId, subtitle, send);
    await settle();
    const pill = subtitle.querySelector('.phantom-update-pill') as HTMLElement;
    expect(pill.classList.contains('hide')).toBe(false);

    pressLikeAUser(pill.firstElementChild);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(PEER, '/update');
    expect(openRow).not.toHaveBeenCalled();
    expect(pill.classList.contains('hide')).toBe(true);
    unmount();
  });

  it('a trusted press on a Contacts row pill sends /update and does not open the contact', async() => {
    const {subtitle, openRow} = dialogList();
    const send = vi.fn();
    const pill = new PhantomUpdatePill(undefined, send, {inList: true});
    subtitle.append(pill.element);
    await pill.setPeerId(PEER as PeerId);

    pressLikeAUser(pill.element);
    expect(send).toHaveBeenCalledTimes(1);
    expect(openRow).not.toHaveBeenCalled();
    pill.destroy();
  });

  it('the rest of the row still opens it', async() => {
    const {row, subtitle, openRow} = dialogList();
    const unmount = mountRowPill(PEER as PeerId, subtitle, vi.fn());
    await settle();
    fireTrusted(row, 'mousedown');
    expect(openRow).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('a drag that starts elsewhere and ends on the pill is not a press', async() => {
    const {row, subtitle} = dialogList();
    const send = vi.fn();
    const unmount = mountRowPill(PEER as PeerId, subtitle, send);
    await settle();
    fireTrusted(row, 'mousedown');
    fireTrusted(subtitle.querySelector('.phantom-update-pill'), 'click');
    expect(send).not.toHaveBeenCalled();
    unmount();
  });

  it('pressing one pill hides every pill of that phantom and never sends twice', async() => {
    const sendHeader = vi.fn();
    const header = new PhantomUpdatePill(new ListenerSetter(), sendHeader);
    document.body.append(header.element);
    const {subtitle} = dialogList();
    const sendRow = vi.fn();
    const unmount = mountRowPill(PEER as PeerId, subtitle, sendRow);
    await header.setPeerId(PEER as PeerId);
    await settle();
    const rowPill = subtitle.querySelector('.phantom-update-pill') as HTMLElement;
    expect(header.element.classList.contains('hide')).toBe(false);
    expect(rowPill.classList.contains('hide')).toBe(false);

    pressLikeAUser(header.element);
    expect(sendHeader).toHaveBeenCalledTimes(1);
    expect(rowPill.classList.contains('hide')).toBe(true);

    // Even a pill that is still showing (a refresh raced the press) checks the
    // shared pending state at the handoff.
    rowPill.classList.remove('hide');
    pressLikeAUser(rowPill);
    expect(sendRow).not.toHaveBeenCalled();
    expect(sendHeader).toHaveBeenCalledTimes(1);
    expect(rowPill.classList.contains('hide')).toBe(true);
    unmount();
    header.destroy();
  });

  it('rows mounting again while the list scrolls reuse the profile already read', async() => {
    for(let i = 0; i < 5; i++) {
      const {subtitle} = dialogList();
      const unmount = mountRowPill(PEER as PeerId, subtitle, vi.fn());
      await settle();
      unmount();
    }
    expect(h.loads).toBe(1);
    expect(h.listeners).toHaveLength(1);
  });

  it('AppDialogsManager skips row controls in both capture listeners', async() => {
    const {readFileSync} = await import('node:fs');
    const src = readFileSync('src/lib/appDialogsManager.ts', 'utf8');
    const md = src.indexOf('list.addEventListener(\'mousedown\'');
    const ck = src.indexOf('list.addEventListener(\'click\'');
    expect(src.slice(md, md + 200)).toContain('isRowControlTarget(e.target)');
    expect(src.slice(ck, ck + 500)).toContain('isRowControlTarget(e.target)');
    expect(src.slice(ck, ck + 500)).toMatch(/isRowControlTarget\(e\.target\)\) \{\s*if\(e\.button === 0\) e\.preventDefault\(\);\s*return;/);
  });
});

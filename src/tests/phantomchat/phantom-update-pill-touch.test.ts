/**
 * Touch mode (IS_TOUCH_SUPPORTED): the click helper fires the Update pill on
 * mousedown, so the browser's follow-up click is left over. The list's
 * capture-phase click guard must cancel the row link's navigation for a row
 * control, or the tap sends /update AND opens the chat behind the pill.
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

vi.mock('@environment/touchSupport', () => ({default: true}));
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
  row.href = '#peer-row';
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

describe('Update pill press in touch mode', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    h.listeners.length = 0;
    h.loads = 0;
    _resetPillsForTests();
    _resetLatestForTests();
    localStorage.clear();
    location.hash = '';
    (window as any).__phantomchatOwnPubkey = ME;
  });

  it('runs the touch click path', () => {
    expect(CLICK_EVENT_NAME).toBe('mousedown');
  });

  it('a tap on a list row pill sends /update once and does not follow the row link', async() => {
    const {subtitle, openRow} = dialogList();
    const send = vi.fn();
    const unmount = mountRowPill(PEER as PeerId, subtitle, send);
    await settle();
    const pill = subtitle.querySelector('.phantom-update-pill') as HTMLElement;
    expect(pill.classList.contains('hide')).toBe(false);

    let clickPrevented: boolean;
    document.addEventListener('click', (e) => clickPrevented = e.defaultPrevented, {once: true});
    pressLikeAUser(pill.firstElementChild);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(PEER, '/update');
    expect(openRow).not.toHaveBeenCalled();
    expect(clickPrevented).toBe(true);
    expect(location.hash).toBe('');
    unmount();
  });

  it('a tap on a Contacts row pill does not follow the row link', async() => {
    const {subtitle, openRow} = dialogList();
    const send = vi.fn();
    const pill = new PhantomUpdatePill(undefined, send, {inList: true});
    subtitle.append(pill.element);
    await pill.setPeerId(PEER as PeerId);

    let clickPrevented: boolean;
    document.addEventListener('click', (e) => clickPrevented = e.defaultPrevented, {once: true});
    pressLikeAUser(pill.element);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(openRow).not.toHaveBeenCalled();
    expect(clickPrevented).toBe(true);
    expect(location.hash).toBe('');
    pill.destroy();
  });

  it('a tap on the rest of the row still opens it', async() => {
    const {row, subtitle, openRow} = dialogList();
    const unmount = mountRowPill(PEER as PeerId, subtitle, vi.fn());
    await settle();
    fireTrusted(row, 'mousedown');
    expect(openRow).toHaveBeenCalledTimes(1);
    unmount();
  });
});

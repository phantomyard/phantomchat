/*
 * https://github.com/morethanwords/tweb
 * Copyright (C) 2019-2021 Eduard Kuzmenko
 * https://github.com/morethanwords/tweb/blob/master/LICENSE
 */

import {SliderSuperTab} from '@components/slider';
import appDialogsManager, {DIALOG_LIST_ELEMENT_TAG} from '@lib/appDialogsManager';
import InputSearch from '@components/inputSearch';
import {IS_MOBILE} from '@environment/userAgent';
import {canFocus} from '@helpers/dom/canFocus';
import windowSize from '@helpers/windowSize';
import ButtonCorner from '@components/buttonCorner';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import SortedUserList from '@components/sortedUserList';
import {getMiddleware} from '@helpers/middleware';
import replaceContent from '@helpers/dom/replaceContent';
import rootScope from '@lib/rootScope';
import {getAllMappings} from '@lib/phantomchat/virtual-peers-db';
import createContextMenu from '@helpers/dom/createContextMenu';
import findUpTag from '@helpers/dom/findUpTag';
import {i18n} from '@lib/langPack';
import {isP2PPeerId} from '@lib/phantomchat/bridge-invariants';
import {resolvePickPeerHook} from '@lib/phantomchat/session-pick-hook';
import {createContactsEmpty} from '@lib/phantomchat/contacts-empty';
import PhantomUpdatePill from '@components/chat/phantomUpdatePill';

// TODO: поиск по людям глобальный, если не нашло в контактах никого

export default class AppContactsTab extends SliderSuperTab {
  public static noSame = true;
  private inputSearch: InputSearch;
  private middlewareHelperLoad: ReturnType<typeof getMiddleware>;
  private sortedUserList: SortedUserList;
  private listsContainer: HTMLElement;
  /**
   * Session picker mode (2026-10-30): when set, a click on a contact hands
   * the peer here instead of opening a DM. Owned by the caller (sidebarLeft
   * .openNewSessionFlow), which creates the session group and navigates. A
   * `false` return from the row listener suppresses the default open-chat.
   *
   * It is PER OPEN, not per instance: `SliderSuperTab.open` runs `init` once
   * and then nulls it, while `createTab` hands back an existing instance when
   * one is up (`noSame`). A hook passed to `init` therefore either never
   * arrives (Contacts already open -> `+` in Sessions silently opened a DM) or
   * outlives its picker (a later normal open of Contacts created sessions
   * instead of opening chats). Set it with `setPickPeerHook` right before
   * `open()`, and let `onClose` drop it.
   */
  private onPickPeer?: (peerId: PeerId) => void;

  /** Update pills on the current list's rows (phantoms behind their ring). */
  private updatePills = new Map<PeerId, PhantomUpdatePill>();

  public setPickPeerHook(hook?: (peerId: PeerId) => void) {
    this.onPickPeer = hook;
  }

  public init(params?: {onPickPeer?: (peerId: PeerId) => void}) {
    // `open()` runs `init` with NO args on every fresh instance, so an
    // unconditional assign would null the hook set by `setPickPeerHook` one
    // line earlier — the first `+` in Sessions then opened a DM (Kai, #292
    // review at b21b342). Only a caller that passes params gets a say.
    this.onPickPeer = resolvePickPeerHook(this.onPickPeer, params);
    this.container.id = 'contacts-container';

    // this.list = appDialogsManager.createChatList(/* {avatarSize: 48, handheldsSize: 66} */);

    const btnAdd = ButtonCorner({icon: 'add', className: 'is-visible'});
    this.content.append(btnAdd);

    attachClickEvent(btnAdd, () => {
      void this.showAddContactPane();
    }, {listenerSetter: this.listenerSetter});

    this.inputSearch = new InputSearch({
      placeholder: 'Search',
      onChange: (value) => {
        // [PhantomChat.chat] Detect npub paste and open P2P chat
        if(value && value.trim().startsWith('npub1') && value.trim().length >= 60) {
          this.handleNpubInput(value.trim());
          return;
        }
        this.openContacts(value);
      }
    });

    this.listenerSetter.add(rootScope)('contacts_update', async(userId) => {
      const isContact = await this.managers.appUsersManager.isContact(userId);
      const peerId = userId.toPeerId();
      // The empty state has no list to add to: the first contact redraws it.
      if(this.showingEmpty) {
        if(isContact) this.openContacts();
        return;
      }
      if(isContact) this.addRow(this.sortedUserList, peerId);
      else this.deleteRow(peerId);
    });

    // One listener for every row's Update pill, not one per row.
    this.listenerSetter.add(rootScope)('phantomchat_peer_profile_updated', ({pubkey}) => {
      this.updatePills.forEach((pill) => pill.onProfileUpdated(pubkey));
    });

    this.title.replaceWith(this.inputSearch.container);

    this.middlewareHelperLoad = getMiddleware();

    const listsContainer = this.listsContainer = document.createElement('div');
    this.scrollable.append(listsContainer);

    this.openContacts();

    // preload contacts
    // appUsersManager.getContacts();
  }

  private clearUpdatePills() {
    this.updatePills.forEach((pill) => pill.destroy());
    this.updatePills.clear();
  }

  /**
   * Add a contact row, then give a phantom's row the Update pill (the same
   * check as the chat header; the pill stays hidden for humans, groups,
   * other people's phantoms and phantoms that are current). Not in pick mode:
   * there a row only answers "which contact".
   */
  private addRow(sortedUserList: SortedUserList, peerId: PeerId) {
    void sortedUserList.add(peerId).then(() => {
      if(this.onPickPeer || sortedUserList !== this.sortedUserList) return;
      const row = sortedUserList.get(peerId);
      if(!row?.dom || this.updatePills.has(peerId)) return;
      const pill = new PhantomUpdatePill(this.listenerSetter, (id, text) => {
        void this.managers.appMessagesManager.sendText({peerId: id, text});
      }, {inList: true});
      row.dom.subtitleEl.append(pill.element);
      this.updatePills.set(peerId, pill);
      void pill.setPeerId(peerId);
    }).catch(() => {});
  }

  private deleteRow(peerId: PeerId) {
    this.updatePills.get(peerId)?.destroy();
    this.updatePills.delete(peerId);
    this.sortedUserList?.delete(peerId);
  }

  protected createList() {
    this.clearUpdatePills();
    const sortedUserList = new SortedUserList({
      managers: this.managers,
      middleware: this.middlewareHelper.get()
    });
    const list = sortedUserList.list;
    list.id = 'contacts';
    list.classList.add('contacts-container');
    appDialogsManager.setListClickListener({
      list,
      onFound: (elem) => {
        // Pick mode: the caller decides what a contact means (a session), and
        // the normal open-chat path is suppressed.
        if(this.onPickPeer) {
          const raw = elem.dataset.peerId;
          if(raw) this.onPickPeer(+raw as PeerId);
          return false;
        }

        // Contacts redesign: a click opens the chat with the contact's Edit
        // pane (beside the chat on a wide screen, over it on a phone, where
        // the back arrow lands in the chat). The list stays open, so the next
        // contact is one click away.
        const raw = elem.dataset.peerId;
        if(raw) {
          void import('@components/sidebarRight/tabs/editContact')
          .then(({openContactEditor}) => openContactEditor(raw.toPeerId()))
          .catch((err) => console.error('[PhantomChat.chat] failed to open contact editor:', err));
        }
        return false;
      },
      withContext: undefined,
      autonomous: true,
      // Pick mode: the already-open-chat rule would open the picked contact's
      // Edit pane instead of handing the pick to the session flow.
      isPicker: () => !!this.onPickPeer
    });
    this.attachContactContextMenu(list);
    return sortedUserList;
  }

  /**
   * [PhantomChat.chat] Right-click / long-press a contact to delete it along
   * with its whole conversation. P2P peers route through ChatAPI
   * .deleteConversation (3-level cleanup: local messages + tombstone +
   * virtual-peers mapping + peer notification + relay NIP-09), regular
   * MTProto contacts through contacts.deleteContacts + history flush.
   */
  private attachContactContextMenu(list: HTMLUListElement) {
    let targetPeerId: PeerId;
    let targetRawId = 0;

    createContextMenu({
      listenTo: list,
      findElement: (e): HTMLElement => findUpTag(e.target as HTMLElement, DIALOG_LIST_ELEMENT_TAG),
      onOpen: (_e, li) => {
        targetPeerId = (li as HTMLElement).dataset.peerId.toPeerId();
        targetRawId = Number((li as HTMLElement).dataset.peerId);
      },
      buttons: [{
        icon: 'delete',
        className: 'danger',
        text: 'DeleteContact',
        verify: () => !!targetPeerId,
        onClick: () => {
          const peerId = targetPeerId;
          const rawId = targetRawId;
          this.confirmDeleteContactAndChat(peerId, rawId);
        }
      }]
    });
  }

  private async confirmDeleteContactAndChat(peerId: PeerId, rawId: number) {
    const {default: confirmDeleteContact} = await import('@components/phantomchat/confirmDeleteContact');
    if(!await confirmDeleteContact(peerId)) return;
    await this.deleteContactAndChat(peerId, rawId);
  }

  private async deleteContactAndChat(peerId: PeerId, rawId: number) {
    const {toast} = await import('@components/toast');

    try {
      // P2P peers live in the synthetic range (>= 1e15); the raw dataset id is
      // the virtual peer id used for the reverse pubkey lookup.
      if(isP2PPeerId(rawId)) {
        const {deleteContact} = await import('@lib/phantomchat/delete-contact');
        const outcome = await deleteContact(rawId);
        if(outcome === 'unresolved') {
          toast(i18n('Contact.Delete.CouldNotResolve'));
          return;
        }
        if(outcome === 'not_ready') {
          toast(i18n('Contact.Delete.ChatNotReady'));
          return;
        }
      } else {
        await this.managers.appUsersManager.deleteContacts([peerId.toUserId()]);
        await rootScope.managers.appMessagesManager.flushHistory({peerId, justClear: false, revoke: true});
      }

      this.deleteRow(peerId);
      toast(i18n('Contact.Delete.Success'));
    } catch(err) {
      console.error('[PhantomChat.chat] failed to delete contact:', err);
      toast(i18n('Contact.Delete.Failed'));
    }
  }

  protected onClose() {
    // Pick mode never survives its own open -- see setPickPeerHook.
    this.onPickPeer = undefined;
    this.middlewareHelperLoad.clean();
    this.clearUpdatePills();
    /* // need to clear, and left 1 page for smooth slide
    let pageCount = appPhotosManager.windowH / 56 * 1.25 | 0;
    (Array.from(this.list.children) as HTMLElement[]).slice(pageCount).forEach((el) => el.remove()); */
  }

  protected onOpenAfterTimeout() {
    if(IS_MOBILE || !canFocus(true)) return;
    this.inputSearch.input.focus();
  }

  public openContacts(query?: string) {
    this.middlewareHelperLoad.clean();
    const middleware = this.middlewareHelperLoad.get();
    this.scrollable.onScrolledBottom = null;
    this.listsContainer.replaceChildren();

    this.managers.appUsersManager.getContactsPeerIds(query, undefined, 'online').then((contacts) => {
      if(!middleware()) {
        return;
      }

      this.renderContactsList(contacts, middleware, query);
    }).catch(() => {
      // MTProto disabled — load P2P contacts from IndexedDB
      if(!middleware()) return;
      this.loadP2PContacts(query, middleware);
    });
  }

  /** True while the list shows the no-contacts message instead of rows. */
  private showingEmpty = false;

  /**
   * No rows: say so, and with no search typed offer the add right here, so a
   * fresh install never lands on a blank list with nothing to press.
   */
  private renderEmpty(query?: string) {
    this.showingEmpty = true;
    replaceContent(this.listsContainer, createContactsEmpty(query, () => void this.showAddContactPane()));
  }

  private renderContactsList(contacts: PeerId[], middleware: () => boolean, query?: string) {
    // The worker answers an empty list on a fresh install (it does not throw),
    // which used to draw an empty list with no text at all.
    if(!contacts.length) {
      this.renderEmpty(query);
      return;
    }
    this.showingEmpty = false;
    const sortedUserList = this.sortedUserList = this.createList();

    let renderPage = () => {
      const pageCount = windowSize.height / 56 * 1.25 | 0;
      const arr = contacts.splice(0, pageCount); // надо splice!

      arr.forEach((peerId) => {
        this.addRow(sortedUserList, peerId);
      });

      if(!contacts.length) {
        renderPage = undefined;
        this.scrollable.onScrolledBottom = null;
      }
    };

    renderPage();
    this.scrollable.onScrolledBottom = () => {
      if(renderPage) {
        renderPage();
      } else {
        this.scrollable.onScrolledBottom = null;
      }
    };

    replaceContent(this.listsContainer, sortedUserList.list);
  }

  private async loadP2PContacts(query: string | undefined, middleware: () => boolean) {
    try {
      const allMappings = await getAllMappings();
      if(!middleware()) return;

      // Tombstoned peers still carrying a stale mapping are listed at the
      // BOTTOM as "Deleted Account" instead of being hidden: they are exactly
      // the ghost members that keep reappearing in groups, and the Contacts
      // pane is where users can finally delete them (right-click > Delete).
      // (Own pubkey comes from the window global - loadIdentity() reads a
      // store production code never writes.)
      let mappings = allMappings;
      const tombstoned = new Set<string>();
      try {
        const ownPubkey = (window as {__phantomchatOwnPubkey?: string}).__phantomchatOwnPubkey ?? null;
        if(ownPubkey) {
          const {getMessageStore} = await import('@lib/phantomchat/message-store');
          const store = getMessageStore();
          const checks = await Promise.all(allMappings.map(async(m) => {
            try {
              const conversationId = store.getConversationId(ownPubkey, m.pubkey);
              const deletedAt = await store.getTombstone(conversationId);
              return deletedAt > 0;
            } catch{
              return false;
            }
          }));
          allMappings.forEach((m, i) => {
            if(checks[i]) tombstoned.add(m.pubkey);
          });
          // Live contacts first, deleted ones last.
          mappings = [
            ...allMappings.filter((m) => !tombstoned.has(m.pubkey)),
            ...allMappings.filter((m) => tombstoned.has(m.pubkey))
          ];
        }
      } catch(err) {
        console.warn('[PhantomChat.chat] tombstone backstop skipped:', err);
      }
      if(!middleware()) return;

      const lowerQuery = query?.toLowerCase();
      const filtered = lowerQuery ?
        mappings.filter((m) => (m.displayName || m.pubkey).toLowerCase().includes(lowerQuery)) :
        mappings;

      if(!filtered.length) {
        this.renderEmpty(query);
        return;
      }

      // Inject P2P users into Worker + main thread mirrors
      const {PhantomChatBridge} = await import('@lib/phantomchat/phantomchat-bridge');
      const bridge = PhantomChatBridge.getInstance();
      const {PhantomChatPeerMapper} = await import('@lib/phantomchat/phantomchat-peer-mapper');
      const mapper = new PhantomChatPeerMapper();
      const {MOUNT_CLASS_TO} = await import('@config/debug');
      const proxy = MOUNT_CLASS_TO.apiManagerProxy;
      const {reconcilePeer} = await import('@stores/peers');
      const rootScope = (await import('@lib/rootScope')).default;

      // Presence (#52): register each contact so an inbound ping/pong resolves
      // to the right peer and drives a REAL online / "last seen at HH:MM" status.
      const {trackPeerPresence} = await import('@lib/phantomchat/phantomchat-presence');
      // Keep the kind-0 bot flag on the mirror (badge, "/" menu, contact type).
      const {isCachedPeerBot} = await import('@lib/phantomchat/contact-kind');

      const peerIds: PeerId[] = [];
      for(const m of filtered) {
        const displayName = tombstoned.has(m.pubkey) ?
          'Deleted Account' :
          (m.displayName || 'npub...' + m.pubkey.slice(0, 16));
        const avatar = bridge.deriveAvatarFromPubkeySync(m.pubkey);
        // Worker injection
        try {
          await rootScope.managers.appUsersManager.injectP2PUser(m.pubkey, m.peerId, displayName, avatar);
        } catch(err) { /* ignore */ }
        // Main thread mirror + Solid store
        const user = mapper.createTwebUser({peerId: m.peerId, firstName: displayName, pubkey: m.pubkey, bot: isCachedPeerBot(m.pubkey)});
        if(proxy?.mirrors?.peers) proxy.mirrors.peers[m.peerId.toPeerId(false)] = user;
        reconcilePeer(m.peerId.toPeerId(false), user);
        peerIds.push(m.peerId.toPeerId(false));
        // Wire this contact into presence tracking (idempotent).
        try { trackPeerPresence(m.pubkey, m.peerId); } catch(err) { /* presence is optional */ }
      }

      if(!middleware()) return;
      this.renderContactsList(peerIds, middleware, query);
    } catch(err) {
      console.error('[PhantomChat.chat] failed to load P2P contacts:', err);
      this.renderEmpty(query);
    }
  }

  // A pasted npub opens the New Contact pane prefilled, so every add goes
  // through the same Phantom | Human | Provider choice.
  private handleNpubInput(npub: string) {
    void this.showAddContactPane(npub);
  }

  // The pane slides in from the right like the contact and group Edit panes.
  private async showAddContactPane(npub?: string) {
    const {openAddContactPane} = await import('@components/sidebarRight/tabs/addContact');
    await openAddContactPane({
      managers: this.managers,
      npub,
      onContactAdded: async(_peerId, displayName) => {
        const {toast} = await import('@components/toast');
        toast('Contact added: ' + displayName);
        this.close();
      }
    });
  }

  public focus() {
    this.onOpenAfterTimeout();
  }
}

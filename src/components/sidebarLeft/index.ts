/*
 * https://github.com/morethanwords/tweb
 * Copyright (C) 2019-2021 Eduard Kuzmenko
 * https://github.com/morethanwords/tweb/blob/master/LICENSE
 */

import appImManager, {APP_TABS} from '@lib/appImManager';
import rootScope from '@lib/rootScope';
import {SearchGroup} from '@components/appSearch';
import Scrollable, {ScrollableX} from '@components/scrollable';
import InputSearch from '@components/inputSearch';
import SidebarSlider, {SliderSuperTab} from '@components/slider';
import TransitionSlider from '@components/transition';
import AppNewGroupTab from '@components/sidebarLeft/tabs/newGroup';
import AppSearchSuper, {SearchSettingsEntry} from '@components/appSearchSuper';
import {DateData, fillTipDates} from '@helpers/date';
import {MOUNT_CLASS_TO} from '@config/debug';
import AppSettingsTab from '@components/sidebarLeft/tabs/settings';
import AppGeneralSettingsTab from '@components/sidebarLeft/tabs/generalSettings';
import AppContactsTab from '@components/sidebarLeft/tabs/contacts';
import AppArchivedTab from '@components/sidebarLeft/tabs/archivedTab';
import AppAddMembersTab from '@components/sidebarLeft/tabs/addMembers';
import {i18n} from '@lib/langPack';
import ButtonMenu, {ButtonMenuItemOptions, ButtonMenuItemOptionsVerifiable} from '@components/buttonMenu';
import {IS_APPLE, IS_MOBILE_SAFARI} from '@environment/userAgent';
import appNavigationController, {NavigationItem} from '@components/appNavigationController';
import findUpClassName from '@helpers/dom/findUpClassName';
import findUpTag from '@helpers/dom/findUpTag';
import App from '@config/app';
import ButtonMenuToggle from '@components/buttonMenuToggle';
import sessionStorage from '@lib/sessionStorage';
import {attachClickEvent, CLICK_EVENT_NAME, simulateClickEvent} from '@helpers/dom/clickEvent';
import ButtonIcon from '@components/buttonIcon';
import confirmationPopup from '@components/confirmationPopup';
import type SortedUserList from '@components/sortedUserList';
import Button, {ButtonOptions, replaceButtonIcon} from '@components/button';
import noop from '@helpers/noop';
import ripple from '@components/ripple';
import indexOfAndSplice from '@helpers/array/indexOfAndSplice';
import formatNumber from '@helpers/number/formatNumber';
import {AppManagers} from '@lib/managers';
import contextMenuController from '@helpers/contextMenuController';
import appDialogsManager, {DIALOG_LIST_ELEMENT_TAG} from '@lib/appDialogsManager';
import apiManagerProxy from '@lib/apiManagerProxy';
import SettingSection, {SettingSectionOptions} from '@components/settingSection';
import {FOLDER_ID_ARCHIVE, FOLDER_ID_GROUPS, FOLDER_ID_SESSION} from '@appManagers/constants';
import mediaSizes from '@helpers/mediaSizes';
import {doubleRaf, fastRaf} from '@helpers/schedulers';
import {getInstallPrompt} from '@helpers/dom/installPrompt';
import IS_STANDALONE from '@environment/standalone';
import {isDesktopApp} from '@lib/phantomchat/desktop-api';
import liteMode from '@helpers/liteMode';
import AppPowerSavingTab from '@components/sidebarLeft/tabs/powerSaving';
import Icon from '@components/icon';
import AppSelectPeers from '@components/appSelectPeers';
import setBadgeContent from '@helpers/setBadgeContent';
import createBadge from '@helpers/createBadge';
import {MyDocument} from '@appManagers/appDocsManager';
import getAttachMenuBotIcon from '@appManagers/utils/attachMenuBots/getAttachMenuBotIcon';
import wrapEmojiText from '@lib/richTextProcessor/wrapEmojiText';
import flatten from '@helpers/array/flatten';
import {AttachMenuBot, EmojiStatus, User} from '@layer';
import {Middleware, MiddlewareHelper} from '@helpers/middleware';
import wrapEmojiStatus from '@components/wrappers/emojiStatus';
import {makeMediaSize} from '@helpers/mediaSize';
import ReactionElement from '@components/chat/reaction';
import setBlankToAnchor from '@lib/richTextProcessor/setBlankToAnchor';
import AccountController from '@lib/accounts/accountController';
import {ActiveAccountNumber} from '@lib/accounts/types';
import {MAX_ACCOUNTS, MAX_ACCOUNTS_FREE} from '@lib/accounts/constants';
import {getCurrentAccount} from '@lib/accounts/getCurrentAccount';
import {createProxiedManagersForAccount} from '@lib/getProxiedManagers';
import limitSymbols from '@helpers/string/limitSymbols';
import pause from '@helpers/schedulers/pause';
import AccountsLimitPopup from '@components/sidebarLeft/accountsLimitPopup';
import {changeAccount} from '@lib/accounts/changeAccount';
import uiNotificationsManager from '@lib/uiNotificationsManager';
import {FoldersSidebarControls, renderFoldersSidebarContent} from '@components/sidebarLeft/foldersSidebarContent';
import SolidJSHotReloadGuardProvider from '@lib/solidjs/hotReloadGuardProvider';
import SwipeHandler, {getEvent} from '@components/swipeHandler';
import clamp from '@helpers/number/clamp';
import throttle from '@helpers/schedulers/throttle';
import AppChatFoldersTab from '@components/sidebarLeft/tabs/chatFolders';
import {SliderSuperTabConstructable} from '@components/sliderTab';
import SettingsSliderPopup from '@components/sidebarLeft/settingsSliderPopup';
import AppEditFolderTab from '@components/sidebarLeft/tabs/editFolder';
import {addShortcutListener} from '@helpers/shortcutListener';
import tsNow from '@helpers/tsNow';
import {toastNew} from '@components/toast';
import DeferredIsUsingPasscode from '@lib/passcode/deferredIsUsingPasscode';
import EncryptionKeyStore from '@lib/passcode/keyStore';
import createLockButton from '@components/sidebarLeft/lockButton';
import {MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, SIDEBAR_COLLAPSE_FACTOR} from '@components/sidebarLeft/constants';
import createSubmenuTrigger from '@components/createSubmenuTrigger';
import {RequestHistoryOptions} from '@appManagers/appMessagesManager';
import useHasFoldersSidebar, {useIsSidebarCollapsed} from '@stores/foldersSidebar';
import isObject from '@helpers/object/isObject';
import {isFoldersSidebarEnabled, toggleFoldersSidebar} from '@lib/folders-sidebar-layout';
import {openEmojiStatusPicker} from '@components/sidebarLeft/emojiStatusPicker';
import {animateValue} from '@helpers/animateValue';
import AppEditProfileTab from '@components/sidebarLeft/tabs/editProfile';
import AppPhantomChatQRTab from '@components/sidebarLeft/tabs/phantomchatQR';
import {generateDicebearAvatar} from '@helpers/generateDicebearAvatar';
import {decodePubkey} from '@lib/phantomchat/nostr-identity';
import {listSessionContacts, routeSessionPlus, type SessionPlusRoute} from '@lib/phantomchat/session-plus';
import {composerDraftFromSelection} from '@lib/phantomchat/group-sessions';
import {needsLeftColumnReveal} from '@lib/phantomchat/session-column-reveal';
import {loadCachedProfile} from '@lib/phantomchat/profile-cache';
import attachCollapsedChatTooltip from '@components/sidebarLeft/collapsedChatTooltip';

export const LEFT_COLUMN_ACTIVE_CLASSNAME = 'is-left-column-shown';

type SearchInitResult = {
  open: (focus?: boolean) => void;
  openWithPeerId: (peerId: PeerId) => void;
  close: () => void;
}

export class AppSidebarLeft extends SidebarSlider {
  private chatListContainer: HTMLElement;
  private collapsedChatTooltip: ReturnType<typeof attachCollapsedChatTooltip>;
  private buttonsContainer: HTMLElement;
  private toolsBtn: HTMLElement;
  private backBtn: HTMLButtonElement;
  public inputSearch: InputSearch;

  public archivedCount: HTMLSpanElement;
  private totalNotificationsCount: HTMLSpanElement;
  private totalNotificationsCountSidebar: HTMLSpanElement;
  public rect: DOMRect;

  private newBtnMenu: HTMLElement;

  private searchGroups: {[k in 'chats' | 'contacts' | 'groups' | 'messages' | 'folders' | 'settings' | 'people' | 'recent']: SearchGroup} = {} as any;
  public searchSuper: AppSearchSuper;
  private searchInitResult: SearchInitResult;
  private isSearchActive = false;
  private searchTriggerWhenCollapsed: HTMLElement;

  private updateBtn: HTMLElement;
  private hasUpdate: boolean;

  private onResize: () => void;

  public foldersSidebarControls: FoldersSidebarControls;

  constructor() {
    super({
      sidebarEl: document.getElementById('column-left') as HTMLDivElement,
      navigationType: 'left'
    });
  }

  construct(managers: AppManagers) {
    this.managers = managers;
    // this._selectTab(0); // make first tab as default

    this.chatListContainer = document.getElementById('chatlist-container');
    // Collapsed list: hover an avatar to see its name + last-message line.
    this.collapsedChatTooltip = attachCollapsedChatTooltip(this.sidebarEl, () => this.isCollapsed());
    this.inputSearch = new InputSearch({oldStyle: true});
    (this.inputSearch.input as HTMLInputElement).placeholder = ' ';
    const sidebarHeader = this.sidebarEl.querySelector('.item-main .sidebar-header');
    sidebarHeader.append(this.inputSearch.container);

    // this.toolsBtn = this.sidebarEl.querySelector('.sidebar-tools-button') as HTMLButtonElement;
    this.backBtn = this.sidebarEl.querySelector('.sidebar-back-button') as HTMLButtonElement;

    this.toolsBtn = this.createToolsMenu();
    this.toolsBtn.classList.add('sidebar-tools-button', 'is-visible');
    this.totalNotificationsCount = createBadge('span', 20, 'primary');
    this.totalNotificationsCount.classList.add('sidebar-tools-button-notifications');
    this.totalNotificationsCountSidebar = this.totalNotificationsCount.cloneNode(true) as HTMLElement;
    this.toolsBtn.append(this.totalNotificationsCount);

    const mainMiddleware = this.middlewareHelper.get();
    const foldersSidebar = document.getElementById('folders-sidebar');
    this.foldersSidebarControls = renderFoldersSidebarContent(foldersSidebar, this.totalNotificationsCountSidebar, SolidJSHotReloadGuardProvider, mainMiddleware);

    // If it has z-index to early, the browser makes it shift a few times before showing it properly in its position (on very large screens)
    // Doesn't solve the blinking, which doesn't seem to appear when the project is built
    pause(1000).then(() => {
      this.sidebarEl.classList.add('can-menu-have-z-index');
    });

    rootScope.addEventListener('notification_count_update', async() => {
      const notificationsCount = await uiNotificationsManager.getNotificationsCountForAllAccounts();
      const count = Object.entries(notificationsCount).reduce(
        (prev, [accountNumber, count]) =>
          prev +
          (+accountNumber !== getCurrentAccount() ? count || 0 : 0)
        , 0);

      [this.totalNotificationsCount, this.totalNotificationsCountSidebar].forEach((el) => {
        setBadgeContent(el, '' + (count || ''));
      });
    });

    this.backBtn.parentElement.insertBefore(this.toolsBtn, this.backBtn);

    this.buttonsContainer = this.backBtn.parentElement;

    this.newBtnMenu = this.createNewChatsMenuButton();
    sidebarHeader.nextElementSibling.append(this.newBtnMenu);

    this.updateBtn = document.createElement('div');
    this.updateBtn.className = 'btn-circle rp btn-corner z-depth-1 btn-update is-hidden';
    this.updateBtn.tabIndex = -1;
    this.updateBtn.setAttribute('data-update-btn', '');
    ripple(this.updateBtn);
    this.updateBtn.append(i18n('Update'));

    attachClickEvent(this.updateBtn, () => {
      if(this.updateBtn.classList.contains('is-hidden')) {
        return;
      }

      appNavigationController.reload();
    });

    sidebarHeader.nextElementSibling.append(this.updateBtn);

    this.inputSearch.input.addEventListener('focus', () => this.initSearch(), {once: true});

    this.archivedCount = createBadge('span', 24, 'gray');
    this.archivedCount.classList.add('archived-count');

    rootScope.addEventListener('folder_unread', (folder) => {
      if(folder.id === FOLDER_ID_ARCHIVE) {
        // const count = folder.unreadMessagesCount;
        const count = folder.unreadPeerIds.size;
        setBadgeContent(this.archivedCount, count ? '' + formatNumber(count, 1) : '');
      }
    });

    // Selected text → new session (owner 2026-11-02): the chat's text-selection
    // context menu only knows the selection, so it dispatches this and the flow
    // that can open the picker lives here, next to the Sessions `+`.
    rootScope.addEventListener('phantomchat_new_session_from_selection', ({text}) => {
      void this.openNewSessionFlow(text);
    });

    let statusMiddlewareHelper: MiddlewareHelper, fireOnNew: boolean;
    const premiumMiddlewareHelper = this.getMiddleware().create();
    const statusBtnIcon = ButtonIcon(' sidebar-emoji-status', {noRipple: true});

    const lockButton = createLockButton();

    attachClickEvent(statusBtnIcon, () => {
      openEmojiStatusPicker({
        managers: this.managers,
        anchorElement: statusBtnIcon,
        onChosen: () => {
          fireOnNew = true
        }
      })
    });

    const wrapStatus = async(middleware: Middleware) => {
      const user = apiManagerProxy.getUser(rootScope.myId.toUserId());
      const emojiStatus = user.emoji_status as EmojiStatus.emojiStatus;
      if(!emojiStatus) {
        statusBtnIcon.replaceChildren();
        replaceButtonIcon(statusBtnIcon, 'star');
        return;
      }

      fireOnNew && ReactionElement.fireAroundAnimation({
        middleware: statusMiddlewareHelper?.get() || this.getMiddleware(),
        reaction: {
          _: 'reactionCustomEmoji',
          document_id: emojiStatus.document_id
        },
        sizes: {
          genericEffect: 26,
          genericEffectSize: 100,
          size: 22 + 18,
          effectSize: 80
        },
        stickerContainer: statusBtnIcon,
        cache: statusBtnIcon as any,
        textColor: 'primary-color'
      });

      fireOnNew = false;

      const container = await wrapEmojiStatus({
        wrapOptions: {
          middleware
        },
        emojiStatus,
        size: makeMediaSize(24, 24)
      });

      container.classList.replace('emoji-status', 'sidebar-emoji-status-emoji');

      statusBtnIcon.replaceChildren(container);
    };

    const onPremium = async(isPremium: boolean) => {
      premiumMiddlewareHelper.clean();
      const middleware = premiumMiddlewareHelper.get();
      if(isPremium) {
        await wrapStatus((statusMiddlewareHelper = middleware.create()).get());
        if(!middleware()) return;
        toggleRightButtons(true, await DeferredIsUsingPasscode.isUsingPasscode());

        const onEmojiStatusChange = () => {
          const oldStatusMiddlewareHelper = statusMiddlewareHelper;
          wrapStatus((statusMiddlewareHelper = middleware.create()).get())
          .finally(() => {
            oldStatusMiddlewareHelper.destroy();
          });
        };

        rootScope.addEventListener('emoji_status_change', onEmojiStatusChange);

        middleware.onClean(() => {
          rootScope.removeEventListener('emoji_status_change', onEmojiStatusChange);
        });
      } else {
        toggleRightButtons(false, await DeferredIsUsingPasscode.isUsingPasscode());
      }

      appDialogsManager.resizeStoriesList?.();
    };

    const toggleRightButtons = (isPremium: boolean, isUsingPasscode: boolean) => {
      if(isPremium) sidebarHeader.append(statusBtnIcon);
      else statusBtnIcon.remove();

      if(isUsingPasscode) sidebarHeader.append(lockButton.element);
      else lockButton.element.remove();

      sidebarHeader.classList.toggle('is-input-the-last-child', !isPremium && !isUsingPasscode);
    };

    appImManager.addEventListener('premium_toggle', onPremium);
    rootScope.addEventListener('toggle_using_passcode', (isUsingPasscode) => {
      toggleRightButtons(rootScope.premium, isUsingPasscode);
    });

    toggleRightButtons(rootScope.premium, rootScope.settings?.passcode?.enabled);

    this.managers.appUsersManager.getTopPeers('correspondents');

    this.initNavigation();

    {
      const CHECK_UPDATE_INTERVAL = 1800e3;
      const checkUpdateInterval = setInterval(() => {
        fetch('version', {cache: 'no-cache'})
        .then((res) => (res.status === 200 && res.ok && res.text()) || Promise.reject())
        .then((text) => {
          if(text !== App.versionFull) {
            this.hasUpdate = true;
            clearInterval(checkUpdateInterval);

            if(!this.newBtnMenu.classList.contains('is-hidden')) {
              this.updateBtn.classList.remove('is-hidden');
            }
          }
        })
        .catch(noop);
      }, CHECK_UPDATE_INTERVAL);
    }

    this.onResize = () => {
      const rect = this.rect = this.tabsContainer.getBoundingClientRect();
      document.documentElement.style.setProperty('--left-column-width', rect.width + 'px');
    };

    fastRaf(this.onResize);
    mediaSizes.addEventListener('resize', this.onResize);

    this.searchTriggerWhenCollapsed = document.createElement('div');
    this.searchTriggerWhenCollapsed.className = 'sidebar-header-search-trigger';
    this.searchTriggerWhenCollapsed.append(ButtonIcon('search'));
    this.searchTriggerWhenCollapsed.addEventListener('click', () => {
      this.initSearch().open();
    });

    this.buttonsContainer.parentElement.prepend(this.searchTriggerWhenCollapsed);

    const sidebarOverlay = document.querySelector('.sidebar-left-overlay');
    sidebarOverlay.addEventListener('click', () => {
      this.closeEverythingInside();
    });

    this.initSidebarResize();
    appDialogsManager.onSomeDrawerToggle = () => {
      this.onSomethingOpenInsideChange();
    };

    addShortcutListener(['ctrl+f', 'alt+f', 'meta+f'], () => {
      if(appNavigationController.findItemByType('popup')) return;
      this.initSearch().open();
    });

    addShortcutListener(['ctrl+0', 'meta+0'], () => {
      if(appNavigationController.findItemByType('popup') ||
        appImManager.chat.peerId === appImManager.myId) return;
      appImManager.setPeer({
        peerId: appImManager.myId
      });
    });
  }

  /**
   * Focus search input by pressing Escape
   */
  public initNavigation() {
    const navigationItem: NavigationItem = {
      type: 'global-search-focus',
      onPop: () => {
        setTimeout(() => {
          if(this.isAnimatingCollapse) return;
          this.initSearch().open();
        }, 0);

        return false;
      },
      noHistory: true
    };
    appNavigationController.removeByType('global-search-focus');
    appNavigationController.pushItem(navigationItem);
  }

  public isCollapsed() {
    return this.sidebarEl.classList.contains('is-collapsed');
  }

  public hasFoldersSidebar() {
    return document.body.classList.contains('has-folders-sidebar');
  }

  public onCollapsedChange(canShowCtrlFTip = false) {
    this.collapsedChatTooltip?.hide();
    this.chatListContainer.parentElement.classList.toggle('fade', this.isCollapsed());
    this.chatListContainer.parentElement.classList.toggle('zoom-fade', !this.isCollapsed());
    appDialogsManager.xd.toggleAvatarUnreadBadges(this.isCollapsed(), undefined);

    const [hasFoldersSidebar] = useHasFoldersSidebar();

    if(canShowCtrlFTip && this.isCollapsed() && !hasFoldersSidebar()) {
      this.showCtrlFTip();
    }

    if(!this.isCollapsed()) appDialogsManager.resizeStoriesList?.();
  }

  public hasSomethingOpenInside() {
    return this.hasTabsInNavigation() || this.isSearchActive || !!appDialogsManager.forumTab;
  }

  public closeEverythingInside() {
    this.closeSearch();
    appDialogsManager.toggleForumTab();

    return this.closeAllTabs();
  }

  private isAnimatingCollapse = false;
  private onSomethingOpenInsideChange = (closingSearch = false, force = false) => {
    const wasFloating = this.sidebarEl.classList.contains('has-open-tabs');
    const isFloating = force || this.hasSomethingOpenInside();
    const isCollapsed = this.isCollapsed();

    this.sidebarEl.classList.toggle('has-open-tabs', isFloating);
    this.sidebarEl.classList.toggle('has-real-tabs', this.hasTabsInNavigation());
    this.sidebarEl.classList.toggle('has-forum-open', !!appDialogsManager.forumTab);

    const sidebarPlaceholder = document.querySelector('.sidebar-left-placeholder');

    if(!isCollapsed && !this.hasSomethingOpenInside()) {
      pause(300).then(() => {
        // Mainly for stories when changing tabs view left <-> top
        rootScope.dispatchEvent('resizing_left_sidebar');
      });
      return;
    }

    if(wasFloating === isFloating) return;


    // Must match --sidebar-collapsed-width in _leftSidebar.scss: the collapse
    // animation writes this width inline and removes it on end, so a stale
    // value makes the column animate to the old width and then snap.
    const WIDTH_WHEN_COLLAPSED = 56;
    const FULL_WIDTH = 420;
    const ANIMATION_TIME = 200;
    // Need to wait until the sliding animation is finished, this one needs to be faster to avoid random layout shifting
    const DELAY_AFTER_ANIMATION = 150;

    if(isFloating) {
      this.sidebarEl.classList.add(
        'force-hide-large-content',
        'force-hide-menu',
        'force-chatlist-thin'
      );
      !this.isSearchActive && this.sidebarEl.classList.add('force-hide-search');

      this.isAnimatingCollapse = true;
      animateValue(WIDTH_WHEN_COLLAPSED, FULL_WIDTH, ANIMATION_TIME, (value) => {
        this.sidebarEl.style.setProperty('--sidebar-left-width-when-collapsed', value + 'px');
      }, {
        onEnd: async() => {
          await pause(DELAY_AFTER_ANIMATION);
          this.isAnimatingCollapse = false;
          this.sidebarEl.style.removeProperty('--sidebar-left-width-when-collapsed');
          this.sidebarEl.classList.remove(
            'force-hide-large-content',
            'force-hide-menu',
            'force-hide-search',
            'force-chatlist-thin'
          );
        }
      });
      if(!appDialogsManager.forumTab)
        appDialogsManager.xd?.toggleAvatarUnreadBadges(false, undefined);
    } else {
      const [hasFoldersSidebar] = useHasFoldersSidebar();

      sidebarPlaceholder.classList.add('keep-active');
      this.sidebarEl.classList.add(
        'force-fixed',
        'hide-add-folders',
        'force-chatlist-thin'
      );
      closingSearch && this.sidebarEl.classList.add('animate-search-out');

      this.buttonsContainer.classList.add('force-static', 'is-visible');
      closingSearch && hasFoldersSidebar() && this.toolsBtn.parentElement.firstElementChild.classList.add('state-back');

      this.isAnimatingCollapse = true;
      animateValue(FULL_WIDTH, WIDTH_WHEN_COLLAPSED, ANIMATION_TIME, (value) => {
        this.sidebarEl.style.setProperty('--sidebar-left-width-when-collapsed', value + 'px');
      }, {
        onEnd: async() => {
          await pause(DELAY_AFTER_ANIMATION);
          this.sidebarEl.style.removeProperty('--sidebar-left-width-when-collapsed');
          this.sidebarEl.classList.remove(
            'force-fixed',
            'hide-add-folders',
            'animate-search-out',
            'force-chatlist-thin'
          );
          sidebarPlaceholder.classList.remove('keep-active');

          appDialogsManager.xd.toggleAvatarUnreadBadges(true, undefined);
          this.buttonsContainer.classList.remove('force-static');
          this.buttonsContainer.classList.remove('is-visible');
          this.buttonsContainer.style.transition = 'none';

          pause(200).then(() => {
            this.buttonsContainer.style.removeProperty('transition');
            this.isAnimatingCollapse = false;
            if(this.isSearchActive) return;
            this.toolsBtn.parentElement.firstElementChild.classList.toggle('state-back', false);
          });
        }
      });
    }
  }

  public showCtrlFTip() {
    const DATE_KEY = 'ctrlf-toast-to-show-again';
    const showAgain = parseInt(localStorage.getItem(DATE_KEY));
    const now = tsNow(true);

    if(showAgain && now < showAgain) return;

    toastNew({
      langPackKey: IS_APPLE ? 'CtrlFSearchTipMac' : 'CtrlFSearchTip'
    });
    // Show once between 1 week to 2 months
    const waitSeconds = (Math.round(Math.random() * 7 * 7) + 7) * 24 * 60 * 60;
    localStorage.setItem(DATE_KEY, now + waitSeconds + '');
  }

  private initSidebarResize() {
    this.onTabsCountChange = () => {
      this.onSomethingOpenInsideChange();
    }

    const rightBorder = document.createElement('div');
    rightBorder.classList.add('sidebar-right-border');

    const resizeHandle = document.createElement('div');
    resizeHandle.classList.add('sidebar-resize-handle');

    // Collapsed column with folders above chats: the strip (and its layout
    // toggle) cannot fit in the narrow bar, so without this there is no way
    // back to the rail. Same spot and icon as the rail's own bottom toggle;
    // CSS shows it only while collapsed with the rail off.
    const collapsedLayoutToggle = ButtonIcon('rightpanel chatlist-collapsed-layout-toggle');
    attachClickEvent(collapsedLayoutToggle, () => toggleFoldersSidebar());

    this.sidebarEl.append(rightBorder, resizeHandle, collapsedLayoutToggle);

    const throttledSetToStorage = throttle((width: number) => {
      localStorage.setItem('sidebar-left-width', width + '');
    }, 200);

    new SwipeHandler({
      element: resizeHandle,
      setCursorTo: document.body,
      onStart: () => {
        resizeHandle.classList.add('is-active');
        document.body.classList.add('resizing-left-sidebar');
      },
      onSwipe: (_, __, _e) => {
        const e = getEvent(_e);
        const rect = this.sidebarEl.getBoundingClientRect();

        const width = Math.round(e.clientX - rect.left);
        const clampedWidth = clamp(width % 2 ? width + 1 : width, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);

        document.documentElement.style.setProperty('--current-sidebar-left-width', clampedWidth + 'px');
        this.onResize();
        rootScope.dispatchEvent('resizing_left_sidebar');

        const wasCollapsed = this.isCollapsed();
        const isCollapsed = !this.hasSomethingOpenInside() && width < MIN_SIDEBAR_WIDTH * SIDEBAR_COLLAPSE_FACTOR;
        this.sidebarEl.classList.toggle('is-collapsed', isCollapsed);
        useIsSidebarCollapsed()[1](isCollapsed);

        if(isCollapsed !== wasCollapsed)
          this.onCollapsedChange(true);

        appImManager.adjustChatPatternBackground();


        throttledSetToStorage(isCollapsed ? 0 : clampedWidth);
      },
      onReset: () => {
        resizeHandle.classList.remove('is-active');
        document.body.classList.remove('resizing-left-sidebar');
      }
    })
  }

  public createToolsMenu(mountTo?: HTMLElement) {
    const closeTabsBefore = async(clb: () => void) => {
      this.closeEverythingInside() && await pause(200);

      clb();
    }

    const btnArchive: typeof menuButtons[0] = {
      icon: 'archive',
      text: 'ArchivedChats',
      onClick: () => {
        this.openArchiveTab();
      },
      verify: async() => {
        const folder = await this.managers.dialogsStorage.getFolderDialogs(FOLDER_ID_ARCHIVE, false);
        const hasArchiveStories = await this.managers.appStoriesManager.hasArchive();
        return !!folder.length || hasArchiveStories || !(await this.managers.dialogsStorage.isDialogsLoaded(FOLDER_ID_ARCHIVE));
      }
    };

    const onContactsClick = () => {
      closeTabsBefore(() => {
        this.createTab(AppContactsTab).open();
      });
    };

    // Owner batch 2 (2026-10-30): adding a contact. Moved to the head of the
    // bottom section (2026-11-04) so the top of the menu stays navigation only.
    const addContactBtn: ButtonMenuItemOptionsVerifiable = {
      icon: 'adduser',
      text: 'AddContact',
      separator: true,
      onClick: async() => {
        closeTabsBefore(async() => {
          const {openAddContactPane} = await import('@components/sidebarRight/tabs/addContact');
          void openAddContactPane({managers: this.managers});
        });
      }
    };

    const appearanceBtn: ButtonMenuItemOptionsVerifiable = {
      icon: 'darkmode',
      text: 'PhantomChat.GeneralSettingsViewController',
      onClick: () => {
        closeTabsBefore(() => {
          this.createTab(AppGeneralSettingsTab).open(AppGeneralSettingsTab.getInitArgs());
        });
      }
    };

    // Owner batch 6 (2026-10-30): sits directly under Appearance and
    // flips folders between the left rail and a strip above the chat list. The
    // rail's own bottom button drives the same preference (folders-sidebar-layout).
    const sidebarText = document.createElement('span');
    const sidebarBtn: ButtonMenuItemOptionsVerifiable = {
      id: 'folders-sidebar-toggle',
      className: 'folders-sidebar-layout-toggle',
      icon: 'rightpanel',
      regularText: sidebarText,
      onClick: () => {
        toggleFoldersSidebar();
        updateSidebarToggleButton(isFoldersSidebarEnabled());
      }
    };
    const updateSidebarToggleButton = (enabled: boolean) => {
      const el = sidebarBtn.element;
      if(el) {
        const icon = el.querySelector('.tgico');
        enabled ?
          icon?.classList.remove('animations-icon-off') :
          icon?.classList.add('animations-icon-off');
      }

      sidebarText.replaceChildren(i18n(enabled ? 'DisableSidebar' : 'EnableSidebar'));
    };

    const newSubmenu = createSubmenuTrigger({
      options: {
        text: 'CreateANew',
        icon: 'edit',
        verify: () => this.isCollapsed()
      },
      createSubmenu: () => this.createNewChatsSubmenu()
    });

    const profileEntry: ButtonMenuItemOptions & {verify?: () => boolean | Promise<boolean>, className?: string} = {
      regularText: this.buildPhantomChatProfileMenuContent(),
      className: 'phantomchat-profile-menu-item',
      onClick: () => {
        closeTabsBefore(() => {
          this.createTab(AppEditProfileTab).open();
        });
      },
      separatorDown: true
    };

    const menuButtons: (ButtonMenuItemOptions & {verify?: () => boolean | Promise<boolean>})[] = [profileEntry, newSubmenu, {
      icon: 'savedmessages',
      text: 'SavedMessages',
      onClick: () => {
        setTimeout(() => { // menu doesn't close if no timeout (lol)
          appImManager.setPeer({
            peerId: appImManager.myId
          });
        }, 0);
      }
    }, btnArchive, {
      icon: 'user',
      text: 'Contacts',
      onClick: onContactsClick
    }, {
      icon: 'card',
      regularText: 'My QR Code',
      onClick: () => {
        closeTabsBefore(() => {
          this.createTab(AppPhantomChatQRTab).open();
        });
      }
    }, {
      icon: 'info',
      regularText: 'Status',
      onClick: () => {
        closeTabsBefore(async() => {
          const {default: AppPhantomChatStatusTab} = await import('@components/sidebarLeft/tabs/phantomchatStatus');
          this.createTab(AppPhantomChatStatusTab).open();
        });
      }
    }, {
      // Owner batch 6 (2026-10-30): the "Folders" entry is gone — folder
      // management is code-defined, and the rail's own bottom button (plus the
      // Disable Sidebar toggle below) is the remaining entry point.
      id: 'settings',
      icon: 'settings',
      text: 'Settings',
      separator: true,
      onClick: () => {
        setTimeout(() => { // menu doesn't close if no timeout — see SavedMessages
          closeTabsBefore(() => {
            this.createTab(AppSettingsTab).open();
          });
        }, 0);
      }
    }, addContactBtn, appearanceBtn, sidebarBtn, {
      icon: 'animations',
      text: 'LiteMode.Title',
      onClick: () => {
        closeTabsBefore(() => {
          this.createTab(AppPowerSavingTab).open();
        });
      },
      verify: () => liteMode.isEnabled()
    }, {
      icon: 'bug',
      text: 'ReportBug',
      onClick: () => {
        import('@components/popups/reportBug').then(({default: showReportBugPopup}) => {
          showReportBugPopup(this.managers);
        });
      }
    }, {
      icon: 'plusround',
      text: 'PWA.Install',
      onClick: () => {
        const installPrompt = getInstallPrompt();
        if(installPrompt) {
          // Chromium, eligible → fire the native one-tap install prompt.
          installPrompt();
        } else {
          // iOS / Firefox / ineligible → open our modal in instructions mode.
          import('@components/popups/installApp').then(({showInstallAppPopup}) => {
            showInstallAppPopup();
          });
        }
      },
      verify: () => !IS_STANDALONE && !isDesktopApp()
    }];

    const filteredButtons = menuButtons.filter(Boolean);
    const filteredButtonsSliced = filteredButtons.slice();
    const buttonMenuToggle = ButtonMenuToggle({
      direction: 'bottom-right',
      buttons: filteredButtons,
      container: mountTo,
      onOpenBefore: async() => {
        const emptyAttachMenuBots: AttachMenuBot[] = [];
        const attachMenuBots = await Promise.race([
          pause(30).then(() => emptyAttachMenuBots),
          this.managers.appAttachMenuBotsManager.getAttachMenuBots().catch(() => emptyAttachMenuBots)
        ]);
        const buttons = filteredButtonsSliced.slice();
        const attachMenuBotsButtons = attachMenuBots.filter((attachMenuBot) => {
          return attachMenuBot.pFlags.show_in_side_menu;
        }).map((attachMenuBot) => {
          const icon = getAttachMenuBotIcon(attachMenuBot);
          const button: typeof buttons[0] = {
            regularText: wrapEmojiText(attachMenuBot.short_name),
            onClick: () => {
              appImManager.openWebApp({
                attachMenuBot,
                botId: attachMenuBot.bot_id,
                isSimpleWebView: true,
                fromSideMenu: true
              });
            },
            iconDoc: icon?.icon as MyDocument,
            new: attachMenuBot.pFlags.side_menu_disclaimer_needed || attachMenuBot.pFlags.inactive
          };

          return button;
        });

        function wrapUserName(user: User.user | PeerId) {
          if(!isObject(user)) {
            return '' + user;
          }

          let name = user.first_name;
          if(user.last_name) name += ' ' + user.last_name;

          name = limitSymbols(name, 15, 18);
          return wrapEmojiText(name);
        }

        const targetIdx = buttons.findIndex((btn) => btn.id === 'settings');
        buttons[targetIdx].separator = !!attachMenuBotsButtons.length;
        buttons.splice(targetIdx, 0, ...attachMenuBotsButtons);
        buttons[targetIdx].separator = true;

        // [PhantomChat.chat] AccountController calls may hang in PhantomChat mode. Wrap with timeouts.
        const withTimeout500 = <T>(p: Promise<T>, fallback: T): Promise<T> =>
          Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), 500))]);
        const [totalAccounts, notificationsCount] = await Promise.all([
          withTimeout500(AccountController.getTotalAccounts(), 1),
          withTimeout500(uiNotificationsManager.getNotificationsCountForAllAccounts(), {})
        ]);
        const accountButtons: typeof buttons = [];
        for(let i = 1; i <= totalAccounts; i++) {
          const accountNumber = i as ActiveAccountNumber;
          if(accountNumber === getCurrentAccount()) {
            // [PhantomChat.chat] getSelf() may hang in PhantomChat mode (no MTProto auth).
            // Wrap with a timeout so the menu renders regardless.
            const user = await Promise.race([
              this.managers.appUsersManager.getSelf(),
              new Promise<undefined>((r) => setTimeout(r, 500))
            ]);
            accountButtons.push({
              avatarInfo: {
                accountNumber: getCurrentAccount(),
                peerId: rootScope.myId.toPeerId(),
                active: true
              },
              regularText: wrapUserName(user),
              onClick: () => {
                closeTabsBefore(() => {
                  this.createTab(AppSettingsTab).open();
                });
              }
            });
          } else {
            const otherManagers = createProxiedManagersForAccount(accountNumber);
            const accountData = await AccountController.get(accountNumber);
            const peerId = accountData.userId?.toPeerId();
            const user = await otherManagers.appUsersManager.getSelf();

            const content = document.createElement('span');
            content.append(wrapUserName(user || peerId));

            if(notificationsCount[accountNumber]) {
              const badge = createBadge('span', 20, 'primary');
              setBadgeContent(badge, '' + notificationsCount[accountNumber]);
              content.append(badge);
            }

            accountButtons.push({
              avatarInfo: {
                accountNumber,
                peerId,
                peer: user
              },
              className: 'btn-menu-account-item',
              regularText: content,
              onClick: async(e) => {
                const newTab = e.ctrlKey || e.metaKey;
                if(!newTab) {
                  appImManager.goOffline();

                  const chatListEl = document.querySelector('.chatlist-container')?.firstElementChild;
                  chatListEl.classList.add('chatlist-exit');
                  await doubleRaf();
                  chatListEl.classList.add('chatlist-exiting');
                  await pause(200);

                  await this.saveEncryptionKeyBeforeSwitchingAccounts();
                }
                changeAccount(accountNumber, newTab);
              }
            });
          }
        }

        buttons.splice(0, 0, ...accountButtons);

        filteredButtons.splice(0, filteredButtons.length, ...buttons);
      },
      onOpen: (_e, element) => {
        newSubmenu.onOpen();
        btnArchive.element?.append(this.archivedCount);

        updateSidebarToggleButton(isFoldersSidebarEnabled());

        element.append(getVersionLink());
      },
      onClose: () => {
        newSubmenu.onClose();
      },
      noIcon: true
    });

    return buttonMenuToggle;
  }

  private async saveEncryptionKeyBeforeSwitchingAccounts() {
    const isUsingPasscode = await DeferredIsUsingPasscode.isUsingPasscode();
    if(!isUsingPasscode) return;

    const openTabs = apiManagerProxy.getOpenTabsCount();

    openTabs <= 1 && await sessionStorage.set({
      encryption_key: await EncryptionKeyStore.getAsBase64()
    });
  }


  private buildPhantomChatProfileMenuContent(): HTMLElement {
    // Inject the per-item style tag once (idempotent: keyed by id).
    // Overrides the fixed 32px height of .btn-menu-item so the profile
    // entry's larger avatar fits within the selection rectangle.
    if(!document.getElementById('phantomchat-profile-menu-item-style')) {
      const style = document.createElement('style');
      style.id = 'phantomchat-profile-menu-item-style';
      style.textContent = `
        .btn-menu-item.phantomchat-profile-menu-item {
          height: auto;
          min-height: 52px;
          padding-top: 0.5rem;
          padding-bottom: 0.5rem;
          padding-right: 1rem;
        }
      `;
      document.head.appendChild(style);
    }

    const wrap = document.createElement('div');
    wrap.classList.add('phantomchat-profile-menu-entry');
    wrap.style.cssText = 'display:flex;align-items:center;gap:0.75rem;padding:0;width:100%';

    const avatar = document.createElement('img');
    avatar.classList.add('phantomchat-profile-menu-entry-avatar');
    avatar.style.cssText = 'width:36px;height:36px;border-radius:50%;object-fit:cover;flex-shrink:0';

    const text = document.createElement('div');
    text.style.cssText = 'display:flex;flex-direction:column;min-width:0;line-height:1.2';
    const nameEl = document.createElement('span');
    nameEl.style.cssText = 'font-weight:600;font-size:0.9375rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    const npubEl = document.createElement('span');
    npubEl.style.cssText = 'font-size:0.75rem;opacity:0.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    text.append(nameEl, npubEl);
    wrap.append(avatar, text);

    // Does NOT depend on the Solid identity store — dev-mode HMR can create
    // a second rootScope instance whose store listeners never fire. We read
    // the profile cache directly (localStorage-backed, same key that
    // `saveOwnProfileLocal` writes) and listen to `phantomchat_identity_updated`
    // to react when the cache is refreshed (save / relay hydrate).
    let hasRealPicture = false;

    const render = () => {
      const cached = loadCachedProfile()?.profile;
      if(cached) {
        const name = cached.display_name || cached.name;
        if(name) nameEl.textContent = name;
        if(cached.picture && avatar.src !== cached.picture) {
          avatar.src = cached.picture;
          hasRealPicture = true;
        }
      }
    };

    render();
    rootScope.addEventListener('phantomchat_identity_updated', render);
    rootScope.addEventListener('phantomchat_identity_loaded', render);

    // First-paint guarantee: decode the npub from encrypted storage and
    // render a dicebear avatar immediately so the slot is never blank on
    // fresh onboarding (no cache, no kind 0 picture yet).
    (async() => {
      try {
        const {loadEncryptedIdentity} = await import('@lib/phantomchat/key-storage');
        const record = await loadEncryptedIdentity();
        if(!record?.npub) return;

        npubEl.textContent = `${record.npub.slice(0, 12)}…${record.npub.slice(-4)}`;
        if(!nameEl.textContent) nameEl.textContent = record.displayName || 'Profile';

        if(hasRealPicture || avatar.src) return;
        try {
          const hex = decodePubkey(record.npub);
          const url = await generateDicebearAvatar(hex);
          if(!hasRealPicture) avatar.src = url;
        } catch{}
      } catch{}
    })();

    return wrap;
  }

  // [PhantomChat.chat] Shared by the floating "+" button and the hamburger
  // "Create a new" submenu. "Add contact" lives solely in the main tools menu.
  private async openNewGroupFlow() {
    const {default: AppPhantomChatNewGroupTab} = await import('@components/sidebarLeft/tabs/phantomchatNewGroup');
    const tab = this.createTab(AppAddMembersTab);
    tab.open({
      type: 'chat',
      skippable: false,
      title: 'GroupAddMembers',
      placeholder: 'SendMessageTo',
      takeOut: (peerIds) => {
        return this.createTab(AppPhantomChatNewGroupTab).open({peerIds});
      }
    });
  }

  /**
   * Chats `+`: the contact list to start a chat from. With no contacts that
   * list is empty (a fresh install), so `+` goes straight to the New Contact
   * pane, as Sessions `+` does, and the contact saved there opens its chat.
   * A failed lookup only costs the shortcut: the list still opens.
   */
  private async openNewPrivateChatFlow() {
    let none = false;
    try {
      none = !(await this.listSessionContacts()).length;
    } catch(err) {
      console.error('[PhantomChat.chat] failed to count contacts for a new chat:', err);
    }
    if(none) {
      const {openAddContactPane} = await import('@components/sidebarRight/tabs/addContact');
      await openAddContactPane({
        managers: this.managers,
        onContactAdded: (peerId) => void appImManager.setInnerPeer({peerId})
      });
      return;
    }
    this.createTab(AppContactsTab).open();
  }

  /**
   * Session space + button (owner batch 11): the single-contact picker, then a
   * SESSION peer. No name prompt, no multi-select — one phantom per session, the
   * title starts as 'New session' and is replaced with the first
   * SESSION_NAME_PREFIX_LENGTH characters of the first prompt
   * (GroupAPI.sendMessage). The picker's click handler is
   * replaced by the `onPickPeer` hook, so picking a row creates the session
   * instead of opening a DM.
   *
   * `prefillText` (owner 2026-11-02, "Open New Session" on a text selection):
   * the app first switches to the Sessions folder — the session it is about to
   * create belongs there, and the picker is only a step on the way — and the
   * selected text lands in the new session's COMPOSER as a draft, not as a sent
   * message: the user edits it and sends it themselves. Nothing is pre-sent, so
   * the title still comes from the first prompt they actually send.
   */
  private async openNewSessionFlow(prefillText?: string) {
    const prefill = prefillText ? composerDraftFromSelection(prefillText) : '';
    if(prefill) {
      // Two things put the Sessions space on screen behind the picker, and both
      // have to use the paths the folder rail itself uses.
      //
      // 1. The column. The picker lives in the left column, but this flow is
      // dispatched from the chat pane's selection menu — at phone width the
      // left column is slid out of view, so the picker (and the session's list)
      // would open behind the chat and the menu item would look like a no-op.
      // `selectTab(CHATLIST)` is how the app brings the left column forward.
      //
      // 2. The folder. The rail calls `setSelectedFolder`, which dispatches
      // `changing_folder_from_sidebar` — the folder menu's own click path, and
      // the only one that moves the rail highlight AND the list together.
      // Calling `setFilterIdAndChangeTab` directly changes `filterId` but leaves
      // the folder menu on the old tab, and the menu's `wasFilterId === id`
      // early return then turns the next click on Sessions into a no-op scroll.
      //
      // The listener fires this flow as `void …`, so a rejection here must not
      // swallow the picker: log it and open the picker anyway, since the folder
      // switch is context for the pick, not a gate on it.
      //
      // Only when the column is actually away — and "away" is a LAYOUT fact,
      // not this class. Above 925px the column is `display: flex` and always on
      // screen, while `is-left-column-shown` only means "the chatlist tab is
      // active": opening a peer runs `selectTab(CHAT)`, so a DM open at 1280
      // has the class absent with the column visible. `selectTab` also rewrites
      // the hash (`overrideHash(undefined)` for CHATLIST), so calling it there
      // cleared the hash of the DM that stays open behind the picker — reload
      // lost it if the user backed out of the pick. See the predicate's doc.
      try {
        if(needsLeftColumnReveal({
          isLessThanFloatingLeftSidebar: mediaSizes.isLessThanFloatingLeftSidebar,
          leftColumnShown: document.body.classList.contains(LEFT_COLUMN_ACTIVE_CLASSNAME)
        })) {
          await appImManager.selectTab(APP_TABS.CHATLIST);
        }
        rootScope.dispatchEventSingle('changing_folder_from_sidebar', {id: FOLDER_ID_SESSION});
      } catch(err) {
        console.error('[PhantomChat.chat] failed to open the Sessions folder:', err);
      }
    }

    const createSession = (peerId: PeerId) => this.createSessionWithPeer(peerId, prefill);

    // One press, no dead ends (owner 2026-11-06): no contacts -> the New
    // Contact pane, and the contact saved there becomes the session; exactly
    // one contact (any type) -> straight to the session; more -> the picker.
    // A failed lookup only costs the shortcut: the picker still opens.
    let route: SessionPlusRoute = {kind: 'picker'};
    try {
      route = routeSessionPlus(await this.listSessionContacts());
    } catch(err) {
      console.error('[PhantomChat.chat] failed to count contacts for a session:', err);
    }

    if(route.kind === 'direct') {
      await createSession(route.peerId);
      return;
    }

    if(route.kind === 'add-contact') {
      const {openAddContactPane} = await import('@components/sidebarRight/tabs/addContact');
      await openAddContactPane({
        managers: this.managers,
        onContactAdded: (peerId) => void createSession(peerId)
      });
      return;
    }

    const tab = this.createTab(AppContactsTab);
    // The hook rides the OPEN, not `init`: createTab hands back the Contacts tab
    // that is already up (`noSame`), and that instance's `init` ran long ago and
    // was nulled — passing the hook inside `open({onPickPeer})` was silently
    // dropped there, so `+` in Sessions opened a DM instead of creating one.
    tab.setPickPeerHook(createSession);
    tab.open();
  }

  /**
   * The contacts the session picker would list (see `listSessionContacts`):
   * the worker's list, or the live P2P mappings when that path rejects.
   */
  private async listSessionContacts(): Promise<PeerId[]> {
    const {getAllMappings} = await import('@lib/phantomchat/virtual-peers-db');
    return listSessionContacts({
      getContactsPeerIds: () => this.managers.appUsersManager.getContactsPeerIds(undefined, undefined, 'online'),
      getAllMappings,
      isTombstoned: async(m) => {
        const ownPubkey = (window as {__phantomchatOwnPubkey?: string}).__phantomchatOwnPubkey ?? null;
        if(!ownPubkey) return false;
        try {
          const {getMessageStore} = await import('@lib/phantomchat/message-store');
          const store = getMessageStore();
          return await store.getTombstone(store.getConversationId(ownPubkey, m.pubkey)) > 0;
        } catch{
          return false;
        }
      }
    });
  }

  /**
   * Create a SESSION peer with one contact and open it. `prefill` lands in the
   * composer as a draft (see `openNewSessionFlow`).
   */
  private async createSessionWithPeer(peerId: PeerId, prefill: string) {
    try {
      const {getPubkey} = await import('@lib/phantomchat/virtual-peers-db');
      const pubkey = await getPubkey(+peerId);
      if(!pubkey) return;

      const {getGroupAPI} = await import('@lib/phantomchat/group-api');
      const {DEFAULT_SESSION_GROUP_NAME} = await import('@lib/phantomchat/group-sessions');
      const {getGroupStore} = await import('@lib/phantomchat/group-store');

      const groupId = await getGroupAPI().createGroup(
        DEFAULT_SESSION_GROUP_NAME,
        [pubkey],
        undefined,
        {kind: 'session'}
      );

      const group = await getGroupStore().get(groupId);
      if(!group) return;

      // Composer prefill, not a send. Written as the session's DRAFT before
      // the chat opens, never through whichever `ChatInput` is on screen:
      // opening a session builds the chat pane more than once, and the
      // instance handed a direct `setInputValue` is not the one that
      // survives — the text died with it and no draft was stored. The drafts
      // manager outlives the swap: every composer loads its peer's draft once
      // it settles (`input.ts:2564`, `setDraft(undefined, false)`), and the
      // `draft_updated` it dispatches reaches the settled instance anyway.
      if(prefill) {
        appImManager.managers.appDraftsManager.setDraft(group.peerId, undefined, prefill);
      }

      this.closeEverythingInside();
      await appImManager.setInnerPeer({peerId: group.peerId.toPeerId(true)});
    } catch(err) {
      console.error('[PhantomChat.chat] failed to create session:', err);
      const {toast} = await import('@components/toast');
      toast(i18n('SessionCreateFailed'));
    }
  }

  // "Create a new": group and private chat only. Adding a contact lives in the
  // hamburger menu's bottom section, so it is not offered here — the submenu
  // would otherwise be a second path to the same popup.
  private createNewChatsMenuOptions(closeBefore?: boolean, singular?: boolean): ButtonMenuItemOptionsVerifiable[]  {
    const closeTabsBefore = async(clb: () => void) => {
      if(closeBefore) {
        this.closeEverythingInside() && await pause(200);
      }
      clb();
    }

    return [{
      icon: 'newgroup',
      text: singular ? 'Group' : 'NewGroup',
      onClick: () => closeTabsBefore(() => void this.openNewGroupFlow())
    }, {
      icon: 'newprivate',
      text: singular ? 'PrivateChat' : 'NewPrivateChat',
      onClick: () => closeTabsBefore(() => void this.openNewPrivateChatFlow())
    }];
  }

  // [PhantomChat.chat] One click, no menu: the Groups folder opens the multi-select
  // member picker directly, the Session space opens the single-contact picker and
  // creates a session from the pick, everywhere else the contact picker directly.
  private createNewChatsMenuButton() {
    const btn = document.createElement('div');
    btn.className = 'btn-new-menu btn-circle btn-corner z-depth-1';
    btn.id = 'new-menu';
    btn.tabIndex = -1;
    ripple(btn);
    btn.append(Icon('plus', 'new-menu-icon'));

    attachClickEvent(btn, () => {
      if(appDialogsManager.filterId === FOLDER_ID_GROUPS) {
        void this.openNewGroupFlow();
      } else if(appDialogsManager.filterId === FOLDER_ID_SESSION) {
        void this.openNewSessionFlow();
      } else {
        void this.openNewPrivateChatFlow();
      }
    });

    return btn;
  }

  private createNewChatsSubmenu() {
    return ButtonMenu({
      buttons: this.createNewChatsMenuOptions(true, true)
    });
  }

  // A pasted npub opens the New Contact pane prefilled (contacts redesign):
  // adding straight from the search box skipped the contact-type choice.
  private async handleNpubInput(npub: string) {
    const {openAddContactPane} = await import('@components/sidebarRight/tabs/addContact');
    await openAddContactPane({
      managers: this.managers,
      npub,
      onContactAdded: async(_peerId, displayName) => {
        const {toast} = await import('@components/toast');
        toast('Contact added: ' + displayName);
        simulateClickEvent(this.backBtn);
      }
    });
  }

  public initSearch() {
    if(this.searchInitResult) return this.searchInitResult;

    const searchContainer = this.sidebarEl.querySelector('#search-container') as HTMLDivElement;

    const scrollable = new Scrollable(searchContainer);

    const close = () => {
      // setTimeout(() => {
      simulateClickEvent(this.backBtn);
      // }, 0);
    };

    // [PhantomChat.search] Local-entity search groups. Peer groups (chats/contacts/
    // groups) navigate to the chat on click; folders/settings render custom rows
    // (clickable=false here so they don't wire the peer-list click listener — each
    // row carries its own handler set in appSearchSuper).
    this.searchGroups = {
      chats: new SearchGroup('SearchAllChatsShort', 'contacts', undefined, undefined, undefined, undefined, close),
      contacts: new SearchGroup('Contacts', 'contacts', undefined, undefined, undefined, undefined, close),
      groups: new SearchGroup('FilterGroups', 'contacts', undefined, undefined, undefined, undefined, close),
      // [PhantomChat.search] #484 message-content hits. The rows are rendered by
      // AppSearchSuper.renderMessageResults; `close` collapses the search
      // overlay while the row's data-mid opens the chat at that message.
      messages: new SearchGroup('Chat.Search.MessagesFound', 'messages', undefined, undefined, undefined, undefined, close),
      folders: new SearchGroup('Filters', 'contacts', undefined, undefined, false),
      settings: new SearchGroup('Settings', 'contacts', undefined, undefined, false),
      people: new SearchGroup(false, 'contacts', true, 'search-group-people', true, false, close, true),
      recent: new SearchGroup('Recent', 'contacts', true, 'search-group-recent', true, true, close)
    };

    // [PhantomChat.search] Settings pages reachable from search. Clicking one opens
    // its tab (and closes the search via onResultNavigate). searchText is the
    // lowercased haystack matched against the query.
    const settingsEntries: SearchSettingsEntry[] = [
      {titleLangKey: 'Settings', icon: 'settings', searchText: 'settings', onClick: () => this.createTab(AppSettingsTab).open()},
      {titleLangKey: 'ArchivedChats', icon: 'archive', searchText: 'archived chats archive', onClick: () => this.createTab(AppArchivedTab).open()},
      {titleLangKey: 'Contacts', icon: 'user', searchText: 'contacts', onClick: () => this.createTab(AppContactsTab).open()},
      {titleLangKey: 'SavedMessages', icon: 'savedmessages', searchText: 'saved messages', onClick: () => appImManager.setPeer({peerId: appImManager.myId})}
    ];

    // bots.getPopularAppBots

    const searchSuper = this.searchSuper = new AppSearchSuper({
      mediaTabs: [{
        inputFilter: 'inputMessagesFilterEmpty',
        name: 'FilterChats',
        type: 'chats'
      }],
      scrollable,
      searchGroups: this.searchGroups,
      asChatList: true,
      hideEmptyTabs: false,
      showSender: true,
      managers: this.managers,
      // [PhantomChat.search] Keep tweb's global-search branch off: it would
      // replace the local-entity sections below with its own layout. Message
      // content is searched instead by AppSearchSuper.renderMessageResults
      // (#484), which renders into the `messages` group above.
      disableMessageSearch: true,
      searchMessageContent: true,
      settingsEntries,
      onResultNavigate: close
    });

    searchSuper.onChangeTab = () => {
      searchSuper.searchContext.chatType = 'all';
    };

    const searchNavContainer = searchSuper.nav.parentElement.parentElement;
    searchContainer.prepend(searchNavContainer);
    scrollable.append(searchSuper.container);

    // [PhantomChat.search] Single-tab search: hide the "Chats" tab bar entirely.
    // The tab menu stays permanently hidden; the surrounding bar is only revealed
    // when the date/peer helper has chips to display (see onHelperLength).
    searchSuper.nav.classList.add('hide');
    searchNavContainer.classList.add('hide');

    const resetSearch = () => {
      searchSuper.setQuery({
        peerId: ''.toPeerId(),
        folderId: 0
      });
      searchSuper.selectTab(0);
      searchSuper.load(true);
    };

    resetSearch();

    const pickedElements: HTMLElement[] = [];
    let selectedPeerId: PeerId = ''.toPeerId();
    let selectedMinDate = 0;
    let selectedMaxDate = 0;
    const updatePicked = () => {
      // (this.inputSearch.input as HTMLInputElement).placeholder = pickedElements.length ? 'Search' : 'Telegram Search';
      this.inputSearch.container.classList.toggle('is-picked-twice', pickedElements.length === 2);
      this.inputSearch.container.classList.toggle('is-picked', !!pickedElements.length);
      pickedElements.forEach((element, idx) => {
        element.classList.remove('is-first', 'is-last');
        element.classList.add(idx === 0 ? 'is-first' : 'is-last');
      });

      if(pickedElements.length) {
        this.inputSearch.input.style.setProperty(
          '--paddingLeft',
          (pickedElements[pickedElements.length - 1].getBoundingClientRect().right - this.inputSearch.input.getBoundingClientRect().left) + 'px'
        );
      } else {
        this.inputSearch.input.style.removeProperty('--paddingLeft');
      }
    };

    const helperMiddlewareHelper = this.middlewareHelper.get().create();
    const helper = document.createElement('div');
    helper.classList.add('search-helper', 'hide');
    helper.addEventListener('click', (e) => {
      const target = findUpClassName(e.target, 'selector-user');
      if(!target) {
        return;
      }

      const key = target.dataset.key;
      if(key.indexOf('date_') === 0) {
        const [_, minDate, maxDate] = key.split('_');
        selectedMinDate = +minDate;
        selectedMaxDate = +maxDate;
      } else {
        selectedPeerId = key.toPeerId();
      }

      target.addEventListener('click', () => {
        unselectEntity(target);
      });

      this.inputSearch.container.append(target);
      this.inputSearch.onChange(this.inputSearch.value = '');
      pickedElements.push(target);
      updatePicked();
    });

    searchSuper.nav.parentElement.append(helper);

    const renderEntity = (key: PeerId | string, title?: string | HTMLElement) => {
      return AppSelectPeers.renderEntity({
        key,
        title,
        middleware: helperMiddlewareHelper.get(),
        avatarSize: 30,
        fallbackIcon: 'calendarfilter'
      }).element;
    };

    const unselectEntity = (target: HTMLElement) => {
      const key = target.dataset.key;
      if(key.indexOf('date_') === 0) {
        selectedMinDate = selectedMaxDate = 0;
      } else {
        selectedPeerId = ''.toPeerId();
      }

      target.middlewareHelper.destroy();
      target.remove();
      indexOfAndSplice(pickedElements, target);

      setTimeout(() => {
        updatePicked();
        this.inputSearch.onChange(this.inputSearch.value);
      }, 0);
    };

    this.inputSearch.onClear = () => {
      pickedElements.forEach((el) => {
        unselectEntity(el);
      });

      helper.replaceChildren();
      onHelperLength();
    };

    const onHelperLength = (hide = !helper.firstElementChild) => {
      helper.classList.toggle('hide', hide);
      // [PhantomChat.search] The tab menu stays hidden (single-tab search); only the
      // surrounding bar is shown when the helper actually has chips.
      searchNavContainer.classList.toggle('hide', hide);
    };

    const appendToHelper = (elements: HTMLElement[]) => {
      helper.append(...elements);
      onHelperLength();
    };

    this.inputSearch.onChange = (value) => {
      // [PhantomChat.chat] Detect npub paste and open AddContact flow
      if(value && value.startsWith('npub1') && value.length >= 60) {
        this.handleNpubInput(value.trim());
        return;
      }

      updateSearchQuery({search: value, chatType: 'all'});
    };

    type UpdateSearchQueryArgs = {
      search?: string;
      chatType?: RequestHistoryOptions['chatType'];
    };

    const updateSearchQuery = ({search: value, chatType}: UpdateSearchQueryArgs) => {
      // spot input
      searchSuper.cleanupHTML();
      searchSuper.setQuery({
        peerId: selectedPeerId,
        folderId: selectedPeerId ? undefined : 0,
        query: value,
        chatType,
        minDate: selectedMinDate,
        maxDate: selectedMaxDate
      });
      searchSuper.load(true);

      helperMiddlewareHelper.clean();
      onHelperLength(true);

      const promises: MaybePromise<HTMLElement[]>[] = [];

      if(!selectedMinDate && value.trim()) {
        const dates: DateData[] = [];
        fillTipDates(value, dates);
        const elements = dates.map((dateData) => {
          return renderEntity('date_' + dateData.minDate + '_' + dateData.maxDate, dateData.title);
        });

        promises.push(elements);
      }

      if(!selectedPeerId && value.trim()) {
        const middleware = searchSuper.middleware.get();
        const promise = Promise.all([
          this.managers.dialogsStorage.getDialogs({query: value}).then(({dialogs}) => dialogs.map((d) => d.peerId)),
          this.managers.appUsersManager.getContactsPeerIds(value, true)
        ]).then((results) => {
          if(!middleware()) return;
          const peerIds = new Set(results[0].concat(results[1]).slice(0, 20));

          return [...peerIds].map((peerId) => renderEntity(peerId));
        });

        promises.push(promise);
      }

      Promise.all(promises).then((arrays) => {
        helper.replaceChildren();
        const flattened = flatten(arrays);
        appendToHelper(flattened);
      });
    };

    searchSuper.tabs.inputMessagesFilterEmpty.addEventListener('mousedown', (e) => {
      const target = findUpTag(e.target, DIALOG_LIST_ELEMENT_TAG) as HTMLElement;
      if(!target) {
        return;
      }

      const searchGroup = findUpClassName(target, 'search-group');
      if(!searchGroup || searchGroup.classList.contains('search-group-recent') || searchGroup.classList.contains('search-group-people')) {
        return;
      }

      const peerId = target.getAttribute('data-peer-id').toPeerId();
      this.managers.appUsersManager.pushRecentSearch(peerId);
    }, {capture: true});

    const peopleContainer = document.createElement('div');
    peopleContainer.classList.add('search-group-scrollable');
    peopleContainer.append(this.searchGroups.people.list);
    this.searchGroups.people.container.append(peopleContainer);
    const peopleScrollable = new ScrollableX(peopleContainer);

    let first = true;
    let hideNewBtnMenuTimeout: number;
    // const transition = Transition.bind(null, searchContainer.parentElement, 150);
    const transition = TransitionSlider({
      content: searchContainer.parentElement,
      type: 'zoom-fade',
      transitionTime: 150,
      onTransitionStart: (id) => {
        searchContainer.parentElement.parentElement.classList.toggle('is-search-active', id === 1);
      },
      onTransitionEnd: (id) => {
        if(hideNewBtnMenuTimeout) clearTimeout(hideNewBtnMenuTimeout);

        if(id === 0 && !first) {
          searchSuper.selectTab(0, false);
          this.inputSearch.onClearClick();
          hideNewBtnMenuTimeout = window.setTimeout(() => {
            hideNewBtnMenuTimeout = 0;
            this.newBtnMenu.classList.remove('is-hidden');
            this.hasUpdate && this.updateBtn.classList.remove('is-hidden');
          }, 150);
        }

        first = false;
      }
    });

    transition(0);

    const activeClassName = 'is-visible';
    const onFocus = () => {
      this.toolsBtn.classList.remove(activeClassName);
      this.backBtn.classList.add(activeClassName);
      this.newBtnMenu.classList.add('is-hidden');
      this.updateBtn.classList.add('is-hidden');
      this.toolsBtn.parentElement.firstElementChild.classList.toggle('state-back', true);

      const navigationType: NavigationItem['type'] = 'global-search';
      if(!IS_MOBILE_SAFARI && !appNavigationController.findItemByType(navigationType)) {
        appNavigationController.pushItem({
          onPop: () => {
            if(this.isAnimatingCollapse) return false;
            close();
          },
          type: navigationType
        });
      }

      transition(1);

      this.buttonsContainer.classList.add('is-visible');
      this.isSearchActive = true;
      this.onSomethingOpenInsideChange();
    };

    this.inputSearch.input.addEventListener('focus', onFocus);
    onFocus();

    attachClickEvent(this.backBtn, (e) => {
      this.toolsBtn.classList.add(activeClassName);
      this.backBtn.classList.remove(activeClassName);
      this.toolsBtn.parentElement.firstElementChild.classList.toggle('state-back', false);

      appNavigationController.removeByType('global-search');

      transition(0);
      this.buttonsContainer.classList.remove('is-visible');
      this.isSearchActive = false;
      this.onSomethingOpenInsideChange(true);
    });

    const clearRecentSearchBtn = ButtonIcon('close');
    this.searchGroups.recent.nameEl.append(clearRecentSearchBtn);
    clearRecentSearchBtn.addEventListener('click', () => {
      confirmationPopup({
        descriptionLangKey: 'Search.Confirm.ClearHistory',
        button: {
          langKey: 'ClearButton',
          isDanger: true
        }
      }).then(() => {
        return this.managers.appUsersManager.clearRecentSearch().then(() => {
          this.searchGroups.recent.clear();
        });
      });
    });

    return this.searchInitResult = {
      open: (focus = true) => {
        onFocus();
        focus && this.inputSearch.input.focus();
      },
      openWithPeerId: (peerId: PeerId) => {
        onFocus();
        this.inputSearch.input.focus();

        selectedPeerId = peerId;

        this.inputSearch.onChange(this.inputSearch.value = '');

        const element = renderEntity(peerId);
        this.inputSearch.container.append(element);

        element.addEventListener('click', () => {
          unselectEntity(element);
        });

        pickedElements.push(element);
        fastRaf(() => {
          updatePicked();
        });
      },
      close: () => {
        close();
      }
    };
  }

  public closeSearch() {
    simulateClickEvent(this.backBtn);
  }

  public createTab<T extends SliderSuperTab>(
    ctor: SliderSuperTabConstructable<T>,
    destroyable = true,
    doNotAppend?: boolean
  ) {
    const ctorsToOpenInPopup = [AppSettingsTab, AppGeneralSettingsTab, AppEditFolderTab, AppChatFoldersTab]
    if(this.isCollapsed() && !mediaSizes.isLessThanFloatingLeftSidebar && ctorsToOpenInPopup.includes(ctor as any)) {
      const popup = new SettingsSliderPopup(this.managers);
      popup.show();
      return popup.slider.createTab(ctor, destroyable, doNotAppend);
    }
    return super.createTab(ctor, destroyable, doNotAppend);
  }

  public async closeTabsBefore(clb: () => void) {
    this.closeEverythingInside() && await pause(200);
    clb();
  }

  public openArchiveTab() {
    this.closeTabsBefore(() => {
      this.createTab(AppArchivedTab).open();
    });
  }

  public addAccount = async(e: MouseEvent | TouchEvent) => {
    const totalAccounts = await AccountController.getTotalAccounts();
    if(totalAccounts >= MAX_ACCOUNTS) return;

    const hasSomeonePremium = await apiManagerProxy.hasSomeonePremium();

    if(totalAccounts === MAX_ACCOUNTS_FREE && !hasSomeonePremium) {
      new AccountsLimitPopup().show();
      return;
    }

    localStorage.setItem('previous-account', getCurrentAccount() + '');
    const isUsingPasscode = await DeferredIsUsingPasscode.isUsingPasscode();
    const openTabs = apiManagerProxy.getOpenTabsCount();

    const newTab = e.ctrlKey || e.metaKey || (openTabs <= 1 && isUsingPasscode);
    if(!newTab) {
      appImManager.goOffline();

      localStorage.setItem('should-animate-auth', 'true');

      const chatsPageEl = document.querySelector('.page-chats');
      chatsPageEl.classList.add('main-screen-exit');
      await doubleRaf();
      chatsPageEl.classList.add('main-screen-exiting');
      await pause(200);
    }

    changeAccount((totalAccounts + 1) as ActiveAccountNumber, newTab);
  };
}

export class SettingChatListSection extends SettingSection {
  public sortedList: SortedUserList;

  constructor(options: SettingSectionOptions & {sortedList: SortedUserList}) {
    super(options);

    this.sortedList = options.sortedList;

    this.content.append(this.sortedList.list);
  }

  public makeButton(options: ButtonOptions) {
    const button = Button('folder-category-button btn btn-primary btn-transparent', options);
    if(this.title) this.content.insertBefore(button, this.title.nextSibling);
    else this.content.prepend(button);
    return button;
  }
}

const appSidebarLeft = new AppSidebarLeft();
MOUNT_CLASS_TO.appSidebarLeft = appSidebarLeft;
export default appSidebarLeft;

function getVersionLink() {
  const btnMenuFooter = document.createElement('a');
  btnMenuFooter.href = `https://github.com/phantomyard/phantomchat/releases/tag/phantomchat-v${App.version}`;
  setBlankToAnchor(btnMenuFooter);
  btnMenuFooter.classList.add('btn-menu-footer');
  btnMenuFooter.addEventListener(CLICK_EVENT_NAME, (e) => {
    e.stopPropagation();
    contextMenuController.close();
  });
  const t = document.createElement('span');
  t.classList.add('btn-menu-footer-text');
  t.textContent = `PhantomChat v${App.version}`;
  btnMenuFooter.append(t);

  return btnMenuFooter;
  // btnMenu.classList.add('has-footer');
  // btnMenu.append(btnMenuFooter);

  // const a = btnMenu.querySelector('.a .btn-menu-item-icon');
  // if(a) a.textContent = 'A';
}

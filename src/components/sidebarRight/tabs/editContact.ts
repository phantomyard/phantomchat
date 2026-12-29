/*
 * https://github.com/morethanwords/tweb
 * Copyright (C) 2019-2021 Eduard Kuzmenko
 * https://github.com/morethanwords/tweb/blob/master/LICENSE
 */

import {SliderSuperTab} from '@components/slider'
import InputField from '@components/inputField';
import EditPeer from '@components/editPeer';
import Row, {CreateRowFromCheckboxField} from '@components/row';
import CheckboxField from '@components/checkboxField';
import Button, {replaceButtonIcon} from '@components/button';
import rootScope from '@lib/rootScope';
import {i18n} from '@lib/langPack';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import toggleDisability from '@helpers/dom/toggleDisability';
import getPeerId from '@appManagers/utils/peers/getPeerId';
import SettingSection from '@components/settingSection';
import wrapPeerTitle from '@components/wrappers/peerTitle';
import {wrapEmojiTextWithEntities} from '@lib/richTextProcessor/wrapEmojiText';
import EditFolderInput from '@components/sidebarLeft/tabs/editFolderInput';
import {toastNew, toast} from '@components/toast';
import {isP2PPeerId} from '@lib/phantomchat/bridge-invariants';
import {bindLocalAccessControl, createLocalAccessChip} from '@components/localAccessChip';
import appSidebarRight from '..';

export default class AppEditContactTab extends SliderSuperTab {
  private nameInputField: InputField;
  private editPeer: EditPeer;
  private sharePhoneCheckboxField: CheckboxField;
  private contactPubkey: string | null = null;
  private modelSettings: HTMLElement | undefined;
  public peerId: PeerId;
  /**
   * Opened from the Contacts list on a phone: the pane covers the chat, so it
   * gets a back arrow, and closing it lands in that chat (#442 narrow rule:
   * a contact tap must reach the conversation).
   */
  public onPhone = false;

  public async init() {
    const {peerId} = this;
    const userId = peerId.toUserId();
    this.container.classList.add('edit-peer-container', 'edit-contact-container', 'peer-editor-pane');
    const [isContact, privacy] = await Promise.all([
      userId ? this.managers.appUsersManager.isContact(userId) : Promise.resolve(false),
      this.managers.appPrivacyManager.getPrivacy('inputPrivacyKeyPhoneNumber')
    ]);
    const isNew = !isContact;
    this.setTitle('Edit');
    const newCloseBtn = this.closeBtn.cloneNode(true) as HTMLElement;
    this.closeBtn.replaceWith(newCloseBtn);
    this.closeBtn = newCloseBtn;
    // Back arrow (the tab default) over the chat on a phone; a close X beside
    // the chat everywhere else.
    if(!this.onPhone) replaceButtonIcon(this.closeBtn, 'close');

    attachClickEvent(this.closeBtn, () => {
      this.close();
      appSidebarRight.toggleSidebar(false);
    }, {listenerSetter: this.listenerSetter});

    let isProvider = false;
    let providerSection: SettingSection | undefined;
    let notificationsRow: Row | undefined;
    {
      const section = new SettingSection({noDelimiter: true});
      const inputFields: InputField[] = [];

      const inputWrapper = document.createElement('div');
      inputWrapper.classList.add('input-wrapper');

      const user = userId ? await this.managers.appUsersManager.getUser(userId) : undefined;
      const isBot = !!user?.pFlags?.bot;

      // Contact type decides whether Local tools is offered at all.
      const {getPubkey} = await import('@lib/phantomchat/virtual-peers-db');
      const contactPubkey = userId && isP2PPeerId(Number(userId)) ? await getPubkey(Number(userId)) : null;
      const prefsMod = await import('@lib/phantomchat/contact-prefs');
      const {resolveContactKindForPeer} = await import('@lib/phantomchat/contact-kind');
      const {kind: contactKind, prefs} = await resolveContactKindForPeer(contactPubkey, isBot);
      this.contactPubkey = contactPubkey;
      // A Provider contact's name is its persona's name on this app's engine:
      // read-only, so the two cannot drift apart.
      const providerPersona = contactKind === 'provider' ? prefs?.persona : undefined;
      isProvider = !!(contactPubkey && providerPersona);

      // Contacts redesign: one Contact Name field (no last name, no note).
      // A legacy contact's first + last name are shown joined, and saving
      // writes the whole name to the first-name slot.
      this.nameInputField = new InputField({
        label: 'ContactName',
        name: 'contact-name',
        maxLength: 70,
        required: true,
        canBeEdited: !isProvider
      });

      if(userId) {
        if(user) {
          const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ');
          if(isNew && !fullName) {
            this.nameInputField.setDraftValue('');
          } else {
            this.nameInputField.setOriginalValue(fullName);
          }
        }
      }

      inputWrapper.append(this.nameInputField.container);
      if(isProvider) this.nameInputField.container.setAttribute('data-readonly', '1');
      inputFields.push(this.nameInputField);
      // Phantom and Provider: main's Local tools gate (phantombot #747) only
      // exists in a desktop build, and main's list is the truth. Adding the
      // contact turned it on and there is no off switch; a contact main has
      // no grant for gets the warning chip with Enable, below.
      const localToolsMod = prefsMod.kindSupportsLocalTools(contactKind) ? await import('@lib/phantomchat/local-tools') : undefined;
      const localToolsApi = localToolsMod?.getLocalToolsApi();
      const offerLocalTools = !!contactPubkey && !!localToolsApi;
      const localToolsOn = offerLocalTools ?
        (await localToolsApi.enabled().catch((): string[] => [])).includes(contactPubkey) :
        false;

      // Provider: Provider, Model and the gated Voice ID, under ONE Save. It
      // goes below the name; Notifications and Delete Contact stay last.
      // A desktop app that has them shows the phantom's own models, for its
      // phantoms and for those of a phantombot installed on this PC alike.
      const {getDesktopPhantombot, getDesktopPhantomSettings} = await import('@lib/phantomchat/desktop-api');
      const bridge = getDesktopPhantombot();
      if(bridge && contactPubkey && getDesktopPhantomSettings() && (isProvider || contactKind === 'phantom')) {
        this.modelSettings = document.createElement('div');
        void this.mountModels(contactPubkey, providerPersona)
        .catch((err) => console.error('[PhantomChat] model settings', err));
      } else if(isProvider) {
        if(bridge) {
          const [{mountProviderModelEditor, mountVoiceOnlyEditor}, {createContactVoicePicker}] = await Promise.all([
            import('@lib/phantomchat/provider-contact-editor'), import('@lib/phantomchat/voice-models')
          ]);
          const title = document.createElement('span');
          title.textContent = 'Provider and model';
          providerSection = new SettingSection({name: title});
          const modelSection = providerSection;
          const voice = await createContactVoicePicker(contactPubkey).catch((): undefined => undefined);
          let why = 'no answer';
          // The Voice ID never goes down with the provider editor: without
          // one it mounts alone, with its own Save and the reason.
          const fallback = (reason: string) => {
            if(!voice) return modelSection.container.remove();
            const alone = mountVoiceOnlyEditor(modelSection.content, voice, reason);
            this.middlewareHelper.get().onDestroy(() => alone.destroy());
          };
          void mountProviderModelEditor(modelSection.content, providerPersona, (method, params) => bridge.call(method, params), {
            voice,
            onUnavailable: (reason) => {why = reason;},
            harness: prefs?.harness,
            // The brain is already saved; a prefs store that cannot write only
            // costs the Edit pane its preselection, so it is logged, not thrown.
            onHarnessSaved: (harness) => prefsMod.setContactPrefs(contactPubkey, {harness}).then(() => {}, (err) => {
              console.warn('[PhantomChat] could not save the contact\'s CLI', err);
            })
          })
          .then((editor) => {
            if(!editor) fallback(why);
            else this.middlewareHelper.get().onDestroy(() => editor.destroy());
          }, (err: unknown) => fallback(err instanceof Error && err.message ? err.message : why));
        }
      }

      this.editPeer = new EditPeer({
        peerId: peerId,
        inputFields,
        listenerSetter: this.listenerSetter,
        doNotEditAvatar: true,
        middleware: this.middlewareHelper.get()
      });
      if(!isProvider) this.content.append(this.editPeer.nextBtn);

      if(peerId) {
        // Display-only: only the user's own profile picture is editable.
        const div = document.createElement('div');
        div.classList.add('avatar-static');
        div.append(this.editPeer.avatarElem.node);

        const notificationsCheckboxField = new CheckboxField({
          text: 'Notifications'
        });

        notificationsCheckboxField.input.addEventListener('change', (e) => {
          if(!e.isTrusted) {
            return;
          }

          this.managers.appMessagesManager.togglePeerMute({peerId});
        });

        this.listenerSetter.add(rootScope)('notify_settings', async(update) => {
          if(update.peer._ !== 'notifyPeer') return;
          const updatedPeerId = getPeerId(update.peer.peer);
          if(updatedPeerId === peerId) {
            const enabled = !(await this.managers.appNotificationsManager.isMuted(update.notify_settings));
            if(enabled !== notificationsCheckboxField.checked) {
              notificationsCheckboxField.checked = enabled;
            }
          }
        });

        section.content.append(div, inputWrapper);

        if(offerLocalTools && !localToolsOn) {
          // Only a contact with no grant gets anything here: the warning chip,
          // whose Enable grants it with no dialog.
          const pubkey = this.contactPubkey;
          const chip = createLocalAccessChip();
          bindLocalAccessControl({
            chip,
            on: false,
            setLocalTools: async(wanted) => {
              const user = await this.managers.appUsersManager.getUser(userId).catch((): undefined => undefined);
              const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ') || 'This contact';
              return localToolsMod.setPhantomLocalTools(pubkey, wanted, name);
            },
            // Nothing reads this to decide; it keeps an older build's switch right.
            mirror: (on) => prefsMod.setContactPrefs(pubkey, {localTools: on}),
            onError: (err) => {
              console.error('[PhantomChat] failed to save Local tools', err);
              toastNew({langPackKey: 'Error.AnError'});
            }
          });
          section.content.append(chip.container);
        }

        notificationsRow = new Row({
          checkboxField: notificationsCheckboxField,
          withCheckboxSubtitle: true,
          listenerSetter: this.listenerSetter
        });

        const enabled = !(await this.managers.appNotificationsManager.isPeerLocalMuted({peerId, respectType: false}));
        notificationsCheckboxField.checked = enabled;
      } else {
        section.content.append(inputWrapper);
      }

      this.scrollable.append(section.container);
      if(providerSection) this.scrollable.append(providerSection.container);
      if(this.modelSettings) this.scrollable.append(this.modelSettings);
    }

    if(peerId) {
      // Bottom: Notifications, then Delete Contact.
      const section = new SettingSection();
      if(notificationsRow) section.content.append(notificationsRow.container);

      const btnDelete = Button('btn-primary btn-transparent danger', {icon: 'delete', text: 'PeerInfo.DeleteContact'});

      attachClickEvent(btnDelete, async() => {
        const {default: confirmDeleteContact} = await import('@components/phantomchat/confirmDeleteContact');
        if(!await confirmDeleteContact(peerId)) return;
        const toggle = toggleDisability([btnDelete], true);

        try {
          if(isP2PPeerId(Number(userId))) {
            // The one delete path (delete-contact.ts): a Provider contact's
            // persona and local data first, then the contact, here and on
            // every other device.
            const {deleteContact} = await import('@lib/phantomchat/delete-contact');
            const outcome = await deleteContact(Number(userId));
            if(outcome !== 'deleted') {
              toggle();
              toast(i18n(outcome === 'unresolved' ? 'Contact.Delete.CouldNotResolve' : 'Contact.Delete.ChatNotReady'));
              return;
            }
          } else {
            if(userId) {
              await this.managers.appUsersManager.deleteContacts([userId]);
            }
            await rootScope.managers.appMessagesManager.flushHistory({peerId, justClear: false, revoke: true});
            rootScope.dispatchEvent('dialog_drop', {peerId} as any);
          }

          this.close();
          appSidebarRight.toggleSidebar(false);
          toast(i18n('Contact.Delete.Success'));
        } catch(err) {
          console.error('[PhantomChat] failed to delete contact:', err);
          toggle();
          toast(i18n('Contact.Delete.Failed'));
        }
      }, {listenerSetter: this.listenerSetter});

      section.content.append(btnDelete);

      this.scrollable.append(section.container);
    } else if(
      privacy.some((privacyRule) => privacyRule._ === 'privacyValueDisallowAll') &&
      !privacy.some((privacyRule) => privacyRule._ === 'privacyValueAllowUsers' && privacyRule.users.includes(userId))
    ) {
      const section = new SettingSection({
        caption: 'NewContact.Exception.ShareMyPhoneNumber.Desc',
        captionArgs: [await wrapPeerTitle({peerId: this.peerId})]
      });
      const checkboxField = this.sharePhoneCheckboxField = new CheckboxField({
        text: 'NewContact.Exception.ShareMyPhoneNumber',
        checked: true
      });
      const row = CreateRowFromCheckboxField(checkboxField);

      section.content.append(row.container);

      this.scrollable.append(section.container);
    }

    attachClickEvent(this.editPeer.nextBtn, async() => {
      this.editPeer.nextBtn.disabled = true;

      try {
        // PhantomChat P2P peers are synthetic (no Telegram backend), so the
        // stock contacts.addContact path no-ops against the virtual-MTProto
        // server and the rename silently reverts. Drive the working P2P
        // rename primitives instead.
        const {isP2PPeer} = await import('@lib/phantomchat/phantomchat-bridge');
        if(isP2PPeer(Number(userId))) {
          const {renameP2PContact} = await import('@lib/phantomchat/rename-p2p-contact');
          if(this.nameInputField.isChanged()) {
            await renameP2PContact(Number(userId), this.nameInputField.value, '');
          }
        } else {
          await this.managers.appUsersManager.addContact(
            userId,
            this.nameInputField.value,
            '',
            (await this.managers.appUsersManager.getUser(userId)).phone,
            this.sharePhoneCheckboxField?.checked
          )
        }
      } catch(error) {
        console.error(error)
        toastNew({langPackKey: 'Error.AnError'});
        return
      }

      this.editPeer.nextBtn.removeAttribute('disabled');
      this.close();
      appSidebarRight.toggleSidebar(false);
    }, {listenerSetter: this.listenerSetter});
  }
  /** The phantom's models. Nothing for a phantom that does not run on this PC. */
  private async mountModels(pubkey: string, persona: string | undefined): Promise<void> {
    const middleware = this.middlewareHelper.get();
    const {findPhantomTarget} = await import('@lib/phantomchat/local-phantom-offer');
    const target = persona ? {persona} : await findPhantomTarget(pubkey);
    if(!target || !middleware()) return;
    const [{mountPhantomSettings}, desktop, voiceModels, {confirmReembed}, prefs] = await Promise.all([
      import('@lib/phantomchat/phantom-settings-editor'),
      import('@lib/phantomchat/desktop-api'),
      import('@lib/phantomchat/voice-models'),
      import('@components/sidebarLeft/tabs/phantomchatEmbeddings'),
      import('@lib/phantomchat/contact-prefs')
    ]);
    const bridge = desktop.getDesktopPhantombot();
    const embeddings = desktop.getDesktopEmbeddings();
    const editor = await mountPhantomSettings(this.modelSettings, target, {
      api: desktop.getDesktopPhantomSettings(),
      call: (method, params) => bridge.call(method, params),
      voiceCall: desktop.getDesktopVoiceModels()?.call,
      serverVoice: () => voiceModels.createContactVoicePicker(pubkey),
      embeddingProviders: embeddings?.providers ? () => embeddings.providers() : undefined,
      confirmReembed,
      // Only a Provider contact's prefs say what it runs on.
      onHarnessSaved: async(harness) => {
        if(!persona) return;
        await prefs.setContactPrefs(pubkey, {harness}).catch((err) => {
          console.warn('[PhantomChat] could not save the contact\'s CLI', err);
        });
      }
    });
    if(middleware()) middleware.onDestroy(() => editor.destroy());
    else editor.destroy();
  }
}

/**
 * A click on a contact in the Contacts list. The chat always opens first, so
 * every tap reaches the conversation (also a contact with no chat yet: the
 * Contacts list is the new-DM flow). On a wide screen the Edit pane sits to
 * the right of the chat and the Contacts list stays open on the left. On a
 * phone the Edit pane covers the chat, and its back arrow lands in the chat.
 * Clicking another contact replaces the pane.
 */
export async function openContactEditor(peerId: PeerId): Promise<void> {
  const [{default: mediaSizes}, {default: appImManager}] = await Promise.all([
    import('@helpers/mediaSizes'),
    import('@lib/appImManager')
  ]);
  const onPhone = mediaSizes.isMobile;

  const existing = appSidebarRight.getTab(AppEditContactTab);
  if(existing) existing.close();

  await appImManager.setInnerPeer({peerId});

  const tab = appSidebarRight.createTab(AppEditContactTab, true);
  tab.peerId = peerId;
  tab.onPhone = onPhone;
  // open() before showing the sidebar: an empty history makes toggleSidebar
  // fall back to the native peer-info tab (see openAddContactPane).
  await tab.open();
  appSidebarRight.toggleSidebar(true);
}

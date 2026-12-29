/*
 * Phantoms of a phantombot already installed on this PC (desktop only): the app
 * offers each one it finds, once: "We found Max on this computer". Yes does
 * what New Contact > Scan does: it allows my npub on that phantom and adds it
 * as a contact. Nothing is moved or copied; the phantom keeps its npub, its
 * memory and its own settings.
 *
 * Never offered: a phantom that is already a contact, one this account deleted
 * (AGENTS.md rule 17: a delete is final), and one that got a "Not now".
 */
import type {LocalPersonaListing, PhantomTarget} from '@lib/phantomchat/desktop-api';
import {localPhantomDisplayName} from '@lib/phantomchat/local-phantoms';

const DISMISSED_KEY = 'phantomchat-local-phantom-offers';

export interface OfferDeps {
  list(): Promise<LocalPersonaListing[]>;
  /** npub1... to 64-hex. Throws on a malformed npub. */
  decode(npub: string): string;
  hasContact(hex: string): Promise<boolean>;
  deletedAt(hex: string): Promise<number>;
  dismissed(npub: string): boolean;
  dismiss(npub: string): void;
  ask(name: string): Promise<boolean>;
  add(phantom: LocalPersonaListing, name: string): Promise<void>;
  failed(name: string, err: unknown): void;
}

/** Offer what is new on this PC, one question at a time. */
export async function offerLocalPhantoms(deps: OfferDeps): Promise<void> {
  for(const phantom of await deps.list()) {
    const {npub, persona} = phantom;
    if(!npub || deps.dismissed(npub)) continue;
    let hex: string;
    try {
      hex = deps.decode(npub);
    } catch{
      continue;
    }
    if(await deps.hasContact(hex) || await deps.deletedAt(hex) > 0) continue;
    const name = localPhantomDisplayName(persona);
    if(!await deps.ask(name)) {
      deps.dismiss(npub);
      continue;
    }
    try {
      await deps.add(phantom, name);
    } catch(err) {
      deps.failed(name, err);
    }
  }
}

function readDismissed(): string[] {
  try {
    const stored = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : [];
  } catch{
    return [];
  }
}

async function ask(name: string): Promise<boolean> {
  const {default: confirmationPopup} = await import('@components/confirmationPopup');
  const use = {text: document.createTextNode('Use here')};
  try {
    await confirmationPopup({
      title: `We found ${name} on this computer`,
      descriptionRaw: `Use ${name} here? It becomes a contact in this app and keeps its own memory and settings. Nothing is moved. You can also do this later with New Contact > Scan.`,
      button: use,
      buttons: [use, {text: document.createTextNode('Not now'), isCancel: true}]
    });
    return true;
  } catch{
    return false;
  }
}

/** Boot wiring. No-op outside the desktop app and without an installed phantombot. */
export async function offerLocalPhantomsAtBoot(ownHex: string): Promise<void> {
  const {getDesktopLocalPersonas, getDesktopPhantomSettings} = await import('@lib/phantomchat/desktop-api');
  const api = getDesktopLocalPersonas();
  // Offered by the app whose Edit screen can then change the phantom's models.
  if(!api || !getDesktopPhantomSettings()) return;
  const [{npubEncode, decodePubkey}, peers, {whenBootSettled}, {whenContactsSettled}] = await Promise.all([
    import('@lib/phantomchat/nostr-identity'),
    import('@lib/phantomchat/virtual-peers-db'),
    import('@lib/phantomchat/phantomchat-ready-gate'),
    import('@lib/phantomchat/sender-gate')
  ]);
  // Contacts sync first: it brings the deletes of my other devices.
  await Promise.all([whenBootSettled(), whenContactsSettled()]);
  const ownNpub = npubEncode(ownHex);
  const id = (npub: string) => `${ownNpub}|${npub}`;
  await offerLocalPhantoms({
    list: async() => {
      const res = await api.list(ownNpub);
      return res?.ok && Array.isArray(res.value) ? res.value : [];
    },
    decode: decodePubkey,
    hasContact: (hex) => peers.hasStoredMapping(hex),
    deletedAt: (hex) => peers.getDeletedPeer(hex),
    dismissed: (npub) => readDismissed().includes(id(npub)),
    dismiss: (npub) => {
      try {
        localStorage.setItem(DISMISSED_KEY, JSON.stringify([...readDismissed(), id(npub)]));
      } catch{ /* asked again next time */ }
    },
    ask,
    add: async({persona}, name) => {
      const allowed = await api.allow(persona, ownNpub);
      if(allowed.ok === false) throw new Error(allowed.error?.message);
      const [{addTypedContact}, {default: rootScope}] = await Promise.all([
        import('@components/sidebarRight/tabs/addContact'), import('@lib/rootScope')
      ]);
      await addTypedContact(rootScope.managers, {npub: allowed.value.npub, nickname: name, kind: 'phantom', notifications: true});
      if(allowed.value.added && !allowed.value.restarted) {
        const {toast} = await import('@components/toast');
        toast(`Restart phantombot so ${name} can answer you here`);
      }
    },
    failed: (name, err) => {
      console.error('[local-phantom-offer]', err);
      void import('@components/toast').then(({toast}) => {
        toast(`Could not add ${name}: ${err instanceof Error && err.message ? err.message : 'no answer'}`);
      });
    }
  });
}

/** The phantom of the installed phantombot with this key, if it runs on this PC. */
export async function findPhantomTarget(pubkey: string): Promise<PhantomTarget | undefined> {
  const [{getDesktopLocalPersonas}, {npubEncode}] = await Promise.all([
    import('@lib/phantomchat/desktop-api'),
    import('@lib/phantomchat/nostr-identity')
  ]);
  const own = (window as {__phantomchatOwnPubkey?: string}).__phantomchatOwnPubkey;
  const api = getDesktopLocalPersonas();
  if(!api || !own) return undefined;
  const res = await api.list(npubEncode(own)).catch((): undefined => undefined);
  if(!res?.ok || !Array.isArray(res.value)) return undefined;
  const npub = npubEncode(pubkey);
  const found = res.value.find((p) => p.npub === npub);
  return found && {persona: found.persona, host: true};
}

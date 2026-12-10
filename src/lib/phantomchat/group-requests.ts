/**
 * Phantom group requests (docs/GROUP-REQUESTS.md).
 *
 * A phantom in a group may ask for three changes: add a phantom, remove a
 * phantom, or rename the session it is in. It cannot make them itself — every
 * membership and info control is admin-only on every device (#505), and that
 * stays true. Instead it sends a REQUEST to its principal's app, and the app
 * makes the change AS THE ADMIN through the ordinary GroupAPI paths, after
 * checking the rules below. So nothing about the group protocol changes for
 * the other members: they see an admin add, remove or rename, exactly as if
 * the principal had tapped it.
 *
 * The rules (all checked here, on the admin's own device):
 *   - the requester is a current member of the group and a Phantom contact;
 *   - this device's account is the group's admin, and the group is not archived;
 *   - add / remove: in a group OR a session (a phantom may pull a teammate
 *     into the chat it is working in, exactly as the principal can from the
 *     session's own edit pane), and the target is a Phantom contact of this
 *     account — never a human, never me;
 *   - rename: sessions only, and only while the title is still automatic
 *     (the default, or the name an automatic rename last gave it). A title a
 *     human chose is never overwritten by a phantom's own rename;
 *   - rename with `asked` (the principal asked the phantom for it in that
 *     conversation): a session or a classic group, whoever chose the title.
 *     It is written as the principal's own title (no `autoName`), so later
 *     automatic renames refuse. A person's rename that lands while the
 *     request is in flight still wins.
 *
 * Every request is answered, so the phantom knows what happened. A request
 * older than REQUEST_MAX_AGE_SECONDS is a relay replay and is ignored without
 * an answer, and a request id is acted on once per device.
 */
import {decodePubkey} from './nostr-identity';
import {groupRequestContent, groupRequestTags} from './group-requests-wire';
import {DEFAULT_SESSION_GROUP_NAME, SESSION_NAME_PREFIX_LENGTH} from './group-sessions';
import type {GroupRecord} from './group-types';
import {kindIsAi, type ContactKind} from './contact-prefs';

export type GroupRequestAction = 'add_member' | 'remove_member' | 'rename';
export const GROUP_REQUEST_ACTIONS: readonly GroupRequestAction[] = ['add_member', 'remove_member', 'rename'];

export interface GroupRequest {
  t: 'request';
  requestId: string;
  groupId: string;
  action: GroupRequestAction;
  /** add/remove: hex pubkey, npub, or the contact's name. */
  target?: string;
  /** rename: the new title. */
  name?: string;
  /** rename: the principal asked for this rename (see the rules above). */
  asked?: true;
}

export type GroupRequestStatus = 'ok' | 'refused' | 'error';

export interface GroupRequestResult {
  t: 'result';
  requestId: string;
  status: GroupRequestStatus;
  message: string;
  /** add/remove: the target's hex pubkey, once resolved. */
  target?: string;
  /** add/remove ok: the member list after the change. */
  members?: string[];
  /** rename ok: the title now in place. */
  name?: string;
}

/** A request this old (either way) is a relay replay, not a live ask. */
export const REQUEST_MAX_AGE_SECONDS = 120;
const REQUEST_ID_RE = /^[\w-]{1,64}$/;
const GROUP_ID_RE = /^[0-9a-f]{16,256}$/;
const HEX_RE = /^[0-9a-f]{64}$/;

export function parseGroupRequest(content: string): GroupRequest | undefined {
  let p: any;
  try {
    p = JSON.parse(content);
  } catch{
    return undefined;
  }
  if(!p || typeof p !== 'object' || p.t !== 'request') return undefined;
  if(typeof p.requestId !== 'string' || !REQUEST_ID_RE.test(p.requestId)) return undefined;
  if(typeof p.groupId !== 'string' || !GROUP_ID_RE.test(p.groupId)) return undefined;
  if(!GROUP_REQUEST_ACTIONS.includes(p.action)) return undefined;
  return {
    t: 'request',
    requestId: p.requestId,
    groupId: p.groupId,
    action: p.action,
    ...(typeof p.target === 'string' ? {target: p.target.slice(0, 256)} : {}),
    ...(typeof p.name === 'string' ? {name: p.name.slice(0, 1024)} : {}),
    ...(p.action === 'rename' && p.asked === true ? {asked: true as const} : {})
  };
}

/** A session title from a phantom: one line, no control characters, capped. */
export function cleanSessionTitle(name: string | undefined): string {
  return (name || '')
  .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, SESSION_NAME_PREFIX_LENGTH)
  .trim();
}

/** Is this session's title still one an automatic rename gave it? */
export function sessionTitleIsAutomatic(group: Pick<GroupRecord, 'name' | 'autoName'>): boolean {
  return group.name === DEFAULT_SESSION_GROUP_NAME || (!!group.autoName && group.name === group.autoName);
}

export type GroupRequestPlan =
  | {op: 'add'; target: string}
  | {op: 'remove'; target: string}
  | {op: 'rename'; name: string; asked?: true}
  | {op: 'none'; message: string; target?: string; name?: string}
  | {op: 'refuse'; status: Exclude<GroupRequestStatus, 'ok'>; message: string};

export interface GroupRequestFacts {
  ownPubkey: string;
  sender: string;
  request: GroupRequest;
  group: GroupRecord | null | undefined;
  /** The sender's contact type on this device. */
  senderKind: ContactKind | undefined;
  /** add/remove: the resolved target, or why it could not be resolved. */
  target?: {pubkey: string; kind: ContactKind | undefined} | {error: string};
}

/** Refusal for a session whose title was not set automatically: a person
 *  chose it, or it was named before automatic names were recorded. */
export const TITLE_LOCKED = 'this session\'s title was not set automatically (a person chose it, or it predates automatic naming), so it is kept';

/** Refusal for an asked rename that lost a race: the title changed while the
 *  request was in flight, and the newer title stands. */
export const TITLE_CHANGED = 'the title changed while this request was in flight, so the newer title is kept';

const refuse = (message: string): GroupRequestPlan => ({op: 'refuse', status: 'refused', message});

/** The whole policy, as a pure function of what this device knows. */
export function planGroupRequest(f: GroupRequestFacts): GroupRequestPlan {
  const {group, request} = f;
  if(!group) return refuse('this group is not on the principal\'s app');
  if(group.adminPubkey !== f.ownPubkey) return refuse('the principal is not this group\'s admin, so the app cannot change it');
  if(!group.members.includes(f.sender)) return refuse('you are not a member of this group');
  if(!kindIsAi(f.senderKind)) return refuse('only a Phantom or Provider contact can ask for group changes');
  if(group.archivedAt) return refuse('this group is archived (read-only)');
  const isSession = group.kind === 'session';

  if(request.action === 'rename') {
    const asked = request.asked === true;
    if(!isSession && !asked) return refuse('only a session can be renamed by a phantom on its own; a group is renamed only when the principal asks');
    const name = cleanSessionTitle(request.name);
    if(!name) return {op: 'refuse', status: 'error', message: 'the new title is empty'};
    if(!asked && !sessionTitleIsAutomatic(group)) return refuse(TITLE_LOCKED);
    if(name === group.name) return {op: 'none', message: `the ${isSession ? 'session' : 'group'} already has this title`, name};
    return asked ? {op: 'rename', name, asked: true} : {op: 'rename', name};
  }

  if(!f.target) return {op: 'refuse', status: 'error', message: 'no member named'};
  if('error' in f.target) return {op: 'refuse', status: 'error', message: f.target.error};
  const {pubkey, kind} = f.target;
  if(pubkey === f.ownPubkey || pubkey === group.adminPubkey) return refuse('the group\'s admin can never be added or removed by a phantom');
  if(!kindIsAi(kind)) return refuse('only Phantom or Provider contacts can be added or removed by a phantom, never a person');
  if(request.action === 'add_member') {
    if(group.members.includes(pubkey)) return {op: 'none', message: 'already a member', target: pubkey};
    return {op: 'add', target: pubkey};
  }
  if(!group.members.includes(pubkey)) return {op: 'none', message: 'not a member', target: pubkey};
  return {op: 'remove', target: pubkey};
}

// ─── Target resolution ──────────────────────────────────────────

export interface ContactLike {
  pubkey: string;
  displayName?: string;
  nostrProfile?: {name?: string; display_name?: string};
}

/** The names a contact answers to, lowercased. */
function contactNames(c: ContactLike): string[] {
  return [c.displayName, c.nostrProfile?.display_name, c.nostrProfile?.name]
  .map((n) => (n || '').trim().toLowerCase())
  .filter(Boolean);
}

/**
 * A target written as a hex pubkey, an npub, or a contact's name. Names match
 * case-insensitively against Phantom contacts only (`isPhantom`), and a name
 * shared by two of them matches neither: a request never guesses.
 */
export function resolveTargetRef(
  ref: string,
  contacts: ContactLike[],
  isPhantom: (pubkey: string) => boolean
): {pubkey: string} | {error: string} {
  const raw = ref.trim().replace(/^@/, '');
  if(!raw) return {error: 'no member named'};
  const lower = raw.toLowerCase();
  if(HEX_RE.test(lower)) return {pubkey: lower};
  if(lower.startsWith('npub1')) {
    try {
      return {pubkey: decodePubkey(lower)};
    } catch{
      return {error: `'${raw}' is not a valid npub`};
    }
  }
  const matches = contacts.filter((c) => isPhantom(c.pubkey) && contactNames(c).includes(lower));
  const unique = [...new Set(matches.map((c) => c.pubkey))];
  if(unique.length === 1) return {pubkey: unique[0]};
  if(unique.length > 1) return {error: `more than one Phantom contact is called '${raw}'; use its npub`};
  return {error: `no Phantom contact called '${raw}' on the principal's app`};
}

// ─── Replay guard ───────────────────────────────────────────────

const SEEN_KEY = 'phantomchat:group-requests-seen';
const SEEN_MAX = 200;

/** True the first time this device sees `requestId` (then remembers it). */
export function firstSighting(requestId: string, now = Date.now()): boolean {
  let seen: Record<string, number> = {};
  try {
    seen = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}') || {};
  } catch{
    seen = {};
  }
  if(seen[requestId]) return false;
  seen[requestId] = now;
  const ids = Object.keys(seen).sort((a, b) => seen[a] - seen[b]);
  for(const id of ids.slice(0, Math.max(0, ids.length - SEEN_MAX))) delete seen[id];
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch{
    // A full or unavailable store only weakens replay dedupe; the age gate stays.
  }
  return true;
}

// ─── Receive ────────────────────────────────────────────────────

export interface GroupRequestDeps {
  ownPubkey: string;
  getGroup(groupId: string): Promise<GroupRecord | null | undefined>;
  kindOf(pubkey: string): Promise<ContactKind | undefined>;
  isContact(pubkey: string): Promise<boolean>;
  listContacts(): Promise<ContactLike[]>;
  isBlocked(pubkey: string): Promise<boolean>;
  addMember(groupId: string, pubkey: string): Promise<void>;
  removeMember(groupId: string, pubkey: string): Promise<void>;
  /** Rename a session ONLY if its title is still `expectedName` and still
   *  automatic when the write happens (checked inside the store's serialized
   *  write, not before it). Resolves false when a person's title got there
   *  first: nothing was written. */
  renameSession(groupId: string, name: string, expectedName: string): Promise<boolean>;
  /** The principal asked: rename a session or group ONLY if its title is still
   *  `expectedName` when the write happens, as the principal's own title.
   *  Resolves false when someone renamed it meanwhile. */
  renameAsked(groupId: string, name: string, expectedName: string): Promise<boolean>;
  reply(recipient: string, result: GroupRequestResult): Promise<void>;
  now?: () => number;
  log?: {warn(...args: any[]): void};
}

/**
 * One request rumor the unwrap bound to `msg.from`'s signature. Answers it
 * (unless it is stale, a duplicate, malformed or from a blocked sender).
 */
export async function handleGroupRequest(
  msg: {from: string; content: string; timestamp: number},
  deps: GroupRequestDeps
): Promise<GroupRequestResult | undefined> {
  const request = parseGroupRequest(msg.content);
  if(!request) return undefined;
  const nowSec = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  if(Math.abs(nowSec - msg.timestamp) > REQUEST_MAX_AGE_SECONDS) return undefined;
  const sender = msg.from.toLowerCase();
  if(sender === deps.ownPubkey) return undefined;
  if(await deps.isBlocked(sender).catch(() => false)) return undefined;
  if(!firstSighting(`${sender}:${request.requestId}`)) return undefined;

  const answer = async(result: Omit<GroupRequestResult, 't' | 'requestId'>): Promise<GroupRequestResult> => {
    const full: GroupRequestResult = {t: 'result', requestId: request.requestId, ...result};
    await deps.reply(sender, full).catch((err) => deps.log?.warn('[group-requests] answer not sent:', err));
    return full;
  };

  let plan: GroupRequestPlan;
  let group: GroupRecord | null | undefined;
  try {
    group = await deps.getGroup(request.groupId);
    const senderKind = (await deps.isContact(sender)) ? await deps.kindOf(sender) : undefined;
    let target: GroupRequestFacts['target'];
    if(request.action !== 'rename') {
      if(!request.target) {
        target = {error: 'no member named'};
      } else {
        const contacts = await deps.listContacts();
        const kinds = new Map<string, ContactKind | undefined>();
        await Promise.all(contacts.map(async(c) => kinds.set(c.pubkey, await deps.kindOf(c.pubkey))));
        const resolved = resolveTargetRef(request.target, contacts, (pk) => kindIsAi(kinds.get(pk)));
        if('error' in resolved) {
          target = resolved;
        } else {
          // A removal may name a member who is no contact of mine; their kind
          // then comes from what this device knows (a cached bot profile).
          const known = kinds.has(resolved.pubkey) || (await deps.isContact(resolved.pubkey));
          target = {pubkey: resolved.pubkey, kind: known ? await deps.kindOf(resolved.pubkey) : undefined};
        }
      }
    }
    plan = planGroupRequest({ownPubkey: deps.ownPubkey, sender, request, group, senderKind, target});
  } catch(err) {
    deps.log?.warn('[group-requests] could not evaluate request:', err);
    return answer({status: 'error', message: 'the app could not check this request'});
  }

  if(plan.op === 'refuse') return answer({status: plan.status, message: plan.message});
  if(plan.op === 'none') {
    return answer({
      status: 'ok',
      message: plan.message,
      ...(plan.target ? {target: plan.target, members: group?.members} : {}),
      ...(plan.name ? {name: plan.name} : {})
    });
  }
  try {
    if(plan.op === 'add') await deps.addMember(request.groupId, plan.target);
    else if(plan.op === 'remove') await deps.removeMember(request.groupId, plan.target);
    else if(plan.asked) {
      if(!(await deps.renameAsked(request.groupId, plan.name, group!.name))) {
        return answer({status: 'refused', message: TITLE_CHANGED});
      }
    } else if(!(await deps.renameSession(request.groupId, plan.name, group!.name))) {
      // The title changed between the policy check and the write (a person
      // renamed the session meanwhile): theirs stands.
      return answer({status: 'refused', message: TITLE_LOCKED});
    }
  } catch(err) {
    deps.log?.warn('[group-requests] change failed:', err);
    return answer({status: 'error', message: `the app could not make the change: ${(err as Error)?.message || 'unknown error'}`});
  }
  const after = await deps.getGroup(request.groupId).catch((): null => null);
  if(plan.op === 'rename') return answer({status: 'ok', message: 'renamed', name: plan.name});
  return answer({
    status: 'ok',
    message: plan.op === 'add' ? 'added' : 'removed',
    target: plan.target,
    ...(after ? {members: after.members} : {})
  });
}

/**
 * A phantom's rename, guarded where it is written: the store re-checks, inside
 * its serialized write, that the title is still the one the policy saw and
 * still automatic. A person's rename that lands first therefore always wins
 * (Kai's #509 finding: a check before the async lookups could be overtaken).
 */
export function renameSessionIfAutomatic(
  api: {updateGroupInfo(groupId: string, info: {name: string}, options: {autoName?: boolean; onlyIf?: (g: GroupRecord) => boolean}): Promise<boolean>},
  groupId: string,
  name: string,
  expectedName: string
): Promise<boolean> {
  return api.updateGroupInfo(groupId, {name}, {
    autoName: true,
    onlyIf: (current) => current.name === expectedName && sessionTitleIsAutomatic(current)
  });
}

/**
 * A rename the principal asked for. Written WITHOUT `autoName`, exactly like a
 * rename the principal typed, so the title is theirs from now on. The store
 * still re-checks inside its write that the title is the one the policy saw,
 * so a rename someone made meanwhile is not overwritten.
 */
export function renameAsAsked(
  api: {updateGroupInfo(groupId: string, info: {name: string}, options: {autoName?: boolean; onlyIf?: (g: GroupRecord) => boolean}): Promise<boolean>},
  groupId: string,
  name: string,
  expectedName: string
): Promise<boolean> {
  return api.updateGroupInfo(groupId, {name}, {onlyIf: (current) => current.name === expectedName});
}

/** Production wiring: the app's own stores, GroupAPI and relay pool. */
export async function handleGroupRequestRumor(msg: {from: string; content: string; timestamp: number}): Promise<void> {
  const {getGroupAPI} = await import('./group-api');
  let api: ReturnType<typeof getGroupAPI>;
  try {
    api = getGroupAPI();
  } catch{
    return; // not signed in yet: the phantom times out and says so
  }
  const [{getGroupStore}, {resolveContactKindForPeer}, {getAllMappings, getMapping}, {getMessageRequestStore}] = await Promise.all([
    import('./group-store'),
    import('./contact-kind'),
    import('./virtual-peers-db'),
    import('./message-requests')
  ]);
  await handleGroupRequest(msg, {
    ownPubkey: api.ownPubkeyHex,
    getGroup: (groupId) => getGroupStore().get(groupId),
    kindOf: async(pubkey) => (await resolveContactKindForPeer(pubkey, false)).kind,
    isContact: async(pubkey) => !!(await getMapping(pubkey).catch((): undefined => undefined)),
    listContacts: () => getAllMappings(),
    isBlocked: (pubkey) => getMessageRequestStore().isBlocked(pubkey),
    addMember: (groupId, pubkey) => api.addMember(groupId, pubkey),
    removeMember: (groupId, pubkey) => api.removeMember(groupId, pubkey),
    renameSession: (groupId, name, expectedName) => renameSessionIfAutomatic(api, groupId, name, expectedName),
    renameAsked: (groupId, name, expectedName) => renameAsAsked(api, groupId, name, expectedName),
    reply: (recipient, result) => api.publishDirect(recipient, groupRequestContent(result), groupRequestTags(recipient)),
    log: console
  });
}

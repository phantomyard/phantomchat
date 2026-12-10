/**
 * Phantom group requests (docs/GROUP-REQUESTS.md): a phantom asks the admin's
 * app to add/remove a phantom or rename a session, and the app enforces the
 * rules before making the change as the admin.
 */
import '../setup';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
  cleanSessionTitle,
  handleGroupRequest,
  parseGroupRequest,
  planGroupRequest,
  resolveTargetRef,
  renameAsAsked,
  REQUEST_MAX_AGE_SECONDS,
  sessionTitleIsAutomatic,
  TITLE_CHANGED,
  type GroupRequestDeps,
  type GroupRequestFacts
} from '@lib/phantomchat/group-requests';
import {DEFAULT_SESSION_GROUP_NAME} from '@lib/phantomchat/group-sessions';
import {npubEncode} from '@lib/phantomchat/nostr-identity';
import type {GroupRecord} from '@lib/phantomchat/group-types';
import type {ContactKind} from '@lib/phantomchat/contact-prefs';

const ME = 'a'.repeat(64);
const ROBBIE = 'b'.repeat(64);
const KAI = 'c'.repeat(64);
const CORINNE = 'd'.repeat(64);
const LENA = 'e'.repeat(64);
const GID = 'f'.repeat(96);

function group(over: Partial<GroupRecord> = {}): GroupRecord {
  return {groupId: GID, name: 'Team', adminPubkey: ME, members: [ME, ROBBIE, CORINNE], peerId: -1, createdAt: 0, updatedAt: 0, ...over};
}

function facts(over: Partial<GroupRequestFacts> = {}): GroupRequestFacts {
  return {
    ownPubkey: ME,
    sender: ROBBIE,
    request: {t: 'request', requestId: 'r1', groupId: GID, action: 'add_member', target: 'Kai'},
    group: group(),
    senderKind: 'phantom',
    target: {pubkey: KAI, kind: 'phantom'},
    ...over
  };
}

describe('planGroupRequest — who may ask', () => {
  it('adds a Phantom contact to a group the principal admins', () => {
    expect(planGroupRequest(facts())).toEqual({op: 'add', target: KAI});
  });

  it('refuses when this account is not the admin', () => {
    expect(planGroupRequest(facts({group: group({adminPubkey: CORINNE})})).op).toBe('refuse');
  });

  it('refuses a requester who is not a member', () => {
    expect(planGroupRequest(facts({sender: LENA})).op).toBe('refuse');
  });

  it('refuses a requester who is not a Phantom contact', () => {
    expect(planGroupRequest(facts({sender: CORINNE, senderKind: 'human'})).op).toBe('refuse');
    expect(planGroupRequest(facts({senderKind: undefined})).op).toBe('refuse');
  });

  it('accepts a Provider contact as the requester (rename, add)', () => {
    const session = group({kind: 'session'});
    const rename = facts({group: session, senderKind: 'provider', request: {t: 'request', requestId: 'r', groupId: GID, action: 'rename', name: 'New title', asked: true}});
    expect(planGroupRequest(rename)).toEqual({op: 'rename', name: 'New title', asked: true});
    expect(planGroupRequest(facts({senderKind: 'provider'}))).toEqual({op: 'add', target: KAI});
  });

  it('refuses an archived group and an unknown group', () => {
    expect(planGroupRequest(facts({group: group({archivedAt: 5})})).op).toBe('refuse');
    expect(planGroupRequest(facts({group: null})).op).toBe('refuse');
  });
});

describe('planGroupRequest — membership', () => {
  it('never adds or removes a human', () => {
    expect(planGroupRequest(facts({target: {pubkey: CORINNE, kind: 'human'}})).op).toBe('refuse');
    const rm = facts({request: {t: 'request', requestId: 'r', groupId: GID, action: 'remove_member', target: CORINNE}, target: {pubkey: CORINNE, kind: 'human'}});
    expect(planGroupRequest(rm).op).toBe('refuse');
  });

  it('never removes the admin, even typed as a phantom', () => {
    const rm = facts({request: {t: 'request', requestId: 'r', groupId: GID, action: 'remove_member', target: ME}, target: {pubkey: ME, kind: 'phantom'}});
    expect(planGroupRequest(rm).op).toBe('refuse');
  });

  it('refuses a target of unknown kind (not a contact)', () => {
    expect(planGroupRequest(facts({target: {pubkey: KAI, kind: undefined}})).op).toBe('refuse');
  });

  it('adds and removes a Provider contact like a phantom (desktop AI contact)', () => {
    expect(planGroupRequest(facts({target: {pubkey: KAI, kind: 'provider'}}))).toEqual({op: 'add', target: KAI});
    const g = group({members: [ME, ROBBIE, KAI]});
    const rm = facts({group: g, request: {t: 'request', requestId: 'r', groupId: GID, action: 'remove_member', target: KAI}, target: {pubkey: KAI, kind: 'provider'}});
    expect(planGroupRequest(rm)).toEqual({op: 'remove', target: KAI});
  });

  it('removes a phantom member, and treats repeats as done', () => {
    const g = group({members: [ME, ROBBIE, KAI]});
    const rm = facts({group: g, request: {t: 'request', requestId: 'r', groupId: GID, action: 'remove_member', target: 'kai'}});
    expect(planGroupRequest(rm)).toEqual({op: 'remove', target: KAI});
    expect(planGroupRequest(facts({group: g})).op).toBe('none');
    expect(planGroupRequest({...rm, group: group()}).op).toBe('none');
  });

  it('a phantom may remove itself', () => {
    const rm = facts({request: {t: 'request', requestId: 'r', groupId: GID, action: 'remove_member', target: ROBBIE}, target: {pubkey: ROBBIE, kind: 'phantom'}});
    expect(planGroupRequest(rm)).toEqual({op: 'remove', target: ROBBIE});
  });

  it('allows membership changes in a session, under the same rules as a group', () => {
    const session = group({kind: 'session'});
    expect(planGroupRequest(facts({group: session}))).toEqual({op: 'add', target: KAI});
    expect(planGroupRequest(facts({group: session, target: {pubkey: CORINNE, kind: 'human'}})).op).toBe('refuse');
  });

  it('passes a resolution error back as an error', () => {
    expect(planGroupRequest(facts({target: {error: 'nope'}}))).toEqual({op: 'refuse', status: 'error', message: 'nope'});
  });
});

describe('planGroupRequest — session titles', () => {
  const rename = (name: string, g: Partial<GroupRecord>) =>
    facts({request: {t: 'request', requestId: 'r', groupId: GID, action: 'rename', name}, group: group({kind: 'session', members: [ME, ROBBIE], ...g}), target: undefined});

  it('renames a session still on its default or automatic title', () => {
    expect(planGroupRequest(rename('Deye battery review', {name: DEFAULT_SESSION_GROUP_NAME}))).toEqual({op: 'rename', name: 'Deye battery review'});
    expect(planGroupRequest(rename('Deye battery review', {name: 'can you look at the deye', autoName: 'can you look at the deye'}))).toEqual({op: 'rename', name: 'Deye battery review'});
  });

  it('never overwrites a title a human chose', () => {
    expect(planGroupRequest(rename('X', {name: 'My title', autoName: 'can you look'})).op).toBe('refuse');
    // A pre-autoName session with a non-default name is treated as human-set.
    expect(planGroupRequest(rename('X', {name: 'whatever'})).op).toBe('refuse');
  });

  it('refuses renaming a classic group', () => {
    expect(planGroupRequest({...rename('X', {}), group: group()}).op).toBe('refuse');
    // ...even one whose title looks automatic: only an asked rename touches a group.
    expect(planGroupRequest({...rename('X', {}), group: group({name: DEFAULT_SESSION_GROUP_NAME, autoName: DEFAULT_SESSION_GROUP_NAME})}).op).toBe('refuse');
  });

  it('a rename the principal asked for overrides the title lock, in a session or a group', () => {
    const asked = (name: string, g: Partial<GroupRecord>, base = rename(name, {})) =>
      ({...base, request: {...base.request, asked: true as const}, group: group({...base.group!, ...g})});
    expect(planGroupRequest(asked('Q4 VAT', {name: 'My title', autoName: 'can you look'}))).toEqual({op: 'rename', name: 'Q4 VAT', asked: true});
    expect(planGroupRequest(asked('Q4 VAT', {name: 'whatever'}))).toEqual({op: 'rename', name: 'Q4 VAT', asked: true});
    expect(planGroupRequest(asked('Q4 VAT', {kind: undefined, name: 'Website', members: [ME, ROBBIE, KAI]}))).toEqual({op: 'rename', name: 'Q4 VAT', asked: true});
    expect(planGroupRequest(asked('Q4 VAT', {name: 'Q4 VAT'}))).toMatchObject({op: 'none'});
    expect(planGroupRequest(asked(' \n ', {}))).toMatchObject({op: 'refuse', status: 'error'});
    // asked never loosens WHO may ask.
    expect(planGroupRequest({...asked('Q4 VAT', {}), senderKind: 'human'}).op).toBe('refuse');
    expect(planGroupRequest(asked('Q4 VAT', {archivedAt: 1})).op).toBe('refuse');
  });

  it('asked rides only on a rename', () => {
    expect(parseGroupRequest(JSON.stringify({t: 'request', requestId: 'r', groupId: GID, action: 'rename', name: 'x', asked: true}))?.asked).toBe(true);
    expect(parseGroupRequest(JSON.stringify({t: 'request', requestId: 'r', groupId: GID, action: 'rename', name: 'x', asked: 'yes'}))?.asked).toBeUndefined();
    expect(parseGroupRequest(JSON.stringify({t: 'request', requestId: 'r', groupId: GID, action: 'add_member', target: 'Kai', asked: true}))?.asked).toBeUndefined();
  });

  it('refuses an empty title', () => {
    expect(planGroupRequest(rename('  \n ', {name: DEFAULT_SESSION_GROUP_NAME}))).toMatchObject({op: 'refuse', status: 'error'});
  });

  it('cleans titles to one capped line', () => {
    expect(cleanSessionTitle('  a\nb\u0007c\u202e  ')).toBe('a b c');
    expect(cleanSessionTitle('x'.repeat(500)).length).toBe(128);
    expect(sessionTitleIsAutomatic({name: DEFAULT_SESSION_GROUP_NAME})).toBe(true);
    expect(sessionTitleIsAutomatic({name: 'a', autoName: 'a'})).toBe(true);
    expect(sessionTitleIsAutomatic({name: 'b', autoName: 'a'})).toBe(false);
  });
});

describe('resolveTargetRef', () => {
  const contacts = [
    {pubkey: KAI, displayName: 'Kai'},
    {pubkey: LENA, nostrProfile: {name: 'lena'}},
    {pubkey: CORINNE, displayName: 'Corinne'}
  ];
  const isPhantom = (pk: string) => pk === KAI || pk === LENA;

  it('takes hex, npub and @name', () => {
    expect(resolveTargetRef(KAI.toUpperCase(), contacts, isPhantom)).toEqual({pubkey: KAI});
    expect(resolveTargetRef(npubEncode(LENA), contacts, isPhantom)).toEqual({pubkey: LENA});
    expect(resolveTargetRef('@KAI', contacts, isPhantom)).toEqual({pubkey: KAI});
    expect(resolveTargetRef('Lena', contacts, isPhantom)).toEqual({pubkey: LENA});
  });

  it('never resolves a human by name', () => {
    expect(resolveTargetRef('Corinne', contacts, isPhantom)).toHaveProperty('error');
  });

  it('refuses an ambiguous name', () => {
    const dup = [...contacts, {pubkey: '9'.repeat(64), displayName: 'kai'}];
    expect(resolveTargetRef('kai', dup, (pk) => pk !== CORINNE)).toHaveProperty('error');
  });
});

describe('handleGroupRequest', () => {
  let g: GroupRecord;
  let deps: GroupRequestDeps & {replies: any[]};
  const kinds: Record<string, ContactKind> = {[ROBBIE]: 'phantom', [KAI]: 'phantom', [CORINNE]: 'human'};
  const now = 1_800_000_000_000;
  const req = (body: object, ts = now / 1000) => ({
    from: ROBBIE,
    timestamp: ts,
    content: JSON.stringify({type: 'phantomchat-group-request', t: 'request', groupId: GID, ...body})
  });

  beforeEach(() => {
    localStorage.clear();
    g = group();
    const replies: any[] = [];
    deps = {
      replies,
      ownPubkey: ME,
      now: () => now,
      getGroup: async() => g,
      kindOf: async(pk) => kinds[pk],
      isContact: async(pk) => pk in kinds,
      listContacts: async() => [{pubkey: KAI, displayName: 'Kai'}, {pubkey: CORINNE, displayName: 'Corinne'}],
      isBlocked: async() => false,
      addMember: vi.fn(async(_id, pk) => {
        g = {...g, members: [...g.members, pk]};
      }),
      removeMember: vi.fn(async(_id, pk) => {
        g = {...g, members: g.members.filter((m) => m !== pk)};
      }),
      renameSession: vi.fn(async(_id, name, expectedName) => {
        if(g.name !== expectedName || !sessionTitleIsAutomatic(g)) return false;
        g = {...g, name, autoName: name};
        return true;
      }),
      renameAsked: vi.fn(async(_id, name, expectedName) => {
        if(g.name !== expectedName) return false;
        g = {...g, name};
        return true;
      }),
      reply: async(to, result) => {
        replies.push({to, result});
      }
    };
  });

  it('adds by name as the admin and answers with the new member list', async() => {
    const r = await handleGroupRequest(req({requestId: 'a1', action: 'add_member', target: 'kai'}), deps);
    expect(deps.addMember).toHaveBeenCalledWith(GID, KAI);
    expect(r).toMatchObject({status: 'ok', target: KAI, members: [ME, ROBBIE, CORINNE, KAI]});
    expect(deps.replies).toHaveLength(1);
    expect(deps.replies[0].to).toBe(ROBBIE);
  });

  it('a Provider contact may rename and pull in another Provider contact by name', async() => {
    kinds[ROBBIE] = 'provider';
    kinds[KAI] = 'provider';
    try {
      g = group({kind: 'session'});
      const ren = await handleGroupRequest(req({requestId: 'p1', action: 'rename', name: 'Windows test', asked: true}), deps);
      expect(ren?.status).toBe('ok');
      expect(g.name).toBe('Windows test');
      const add = await handleGroupRequest(req({requestId: 'p2', action: 'add_member', target: 'kai'}), deps);
      expect(add).toMatchObject({status: 'ok', target: KAI});
      expect(deps.addMember).toHaveBeenCalledWith(GID, KAI);
    } finally {
      kinds[ROBBIE] = 'phantom';
      kinds[KAI] = 'phantom';
    }
  });

  it('refuses removing a human and changes nothing', async() => {
    const r = await handleGroupRequest(req({requestId: 'a2', action: 'remove_member', target: CORINNE}), deps);
    expect(r?.status).toBe('refused');
    expect(deps.removeMember).not.toHaveBeenCalled();
  });

  it('ignores a stale (replayed) request without answering', async() => {
    const r = await handleGroupRequest(req({requestId: 'a3', action: 'add_member', target: 'kai'}, now / 1000 - REQUEST_MAX_AGE_SECONDS - 1), deps);
    expect(r).toBeUndefined();
    expect(deps.replies).toHaveLength(0);
    expect(deps.addMember).not.toHaveBeenCalled();
  });

  it('acts on a request id once', async() => {
    await handleGroupRequest(req({requestId: 'a4', action: 'add_member', target: 'kai'}), deps);
    g = group();
    expect(await handleGroupRequest(req({requestId: 'a4', action: 'add_member', target: 'kai'}), deps)).toBeUndefined();
    expect(deps.addMember).toHaveBeenCalledTimes(1);
  });

  it('ignores a blocked sender and malformed bodies', async() => {
    deps.isBlocked = async() => true;
    expect(await handleGroupRequest(req({requestId: 'a5', action: 'add_member', target: 'kai'}), deps)).toBeUndefined();
    deps.isBlocked = async() => false;
    expect(await handleGroupRequest(req({requestId: 'bad id!', action: 'add_member'}), deps)).toBeUndefined();
    expect(await handleGroupRequest(req({requestId: 'a6', action: 'delete_group'}), deps)).toBeUndefined();
    expect(deps.replies).toHaveLength(0);
  });

  it('renames an automatic session title, marking it automatic', async() => {
    g = group({kind: 'session', name: DEFAULT_SESSION_GROUP_NAME, members: [ME, ROBBIE]});
    const r = await handleGroupRequest(req({requestId: 'a7', action: 'rename', name: 'Battery review'}), deps);
    expect(deps.renameSession).toHaveBeenCalledWith(GID, 'Battery review', DEFAULT_SESSION_GROUP_NAME);
    expect(r).toMatchObject({status: 'ok', name: 'Battery review'});
    // The phantom's own title stays automatic, so it may refine it later...
    expect(sessionTitleIsAutomatic(g)).toBe(true);
    // ...until a person renames it.
    g = {...g, name: 'Mine'};
    const again = await handleGroupRequest(req({requestId: 'a8', action: 'rename', name: 'Other'}), deps);
    expect(again?.status).toBe('refused');
  });

  it('an asked rename renames a group or a person-titled session, as the principal\'s title', async() => {
    g = group({kind: 'session', name: 'My title', autoName: 'can you look', members: [ME, ROBBIE]});
    const r = await handleGroupRequest(req({requestId: 'b1', action: 'rename', name: 'Q4 VAT', asked: true}), deps);
    expect(deps.renameAsked).toHaveBeenCalledWith(GID, 'Q4 VAT', 'My title');
    expect(deps.renameSession).not.toHaveBeenCalled();
    expect(r).toMatchObject({status: 'ok', name: 'Q4 VAT'});
    // Now the principal's title: a later automatic rename is refused.
    expect(sessionTitleIsAutomatic(g)).toBe(false);
    expect((await handleGroupRequest(req({requestId: 'b2', action: 'rename', name: 'Other'}), deps))?.status).toBe('refused');
    // A classic group, too.
    g = group();
    expect(await handleGroupRequest(req({requestId: 'b3', action: 'rename', name: 'Website v2', asked: true}), deps)).toMatchObject({status: 'ok', name: 'Website v2'});
  });

  it('an asked rename that loses a race keeps the newer title', async() => {
    g = group();
    deps.renameAsked = vi.fn(async() => false);
    const r = await handleGroupRequest(req({requestId: 'b4', action: 'rename', name: 'Website v2', asked: true}), deps);
    expect(r).toMatchObject({status: 'refused', message: TITLE_CHANGED});
  });

  it('writes an asked rename without autoName, guarded on the title the policy saw', async() => {
    const calls: any[] = [];
    const api = {updateGroupInfo: async(...a: any[]) => (calls.push(a), true)};
    expect(await renameAsAsked(api, GID, 'Q4 VAT', 'My title')).toBe(true);
    const [, info, options] = calls[0];
    expect(info).toEqual({name: 'Q4 VAT'});
    expect(options.autoName).toBeUndefined();
    expect(options.onlyIf({name: 'My title'})).toBe(true);
    expect(options.onlyIf({name: 'Someone else\'s'})).toBe(false);
  });

  it('reports a failed change as an error', async() => {
    deps.addMember = vi.fn(async() => {
      throw new Error('relay down');
    });
    const r = await handleGroupRequest(req({requestId: 'a9', action: 'add_member', target: 'kai'}), deps);
    expect(r).toMatchObject({status: 'error'});
    expect(r?.message).toContain('relay down');
  });
});

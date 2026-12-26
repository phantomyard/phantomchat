import 'fake-indexeddb/auto';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {IDBFactory} from 'fake-indexeddb';
import {encodeValue, decodeValue, exportStorage, finishSwitch, importIfWaiting, importStorage, offerExport} from '@lib/phantomchat/desktop-switch';
import {decryptKeys, encryptKeys, generateBrowserScopedKey, loadBrowserKey, loadEncryptedIdentity, saveBrowserKey, saveEncryptedIdentity} from '@lib/phantomchat/key-storage';

const NPUB = 'npub1me';
const KEYS = {seed: 'one two three', nsec: 'nsec1me'};

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function open(name: string, version?: number, upgrade?: (db: IDBDatabase) => void) {
  const req = indexedDB.open(name, version);
  req.onupgradeneeded = () => upgrade?.(req.result);
  return request(req);
}

/** A new, empty browser profile. */
function newProfile() {
  globalThis.indexedDB = new IDBFactory();
  localStorage.clear();
}

async function signIn(npub = NPUB, protectionType: 'none' | 'pin' = 'none') {
  const key = await generateBrowserScopedKey();
  const {iv, ciphertext} = await encryptKeys(KEYS, key);
  await saveBrowserKey(key);
  await saveEncryptedIdentity({id: 'current', npub, displayName: 'Me', protectionType, iv, encryptedKeys: ciphertext, createdAt: 5});
}

const message = (i: number) => ({conversationId: i % 2 ? 'a' : 'b', eventId: 'e' + i, mid: i, content: 'héllo 👋 ' + i, raw: new Uint8Array([i % 256, 1])});

async function fillOldApp(messages = 450) {
  await signIn();
  localStorage.setItem('phantomchat:ui-theme', 'dark');
  localStorage.setItem('xt_instance', 'old');
  const db = await open('phantomchat-messages', 6, (db) => {
    const store = db.createObjectStore('messages', {autoIncrement: true});
    store.createIndex('eventId', 'eventId', {unique: true});
    store.createIndex('conversationMid', ['conversationId', 'mid']);
    db.createObjectStore('conversation-tombstones', {keyPath: 'conversationId'});
  });
  const tx = db.transaction(['messages', 'conversation-tombstones'], 'readwrite');
  for(let i = 1; i <= messages; ++i) tx.objectStore('messages').add(message(i));
  tx.objectStore('conversation-tombstones').put({conversationId: 'gone', eventIds: new Set(['x'])});
  await new Promise((resolve) => tx.oncomplete = resolve);
  db.close();
  (await open('phantomchat-push', 1, (db) => db.createObjectStore('s'))).close();
  (await open('another-app', 1, (db) => db.createObjectStore('s'))).close();
}

async function exported(): Promise<string> {
  let text = '';
  await exportStorage(async(part) => { text += part; });
  return text;
}

/** The new app's shell with `text` waiting; pieces of 1000 bytes cut lines and characters. */
function shell(text: string, id = 'one', npub = NPUB) {
  const bytes = new TextEncoder().encode(text);
  return {
    get: vi.fn(async() => ({id, npub})),
    read: vi.fn(async(offset: number) => bytes.slice(offset, offset + 1000).buffer),
    finish: vi.fn(async(): Promise<any> => ({removed: true, left: []})),
    decline: vi.fn(async() => {})
  };
}

beforeEach(newProfile);

describe('desktop switch values', () => {
  it('keeps every type IndexedDB may hold', async() => {
    const value = {
      text: 'x', no: null as null, none: undefined as undefined, big: BigInt(7), inf: Infinity, date: new Date(5),
      map: new Map<any, any>([['k', new Set([1])]]), list: [1, [new Uint8Array([1, 2])]], buffer: new Uint8Array([3]).buffer,
      f: new Float32Array([1.5]), tricky: {$: 'date', v: 1}
    };
    expect(decodeValue(JSON.parse(JSON.stringify(await encodeValue(value))))).toEqual(value);
  });

  it('refuses what it cannot carry', async() => {
    await expect(encodeValue({key: await generateBrowserScopedKey()})).rejects.toThrow('CryptoKey');
  });
});

describe('desktop switch', () => {
  it('moves the sign-in, the chats and the preferences', async() => {
    await fillOldApp();
    const text = await exported();
    newProfile();
    const api = shell(text);
    expect(await importIfWaiting(undefined, api)).toBe(true);

    const record = await loadEncryptedIdentity();
    expect(record).toMatchObject({npub: NPUB, displayName: 'Me', createdAt: 5});
    expect(await decryptKeys(record.iv, record.encryptedKeys, await loadBrowserKey())).toEqual(KEYS);
    expect(localStorage.getItem('phantomchat:ui-theme')).toBe('dark');
    expect(localStorage.getItem('xt_instance')).toBeNull();
    expect((await indexedDB.databases()).map((db) => db.name).sort()).toEqual(['PhantomChat.chat', 'phantomchat-messages']);

    const db = await open('phantomchat-messages');
    expect(db.version).toBe(6);
    const store = db.transaction('messages', 'readwrite').objectStore('messages');
    expect(await request(store.count())).toBe(450);
    const {raw, ...row} = await request(store.index('conversationMid').get(['a', 449]));
    expect({...row, raw: [...raw]}).toEqual({...message(449), raw: [449 % 256, 1]}); // Another realm's Uint8Array.
    expect(await request(store.add(message(999)))).toBe(451);
    const gone = db.transaction('conversation-tombstones').objectStore('conversation-tombstones').get('gone');
    expect((await request(gone)).eventIds).toEqual(new Set(['x']));
  });

  it('fills a database the page already opened', async() => {
    await fillOldApp(3);
    const text = await exported();
    newProfile();
    const held = await open('phantomchat-messages', 6, (db) => {
      db.createObjectStore('messages', {autoIncrement: true}).put({eventId: 'junk'}, 77);
      db.createObjectStore('conversation-tombstones', {keyPath: 'conversationId'});
    });
    expect(await importIfWaiting(undefined, shell(text))).toBe(true);
    expect(await request(held.transaction('messages').objectStore('messages').count())).toBe(3);
  });

  it.each([
    ['cut in a line', (text: string) => text.slice(0, -40)],
    ['cut after a line', (text: string) => text.split('\n').slice(0, -2).join('\n') + '\n']
  ])('does not sign in from a file %s, and works when tried again', async(_, damage) => {
    await fillOldApp(3);
    const text = await exported();
    newProfile();
    expect(await importIfWaiting(undefined, shell(damage(text)))).toBe(false);
    expect(await loadEncryptedIdentity()).toBeNull();
    expect(await importIfWaiting(undefined, shell(text))).toBe(true);
    expect((await loadEncryptedIdentity()).npub).toBe(NPUB);
  });

  it('refuses a file of another account', async() => {
    await fillOldApp(1);
    const text = await exported();
    newProfile();
    await expect(importStorage(shell(text), {id: 'one', npub: 'npub1other'})).rejects.toThrow('another account');
    expect(await loadEncryptedIdentity()).toBeNull();
  });

  it('keeps an account that is already signed in', async() => {
    await signIn('npub1here');
    const api = shell('');
    expect(await importIfWaiting(undefined, api)).toBe(false);
    expect(api.decline).toHaveBeenCalled();
    expect(api.read).not.toHaveBeenCalled();
    await finishSwitch('npub1here', vi.fn(), api);
    expect(api.finish).not.toHaveBeenCalled();
  });

  it('offers the move only for an account it can open', async() => {
    const api = {onExport: vi.fn(() => () => {}), write: vi.fn(async() => {}), done: vi.fn(async() => {})};
    await offerExport(api);
    await signIn(NPUB, 'pin');
    await offerExport(api);
    expect(api.onExport).not.toHaveBeenCalled();
    await expect(exported()).rejects.toThrow('PIN');
    await signIn();
    await offerExport(api);
    expect(api.onExport).toHaveBeenCalledTimes(1);
  });

  it('says once that the old app stayed when nothing waits any more', async() => {
    await fillOldApp(1);
    const text = await exported();
    newProfile();
    const api = shell(text);
    await importIfWaiting(undefined, api);
    const tell = vi.fn();
    api.finish.mockRejectedValue(new Error('no switch is waiting'));
    await finishSwitch(NPUB, tell, api); // Still waiting: the next start tries again.
    expect(tell).not.toHaveBeenCalled();
    api.get.mockResolvedValue(null);
    await finishSwitch(NPUB, tell, api);
    await finishSwitch(NPUB, tell, api);
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it('reports once, and again only while the old app is closing', async() => {
    await fillOldApp(1);
    const text = await exported();
    newProfile();
    const api = shell(text);
    await importIfWaiting(undefined, api);
    const tell = vi.fn();
    api.finish.mockResolvedValueOnce({removed: false, reasons: ['the old app is still open']});
    await finishSwitch(NPUB, tell, api);
    expect(tell).not.toHaveBeenCalled();
    expect(await importIfWaiting(undefined, api)).toBe(false);
    expect(api.decline).not.toHaveBeenCalled();
    await finishSwitch(NPUB, tell, api);
    expect(api.finish).toHaveBeenLastCalledWith('one', NPUB);
    expect(tell).toHaveBeenCalledTimes(1);
    await finishSwitch(NPUB, tell, api);
    expect(api.finish).toHaveBeenCalledTimes(2);
  });
});

/*
 * Moving from the Electron app to the new Phantomyard Desktop.
 *
 * Both apps show this same page, but each has its own browser storage, so the
 * sign-in and the chats have to be carried over. The old app's page writes
 * them into a file (`exportStorage`), the new app's page reads that file back
 * (`importIfWaiting`) and reports once the account is really open here
 * (`finishSwitch`). Only then does the new app remove the old one.
 *
 * The file is one JSON value per line:
 *   {identity}  sign-in, first, so an unreadable account stops the export
 *   {item}      one localStorage entry
 *   {db}        one database: name, version, stores and their indexes
 *   {store, rows}  rows of the last {db}
 *   {end}       the number of rows: a cut-off file has none
 *
 * Values IndexedDB keeps and JSON does not (bytes, blobs, dates, maps, sets)
 * are written as `{$: type, ...}`. A value of any other type stops the export:
 * chats must not go missing in silence.
 */
import {getDesktopApi, type DesktopMoveInApi, type DesktopMoveOutApi} from './desktop-api';
import {
  decryptKeys,
  encryptKeys,
  generateBrowserScopedKey,
  loadBrowserKey,
  loadEncryptedIdentity,
  saveBrowserKey,
  saveEncryptedIdentity,
  type EncryptedIdentityRecord
} from './key-storage';

/** Set by a finished import: which bundle this account came from. */
const MOVED_KEY = 'phantomchat-switch-moved';

/** Our databases, without the identity (its key cannot leave) and web push (per browser). */
const isOurDatabase = (name: string) => /^(phantomchat-|PhantomChatPool$|tweb)/.test(name) && name !== 'phantomchat-push';

/** Belongs to the running app rather than to the account. */
const isLocalItem = (key: string) => key === MOVED_KEY || key === 'xt_instance' || key === 'k_build' || key === 'kz_version' ||
  key === 'phantomchat-just-reset' || key === 'phantomchat-update-pending' || key.startsWith('phantomchat.update.');

const ROWS_PER_READ = 200;
/** Characters collected before they are handed on. */
const CHUNK = 1024 * 1024;

type Json = null | boolean | number | string | Json[] | {[key: string]: Json};

interface StoreShape {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: {name: string, keyPath: string | string[], unique: boolean, multiEntry: boolean}[];
}

type SwitchLine =
  {identity: {npub: string, displayName?: string, nip05?: string, createdAt: number, seed: string, nsec: string}} |
  {item: [string, string]} |
  {db: string, version: number, stores: StoreShape[]} |
  {store: string, rows: [Json, Json][]} |
  {end: number};

// ─── Values ────────────────────────────────────────────────────────

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for(let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  }
  return btoa(text);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for(let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

const VIEWS: Record<string, new(buffer: ArrayBuffer) => ArrayBufferView> = {
  Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
  Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView
};

export async function encodeValue(value: unknown): Promise<Json> {
  if(value === null || typeof value === 'string' || typeof value === 'boolean') return value as Json;
  if(value === undefined) return {$: 'undefined'};
  if(typeof value === 'number') return Number.isFinite(value) ? value : {$: 'number', v: String(value)};
  if(typeof value === 'bigint') return {$: 'bigint', v: String(value)};
  if(Array.isArray(value)) return Promise.all(value.map(encodeValue));

  // By tag, not instanceof: a stored value may come from another realm.
  const tag = Object.prototype.toString.call(value).slice(8, -1);
  if(tag === 'Object') {
    const out: {[key: string]: Json} = {};
    for(const key of Object.keys(value as object)) out[key] = await encodeValue((value as any)[key]);
    // A stored object that itself has a `$` must not read as one of ours.
    return '$' in out ? {$: 'object', v: out} : out;
  }
  if(tag === 'Date') return {$: 'date', v: (value as Date).getTime()};
  if(tag === 'Map') return {$: 'map', v: await encodeValue([...(value as Map<unknown, unknown>)])};
  if(tag === 'Set') return {$: 'set', v: await encodeValue([...(value as Set<unknown>)])};
  if(tag === 'ArrayBuffer') return {$: 'buffer', v: toBase64(new Uint8Array(value as ArrayBuffer))};
  if(VIEWS[tag]) {
    const view = value as ArrayBufferView;
    return {$: tag, v: toBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))};
  }
  if(tag === 'Blob' || tag === 'File') {
    const blob = value as File;
    const v = toBase64(new Uint8Array(await blob.arrayBuffer()));
    return tag === 'File' ? {$: 'file', v, type: blob.type, name: blob.name, at: blob.lastModified} : {$: 'blob', v, type: blob.type};
  }
  throw new Error(`cannot move a stored ${tag}`);
}

export function decodeValue(value: Json): any {
  if(value === null || typeof value !== 'object') return value;
  if(Array.isArray(value)) return value.map(decodeValue);
  const v = value.v as any;
  switch(value.$) {
    case undefined: return decodeFields(value);
    case 'object': return decodeFields(v);
    case 'undefined': return undefined;
    case 'number': return Number(v);
    case 'bigint': return BigInt(v);
    case 'date': return new Date(v);
    case 'map': return new Map(decodeValue(v));
    case 'set': return new Set(decodeValue(v));
    case 'buffer': return fromBase64(v).buffer;
    case 'blob': return new Blob([fromBase64(v)], {type: value.type as string});
    case 'file': return new File([fromBase64(v)], value.name as string, {type: value.type as string, lastModified: value.at as number});
  }
  const View = VIEWS[value.$ as string];
  if(!View) throw new Error(`unknown stored type ${value.$}`);
  return new View(fromBase64(v).buffer);
}

function decodeFields(fields: {[key: string]: Json}) {
  const out: Record<string, unknown> = {};
  for(const key of Object.keys(fields)) out[key] = decodeValue(fields[key]);
  return out;
}

// ─── IndexedDB ─────────────────────────────────────────────────────

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

function openDatabase(name: string, version?: number, create?: (request: IDBOpenDBRequest) => void): Promise<IDBDatabase> {
  const request = indexedDB.open(name, version);
  request.onupgradeneeded = () => create?.(request);
  return Promise.race([
    done(request),
    new Promise<never>((_, reject) => {
      request.onblocked = () => reject(new Error(`${name} is in use`));
    })
  ]);
}

function shapeOf(store: IDBObjectStore): StoreShape {
  return {
    name: store.name,
    keyPath: store.keyPath as StoreShape['keyPath'],
    autoIncrement: store.autoIncrement,
    indexes: [...store.indexNames].map((name) => {
      const {keyPath, unique, multiEntry} = store.index(name);
      return {name, keyPath: keyPath as string | string[], unique, multiEntry};
    })
  };
}

// ─── Old app: export ───────────────────────────────────────────────

/** Its key opens with a PIN or passphrase that only the user knows. */
const isLocked = (record: EncryptedIdentityRecord) => (record.protectionType ?? 'none') !== 'none';

/** Writes the account of this page. Resolves with its npub; throws when anything could not be read. */
export async function exportStorage(write: (text: string) => Promise<unknown>): Promise<string> {
  let pending = '';
  const flush = async() => {
    const text = pending;
    pending = '';
    if(text) await write(text);
  };
  const line = async(value: SwitchLine) => {
    pending += JSON.stringify(value) + '\n';
    if(pending.length >= CHUNK) await flush();
  };

  const [record, key] = await Promise.all([loadEncryptedIdentity(), loadBrowserKey()]);
  if(!record || !key) throw new Error('not signed in');
  if(isLocked(record)) throw new Error('this account is protected with a PIN or passphrase');
  const {seed, nsec} = await decryptKeys(record.iv, record.encryptedKeys, key);
  const {npub, displayName, nip05, createdAt} = record;
  await line({identity: {npub, displayName, nip05, createdAt, seed, nsec}});

  // Before the databases: "last seen" must not be newer than the chats that
  // go with it, or the new app would not ask the relays for the difference.
  for(let i = 0; i < localStorage.length; ++i) {
    const name = localStorage.key(i);
    if(!isLocalItem(name)) await line({item: [name, localStorage.getItem(name)]});
  }

  let total = 0;
  for(const {name, version} of await indexedDB.databases()) {
    if(!isOurDatabase(name)) continue;
    const db = await openDatabase(name);
    try {
      const names = [...db.objectStoreNames];
      const stores = names.map((store) => shapeOf(db.transaction(store).objectStore(store)));
      await line({db: name, version, stores});
      for(const store of names) {
        let range: IDBKeyRange | undefined;
        for(;;) {
          const os = db.transaction(store).objectStore(store);
          const [keys, values] = await Promise.all([done(os.getAllKeys(range, ROWS_PER_READ)), done(os.getAll(range, ROWS_PER_READ))]);
          if(!keys.length) break;
          const rows: [Json, Json][] = [];
          for(let i = 0; i < keys.length; ++i) rows.push([await encodeValue(keys[i]), await encodeValue(values[i])]);
          await line({store, rows});
          total += keys.length;
          range = IDBKeyRange.lowerBound(keys[keys.length - 1], true);
        }
      }
    } finally {
      db.close();
    }
  }
  await line({end: total});
  await flush();
  return npub;
}

/**
 * Old app: export when its main process asks. Announces that this page can. An
 * account behind a PIN or passphrase cannot be opened here, so it is not
 * offered the move and stays in the old app until the protection is off.
 */
export async function offerExport(api: DesktopMoveOutApi | undefined = getDesktopApi()?.moveOut): Promise<void> {
  if(typeof api?.onExport !== 'function') return;
  const record = await loadEncryptedIdentity();
  if(!record || isLocked(record)) return;
  api.onExport(() => {
    exportStorage((text) => api.write(text)).then(
      (npub) => api.done({npub}),
      (err) => api.done({error: err instanceof Error ? err.message : String(err)})
    );
  });
}

// ─── New app: import ───────────────────────────────────────────────

/** The file's lines, read piece by piece. */
async function* readLines(api: DesktopMoveInApi): AsyncGenerator<SwitchLine> {
  const decoder = new TextDecoder();
  let offset = 0, rest = '';
  for(;;) {
    const bytes = new Uint8Array(await api.read(offset));
    if(!bytes.length) break;
    offset += bytes.length;
    const lines = (rest + decoder.decode(bytes, {stream: true})).split('\n');
    rest = lines.pop();
    for(const text of lines) yield JSON.parse(text);
  }
  if(rest) throw new Error('the file is cut off');
}

/** This page may already have opened a database, so it is emptied and filled, not replaced. */
async function openForImport(name: string, version: number, stores: StoreShape[]): Promise<IDBDatabase> {
  const existing = (await indexedDB.databases()).find((db) => db.name === name);
  const db = await openDatabase(name, Math.max(version, existing?.version ?? 0), ({result}) => {
    for(const shape of stores) {
      if(result.objectStoreNames.contains(shape.name)) result.deleteObjectStore(shape.name);
      const store = result.createObjectStore(shape.name, {
        // An absent key path must be left out, `null` is refused by some engines.
        ...(shape.keyPath === null ? {} : {keyPath: shape.keyPath}),
        autoIncrement: shape.autoIncrement
      });
      for(const {name, keyPath, unique, multiEntry} of shape.indexes) store.createIndex(name, keyPath, {unique, multiEntry});
    }
  });
  const names = stores.map((store) => store.name).filter((store) => db.objectStoreNames.contains(store));
  if(names.length) {
    const tx = db.transaction(names, 'readwrite');
    for(const store of names) tx.objectStore(store).clear();
    await committed(tx);
  }
  return db;
}

/** Reads the whole file into this page's storage. The sign-in is saved last: until then it can start over. */
export async function importStorage(api: DesktopMoveInApi, expected: {id: string, npub: string}): Promise<void> {
  let identity: Extract<SwitchLine, {identity: unknown}>['identity'];
  let db: IDBDatabase, total = 0, end: number;
  try {
    for await (const line of readLines(api)) {
      if('identity' in line) identity = line.identity;
      else if('item' in line) localStorage.setItem(line.item[0], line.item[1]);
      else if('db' in line) {
        db?.close();
        db = await openForImport(line.db, line.version, line.stores);
      } else if('store' in line) {
        const tx = db.transaction(line.store, 'readwrite');
        const store = tx.objectStore(line.store);
        const finished = committed(tx);
        for(const [key, value] of line.rows) {
          store.keyPath === null ? store.put(decodeValue(value), decodeValue(key)) : store.put(decodeValue(value));
        }
        await finished;
        total += line.rows.length;
      } else if('end' in line) end = line.end;
    }
  } finally {
    db?.close();
  }
  if(end !== total) throw new Error('the file is cut off');
  if(identity?.npub !== expected.npub) throw new Error('the file belongs to another account');

  const {seed, nsec, ...rest} = identity;
  const key = await generateBrowserScopedKey();
  const {iv, ciphertext} = await encryptKeys({seed, nsec}, key);
  const record: EncryptedIdentityRecord = {id: 'current', ...rest, protectionType: 'none', iv, encryptedKeys: ciphertext};
  localStorage.setItem(MOVED_KEY, expected.id);
  await saveBrowserKey(key);
  await saveEncryptedIdentity(record);
}

let importFailed = false;
/** For the welcome screen: this is not a new account, its chats are still in the old app. */
export const didImportFail = () => importFailed;

/**
 * New app, first thing at boot: take over what the old app left. True when the
 * page has to load again to use it. Never blocks the boot: without a usable
 * file the page starts as it always did, and the old app stays installed.
 */
export async function importIfWaiting(
  onStart?: () => void,
  api: DesktopMoveInApi | undefined = getDesktopApi()?.moveIn
): Promise<boolean> {
  if(typeof api?.get !== 'function') return false;
  try {
    const waiting = await api.get();
    if(!waiting) return false;
    if(await loadEncryptedIdentity()) {
      // Signed in here already. Either from this very bundle (finishSwitch
      // reports it once the chats are up) or on its own: then that stays.
      if(localStorage.getItem(MOVED_KEY) !== waiting.id) await api.decline();
      return false;
    }
    onStart?.();
    await importStorage(api, waiting);
    return true;
  } catch(err) {
    console.error('[DesktopSwitch] import failed:', err);
    importFailed = true;
    return false;
  }
}

/** New app, chats on screen: the account works here, so the old app may go. */
export async function finishSwitch(
  npub: string,
  tell: (text: string) => void,
  api: DesktopMoveInApi | undefined = getDesktopApi()?.moveIn
): Promise<void> {
  const id = localStorage.getItem(MOVED_KEY);
  if(!id || typeof api?.finish !== 'function') return;
  try {
    const result = await api.finish(id, npub);
    if(result.removed === false && await api.get()) return; // The old app is still closing: the next start tries again.
    localStorage.removeItem(MOVED_KEY);
    if(result.removed === false) tell(`Your chats moved here. The old app was kept: ${result.reasons.join('; ')}.`);
    else if(result.left.length) tell('Your chats moved here. You can uninstall the old PhantomChat app.');
    else tell('Your chats moved here and the old app is gone.');
  } catch(err) {
    console.error('[DesktopSwitch] finish failed:', err);
    // Nothing waits any more: the user went on with the old app, or it could
    // not be removed. Say so once instead of failing at every start.
    const waiting = await api.get().catch((): undefined => undefined);
    if(waiting !== null) return;
    localStorage.removeItem(MOVED_KEY);
    tell('Your chats moved here. The old PhantomChat app is still installed.');
  }
}

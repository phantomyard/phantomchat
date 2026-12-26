/*
 * PhantomChat desktop: what the new Phantomyard Desktop takes over from here
 * (its half is `desktop/switch.rs` in phantombot).
 *
 *   <userData>/phantomyard-switch/
 *     page.ndjson    the page's sign-in and chats (src/lib/phantomchat/desktop-switch.ts)
 *     settings.json  the desktop settings with their API keys opened
 *     ready.json     written last: everything above is complete
 *
 * The keys are in the clear, because only this app can open them and only the
 * new app can close them again. So the folder is this user's alone, exists
 * only from "Switch now" until the new app has read it. It is dropped when any
 * step fails, when this app quits half way, and at its next start after a crash.
 *
 * No Electron import.
 */
import {appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {KeyCipher} from './decisionModel';
import {DECISION_MODEL_FILE, EMBEDDINGS_FILE, VOICE_MODELS_FILE} from './handoverReceipt';

const VERSION = 1;

export interface Ready {
  version: number;
  id: string;
  npub: string;
  /** This program, for the new app to remove. */
  program: string;
  /** The new program, for this app to start. */
  newApp: string;
}

export const bundleDir = (profile: string) => join(profile, 'phantomyard-switch');

export function dropBundle(profile: string): void {
  rmSync(bundleDir(profile), {recursive: true, force: true});
}

/** An unfinished bundle is of no use to anyone and holds the open key. Never throws: this app has to open. */
export function dropUnfinished(profile: string): void {
  if(readReady(profile)) return;
  try {
    dropBundle(profile);
  } catch(err) {
    console.error('[switch] could not delete the unfinished switch files:', err instanceof Error ? err.message : err);
  }
}

export function startBundle(profile: string): void {
  dropBundle(profile);
  mkdirSync(bundleDir(profile), {recursive: true, mode: 0o700});
}

export function appendPage(profile: string, text: string): void {
  appendFileSync(join(bundleDir(profile), 'page.ndjson'), text, {mode: 0o600});
}

function read(file: string): Buffer | undefined {
  try {
    return readFileSync(file);
  } catch(err) {
    if((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** The settings that hold keys, opened. What cannot be opened is a problem: the new app then keeps this one. */
export function openSettings(profile: string, cipher: KeyCipher) {
  const problems: string[] = [];
  const open = <T>(name: string, use: (raw: Buffer) => T): T | undefined => {
    try {
      const raw = read(join(profile, name));
      return raw && use(raw);
    } catch{
      problems.push(`the keys in ${name} could not be read`);
      return undefined;
    }
  };
  const withKey = (raw: Buffer) => {
    const setting = JSON.parse(raw.toString('utf8'));
    return typeof setting.key === 'string' && setting.key ?
      {...setting, key: cipher.decrypt(Buffer.from(setting.key, 'base64'))} :
      setting;
  };
  return {
    decisionModel: open(DECISION_MODEL_FILE, withKey),
    embeddings: open(EMBEDDINGS_FILE, withKey),
    voiceModels: open(VOICE_MODELS_FILE, (raw) => JSON.parse(cipher.decrypt(raw))),
    problems
  };
}

export function finishBundle(profile: string, settings: ReturnType<typeof openSettings>, ready: Omit<Ready, 'version'>): void {
  const dir = bundleDir(profile);
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings), {mode: 0o600});
  const tmp = join(dir, 'ready.json.tmp');
  writeFileSync(tmp, JSON.stringify({version: VERSION, ...ready}), {mode: 0o600});
  renameSync(tmp, join(dir, 'ready.json'));
}

/** Set when this app already handed over and the new one has not finished yet. */
export function readReady(profile: string): Ready | undefined {
  try {
    const ready = JSON.parse(readFileSync(join(bundleDir(profile), 'ready.json'), 'utf8'));
    return typeof ready?.newApp === 'string' ? ready : undefined;
  } catch{
    return undefined;
  }
}

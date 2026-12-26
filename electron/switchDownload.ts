/*
 * PhantomChat desktop: find and check the new Phantomyard Desktop.
 *
 * The new app ships in the phantombot releases, with the update manifest its
 * own updater reads. The feed only says WHERE to download: nothing is
 * installed unless it carries a minisign signature by the key the new app
 * itself trusts, over exactly the file and version the manifest named.
 *
 * No Electron import: vitest drives it with a fake fetch.
 */
import {createPublicKey, verify} from 'node:crypto';
import {blake2b} from '@noble/hashes/blake2.js';
import type {UpdateChannel} from './updateSettings';

const RELEASES = 'https://github.com/phantomyard/phantombot/releases/';
const RELEASES_API = 'https://api.github.com/repos/phantomyard/phantombot/releases?per_page=30';
const MANIFEST = 'phantomyard-update.json';
/** `plugins.updater.pubkey` in phantombot `app/src-tauri/tauri.conf.json`. */
export const PUBLIC_KEY = 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEQ5QkFCOUVCRDQwRURGRUIKUldUcjN3N1U2N202MmNOckU4dkd4K1JHUFpjUmY1RlN1cmM3ZnQ4R0FrdkhPclowNDljYTNvMzAK';
/** The first release that can take over from this app (engine `desktop/switch.rs`). */
export const FIRST_VERSION = '1.1.566';

export interface NewApp {
  version: string;
  file: string;
  url: string;
  signature: string;
}

export type Fetch = (url: string, init?: {headers?: Record<string, string>}) => Promise<Response>;

const parts = (version: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);

export function isAtLeast(version: string, minimum: string): boolean {
  const a = parts(version), b = parts(minimum);
  if(!a || !b) return false;
  for(let i = 0; i < 3; ++i) {
    if(a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/** Preview is the newest release with a manifest, as in the new app's updater. */
export function previewManifestUrl(releases: unknown): string | undefined {
  if(!Array.isArray(releases)) return undefined;
  const release = releases.find((r) => r?.draft === false && typeof r.tag_name === 'string' && /^v\d+\.\d+\.\d+$/.test(r.tag_name) &&
    Array.isArray(r.assets) && r.assets.some((asset: any) => asset?.name === MANIFEST));
  return release && `${RELEASES}download/${release.tag_name}/${MANIFEST}`;
}

/** What the manifest offers this computer, or nothing usable. */
export function pickFromManifest(manifest: any, platform: string): NewApp | undefined {
  const version = manifest?.version, entry = manifest?.platforms?.[platform];
  if(typeof version !== 'string' || !isAtLeast(version, FIRST_VERSION)) return undefined;
  if(typeof entry?.url !== 'string' || typeof entry.signature !== 'string') return undefined;
  const folder = `${RELEASES}download/v${version}/`;
  const file = entry.url.slice(folder.length);
  if(!entry.url.startsWith(folder) || !/^[\w.-]+$/.test(file) || !file.includes(`-v${version}-`)) return undefined;
  return {version, file, url: entry.url, signature: entry.signature};
}

export async function findNewApp(fetch: Fetch, channel: UpdateChannel, platform: string): Promise<NewApp | undefined> {
  const json = async(url: string) => {
    const response = await fetch(url, {headers: {'User-Agent': 'PhantomChat'}});
    if(!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.json();
  };
  const url = channel === 'preview' ? previewManifestUrl(await json(RELEASES_API)) : `${RELEASES}latest/download/${MANIFEST}`;
  return url ? pickFromManifest(await json(url), platform) : undefined;
}

/**
 * Throws unless `bytes` is `file`, signed by `publicKey`. Both arrive the way
 * Tauri writes them: base64 around a whole minisign file.
 */
export function checkSignature(bytes: Uint8Array, file: string, signature: string, publicKey = PUBLIC_KEY): void {
  const lines = (text: string) => Buffer.from(text, 'base64').toString('utf8').split('\n');
  const key = Buffer.from(lines(publicKey)[1] ?? '', 'base64');
  const [, signed, comment, global] = lines(signature);
  const sig = Buffer.from(signed ?? '', 'base64');
  const trusted = /^trusted comment: (.*)$/.exec(comment ?? '')?.[1];
  // "ED": the signature is over the BLAKE2b-512 hash. The older "Ed" is not used.
  if(key.length !== 42 || sig.length !== 74 || sig.toString('latin1', 0, 2) !== 'ED' || trusted === undefined) {
    throw new Error('the signature is not readable');
  }
  if(!sig.subarray(2, 10).equals(key.subarray(2, 10))) throw new Error('signed with another key');
  const ed25519 = createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: key.subarray(10).toString('base64url')}, format: 'jwk'});
  const body = sig.subarray(10);
  // JS on purpose: Electron's crypto has no BLAKE2b-512.
  if(!verify(null, blake2b(bytes, {dkLen: 64}), ed25519, body)) throw new Error('the download is not what was signed');
  if(!verify(null, Buffer.concat([body, Buffer.from(trusted)]), ed25519, Buffer.from(global ?? '', 'base64'))) {
    throw new Error('the signature comment was changed');
  }
  // The comment names the file: an older or another platform's file is also "signed".
  if(trusted.split('\t').find((field) => field.startsWith('file:')) !== `file:${file}`) {
    throw new Error('the signature is for another file');
  }
}

export async function download(fetch: Fetch, app: NewApp): Promise<Uint8Array> {
  const response = await fetch(app.url);
  if(!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  checkSignature(bytes, app.file, app.signature);
  return bytes;
}

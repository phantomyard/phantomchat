import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {blake2b} from '@noble/hashes/blake2.js';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DesktopSwitch, PAGE_SILENCE_MS, type SwitchSteps} from './desktopSwitch';
import {bundleDir, readReady} from './switchBundle';
import {checkSignature, findNewApp, FIRST_VERSION, isAtLeast, pickFromManifest, previewManifestUrl} from './switchDownload';
import {installNewApp, manifestPlatform, programPath, startCommand, type ThisApp} from './switchInstall';

const scratch = () => mkdtempSync(join(tmpdir(), 'switch-'));
const FOLDER = `https://github.com/phantomyard/phantombot/releases/download/v${FIRST_VERSION}/`;
const FILE = `phantomyard-v${FIRST_VERSION}-linux-x64.deb`;
const manifest = (url = FOLDER + FILE, version = FIRST_VERSION) => ({version, platforms: {'linux-x86_64-deb': {url, signature: 's'}}});

/** Signs the way `tauri signer` does. */
function signer() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const id = Buffer.from('12345678');
  const raw = Buffer.from(publicKey.export({format: 'jwk'}).x!, 'base64url');
  const file = (...lines: string[]) => Buffer.from(lines.join('\n') + '\n').toString('base64');
  return {
    key: file('untrusted comment: key', Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64')),
    sign(bytes: Uint8Array, name: string) {
      const body = sign(null, blake2b(bytes, {dkLen: 64}), privateKey);
      const comment = `timestamp:1\tfile:${name}`;
      const global = sign(null, Buffer.concat([body, Buffer.from(comment)]), privateKey);
      return file('untrusted comment: sig', Buffer.concat([Buffer.from('ED'), id, body]).toString('base64'),
        `trusted comment: ${comment}`, global.toString('base64'));
    }
  };
}

describe('finding the new app', () => {
  it('compares versions as numbers', () => {
    expect(isAtLeast('1.1.1000', '1.1.565')).toBe(true);
    expect(isAtLeast('1.1.565', '1.1.565')).toBe(true);
    expect(isAtLeast('1.1.99', '1.1.565')).toBe(false);
    expect(isAtLeast('x', '1.1.565')).toBe(false);
  });

  it('takes only a file of that very release', () => {
    expect(pickFromManifest(manifest(), 'linux-x86_64-deb')).toEqual({version: FIRST_VERSION, file: FILE, url: FOLDER + FILE, signature: 's'});
    expect(pickFromManifest(manifest(), 'linux-x86_64-rpm')).toBeUndefined();
    expect(pickFromManifest(manifest('https://evil.example/' + FILE), 'linux-x86_64-deb')).toBeUndefined();
    expect(pickFromManifest(manifest(FOLDER + '../v1.0.0/' + FILE), 'linux-x86_64-deb')).toBeUndefined();
    expect(pickFromManifest(manifest(FOLDER + 'phantomyard-v1.0.0-linux-x64.deb'), 'linux-x86_64-deb')).toBeUndefined();
  });

  it('ignores a release that cannot take over yet', () => {
    const old = 'https://github.com/phantomyard/phantombot/releases/download/v1.1.563/phantomyard-v1.1.563-linux-x64.deb';
    expect(pickFromManifest(manifest(old, '1.1.563'), 'linux-x86_64-deb')).toBeUndefined();
  });

  it('follows the chosen channel', async() => {
    const release = (tag_name: string, draft = false, assets = [{name: 'phantomyard-update.json'}]) => ({tag_name, draft, assets});
    expect(previewManifestUrl([release('v1.1.570', true), release('v1.1.569', false, []), release('v1.1.568')])).toContain('/v1.1.568/');
    const fetch = vi.fn(async() => new Response(JSON.stringify(manifest())));
    expect((await findNewApp(fetch, 'stable', 'linux-x86_64-deb'))?.version).toBe(FIRST_VERSION);
    expect(fetch).toHaveBeenCalledWith('https://github.com/phantomyard/phantombot/releases/latest/download/phantomyard-update.json', expect.anything());
  });
});

describe('checking the download', () => {
  const bytes = new TextEncoder().encode('installer');
  it('accepts the signed file only', () => {
    const {key, sign} = signer();
    const good = sign(bytes, FILE);
    expect(() => checkSignature(bytes, FILE, good, key)).not.toThrow();
    expect(() => checkSignature(new TextEncoder().encode('Installer'), FILE, good, key)).toThrow('not what was signed');
    expect(() => checkSignature(bytes, 'phantomyard-other.deb', good, key)).toThrow('another file');
    expect(() => checkSignature(bytes, FILE, good, signer().key)).toThrow('not what was signed');
    expect(() => checkSignature(bytes, FILE, good)).toThrow('another key');
    expect(() => checkSignature(bytes, FILE, 'bm9wZQ==', key)).toThrow('not readable');
    const renamed = Buffer.from(Buffer.from(sign(bytes, 'old.deb'), 'base64').toString().replace('old.deb', FILE)).toString('base64');
    expect(() => checkSignature(bytes, FILE, renamed, key)).toThrow('comment was changed');
  });
});

describe('installing', () => {
  const self = (patch: Partial<ThisApp>): ThisApp => ({
    platform: 'linux', arch: 'x64', home: '/home/me', env: {}, exe: '/opt/PhantomChat/phantomchat', packageType: 'deb',
    findExecutable: (name) => ['pkexec', 'dpkg'].includes(name) ? `/usr/bin/${name}` : null, ...patch
  });

  it('knows which installs the new app has an installer for', () => {
    expect(manifestPlatform(self({}))).toBe('linux-x86_64-deb');
    expect(manifestPlatform(self({env: {APPIMAGE: '/a.AppImage'}, packageType: null}))).toBe('linux-x86_64-appimage');
    expect(manifestPlatform(self({packageType: 'rpm'}))).toBeUndefined();
    expect(manifestPlatform(self({platform: 'darwin', arch: 'arm64'}))).toBe('darwin-aarch64-app');
    expect(manifestPlatform(self({platform: 'win32'}))).toBe('windows-x86_64-nsis');
  });

  it('names this program the way the new app can remove it', () => {
    expect(programPath(self({}))).toBe('/opt/PhantomChat');
    expect(programPath(self({env: {APPIMAGE: '/a/P.AppImage'}}))).toBe('/a/P.AppImage');
    expect(programPath(self({platform: 'darwin', exe: '/Applications/PhantomChat.app/Contents/MacOS/PhantomChat'}))).toBe('/Applications/PhantomChat.app');
    expect(startCommand('darwin', '/Applications/P.app')).toEqual(['/usr/bin/open', ['-n', '/Applications/P.app']]);
  });

  it('puts an AppImage beside the old one, ready to run', async() => {
    const dir = scratch(), file = join(dir, 'download');
    writeFileSync(file, 'new', {mode: 0o600});
    const program = await installNewApp(self({env: {APPIMAGE: join(dir, 'PhantomChat.AppImage')}}), file);
    expect(readFileSync(program, 'utf8')).toBe('new');
    expect(statSync(program).mode & 0o111).toBe(0o111);
  });

  it('fails when the installer left nothing', async() => {
    const run = vi.fn(async() => {});
    await expect(installNewApp(self({platform: 'win32', env: {LOCALAPPDATA: scratch()}}), 'x.exe', run)).rejects.toThrow('did not leave');
    expect(run).toHaveBeenCalledWith('x.exe', ['/S']);
  });
});

describe('handing over', () => {
  const cipher = {
    available: () => true,
    encrypt: (plain: string) => Buffer.from(`locked:${plain}`),
    decrypt: (locked: Buffer) => {
      const text = locked.toString();
      if(!text.startsWith('locked:')) throw new Error('no');
      return text.slice(7);
    }
  };
  const moving = new DesktopSwitch();

  function steps(patch: Partial<SwitchSteps> = {}) {
    const profile = scratch();
    const calls: string[] = [];
    const note = (name: string) => calls.push(name);
    const all: SwitchSteps = {
      profile, cipher, program: '/opt/PhantomChat',
      install: async() => { note('install'); return '/new'; },
      askPage: () => {
        note('ask');
        moving.write(profile, 'one\n');
        moving.write(profile, 'two\n');
        moving.done({npub: 'npub1me'});
      },
      stopEngine: async() => { note('stop'); },
      startEngine: () => { note('start'); },
      leave: (app) => { note(`leave ${app}`); },
      ...patch
    };
    return {profile, calls, all};
  }
  afterEach(() => { vi.useRealTimers(); });

  it('opens the keys, writes ready last and leaves', async() => {
    const {profile, calls, all} = steps();
    writeFileSync(join(profile, 'decision-model.json'), JSON.stringify({enabled: true, model: 'm', key: cipher.encrypt('sk-1').toString('base64')}));
    writeFileSync(join(profile, 'voice-models.enc'), cipher.encrypt('{"voices":{"ada":"v"}}'));
    all.leave = () => expect(readReady(profile)).toMatchObject({version: 1, npub: 'npub1me', program: '/opt/PhantomChat', newApp: '/new'});
    await moving.run(all);
    expect(calls).toEqual(['install', 'ask', 'stop']);
    const dir = bundleDir(profile);
    expect(readFileSync(join(dir, 'page.ndjson'), 'utf8')).toBe('one\ntwo\n');
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))).toEqual({
      decisionModel: {enabled: true, model: 'm', key: 'sk-1'}, voiceModels: {voices: {ada: 'v'}}, problems: []
    });
    if(process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      for(const file of ['page.ndjson', 'settings.json', 'ready.json']) expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    }
  });

  it('reports a key it cannot open', async() => {
    const {profile, all} = steps();
    writeFileSync(join(profile, 'embeddings.json'), JSON.stringify({key: 'bm9wZQ=='}));
    await moving.run(all);
    expect(JSON.parse(readFileSync(join(bundleDir(profile), 'settings.json'), 'utf8')).problems).toHaveLength(1);
  });

  const fail = async() => { throw new Error('boom'); };
  it.each<[string, Partial<SwitchSteps>, string[]]>([
    ['the install', {install: fail}, []],
    ['the page', {askPage: () => moving.done({error: 'boom'})}, ['install']],
    ['the engine', {stopEngine: fail}, ['install', 'ask', 'start']]
  ])('goes on as before when %s fails', async(_, patch, expected) => {
    const {profile, calls, all} = steps(patch);
    await expect(moving.run(all)).rejects.toThrow('boom');
    expect(calls).toEqual(expected);
    expect(existsSync(bundleDir(profile))).toBe(false);
  });

  it('does not wait for a stuck page forever', async() => {
    vi.useFakeTimers();
    const {profile, all} = steps({askPage: () => {}});
    const result = expect(moving.run(all)).rejects.toThrow('did not answer');
    await vi.advanceTimersByTimeAsync(PAGE_SILENCE_MS - 1);
    moving.write(profile, 'slow');
    await vi.advanceTimersByTimeAsync(PAGE_SILENCE_MS - 1);
    expect(existsSync(bundleDir(profile))).toBe(true);
    await vi.advanceTimersByTimeAsync(2);
    await result;
    expect(existsSync(bundleDir(profile))).toBe(false);
  });

  it('writes nothing the page was not asked for', () => {
    const profile = scratch();
    mkdirSync(bundleDir(profile));
    moving.write(profile, 'x');
    moving.done({npub: 'npub1me'});
    expect(existsSync(join(bundleDir(profile), 'page.ndjson'))).toBe(false);
  });
});

it('hashes like the signing tool', () => {
  const bytes = new TextEncoder().encode('abc');
  expect(Buffer.from(blake2b(bytes, {dkLen: 64})).toString('hex')).toBe(createHash('blake2b512').update(bytes).digest('hex'));
});

import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {bundleDir} from './switchBundle';
import type {SwitchOptions} from './switchElectron';

const electron = vi.hoisted(() => ({
  profile: '',
  listeners: {} as Record<string, (...args: unknown[]) => void>,
  ask: vi.fn()
}));
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => electron.profile,
    on: (name: string, listener: () => void) => { electron.listeners[name] = listener; }
  },
  dialog: {showMessageBox: electron.ask},
  ipcMain: {on: (name: string, listener: () => void) => { electron.listeners[name] = listener; }, handle: () => {}},
  net: {}
}));

const {alreadySwitched, initDesktopSwitch} = await import('./switchElectron');

function bundle(...files: string[]) {
  mkdirSync(bundleDir(electron.profile), {recursive: true});
  for(const file of files) writeFileSync(join(bundleDir(electron.profile), file), JSON.stringify({newApp: '/nowhere'}));
}

beforeEach(() => {
  electron.profile = mkdtempSync(join(tmpdir(), 'switch-'));
  electron.ask.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('a move that was cut off', () => {
  it('leaves no open key behind after a crash', async() => {
    bundle('page.ndjson', 'settings.json', 'ready.json.tmp');
    expect(await alreadySwitched()).toBe(false);
    expect(existsSync(bundleDir(electron.profile))).toBe(false);
    expect(electron.ask).not.toHaveBeenCalled();
  });

  it('opens this app when there is nothing to delete', async() => {
    expect(await alreadySwitched()).toBe(false);
  });
});

describe('asking', () => {
  function start(send = () => {}) {
    vi.useFakeTimers();
    vi.stubEnv('PHANTOMYARD_SWITCH_APP', '/new');
    const window = {isDestroyed: () => false, isVisible: () => true, setProgressBar: () => {}, webContents: {send}};
    initDesktopSwitch({
      window: () => window, fromApp: () => true, cipher: {}, packageType: () => null,
      stopEngine: async() => {}, startEngine: () => {}, quitForGood: () => {}
    } as unknown as SwitchOptions);
    electron.listeners['desktop:switch-ready']();
  }

  it('waits a day after a failed move', async() => {
    electron.ask.mockResolvedValue({response: 0});
    start(() => { throw new Error('boom'); });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(electron.ask).toHaveBeenLastCalledWith(expect.objectContaining({type: 'error'}));
    expect(electron.ask).toHaveBeenCalledTimes(2);
    expect(existsSync(bundleDir(electron.profile))).toBe(false);
    await vi.advanceTimersByTimeAsync(20 * 60 * 60_000);
    expect(electron.ask).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
    expect(electron.ask).toHaveBeenCalledTimes(4);
  });

  it('deletes an unfinished bundle when this app quits, never a finished one', () => {
    start();
    bundle('page.ndjson', 'ready.json');
    electron.listeners['will-quit']();
    expect(readFileSync(join(bundleDir(electron.profile), 'page.ndjson'), 'utf8')).toContain('nowhere');
    start();
    electron.profile = mkdtempSync(join(tmpdir(), 'switch-'));
    start();
    bundle('page.ndjson');
    electron.listeners['will-quit']();
    expect(existsSync(bundleDir(electron.profile))).toBe(false);
  });
});

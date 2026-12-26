/*
 * PhantomChat desktop: the Electron side of moving to the new Phantomyard
 * Desktop. What happens and in which order is desktopSwitch.ts; this file
 * knows the window, the dialogs and when to ask.
 */
import {app, dialog, ipcMain, net, type BrowserWindow, type IpcMainInvokeEvent} from 'electron';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DesktopSwitch} from './desktopSwitch';
import {dropBundle, dropUnfinished, readReady} from './switchBundle';
import {download, findNewApp} from './switchDownload';
import {installNewApp, manifestPlatform, programPath, startCommand, type ThisApp} from './switchInstall';
import type {KeyCipher} from './decisionModel';
import {findExecutableOnPath} from './updateCapability';
import {isSnoozed, nextRemindLaterUntil} from './updateNotify';
import {readUpdateSettings, updateSettingsPath} from './updateSettings';

const NAME = 'Phantomyard Desktop';
/** Off the startup path; then often enough to meet an open window. */
const FIRST_LOOK_MS = 60_000;
const LOOK_AGAIN_MS = 60 * 60_000;

export interface SwitchOptions {
  window(): BrowserWindow | null;
  fromApp(event: IpcMainInvokeEvent): boolean;
  cipher: KeyCipher;
  packageType(): string | null;
  stopEngine(): Promise<void>;
  startEngine(): void;
  /** Take this app out of the login items and quit for real. */
  quitForGood(): void;
}

function start(newApp: string): void {
  const [command, args] = startCommand(process.platform, newApp);
  spawn(command, args, {detached: true, stdio: 'ignore'}).on('error', (err) => console.error('[switch] could not start the new app:', err.message)).unref();
}

/**
 * At startup: this app already handed over, and the new one is not through
 * yet. Opening both would split the account's history. True when this app
 * should not open.
 */
export async function alreadySwitched(): Promise<boolean> {
  const profile = app.getPath('userData');
  const ready = readReady(profile);
  if(!ready) {
    // A move that was cut off, by a crash or a power loss.
    dropUnfinished(profile);
    return false;
  }
  if(existsSync(ready.newApp)) {
    const {response} = await dialog.showMessageBox({
      type: 'info',
      message: `You moved to ${NAME}`,
      detail: 'Your account and chats are there now. If something did not work, you can go on with this old app.',
      buttons: [`Open ${NAME}`, 'Use this old app'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    });
    if(response === 0) {
      start(ready.newApp);
      return true;
    }
  }
  dropBundle(profile);
  return false;
}

export function initDesktopSwitch(options: SwitchOptions): void {
  const profile = app.getPath('userData');
  const settingsFile = join(profile, 'switch-settings.json');
  const moving = new DesktopSwitch();
  const self: ThisApp = {
    platform: process.platform,
    arch: process.arch,
    home: app.getPath('home'),
    env: process.env,
    exe: app.getPath('exe'),
    packageType: options.packageType(),
    findExecutable: (name) => findExecutableOnPath(name, process.env.PATH)
  };
  // Development only: move to this program instead of a downloaded one.
  const testApp = app.isPackaged ? undefined : process.env.PHANTOMYARD_SWITCH_APP;
  const platform = app.isPackaged ? manifestPlatform(self) : undefined;
  /** The page says so: an older page cannot write its account. */
  let pageCanExport = false;
  let busy = false;
  let downloaded: {version: string, file: string} | undefined;

  ipcMain.on('desktop:switch-ready', () => pageCanExport = true);
  ipcMain.handle('desktop:switch-write', (event, text: unknown) => {
    if(options.fromApp(event)) moving.write(profile, text);
  });
  ipcMain.handle('desktop:switch-done', (event, result: unknown) => {
    if(options.fromApp(event)) moving.done(result);
  });
  if(!testApp && !platform) return;
  app.on('will-quit', () => dropUnfinished(profile));

  const snoozedUntil = (): number | null => {
    try {
      return JSON.parse(readFileSync(settingsFile, 'utf8')).remindLaterUntil ?? null;
    } catch{
      return null;
    }
  };

  const askTomorrow = () => writeFileSync(settingsFile, JSON.stringify({remindLaterUntil: nextRemindLaterUntil()}));

  /** The checked installer on disk, in a folder only this user can write to. */
  const fetchNewApp = async(): Promise<boolean> => {
    if(testApp) return true;
    const {channel} = readUpdateSettings(updateSettingsPath(profile));
    const found = await findNewApp((url, init) => net.fetch(url, init), channel, platform!);
    if(!found) return false;
    if(downloaded?.version === found.version && existsSync(downloaded.file)) return true;
    const bytes = await download((url) => net.fetch(url), found);
    const file = join(mkdtempSync(join(app.getPath('temp'), 'phantomyard-')), found.file);
    writeFileSync(file, bytes, {mode: 0o600});
    downloaded = {version: found.version, file};
    return true;
  };

  const install = async(): Promise<string> => {
    if(testApp) return testApp;
    try {
      return await installNewApp(self, downloaded!.file);
    } finally {
      rmSync(join(downloaded!.file, '..'), {recursive: true, force: true});
      downloaded = undefined;
    }
  };

  const look = async() => {
    const win = options.window();
    const visible = () => !!win && !win.isDestroyed() && win.isVisible();
    if(busy || !pageCanExport || !visible() || isSnoozed(snoozedUntil(), Date.now())) return;
    busy = true;
    let switching = false;
    try {
      if(!await fetchNewApp() || !visible()) return;
      const {response} = await dialog.showMessageBox(win!, {
        type: 'info',
        message: `The new ${NAME} is ready`,
        detail: 'It replaces this app. Your account, chats, settings and the phantoms in this app move with you. ' +
          'This app closes while they move, and is removed once your account works in the new one.',
        buttons: ['Switch now', 'Later'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      });
      if(response !== 0) {
        askTomorrow();
        return;
      }
      switching = true;
      // Above 1 is "busy, no telling how long".
      win!.setProgressBar(2);
      await moving.run({
        profile,
        cipher: options.cipher,
        program: programPath(self),
        install,
        askPage: () => win!.webContents.send('desktop:switch-export'),
        stopEngine: options.stopEngine,
        startEngine: options.startEngine,
        leave: (newApp) => {
          start(newApp);
          options.quitForGood();
        }
      });
    } catch(err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[switch] failed:', reason);
      // Only after "Switch now": a failed check or download is tried again.
      if(switching) {
        if(!win!.isDestroyed()) win!.setProgressBar(-1);
        // Not every hour: each try downloads and installs the new app again.
        try {
          askTomorrow();
        } catch(err) {
          console.error('[switch] could not save when to ask again:', err instanceof Error ? err.message : err);
        }
        await dialog.showMessageBox({type: 'error', message: `Could not move to ${NAME}`, detail: `${reason}\n\nThis app works on as before.`});
      }
    } finally {
      busy = false;
    }
  };
  setTimeout(() => void look(), testApp ? 5_000 : FIRST_LOOK_MS).unref?.();
  setInterval(() => void look(), LOOK_AGAIN_MS).unref?.();
}

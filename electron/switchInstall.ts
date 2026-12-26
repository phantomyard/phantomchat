/*
 * PhantomChat desktop: install the new Phantomyard Desktop next to this app.
 *
 * It never touches this app: the new one removes it, and only after the
 * account works there. No Electron import.
 */
import {accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {basename, dirname, join} from 'node:path';
import {installShellCommand, resolvePrivilegeAgent} from './updateRestart';

export interface ThisApp {
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  env: Record<string, string | undefined>;
  /** app.getPath('exe') */
  exe: string;
  packageType: string | null;
  findExecutable(name: string): string | null;
}

export type Run = (command: string, args: string[]) => Promise<void>;

/** Resolves when the command ends well. */
export const run: Run = (command, args) => new Promise((resolve, reject) => {
  const child = spawn(command, args, {stdio: 'ignore', windowsHide: true});
  child.on('error', reject);
  child.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${basename(command)} stopped (${signal ?? code})`)));
});

/** The manifest's name for this install, or nothing when the new app has no installer for it. */
export function manifestPlatform({platform, arch, env, packageType, findExecutable}: ThisApp): string | undefined {
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : undefined;
  if(!cpu) return undefined;
  if(platform === 'darwin') return `darwin-${cpu}-app`;
  if(platform === 'win32') return `windows-${cpu}-nsis`;
  if(platform !== 'linux') return undefined;
  if(env.APPIMAGE) return `linux-${cpu}-appimage`;
  // Root without a terminal: the same rule as this app's own updates. The
  // other agents take one string instead of arguments and are long gone.
  if(packageType !== 'deb' || !['pkexec', 'none'].includes(agentOf(findExecutable) ?? '')) return undefined;
  return `linux-${cpu}-deb`;
}

function agentOf(findExecutable: ThisApp['findExecutable']) {
  return resolvePrivilegeAgent(process.getuid?.() === 0, findExecutable);
}

/** This program as the new app has to remove it: its folder, `.app` or AppImage file. */
export function programPath({platform, env, exe}: ThisApp): string {
  if(platform === 'linux' && env.APPIMAGE) return env.APPIMAGE;
  // <name>.app/Contents/MacOS/<exe>
  return platform === 'darwin' ? dirname(dirname(dirname(exe))) : dirname(exe);
}

function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return statSync(dir).isDirectory();
  } catch{
    return false;
  }
}

/** Installs the checked `file`. Resolves with the program to start. */
export async function installNewApp(self: ThisApp, file: string, runCommand: Run = run): Promise<string> {
  let program: string;
  if(self.platform === 'win32') {
    await runCommand(file, ['/S']);
    program = join(self.env.LOCALAPPDATA ?? join(self.home, 'AppData', 'Local'), 'Phantomyard Desktop', 'phantomyard-ai.exe');
  } else if(self.platform === 'darwin') {
    const unpacked = join(dirname(file), 'unpacked');
    mkdirSync(unpacked);
    await runCommand('/usr/bin/tar', ['-xzf', file, '-C', unpacked]);
    const name = readdirSync(unpacked).find((entry) => entry.endsWith('.app'));
    if(!name) throw new Error('the download holds no app');
    const source = join(unpacked, name);
    await runCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', source]);
    const folder = writable('/Applications') ? '/Applications' : join(self.home, 'Applications');
    mkdirSync(folder, {recursive: true});
    program = join(folder, name);
    // Beside the target first, so a failed copy never leaves half an app there.
    const staged = `${program}.new`;
    rmSync(staged, {recursive: true, force: true});
    await runCommand('/usr/bin/ditto', [source, staged]);
    rmSync(program, {recursive: true, force: true});
    renameSync(staged, program);
  } else if(self.env.APPIMAGE) {
    program = join(dirname(self.env.APPIMAGE), 'Phantomyard-Desktop.AppImage');
    copyFileSync(file, `${program}.new`);
    chmodSync(`${program}.new`, 0o755);
    renameSync(`${program}.new`, program);
  } else {
    const command = installShellCommand('deb', file, self.findExecutable);
    if(!command) throw new Error('no package manager found');
    if(agentOf(self.findExecutable) === 'none') await runCommand('/bin/bash', ['-c', command]);
    else await runCommand('pkexec', ['/bin/bash', '-c', command]);
    program = '/usr/bin/phantomyard-ai';
  }
  if(!existsSync(program)) throw new Error(`the installer did not leave ${program}`);
  return program;
}

/** How to start the new app so that it outlives this one. */
export function startCommand(platform: NodeJS.Platform, program: string): [string, string[]] {
  return platform === 'darwin' && program.endsWith('.app') ? ['/usr/bin/open', ['-n', program]] : [program, []];
}

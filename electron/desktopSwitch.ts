/*
 * PhantomChat desktop: move to the new Phantomyard Desktop.
 *
 * This is this app's last job. It downloads and checks the new app in the
 * background, asks once a day at most, and on "Switch now" installs it, hands
 * over the account and quits. Until ready.json is written every step can fail
 * and this app goes on as before; after it, the new app is in charge.
 *
 * The order lives here and Electron stays in main.ts, so vitest can fail each
 * step in turn.
 */
import {randomUUID} from 'node:crypto';
import {appendPage, dropBundle, finishBundle, openSettings, startBundle} from './switchBundle';
import type {KeyCipher} from './decisionModel';

/** The page writes in pieces: this long without one means it is stuck. */
export const PAGE_SILENCE_MS = 60_000;

export interface SwitchSteps {
  profile: string;
  cipher: KeyCipher;
  /** This program, for the new app to remove. */
  program: string;
  /** Install the new app. Resolves with the program to start. */
  install(): Promise<string>;
  /** Ask the page to write its account. */
  askPage(): void;
  /** Stop the engine for good, so the phantoms' files are at rest. */
  stopEngine(): Promise<void>;
  startEngine(): void;
  /** Start the new app and quit this one. */
  leave(newApp: string): void;
}

export class DesktopSwitch {
  private page: {resolve(npub: string): void, reject(err: Error): void, alive(): void} | undefined;

  /** A piece of the account, from the page. Ignored unless it was asked for. */
  write(profile: string, text: unknown): void {
    if(!this.page || typeof text !== 'string') return;
    try {
      appendPage(profile, text);
      this.page.alive();
    } catch(err) {
      // A full disk: the file has a hole now, so the page may not call it done.
      this.page.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** The page is through, one way or the other. */
  done(result: unknown): void {
    const {npub, error} = (result ?? {}) as {npub?: unknown, error?: unknown};
    if(typeof npub === 'string' && npub.startsWith('npub1')) this.page?.resolve(npub);
    else this.page?.reject(new Error(typeof error === 'string' ? error : 'the page gave no account'));
  }

  private exportPage(ask: () => void): Promise<string> {
    let timer: ReturnType<typeof setTimeout>;
    return new Promise<string>((resolve, reject) => {
      const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error('the page did not answer')), PAGE_SILENCE_MS);
      };
      this.page = {resolve, reject, alive};
      alive();
      ask();
    }).finally(() => {
      clearTimeout(timer);
      this.page = undefined;
    });
  }

  /** Throws when it could not switch; this app then works on as before. */
  async run(steps: SwitchSteps): Promise<void> {
    const {profile} = steps;
    let stopped = false;
    let newApp: string;
    try {
      newApp = await steps.install();
      startBundle(profile);
      const npub = await this.exportPage(steps.askPage);
      const settings = openSettings(profile, steps.cipher);
      stopped = true;
      await steps.stopEngine();
      finishBundle(profile, settings, {id: randomUUID(), npub, program: steps.program, newApp});
    } catch(err) {
      dropBundle(profile);
      if(stopped) steps.startEngine();
      throw err;
    }
    steps.leave(newApp);
  }
}

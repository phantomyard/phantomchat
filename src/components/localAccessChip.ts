/**
 * Local tools in a Phantom or Provider contact's Edit pane.
 *
 * Adding the contact in the desktop app grants local tools with no prompt,
 * and there is no switch to turn them off. A contact main has no grant for
 * (one added before local tools were always on) shows a small warning chip,
 * "Local access not allowed", whose Enable grants it directly, with no
 * dialog. Main's local-access.json stays the truth: `setLocalTools` asks
 * main and the chip shows what main ended up with.
 */
import {i18n} from '@lib/langPack';

export interface LocalAccessChip {
  container: HTMLElement;
  enable: HTMLButtonElement;
}

/** The warning chip with its Enable action. Hidden until `bindLocalAccessControl` syncs it. */
export function createLocalAccessChip(): LocalAccessChip {
  const container = document.createElement('div');
  container.setAttribute('data-testid', 'edit-contact-local-access-chip');
  container.setAttribute('role', 'status');
  container.style.cssText = 'display:none;align-items:center;gap:.5rem;width:fit-content;margin:.25rem 1rem .75rem;' +
    'padding:.25rem .25rem .25rem .75rem;border-radius:1rem;font-size:.875rem;line-height:1.5rem;' +
    'color:var(--danger-color);background:color-mix(in srgb, var(--danger-color) 12%, transparent);';
  const enable = document.createElement('button');
  enable.type = 'button';
  enable.setAttribute('data-testid', 'edit-contact-local-access-enable');
  enable.style.cssText = 'border:0;border-radius:.75rem;padding:0 .625rem;cursor:pointer;font:inherit;font-weight:500;' +
    'color:#fff;background:var(--primary-color);';
  enable.append(i18n('ContactLocalAccessEnable'));
  container.append(i18n('ContactLocalAccessOff'), enable);
  return {container, enable};
}

export interface LocalAccessControlOptions {
  chip: LocalAccessChip;
  /** What main's list says now; the chip shows only while this is false. */
  on: boolean;
  /** Ask main to turn it on; resolves to the state main ended up with. */
  setLocalTools(wanted: boolean): Promise<boolean>;
  /** Mirror the result to contact prefs, for a rollback to an older build. */
  mirror?(on: boolean): Promise<unknown> | undefined;
  onError?(err: unknown): void;
}

/**
 * Wire the chip's Enable to one apply path. Returns `apply` so tests (and
 * callers) can drive it without a DOM event.
 */
export function bindLocalAccessControl(opts: LocalAccessControlOptions): {apply(): Promise<void>} {
  const {chip} = opts;
  let on = opts.on;
  const sync = () => {
    chip.container.style.display = on ? 'none' : 'flex';
  };
  let busy = false;
  const apply = async() => {
    if(busy) return;
    busy = true;
    chip.enable.disabled = true;
    try {
      on = await opts.setLocalTools(true);
      sync();
      // Main already holds the result; a mirror that cannot write must not
      // put the chip back.
      await opts.mirror?.(on)?.catch((err) => console.warn('[PhantomChat] Local tools mirror not saved', err));
    } catch(err) {
      sync();
      opts.onError?.(err);
    } finally {
      busy = false;
      chip.enable.disabled = false;
    }
  };
  chip.enable.addEventListener('click', () => void apply());
  sync();
  return {apply};
}

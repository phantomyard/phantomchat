/**
 * Local tools control in a Phantom or Provider contact's Edit pane.
 *
 * Adding the contact in the desktop app granted local tools with no prompt;
 * the switch here is how it is turned off. While it is off, a small warning
 * chip says "Local access not allowed" and its Enable turns it back on
 * directly, also with no dialog. Main's local-access.json stays the truth:
 * `setLocalTools` asks main and the switch shows what main ended up with.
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

/** The parts of a CheckboxField this needs. */
export interface LocalAccessSwitch {
  checked: boolean;
  input: HTMLInputElement;
}

export interface LocalAccessControlOptions {
  field: LocalAccessSwitch;
  chip: LocalAccessChip;
  /** Ask main for the switch; resolves to the state main ended up with. */
  setLocalTools(wanted: boolean): Promise<boolean>;
  /** Mirror the result to contact prefs, for a rollback to an older build. */
  mirror?(on: boolean): Promise<unknown> | undefined;
  onError?(err: unknown): void;
}

/**
 * Wire the switch and the chip to one apply path. Returns `apply` so tests
 * (and callers) can drive it without a DOM event.
 */
export function bindLocalAccessControl(opts: LocalAccessControlOptions): {apply(wanted: boolean): Promise<void>} {
  const {field, chip} = opts;
  const sync = () => {
    chip.container.style.display = field.checked ? 'none' : 'flex';
  };
  let busy = false;
  const apply = async(wanted: boolean) => {
    if(busy) return;
    busy = true;
    chip.enable.disabled = true;
    try {
      const on = await opts.setLocalTools(wanted);
      field.checked = on;
      sync();
      // Main already holds the result; a mirror that cannot write must not
      // flip the switch back to a state main is not in.
      await opts.mirror?.(on)?.catch((err) => console.warn('[PhantomChat] Local tools mirror not saved', err));
    } catch(err) {
      field.checked = !wanted;
      sync();
      opts.onError?.(err);
    } finally {
      busy = false;
      chip.enable.disabled = false;
    }
  };
  field.input.addEventListener('change', (e) => {
    // The CheckboxField setter fires a synthetic change; only a click applies.
    if(!e.isTrusted) return;
    void apply(field.checked);
  });
  chip.enable.addEventListener('click', () => void apply(true));
  sync();
  return {apply};
}

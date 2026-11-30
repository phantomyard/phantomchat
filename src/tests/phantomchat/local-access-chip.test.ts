/**
 * Local tools always on (desktop): the Edit pane's off switch and its
 * "Local access not allowed" chip with Enable. No dialog anywhere.
 */
import 'fake-indexeddb/auto';
import {describe, it, expect, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {bindLocalAccessControl, createLocalAccessChip} from '@components/localAccessChip';

function fakeSwitch(checked: boolean) {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  return {
    input,
    get checked() { return input.checked; },
    set checked(v: boolean) { input.checked = v; }
  };
}

const shown = (chip: ReturnType<typeof createLocalAccessChip>) => chip.container.style.display !== 'none';

describe('Local access chip', () => {
  it('says Local access not allowed and has an Enable action', () => {
    const chip = createLocalAccessChip();
    expect(chip.container.getAttribute('data-testid')).toBe('edit-contact-local-access-chip');
    // Tests have no loaded langpack, so i18n renders the keys; the English
    // rows are checked in lang.ts.
    expect(chip.container.textContent).toContain('ContactLocalAccessOff');
    expect(chip.enable.textContent).toBe('ContactLocalAccessEnable');
    const lang = readFileSync('src/lang.ts', 'utf8');
    expect(lang).toContain(`'ContactLocalAccessOff': 'Local access not allowed',`);
    expect(lang).toContain(`'ContactLocalAccessEnable': 'Enable',`);
  });

  it('is hidden while the switch is on and shown while it is off', () => {
    const on = createLocalAccessChip();
    bindLocalAccessControl({field: fakeSwitch(true), chip: on, setLocalTools: vi.fn()});
    expect(shown(on)).toBe(false);
    const off = createLocalAccessChip();
    bindLocalAccessControl({field: fakeSwitch(false), chip: off, setLocalTools: vi.fn()});
    expect(shown(off)).toBe(true);
  });

  it('OFF writes enabled:false and shows the chip; Enable turns it back on directly', async() => {
    let state = true;
    const setLocalTools = vi.fn(async(wanted: boolean) => (state = wanted));
    const mirror = vi.fn(async() => {});
    const field = fakeSwitch(true);
    const chip = createLocalAccessChip();
    const {apply} = bindLocalAccessControl({field, chip, setLocalTools, mirror});

    await apply(false);
    expect(setLocalTools).toHaveBeenLastCalledWith(false);
    expect(field.checked).toBe(false);
    expect(mirror).toHaveBeenLastCalledWith(false);
    expect(shown(chip)).toBe(true);

    chip.enable.click();
    await vi.waitFor(() => expect(field.checked).toBe(true));
    expect(setLocalTools).toHaveBeenLastCalledWith(true);
    expect(mirror).toHaveBeenLastCalledWith(true);
    expect(shown(chip)).toBe(false);
    expect(state).toBe(true);
  });

  it('shows what main ended up with, not what was asked', async() => {
    const field = fakeSwitch(false);
    const chip = createLocalAccessChip();
    const {apply} = bindLocalAccessControl({field, chip, setLocalTools: async() => false});
    await apply(true);
    expect(field.checked).toBe(false);
    expect(shown(chip)).toBe(true);
  });

  it('a failed call puts the switch back and reports; a failed mirror does not', async() => {
    const onError = vi.fn();
    const field = fakeSwitch(false);
    const chip = createLocalAccessChip();
    const {apply} = bindLocalAccessControl({field, chip, onError, setLocalTools: async() => {
      throw new Error('main gone');
    }});
    await apply(true);
    expect(field.checked).toBe(false);
    expect(shown(chip)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const field2 = fakeSwitch(false);
    const chip2 = createLocalAccessChip();
    const onError2 = vi.fn();
    const {apply: apply2} = bindLocalAccessControl({
      field: field2, chip: chip2, onError: onError2,
      setLocalTools: async() => true,
      mirror: async() => { throw new Error('quota'); }
    });
    await apply2(true);
    expect(field2.checked).toBe(true);
    expect(shown(chip2)).toBe(false);
    expect(onError2).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a synthetic change (the CheckboxField setter) never applies; only a click does', async() => {
    const setLocalTools = vi.fn(async(w: boolean) => w);
    const field = fakeSwitch(true);
    bindLocalAccessControl({field, chip: createLocalAccessChip(), setLocalTools});
    field.input.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(setLocalTools).not.toHaveBeenCalled();
  });
});

describe('No local tools dialog anywhere', () => {
  it('main builds the host with no confirm and sets access with no dialog', () => {
    const main = readFileSync('electron/main.ts', 'utf8');
    const block = main.slice(main.indexOf('function ensureLocalTools'), main.indexOf('function fromApp'));
    expect(block).not.toMatch(/confirm|showMessageBox/);
    expect(main).not.toContain('to use this PC?');
    expect(readFileSync('electron/localTools/host.ts', 'utf8')).not.toMatch(/confirm\(/);
  });

  it('the Edit pane wires its switch through the chip control, for Phantom and Provider', () => {
    const src = readFileSync('src/components/sidebarRight/tabs/editContact.ts', 'utf8');
    expect(src).toContain('bindLocalAccessControl(');
    expect(src).toContain('kindSupportsLocalTools(contactKind)');
  });
});

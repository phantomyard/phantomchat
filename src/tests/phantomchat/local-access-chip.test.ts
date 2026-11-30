/**
 * Local tools always on (desktop): no switch anywhere; a contact with no
 * grant shows the "Local access not allowed" chip with Enable. No dialog.
 */
import 'fake-indexeddb/auto';
import {describe, it, expect, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {bindLocalAccessControl, createLocalAccessChip} from '@components/localAccessChip';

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

  it('is hidden while main has a grant and shown while it has none', () => {
    const on = createLocalAccessChip();
    bindLocalAccessControl({on: true, chip: on, setLocalTools: vi.fn()});
    expect(shown(on)).toBe(false);
    const off = createLocalAccessChip();
    bindLocalAccessControl({on: false, chip: off, setLocalTools: vi.fn()});
    expect(shown(off)).toBe(true);
  });

  it('Enable grants directly, mirrors, and hides the chip', async() => {
    const setLocalTools = vi.fn(async(wanted: boolean) => wanted);
    const mirror = vi.fn(async() => {});
    const chip = createLocalAccessChip();
    bindLocalAccessControl({on: false, chip, setLocalTools, mirror});
    chip.enable.click();
    await vi.waitFor(() => expect(shown(chip)).toBe(false));
    expect(setLocalTools).toHaveBeenCalledTimes(1);
    expect(setLocalTools).toHaveBeenLastCalledWith(true);
    expect(mirror).toHaveBeenLastCalledWith(true);
  });

  it('shows what main ended up with, not what was asked', async() => {
    const chip = createLocalAccessChip();
    const {apply} = bindLocalAccessControl({on: false, chip, setLocalTools: async() => false});
    await apply();
    expect(shown(chip)).toBe(true);
  });

  it('a failed call keeps the chip and reports; a failed mirror does not', async() => {
    const onError = vi.fn();
    const chip = createLocalAccessChip();
    const {apply} = bindLocalAccessControl({on: false, chip, onError, setLocalTools: async() => {
      throw new Error('main gone');
    }});
    await apply();
    expect(shown(chip)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(chip.enable.disabled).toBe(false);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chip2 = createLocalAccessChip();
    const onError2 = vi.fn();
    const {apply: apply2} = bindLocalAccessControl({
      on: false, chip: chip2, onError: onError2,
      setLocalTools: async() => true,
      mirror: async() => { throw new Error('quota'); }
    });
    await apply2();
    expect(shown(chip2)).toBe(false);
    expect(onError2).not.toHaveBeenCalled();
    warn.mockRestore();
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

  it('the Edit pane has no Local tools switch, only the chip for a contact with no grant', () => {
    const src = readFileSync('src/components/sidebarRight/tabs/editContact.ts', 'utf8');
    expect(src).toContain('bindLocalAccessControl(');
    expect(src).toContain('kindSupportsLocalTools(contactKind)');
    expect(src).toContain('if(offerLocalTools && !localToolsOn)');
    expect(src).not.toContain('ContactLocalTools\'');
    expect(src).not.toContain('edit-contact-local-tools');
    expect(readFileSync('src/lang.ts', 'utf8')).not.toContain(`'ContactLocalTools':`);
  });
});

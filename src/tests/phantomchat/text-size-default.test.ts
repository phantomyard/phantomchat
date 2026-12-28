/**
 * The default text size went from 16 to 15. Every existing install has the old
 * default saved, so it is moved once; a size a person chose is never touched.
 */
import 'fake-indexeddb/auto';
import {describe, it, expect, vi} from 'vitest';
import {SETTINGS_INIT} from '@config/state';
import {STATE_STEPS} from '@appManagers/utils/state/loadState';

function run(saved: Record<string, unknown>) {
  const push = vi.fn();
  const writer = {state: {settings: {...saved}}, push} as any;
  STATE_STEPS.TEXT_SIZE_DEFAULT(writer);
  return {size: writer.state.settings.messagesTextSize, settings: writer.state.settings, push, writer};
}

describe('default text size', () => {
  it('is 15 for a new install, which has nothing to move', () => {
    expect(SETTINGS_INIT.messagesTextSize).toBe(15);
    expect(run(SETTINGS_INIT as any).push).not.toHaveBeenCalled();
  });

  it('moves an install that saved the old default, and saves the result', () => {
    const {size, settings, push} = run({messagesTextSize: 16});
    expect(size).toBe(15);
    expect(push).toHaveBeenCalledWith('settings', settings);
  });

  it.each([12, 14, 17, 20])('keeps a chosen size of %i', (chosen) => {
    expect(run({messagesTextSize: chosen}).size).toBe(chosen);
  });

  it('keeps 16 when the person sets it back after the move', () => {
    const {writer} = run({messagesTextSize: 16});
    writer.state.settings.messagesTextSize = 16;
    STATE_STEPS.TEXT_SIZE_DEFAULT(writer);
    expect(writer.state.settings.messagesTextSize).toBe(16);
  });
});

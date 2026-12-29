/** "We found Max on this computer": what is offered, and what never is. */
import {expect, it, vi} from 'vitest';
import {offerLocalPhantoms, type OfferDeps} from '@lib/phantomchat/local-phantom-offer';

const phantom = (persona: string, npub: string | null = `npub-${persona}`) => ({persona, npub, phantomchat: !!npub, allowed: false});

function deps(over: Partial<OfferDeps> = {}) {
  const dismissed = new Set<string>();
  return {
    list: async() => [phantom('max')],
    decode: (npub: string) => {
      if(npub === 'broken') throw new Error('bad npub');
      return `hex-${npub}`;
    },
    hasContact: async() => false,
    deletedAt: async() => 0,
    dismissed: (npub: string) => dismissed.has(npub),
    dismiss: vi.fn((npub: string) => {dismissed.add(npub);}),
    ask: vi.fn(async() => true),
    add: vi.fn(async() => {}),
    failed: vi.fn(),
    ...over
  };
}

it('adds the phantom on yes', async() => {
  const d = deps();
  await offerLocalPhantoms(d);
  expect(d.ask).toHaveBeenCalledWith('Max');
  expect(d.add).toHaveBeenCalledWith(phantom('max'), 'Max');
  expect(d.dismiss).not.toHaveBeenCalled();
});

it('asks once: a "Not now" is remembered', async() => {
  const d = deps({ask: vi.fn(async() => false)});
  await offerLocalPhantoms(d);
  await offerLocalPhantoms(d);
  expect(d.ask).toHaveBeenCalledTimes(1);
  expect(d.add).not.toHaveBeenCalled();
});

it('never offers a contact, a deleted contact, or a phantom without a key', async() => {
  const d = deps({
    list: async() => [phantom('here'), phantom('gone'), phantom('none', null), phantom('odd', 'broken')],
    hasContact: async(hex) => hex === 'hex-npub-here',
    deletedAt: async(hex) => hex === 'hex-npub-gone' ? 1 : 0
  });
  await offerLocalPhantoms(d);
  expect(d.ask).not.toHaveBeenCalled();
});

it('one that fails says so and does not stop the next', async() => {
  const d = deps({
    list: async() => [phantom('max'), phantom('kai')],
    add: vi.fn(async(p) => {
      if(p.persona === 'max') throw new Error('restart failed');
    })
  });
  await offerLocalPhantoms(d);
  expect(d.failed).toHaveBeenCalledWith('Max', expect.any(Error));
  expect(d.add).toHaveBeenCalledTimes(2);
});

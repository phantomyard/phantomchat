import {describe, it, expect, vi, beforeEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

// Card links ask in the app's own confirmation popup, not window.confirm
// (an unstyled OS dialog in the desktop apps).
const popup = vi.fn();
vi.mock('@components/confirmationPopup', () => ({default: (o: any) => popup(o)}));

import {confirmLinkOpen} from '@lib/phantomchat/openui/confirmLink';

describe('card link confirmation', () => {
  beforeEach(() => popup.mockReset());

  it('opens only when the popup is confirmed', async() => {
    popup.mockResolvedValueOnce(undefined);
    expect(await confirmLinkOpen('docs.example.com')).toBe(true);
    const opts = popup.mock.calls[0][0];
    expect(opts.title).toBe('Open link?');
    expect(opts.descriptionRaw).toContain('docs.example.com');
    expect(opts.button.text.textContent).toBe('Open');
  });

  it('Cancel / closing the popup does not open', async() => {
    popup.mockRejectedValueOnce(undefined);
    expect(await confirmLinkOpen('docs.example.com')).toBe(false);
  });

  it('never falls back to window.confirm', async() => {
    const confirm = vi.spyOn(window, 'confirm');
    popup.mockResolvedValueOnce(undefined);
    await confirmLinkOpen('x.example.com');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('chat cards are rendered with the app popup as confirmOpen', () => {
    const src = readFileSync(join(__dirname, '../../lib/phantomchat/openui/placeholder.ts'), 'utf8');
    expect(src).toContain('confirmOpen: confirmLinkOpen');
  });
});

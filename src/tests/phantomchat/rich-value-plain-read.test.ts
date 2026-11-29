import {describe, it, expect, vi} from 'vitest';

// The reader only needs wrapRichText's element->entity map; the real module
// drags in the whole app (canvas, IndexedDB) which jsdom can't boot.
vi.mock('@lib/richTextProcessor/wrapRichText', () => ({ENTITY_ELEMENT_MAP: new WeakMap()}));

import getRichValueWithCaret from '@helpers/dom/getRichValueWithCaret';

/**
 * A name/title field reads its value as PLAIN text
 * (`getRichValueWithCaret(field, false, false)`, i.e. no entity list). Pasted
 * or dropped formatting used to throw there ("reading 'push'" on the absent
 * entity list), so the group/session editor's Save silently did nothing.
 */
function field(html: string) {
  const el = document.createElement('div');
  el.contentEditable = 'true';
  el.innerHTML = html;
  document.body.append(el);
  return el;
}

describe('plain-text read of a formatted field', () => {
  it.each([
    ['bold', '<b>Bold Team</b>', 'Bold Team'],
    ['markup span the paste handler writes', '<span class="is-markup" data-markup="markup-bold" style="font-family: markup-bold;">Bold Team</span>', 'Bold Team'],
    ['mixed bold/italic/link', 'Plan <strong>for</strong> <em>Q1</em> <a href="https://example.com">kickoff</a>', 'Plan for Q1 kickoff'],
    ['nested formatting', '<b><i><u>Deep</u></i></b> name', 'Deep name']
  ])('%s reads as plain text without throwing', (_label, html, expected) => {
    const el = field(html);
    expect(() => getRichValueWithCaret(el, false, false)).not.toThrow();
    expect(getRichValueWithCaret(el, false, false).value).toBe(expected);
    el.remove();
  });

  it('still collects entities when asked to', () => {
    const el = field('<b>Bold</b> plain');
    const {value, entities} = getRichValueWithCaret(el, true, false);
    expect(value).toBe('Bold plain');
    expect(entities.some((e) => e._ === 'messageEntityBold' && e.offset === 0 && e.length === 4)).toBe(true);
    el.remove();
  });
});

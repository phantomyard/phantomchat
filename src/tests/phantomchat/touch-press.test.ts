import {describe, it, expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {shouldLongPressOpenMessageMenu} from '@lib/phantomchat/touchPress';

const src = (p: string) => readFileSync(resolve(__dirname, '../../', p), 'utf8');

describe('touch press model: long-press = menu, tap = act', () => {
  it('long-press on a card button, text or label opens the message menu', () => {
    const bubble = document.createElement('div');
    bubble.innerHTML = '<div class="openui-card"><button class="openui-button">Go</button>' +
      '<label>Pick <span>x</span></label><p>text</p></div>';
    expect(shouldLongPressOpenMessageMenu(bubble.querySelector('button'))).toBe(true);
    expect(shouldLongPressOpenMessageMenu(bubble.querySelector('span'))).toBe(true);
    expect(shouldLongPressOpenMessageMenu(bubble.querySelector('p').firstChild)).toBe(true);
  });

  it('long-press on an editable field keeps the platform behaviour (caret, paste)', () => {
    const bubble = document.createElement('div');
    bubble.innerHTML = '<form><input name="a"><textarea></textarea><select><option>1</option></select>' +
      '<div contenteditable="true"><b>x</b></div></form>';
    for(const sel of ['input', 'textarea', 'select', 'b']) {
      expect(shouldLongPressOpenMessageMenu(bubble.querySelector(sel))).toBe(false);
    }
    expect(shouldLongPressOpenMessageMenu(null)).toBe(false);
  });

  // Wiring guards: the upstream behaviours this PR removes must not creep back.
  it('a tap on a bubble never opens the message menu on touch', () => {
    const menu = src('components/chat/contextMenu.ts');
    const attachTo = menu.slice(menu.indexOf('public attachTo('), menu.indexOf('// * handle message deletion'));
    expect(attachTo).not.toMatch(/attachClickEvent\(/);
    expect(attachTo).toMatch(/attachContextMenuListener\(/);
    expect(attachTo).toMatch(/shouldLongPressOpenMessageMenu/);
  });

  it('long-press does not enter multi-select in a chat', () => {
    const sel = src('components/chat/selection.ts');
    expect(sel).toMatch(/if\(!this\.touchLongPressSelects\) \{\s*return;/);
    const chatSelection = sel.slice(sel.indexOf('export default class ChatSelection'));
    expect(chatSelection).not.toMatch(/touchLongPressSelects:\s*true/);
  });
});

/**
 * The Update pill on a list row must be the thing a pointer hits, under the
 * app's REAL stylesheet (src/scss/style.scss compiled with sass).
 *
 * Rows in the chat list and the Contacts list (both `.chatlist`) switch
 * pointer events off for their text (`.row-title`, `.row-subtitle`,
 * `.chatlist .row-row`) and carry an absolutely positioned `.c-ripple` over
 * the whole row. A pill inside the subtitle line inherits `pointer-events:
 * none`, so a press falls through to the ripple: the row's capture mousedown
 * sees no row control and opens the chat, or on the open chat's row toggles
 * its edit pane. The click tests (phantom-update-pill-press/-touch) build
 * their DOM without CSS, so they could never see this; in a browser it
 * reproduced in Chromium and WebKit with the live Preview stylesheet.
 *
 * jsdom has no hit testing and only computes declared values, so the
 * inherited value is resolved by walking up to the nearest declaration.
 */
import {beforeAll, describe, expect, it} from 'vitest';
import * as sass from 'sass';
import {resolve} from 'node:path';

let css = '';

beforeAll(() => {
  css = sass.compile(resolve(__dirname, '../../scss/style.scss'), {
    quietDeps: true,
    logger: sass.Logger.silent
  }).css;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
}, 60_000);

/** A dialog row the way DialogElement builds it: an `<a class="row
 * chatlist-chat">` with a ripple, a title line and a subtitle line
 * (`dom.subtitleEl` is the `.row-row.row-subtitle-row`, where the pill
 * mounts). */
function row(listClass: string, active: boolean) {
  const list = document.createElement('ul');
  list.className = listClass;
  const a = document.createElement('a');
  a.className = 'row chatlist-chat chatlist-chat-abitbigger rp' + (active ? ' active' : '');
  a.href = '#@peer';
  const ripple = document.createElement('div');
  ripple.className = 'c-ripple';
  const titleRow = document.createElement('div');
  titleRow.className = 'row-row row-title-row';
  const title = document.createElement('div');
  title.className = 'row-title';
  titleRow.append(title);
  const subtitleRow = document.createElement('div');
  subtitleRow.className = 'row-row row-subtitle-row';
  const subtitle = document.createElement('div');
  subtitle.className = 'row-subtitle';
  subtitleRow.append(subtitle);
  const pill = document.createElement('button');
  pill.className = 'phantom-update-pill is-in-list';
  const label = document.createElement('span');
  label.textContent = 'Update';
  pill.append(label);
  subtitleRow.append(pill);
  a.append(ripple, titleRow, subtitleRow);
  list.append(a);
  document.body.append(list);
  return {list, subtitleRow, pill, label};
}

/** The used pointer-events value: pointer-events inherits, so it is the
 * nearest declared value up the tree (initial value: auto). */
function effectivePointerEvents(el: Element): string {
  for(let node: Element | null = el; node; node = node.parentElement) {
    const value = getComputedStyle(node).pointerEvents;
    if(value) return value;
  }
  return 'auto';
}

describe('Update pill hit target in list rows (real stylesheet)', () => {
  it('row text really is pointer-transparent (the trap the pill sits in)', () => {
    const {subtitleRow} = row('chatlist', false);
    expect(effectivePointerEvents(subtitleRow)).toBe('none');
  });

  for(const [name, listClass] of [['chat list', 'chatlist'], ['Contacts list', 'chatlist contacts-container']]) {
    for(const active of [false, true]) {
      it(`a ${name} pill${active ? ' on the open chat\'s row' : ''} takes the pointer back, label included`, () => {
        const {pill, label} = row(listClass, active);
        expect(effectivePointerEvents(pill)).not.toBe('none');
        expect(effectivePointerEvents(label)).not.toBe('none');
      });
    }
  }

  it('the pill stacks above the row ripple (absolute, z-index auto)', () => {
    const {pill} = row('chatlist', false);
    const s = getComputedStyle(pill);
    expect(s.position).toBe('relative');
    expect(Number(s.zIndex)).toBeGreaterThan(0);
  });
});

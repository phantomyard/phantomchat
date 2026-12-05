import 'fake-indexeddb/auto';
import {describe, it, expect, vi, afterEach} from 'vitest';

vi.hoisted(() => {
  for(const name of ['IntersectionObserver', 'ResizeObserver'] as const) {
    if(typeof (globalThis as any)[name] === 'undefined') {
      (globalThis as any)[name] = class {
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords(): any[] { return []; }
      };
    }
  }
});
vi.mock('@environment/webpSupport', () => ({default: false}));
vi.mock('@components/animationIntersector', () => ({default: {}}));
vi.mock('@components/wrappers/sticker', () => ({default: vi.fn()}));
vi.mock('@lib/apiManagerProxy', () => ({default: {}}));
// The app glue (open chat + send) is not under test here.
vi.mock('@lib/phantomchat/openui/actions', () => ({sendCardAction: vi.fn(async() => {})}));
import parseMarkdown from '@lib/richTextProcessor/parseMarkdown';
import wrapMessageEntities from '@lib/richTextProcessor/wrapMessageEntities';
import wrapRichText from '@lib/richTextProcessor/wrapRichText';
import {renderMarkdownStructures} from '@lib/phantomchat/markdown-structures';
import {renderMarkdownTables} from '@lib/phantomchat/markdown-tables';
import {renderCard, FORWARDED_NOTE} from '@lib/phantomchat/openui/render';
import {markCardsForwarded, summaryText, hasCard, encodeActionMarker, OPENUI_FORWARDED_LANGUAGE, CARD_MARKDOWN_REG_EXP} from '@lib/phantomchat/openui/wire';
import {MARKDOWN_REG_EXP} from '@lib/richTextProcessor';
import {forwardPhantomChatMessages, forwardedText} from '@lib/phantomchat/forward-messages';
import {shouldLongPressOpenMessageMenu} from '@lib/phantomchat/touchPress';
import {startBubbleTextSelection, endTextSelection, openTextSelectSheet, TEXT_SELECTING_CLASS, bubbleSelectableText, cardCopyText} from '@lib/phantomchat/textSelect';
import {readFileSync} from 'node:fs';

const SRC = [
  'root = Card("Ship", [b, f])',
  'b = Button("Go", "go", "primary")',
  'f = Form("fb", [i], "Send")',
  'i = Input("notes", "Notes")'
].join('\n');
const CARD = `Ship status.\n\`\`\`openui\n${SRC}\n\`\`\``;

function renderBubble(text: string) {
  const [inlineText, inlineEntities] = parseMarkdown(renderMarkdownTables(text));
  const [mdText, mdEntities] = renderMarkdownStructures(inlineText, inlineEntities);
  const {totalEntities} = wrapMessageEntities(mdText, mdEntities.slice());
  const container = document.createElement('div');
  container.append(wrapRichText(mdText, {entities: totalEntities}));
  return container;
}
const flush = () => new Promise((r) => setTimeout(r, 50));

describe('forwarded cards: drawn, actions off', () => {
  it('forwarding relabels the card fence and drops a hidden action line', () => {
    expect(markCardsForwarded(CARD)).toBe(CARD.replace('```openui\n', '```openui-forwarded\n'));
    // idempotent; other code blocks untouched
    expect(markCardsForwarded(markCardsForwarded(CARD))).toBe(markCardsForwarded(CARD));
    expect(markCardsForwarded('```ts\nconst openui = 1\n```')).toBe('```ts\nconst openui = 1\n```');
    const click = `▸ Go\n${encodeActionMarker({v: 1, kind: 'button', action: 'go'})}`;
    expect(forwardedText(click)).toBe('▸ Go');
    // still a card for previews/notifications
    expect(hasCard(markCardsForwarded(CARD))).toBe(true);
    expect(summaryText(markCardsForwarded(CARD))).toBe('Ship status.');
  });

  it('the forward send path sends the relabelled text', async() => {
    const sendText = vi.fn().mockResolvedValue(undefined);
    await forwardPhantomChatMessages([1], false, {
      load: async() => ({text: CARD}),
      sendText,
      sendFile: vi.fn()
    });
    expect(sendText).toHaveBeenCalledWith(expect.stringContaining('```' + OPENUI_FORWARDED_LANGUAGE + '\n'));
  });

  it('an inert card has every button and field disabled and says why', () => {
    const onAction = vi.fn();
    const card = renderCard(SRC, {onAction, coarse: false, inert: FORWARDED_NOTE})!;
    expect(card.classList.contains('is-inert')).toBe(true);
    expect(card.textContent).toContain(FORWARDED_NOTE);
    const controls = card.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input');
    expect(controls.length).toBeGreaterThanOrEqual(3);
    controls.forEach((c) => expect(c.disabled).toBe(true));
    card.querySelector<HTMLButtonElement>('button')!.click();
    card.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));
    expect(onAction).not.toHaveBeenCalled();
  });

  it('a live card keeps its actions', () => {
    const card = renderCard(SRC, {onAction: vi.fn(), coarse: false})!;
    expect(card.classList.contains('is-inert')).toBe(false);
    expect(card.querySelector<HTMLButtonElement>('button')!.disabled).toBe(false);
  });

  it('a forwarded card in a bubble draws as a card with actions off', async() => {
    const bubble = renderBubble(markCardsForwarded(CARD));
    await flush();
    const root = bubble.querySelector('.openui-card-root');
    expect(root).not.toBeNull();
    expect(root!.classList.contains('is-inert')).toBe(true);
    const live = renderBubble(CARD);
    await flush();
    expect(live.querySelector('.openui-card-root')!.classList.contains('is-inert')).toBe(false);
  });

  // Every fence form the parser draws as a card (Kai, #525 review): the
  // opening fence on the summary line, and a four-backtick fence.
  const OTHER_FORMS: [string, string][] = [
    ['opening fence on the summary line', `Ship status. \`\`\`openui\n${SRC}\n\`\`\``],
    ['four-backtick fence', `Ship status.\n\`\`\`\`openui\n${SRC}\n\`\`\`\``]
  ];
  it.each(OTHER_FORMS)('%s: draws live, and forwarded draws with every control off', async(_name, text) => {
    const live = renderBubble(text);
    await flush();
    expect(live.querySelector('.openui-card-root')!.classList.contains('is-inert')).toBe(false);

    const fwd = renderBubble(forwardedText(text));
    await flush();
    const root = fwd.querySelector('.openui-card-root')!;
    expect(root).not.toBeNull();
    expect(root.classList.contains('is-inert')).toBe(true);
    root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input').forEach((c) => expect(c.disabled).toBe(true));
    expect(hasCard(text)).toBe(true);
    expect(summaryText(text)).toBe('Ship status.');
  });

  it('the fence finder uses the parser\'s own regex', () => {
    expect(CARD_MARKDOWN_REG_EXP.source).toBe(MARKDOWN_REG_EXP.source);
    expect(CARD_MARKDOWN_REG_EXP.flags).toBe(MARKDOWN_REG_EXP.flags);
  });
});

describe('"Select text" from the message menu', () => {
  afterEach(() => {
    endTextSelection();
    document.body.replaceChildren();
  });

  function bubble() {
    const b = document.createElement('div');
    b.className = 'bubble';
    b.innerHTML = '<div class="bubble-content"><div class="message">Hello <b>world</b></div></div>';
    document.body.append(b);
    return b;
  }

  it('makes one bubble selectable, and long-press there is the phone\'s again', () => {
    const b = bubble();
    const word = b.querySelector('b')!;
    expect(shouldLongPressOpenMessageMenu(word)).toBe(true);
    expect(startBubbleTextSelection(b)).toBe(true);
    expect(b.classList.contains(TEXT_SELECTING_CLASS)).toBe(true);
    expect(shouldLongPressOpenMessageMenu(word)).toBe(false);
  });

  it('a tap outside the bubble ends it', async() => {
    const b = bubble();
    const other = document.createElement('div');
    document.body.append(other);
    startBubbleTextSelection(b);
    await new Promise((r) => setTimeout(r, 5));
    b.querySelector('.message')!.dispatchEvent(new Event('pointerdown', {bubbles: true}));
    expect(b.classList.contains(TEXT_SELECTING_CLASS)).toBe(true);
    other.dispatchEvent(new Event('pointerdown', {bubbles: true}));
    expect(b.classList.contains(TEXT_SELECTING_CLASS)).toBe(false);
    expect(shouldLongPressOpenMessageMenu(b.querySelector('b'))).toBe(true);
  });

  it('only one bubble at a time; no text element = caller falls back to the sheet', () => {
    const a = bubble();
    const b = bubble();
    startBubbleTextSelection(a);
    startBubbleTextSelection(b);
    expect(a.classList.contains(TEXT_SELECTING_CLASS)).toBe(false);
    expect(b.classList.contains(TEXT_SELECTING_CLASS)).toBe(true);
    const empty = document.createElement('div');
    expect(startBubbleTextSelection(empty)).toBe(false);
  });

  it('iOS sheet text is what is on screen: summary + card text, no controls or time', async() => {
    const text = 'Summary\n```openui\nroot = Card("Totals", [s, b])\ns = Stat("Count", "42")\nb = Button("Approve", "ok")\n```';
    const b = document.createElement('div');
    b.className = 'bubble';
    const message = document.createElement('div');
    message.className = 'message';
    message.append(renderBubble(text));
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = '09:15';
    message.append(time);
    b.append(message);
    await flush();
    const got = bubbleSelectableText(b, summaryText(text));
    expect(got).toContain('Summary');
    expect(got).toContain('Totals');
    expect(got).toContain('Count');
    expect(got).toContain('42');
    expect(got).not.toContain('Approve');
    expect(got).not.toContain('09:15');
    expect(got).not.toContain('root =');
    // not drawn = the summary
    expect(bubbleSelectableText(null, 'Summary')).toBe('Summary');
  });

  it('iOS sheet shows the text and closes', () => {
    const sheet = openTextSelectSheet(summaryText(CARD));
    expect(sheet.querySelector('.pc-text-sheet-text')!.textContent).toBe('Ship status.');
    sheet.querySelector<HTMLButtonElement>('.pc-text-sheet-close')!.click();
    expect(sheet.isConnected).toBe(false);
  });
});

describe('phone message menu: Copy and Select messages', () => {
  it('Copy on a card message copies what is on screen, not the card source', async() => {
    const text = 'Summary\n```openui\nroot = Card("Totals", [s, b])\ns = Stat("Count", "42")\nb = Button("Approve", "ok")\n```';
    const b = document.createElement('div');
    b.className = 'bubble';
    const message = document.createElement('div');
    message.className = 'message';
    message.append(renderBubble(text));
    b.append(message);
    await flush();
    const got = cardCopyText(text, b)!;
    expect(got).toContain('Summary');
    expect(got).toContain('42');
    expect(got).not.toContain('openui');
    expect(got).not.toContain('root =');
    expect(got).not.toContain('Approve');
    // bubble not drawn: the summary, still never the source
    expect(cardCopyText(text, null)).toBe('Summary');
    // a plain message keeps the normal copy path
    expect(cardCopyText('just text', b)).toBeUndefined();
    expect(cardCopyText(undefined, b)).toBeUndefined();
  });

  it('"Select messages" is not in the touch menu (owner 2026-12-05)', () => {
    const src = readFileSync('src/components/chat/contextMenu.ts', 'utf8');
    const at = src.indexOf("text: 'Message.Context.SelectMessages'");
    expect(at).toBeGreaterThan(-1);
    const verify = src.slice(at, src.indexOf('withSelection', at));
    expect(verify).toMatch(/verify: \(\) => !IS_TOUCH_SUPPORTED &&/);
  });
});

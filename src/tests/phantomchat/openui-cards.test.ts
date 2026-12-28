import 'fake-indexeddb/auto';
import {describe, it, expect, vi} from 'vitest';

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
import {renderCard, parseCard, SHORTENED_NOTE} from '@lib/phantomchat/openui/render';
import {PHANTOM_CARDS_V1_COMPONENTS} from '@lib/phantomchat/openui/schema';
import {
  capsTag, CardActionTooLargeError, decodeActionMarker, encodeActionMarker, fitAction, hasCard, isActionShortened,
  MAX_ACTION_JSON_BYTES,
  OPENUI_CAP, readableLabel, stripActionMarker, summaryText, type CardActionPayload
} from '@lib/phantomchat/openui/wire';
import {wrapNip17Message, wrapGroupMessage, wrapV2, unwrapV2, unwrapNip17Message} from '@lib/phantomchat/nostr-crypto';
import {generateSecretKey, getPublicKey} from 'nostr-tools/pure';
import {getNostrWrapClient} from '@lib/phantomchat/nostr-wrap-client';

const CARD = [
  'Deploys: develop 1.1.868, prod 1.1.857.',
  '```openui',
  'root = Card("Deploys", [stats, tbl, actions], "phantomops")',
  'stats = Stack([dev, prod], "row")',
  'dev = Stat("develop", "1.1.868", "+11", "good")',
  'prod = Stat("prod", 857)',
  'tbl = Table(["Env", "Pods"], [["dev", 3], ["prod", 5]])',
  'actions = Stack([promote], "row")',
  'promote = Button("Promote to prod", "promote-prod", "primary")',
  '```'
].join('\n');

const sourceOf = (text: string) => /```openui\n([\s\S]*?)\n```/.exec(text)![1];

function renderBubble(text: string, options: Parameters<typeof wrapRichText>[1] = {}) {
  const [inlineText, inlineEntities] = parseMarkdown(renderMarkdownTables(stripActionMarker(text)));
  const [mdText, mdEntities] = renderMarkdownStructures(inlineText, inlineEntities);
  const {totalEntities} = wrapMessageEntities(mdText, mdEntities.slice());
  const container = document.createElement('div');
  container.append(wrapRichText(mdText, {...options, entities: totalEntities}));
  return container;
}

const flush = () => new Promise((r) => setTimeout(r, 50));

describe('phantom cards v1 contract', () => {
  it('ships exactly the 17 components phantombot and PhantomOps prompt for', () => {
    expect(PHANTOM_CARDS_V1_COMPONENTS).toEqual([
      'Card', 'Stack', 'Text', 'Stat', 'Badge', 'Table', 'Progress', 'BarChart', 'LineChart', 'PieChart',
      'Link', 'Button', 'Form', 'Input', 'Select', 'Checkbox', 'DateInput'
    ]);
  });
});

describe('card rendering', () => {
  it('draws stats, a table and a button from OpenUI Lang', () => {
    const card = renderCard(sourceOf(CARD), {onAction: vi.fn(), coarse: false})!;
    expect(card).not.toBeNull();
    expect(card.querySelector('.openui-card-title')!.textContent).toBe('Deploys');
    expect([...card.querySelectorAll('.openui-stat-value')].map((e) => e.textContent)).toEqual(['1.1.868', '857']);
    expect(card.querySelector('.openui-stack-row')).not.toBeNull();
    expect([...card.querySelectorAll('.openui-table th')].map((e) => e.textContent)).toEqual(['Env', 'Pods']);
    expect(card.querySelector('.openui-table td')!.getAttribute('data-label')).toBe('Env');
    expect(card.querySelector('button')!.textContent).toBe('Promote to prod');
  });

  it('never interprets markup: strings are text, unknown components are dropped', () => {
    const src = [
      'root = Card("<img src=x onerror=alert(1)>", [t, s, i])',
      't = Text("<script>alert(1)</script>")',
      's = Script("alert(1)")',
      'i = Iframe("https://evil.example")'
    ].join('\n');
    const card = renderCard(src, {onAction: vi.fn(), coarse: false})!;
    expect(card.querySelector('script, img, iframe')).toBeNull();
    expect(card.querySelector('.openui-card-title')!.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(card.querySelector('.openui-text')!.textContent).toBe('<script>alert(1)</script>');
    expect(card.querySelectorAll('.openui-card-body > *').length).toBe(1);
  });

  it('returns null for source that is not a card (the bubble keeps the code block)', () => {
    expect(renderCard('this is not openui', {onAction: vi.fn()})).toBeNull();
    expect(parseCard('')).toBeNull();
  });

  it('opens only https links, and only after the host is confirmed', async() => {
    const opened: string[] = [];
    const confirmOpen = vi.fn(async() => false);
    const src = 'root = Card("L", [a, b, c])\na = Link("Docs", "https://docs.example.com/x")\nb = Link("JS", "javascript:alert(1)")\nc = Link("Plain", "http://example.com")';
    const card = renderCard(src, {onAction: vi.fn(), confirmOpen, openUrl: (u) => opened.push(u)})!;
    const links = card.querySelectorAll('.openui-link');
    expect(links[0].tagName).toBe('A');
    expect(links[1].tagName).toBe('SPAN');
    expect(links[2].tagName).toBe('SPAN');
    (links[0] as HTMLElement).click();
    await flush();
    expect(confirmOpen).toHaveBeenCalledWith('docs.example.com');
    expect(opened).toEqual([]);
    confirmOpen.mockResolvedValueOnce(true);
    (links[0] as HTMLElement).click();
    await flush();
    expect(opened).toEqual(['https://docs.example.com/x']);
  });

  it('draws bar, line and pie charts as inline SVG with text labels', () => {
    const src = 'root = Card("C", [b, l, p])\nb = BarChart(["a","b"], [1, 3], "Bars")\nl = LineChart(["a","b","c"], [1, -2, 3])\np = PieChart(["x","y"], [1, 1])';
    const card = renderCard(src, {onAction: vi.fn()})!;
    expect(card.querySelectorAll('svg').length).toBe(3);
    expect(card.querySelectorAll('.openui-chart-bar rect').length).toBe(2);
    expect(card.querySelector('.openui-chart-line polyline')).not.toBeNull();
    expect(card.querySelectorAll('.openui-chart-pie path').length).toBe(2);
    expect(card.querySelector('.openui-chart-title')!.textContent).toBe('Bars');
  });

  it('clamps progress to 0-100', () => {
    const card = renderCard('root = Card("P", [p])\np = Progress("Upload", 250)', {onAction: vi.fn()})!;
    expect((card.querySelector('.openui-progress-fill') as HTMLElement).style.width).toBe('100%');
  });
});

describe('buttons and forms run on the phantom side', () => {
  it('a button sends one action, then disables itself', async() => {
    const onAction = vi.fn(async() => {});
    const card = renderCard(sourceOf(CARD), {onAction, coarse: false})!;
    const b = card.querySelector('button')!;
    b.click();
    b.click();
    await flush();
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith(
      {v: 1, kind: 'button', action: 'promote-prod', label: 'Promote to prod', card: 'Deploys'},
      '▸ Promote to prod'
    );
    expect(b.disabled).toBe(true);
  });

  it('a failed send re-enables the button', async() => {
    const card = renderCard(sourceOf(CARD), {onAction: async() => { throw new Error('offline'); }, coarse: false})!;
    const b = card.querySelector('button')!;
    b.click();
    await flush();
    expect(b.disabled).toBe(false);
  });

  const FORM = 'root = Card("Deploy", [f])\nf = Form("deploy", [env, note, force, when], "Deploy")\nenv = Select("env", "Env", ["dev", "prod"])\nnote = Input("note", "Note")\nforce = Checkbox("force", "Force")\nwhen = DateInput("when", "When")';

  it('a form submits its values once', async() => {
    const onAction = vi.fn(async() => {});
    const card = renderCard(FORM, {onAction, coarse: false})!;
    (card.querySelector('input[name=note]') as HTMLInputElement).value = 'ship *it*';
    (card.querySelector('input[name=force]') as HTMLInputElement).checked = true;
    const form = card.querySelector('form')!;
    form.dispatchEvent(new Event('submit', {cancelable: true}));
    form.dispatchEvent(new Event('submit', {cancelable: true}));
    await flush();
    expect(onAction).toHaveBeenCalledTimes(1);
    const [payload, readable] = onAction.mock.calls[0] as unknown as [CardActionPayload, string];
    expect(payload).toEqual({v: 1, kind: 'form', action: 'deploy', label: 'Deploy', card: 'Deploy',
      values: {env: 'dev', note: 'ship *it*', force: true, when: ''}});
    // Markdown-safe readable line (the app parses Markdown on send).
    expect(readable).toBe('▸ Deploy: env dev, note ship it, force yes, when -');
  });

  const DRAFT = 'root = Card("Invoice", [f])\nf = Form("fix", [hours, term, vat, due], "Update")\n' +
    'hours = Input("hours", "Hours", "Number of hours", "12")\nterm = Select("term", "Term", ["7 days", "14 days", "30 days"], "30 days")\n' +
    'vat = Checkbox("vat", "Add VAT", true)\ndue = DateInput("due", "Due", "2027-01-31")';

  it('a form starts filled in, and sends the draft with only what the person changed', async() => {
    const onAction = vi.fn(async() => {});
    const card = renderCard(DRAFT, {onAction, coarse: false})!;
    const hours = card.querySelector('input[name=hours]') as HTMLInputElement;
    expect([hours.value, hours.placeholder]).toEqual(['12', 'Number of hours']);
    hours.value = '14';
    card.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));
    await flush();
    const [payload] = onAction.mock.calls[0] as unknown as [CardActionPayload];
    expect(payload.values).toEqual({hours: '14', term: '30 days', vat: true, due: '2027-01-31'});
  });

  it('a starting value missing from the options is shown, never swapped for the first option', () => {
    const card = renderCard('root = Card("X", [f])\nf = Form("f", [s])\ns = Select("s", "Term", ["7 days", "14 days"], "45 days")', {onAction: vi.fn(), coarse: false})!;
    const select = card.querySelector('select')!;
    expect(select.value).toBe('45 days');
    expect([...select.options].map((o) => o.value)).toEqual(['45 days', '7 days', '14 days']);
  });

  const LONG_FORM = 'root = Card("Feedback", [f])\nf = Form("feedback", [a, b, c, d, e], "Send")\n' +
    ['a', 'b', 'c', 'd', 'e'].map((n) => `${n} = Input("${n}", "Q ${n}")`).join('\n');
  const marked = (payload: CardActionPayload) => decodeActionMarker(`x\n${encodeActionMarker(payload)}`)!;

  it('a five-field long-answer form still reaches the phantom: values trimmed to its 4 KB limit', async() => {
    // What sendCardAction does with the payload (encode before sending).
    const sent: string[] = [];
    const card = renderCard(LONG_FORM, {onAction: async(p) => { sent.push(encodeActionMarker(p)); }, coarse: false})!;
    card.querySelectorAll<HTMLInputElement>('input').forEach((i, n) => i.value = String(n).repeat(1000));
    card.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));
    await flush();
    expect(sent).toHaveLength(1);
    const back = decodeActionMarker(`x\n${sent[0]}`)!;
    expect(back).toBeDefined();
    expect(new TextEncoder().encode(JSON.stringify(back)).length).toBeLessThanOrEqual(MAX_ACTION_JSON_BYTES);
    expect(Object.keys(back.values!)).toEqual(['a', 'b', 'c', 'd', 'e']);
    // The loss is shared: every answer keeps real text (a wiped '' would pass
    // a prefix check), ends in "…", and the five together use the budget.
    for(const [k, v] of Object.entries(back.values!)) {
      const s = v as string;
      expect(s.endsWith('…')).toBe(true);
      const kept = s.slice(0, -1);
      expect(kept.length).toBeGreaterThan(700);
      expect(kept).toBe(String('abcde'.indexOf(k)).repeat(kept.length));
    }
    expect(new TextEncoder().encode(JSON.stringify(back)).length).toBeGreaterThan(MAX_ACTION_JSON_BYTES - 64);
    // ...and the person is told, on the form and in the line they send.
    const note = card.querySelector('.openui-form-error') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe(SHORTENED_NOTE);
  });

  it('multibyte answers are cut in bytes, shared fairly, never emptied', () => {
    const values: Record<string, string> = {a: '漢'.repeat(1000), b: '字'.repeat(1000), c: '語'.repeat(1000), d: '話'.repeat(1000)};
    const fitted = fitAction({v: 1, kind: 'form', action: 'x', values})!;
    expect(fitted.shortened).toBe(true);
    const back = marked({v: 1, kind: 'form', action: 'x', values});
    const bytes = new TextEncoder().encode(JSON.stringify(back)).length;
    expect(bytes).toBeLessThanOrEqual(MAX_ACTION_JSON_BYTES);
    // A char-counted cut throws ~1000 bytes away; a byte cut keeps the budget.
    expect(bytes).toBeGreaterThanOrEqual(3900);
    const lens = Object.values(back.values!).map((v) => (v as string).length);
    for(const v of Object.values(back.values!)) expect((v as string).endsWith('…')).toBe(true);
    expect(Math.min(...lens)).toBeGreaterThan(250);
    expect(Math.max(...lens) - Math.min(...lens)).toBeLessThanOrEqual(2);
  });

  it('short answers are left whole while long ones share the cut', () => {
    const values: Record<string, string> = {short: 'yes', a: 'x'.repeat(1000), b: 'y'.repeat(1000), c: 'z'.repeat(1000), d: 'w'.repeat(1000), e: 'v'.repeat(1000)};
    const back = marked({v: 1, kind: 'form', action: 'x', values});
    expect(back.values!.short).toBe('yes');
    for(const k of ['a', 'b', 'c', 'd', 'e']) expect((back.values![k] as string).length).toBeGreaterThan(700);
  });

  it('an action under the limit is sent untouched and not flagged', () => {
    const payload: CardActionPayload = {v: 1, kind: 'form', action: 'x', values: {a: 'hello', b: true}};
    expect(fitAction(payload)).toEqual({payload, shortened: false});
    expect(isActionShortened(payload)).toBe(false);
  });

  it('values are clipped to 32 of 1000 chars, multibyte answers included', () => {
    const values: Record<string, string> = {};
    for(let i = 0; i < 40; ++i) values[`f${i}`] = 'é';
    values.f0 = 'ü'.repeat(3000);
    const back = marked({v: 1, kind: 'form', action: 'x', values});
    expect(Object.keys(back.values!)).toHaveLength(32);
    expect(new TextEncoder().encode(JSON.stringify(back)).length).toBeLessThanOrEqual(MAX_ACTION_JSON_BYTES);
    expect((back.values!.f0 as string).length).toBeLessThanOrEqual(1000);
    expect(back.values!.f31).toBe('é');
  });

  it('an action that cannot fit is refused, and the form says so and can be retried', async() => {
    expect(() => encodeActionMarker({v: 1, kind: 'button', action: 'x'.repeat(5000)})).toThrow(CardActionTooLargeError);
    const onAction = vi.fn(async(p: CardActionPayload) => { encodeActionMarker({...p, action: 'x'.repeat(5000)}); });
    const card = renderCard(LONG_FORM, {onAction, coarse: false})!;
    const form = card.querySelector('form')!;
    const submit = form.querySelector('button[type=submit]') as HTMLButtonElement;
    form.dispatchEvent(new Event('submit', {cancelable: true}));
    await flush();
    const note = form.querySelector('.openui-form-error') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('Too long to send');
    expect(submit.disabled).toBe(false);
    expect(form.querySelector<HTMLInputElement>('input')!.disabled).toBe(false);
    form.dispatchEvent(new Event('submit', {cancelable: true}));
    expect(note.hidden).toBe(true);
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  it('on a touch screen a form with more than 3 fields opens in a bottom sheet', () => {
    const card = renderCard(FORM, {onAction: vi.fn(), coarse: true})!;
    expect(card.querySelector('form')).toBeNull();
    const open = card.querySelector('.openui-form-open') as HTMLButtonElement;
    open.click();
    const sheet = document.querySelector('.openui-sheet')!;
    expect(sheet.querySelector('form')).not.toBeNull();
    (sheet.querySelector('.openui-sheet-close') as HTMLButtonElement).click();
    expect(document.querySelector('.openui-sheet')).toBeNull();
  });
});

describe('bubbles, previews and notifications', () => {
  it('a bubble shows the summary, then swaps the source for the card once the renderer loads', async() => {
    const c = renderBubble(CARD);
    expect(c.textContent).toContain('Deploys: develop 1.1.868, prod 1.1.857.');
    expect(c.querySelector('.openui-card-host .openui-card-source')).not.toBeNull();
    await vi.waitFor(() => expect(c.querySelector('.openui-card')).not.toBeNull(), {timeout: 3000});
    expect(c.querySelector('.openui-card-source')).toBeNull();
  });

  it('a card that does not parse stays as its source', async() => {
    const c = renderBubble('Hi\n```openui\nnot a card at all\n```');
    await flush();
    await flush();
    expect(c.querySelector('.openui-card')).toBeNull();
    expect(c.querySelector('.openui-card-source')!.textContent).toBe('not a card at all');
  });

  it('a preview (no formatting) reads the card as a label, not its source', () => {
    const c = renderBubble(CARD, {noTextFormat: true});
    expect(c.textContent).toContain('Deploys: develop');
    expect(c.textContent).toContain('📊 Card');
    expect(c.textContent).not.toContain('root = Card');
  });

  it('notifications use the summary; an action message reads as its readable line', () => {
    expect(summaryText(CARD)).toBe('Deploys: develop 1.1.868, prod 1.1.857.');
    expect(summaryText('```openui\nroot = Card("x", [])\n```')).toBe('📊 Card');
    const action = `▸ Promote\n${encodeActionMarker({v: 1, kind: 'button', action: 'p'})}`;
    expect(summaryText(action)).toBe('▸ Promote');
    expect(summaryText('plain text')).toBe('plain text');
    expect(hasCard('the word openui')).toBe(false);
  });

  it('an action bubble hides its marker line', () => {
    const c = renderBubble(`▸ Promote\n${encodeActionMarker({v: 1, kind: 'button', action: 'p'})}`);
    expect(c.textContent).toBe('▸ Promote');
  });
});

describe('the action marker', () => {
  it('round-trips unicode and survives the Markdown parser unchanged', () => {
    const payload: CardActionPayload = {v: 1, kind: 'form', action: 'a_b__c', label: 'Ünïcode ✓', values: {x: '*bold* _it_ `code`'}};
    const text = `▸ Go\n${encodeActionMarker(payload)}`;
    expect(decodeActionMarker(text)).toEqual(payload);
    // What appMessagesManager.sendText does to outgoing text.
    const [parsed] = parseMarkdown(text);
    expect(parsed).toBe(text);
    expect(stripActionMarker(text)).toBe('▸ Go');
  });

  it('readable labels lose Markdown markers and newlines', () => {
    expect(readableLabel('**Go** _now_\n`x` [y]')).toBe('Go now x y');
  });
});

describe('the capability tag rides inside the encryption only', () => {
  const sk = generateSecretKey();
  const peerSk = generateSecretKey();
  const peer = getPublicKey(peerSk);
  const hasCaps = (tags: string[][]) => tags.some((t) => t[0] === 'caps' && t.includes(OPENUI_CAP));

  it('the app\'s message wrap path (wrap client) puts it on the v2 rumor, not the outer event', async() => {
    const {wraps, rumor} = await getNostrWrapClient().wrap(sk, peer, 'hi') as any;
    expect(hasCaps(rumor.tags)).toBe(true);
    expect(hasCaps(wraps[0].tags as string[][])).toBe(false);
    const back = await unwrapV2(wraps[0] as any, peerSk);
    expect(hasCaps(back.tags)).toBe(true);
  });

  it('wrapV2 itself stays tag-free by default (the cross-repo vector is unchanged)', async() => {
    const {rumor} = await wrapV2(sk, peer, 'hi');
    expect(hasCaps(rumor.tags)).toBe(false);
    const withCaps = await wrapV2(sk, peer, 'hi', undefined, [capsTag()]);
    expect(hasCaps(withCaps.rumor.tags)).toBe(true);
    expect(hasCaps(withCaps.event.tags as string[][])).toBe(false);
  });

  it('NIP-17 fallback and group messages: on the sealed rumor', () => {
    const {wraps, rumor} = wrapNip17Message(sk, peer, 'hi', undefined, [capsTag()]);
    expect(hasCaps(rumor.tags)).toBe(true);
    expect(hasCaps(wraps[0].tags as string[][])).toBe(false);
    expect(hasCaps(unwrapNip17Message(wraps[0] as any, peerSk)!.tags)).toBe(true);
    const g = wrapGroupMessage(sk, [peer], 'hi', 'g1');
    expect(hasCaps(unwrapNip17Message(g.wraps[0] as any, peerSk)!.tags)).toBe(true);
    expect(hasCaps(g.wraps[0].tags as string[][])).toBe(false);
  });

  it('the tag is the documented one', () => {
    expect(capsTag()).toEqual(['caps', 'openui:1', 'activity:1']);
  });
});

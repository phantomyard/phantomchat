/**
 * Draws a PhantomChat card ("phantom cards v1", OpenUI Lang) as plain DOM.
 *
 * Lazy-loaded by wrapRichText the first time a ```openui block is shown, so
 * chats without cards never pay for the parser. Safety rules:
 * - every string goes in through textContent / attributes we choose; there
 *   is no innerHTML and no HTML/script/iframe/remote-image component;
 * - only the components in ./schema.ts render; the parser drops anything else;
 * - a Link opens only https URLs, and only after the person confirms the host;
 * - a Button or Form runs nothing here: it calls `ctx.onAction`, which sends
 *   the person's message back to the phantom (see ./actions.ts).
 * If the source does not parse to a card, renderCard returns null and the
 * caller keeps showing the source as a code block.
 *
 * Layout is sized to the BUBBLE (CSS container queries in _openui.scss), not the
 * window, so the same card works on phone and desktop. On a touch screen a form
 * with more than 3 fields opens in a bottom sheet.
 */

import {createParser} from '@openuidev/lang-core';
import {PHANTOM_CARDS_V1_SCHEMA} from './schema';
import {CardActionTooLargeError, isActionShortened, readableLabel, type CardActionPayload} from './wire';

export type CardContext = {
  /** Send the action back to the phantom as the person's next message. */
  onAction: (payload: CardActionPayload, readable: string) => void | Promise<void>;
  /** Ask before opening a link. The app passes its own popup (confirmLink.ts); window.confirm is only the bare default. */
  confirmOpen?: (host: string) => boolean | Promise<boolean>;
  /** Open a confirmed link. Defaults to window.open(…, noopener). */
  openUrl?: (url: string) => void;
  /** Touch layout (bottom-sheet forms). Defaults to a (pointer: coarse) query. */
  coarse?: boolean;
  /** Draw the card with its buttons and form OFF, showing this note instead
   * (a forwarded card: its actions belong to another chat's phantom). */
  inert?: string;
};

/** The note on a card whose actions are off because it was forwarded. */
export const FORWARDED_NOTE = 'Forwarded \u2014 buttons and forms are off';

type Node = {type?: string; typeName?: string; props?: Record<string, any>} | null | undefined;

const MAX_NODES = 400;
const MAX_POINTS = 60;
const MAX_TABLE_ROWS = 200;

let parser: ReturnType<typeof createParser> | undefined;
function getParser() {
  return parser ??= createParser(PHANTOM_CARDS_V1_SCHEMA as any, 'Card');
}

/** Parse a card's source. Null when it yields nothing renderable. */
export function parseCard(source: string): Node {
  if(!source || source.length > 32000) return null;
  try {
    const r = getParser().parse(source);
    const root = r?.root as Node;
    return root && root.type === 'element' ? root : null;
  } catch{
    return null;
  }
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if(cls) e.className = cls;
  if(text !== undefined) e.textContent = text;
  return e;
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const svg = (tag: string, attrs: Record<string, string | number> = {}): SVGElement => {
  const e = document.createElementNS(SVG_NS, tag);
  for(const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
};

const str = (v: unknown, max = 2000): string => (v === undefined || v === null ? '' : String(v)).slice(0, max);
const nums = (a: unknown): number[] => (Array.isArray(a) ? a : []).slice(0, MAX_POINTS).map((x) => (typeof x === 'number' && isFinite(x) ? x : 0));
const strs = (a: unknown): string[] => (Array.isArray(a) ? a : []).slice(0, MAX_POINTS).map((x) => str(x, 200));
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], dflt: T): T => (allowed.includes(v as T) ? v as T : dflt);

/** Parse and draw `source`. Null when it is not a card (caller keeps the source). */
export function renderCard(source: string, ctx: CardContext): HTMLElement | null {
  const root = parseCard(source);
  if(!root) return null;
  const state = {nodes: 0, title: ''};
  const coarse = ctx.coarse ?? (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);

  const wrap = el('div', 'openui-card-root');
  const body = renderNode(root, state, ctx, coarse);
  if(!body) return null;
  wrap.append(body);
  if(ctx.inert) makeInert(wrap, ctx.inert);
  return wrap;
}

/** Switch every action control off and say why. A disabled control fires no
 * click, and the form's submit handler bails while its submit is disabled
 * (so Enter in a field cannot send either; the fields are off too). Links stay: they
 * act on nothing and still ask before opening. */
function makeInert(wrap: HTMLElement, note: string): void {
  wrap.classList.add('is-inert');
  wrap.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button.openui-button, [data-openui-field]').forEach((c) => {
    c.disabled = true;
  });
  const n = el('div', 'openui-card-inert-note', note);
  wrap.prepend(n);
}

function renderChildren(children: unknown, state: {nodes: number, title: string}, ctx: CardContext, coarse: boolean): HTMLElement[] {
  const out: HTMLElement[] = [];
  for(const child of Array.isArray(children) ? children : []) {
    const r = renderNode(child as Node, state, ctx, coarse);
    if(r) out.push(r);
  }
  return out;
}

function renderNode(node: Node, state: {nodes: number, title: string}, ctx: CardContext, coarse: boolean): HTMLElement | null {
  if(!node || node.type !== 'element' || !node.props) return null;
  if(++state.nodes > MAX_NODES) return null;
  const p = node.props;
  switch(node.typeName) {
    case 'Card': {
      const card = el('div', 'openui-card');
      const title = str(p.title, 200);
      if(!state.title) state.title = title;
      const head = el('div', 'openui-card-head');
      head.append(el('div', 'openui-card-title', title));
      if(p.subtitle) head.append(el('div', 'openui-card-subtitle', str(p.subtitle, 300)));
      card.append(head);
      const content = el('div', 'openui-card-body');
      content.append(...renderChildren(p.children, state, ctx, coarse));
      card.append(content);
      return card;
    }
    case 'Stack': {
      const dir = oneOf(p.direction, ['column', 'row'] as const, 'column');
      const s = el('div', `openui-stack openui-stack-${dir}`);
      s.append(...renderChildren(p.children, state, ctx, coarse));
      return s;
    }
    case 'Text':
      return el('p', `openui-text openui-tone-${oneOf(p.tone, ['default', 'muted', 'strong'] as const, 'default')}`, str(p.text));
    case 'Stat': {
      const s = el('div', `openui-stat openui-tone-${oneOf(p.tone, ['good', 'bad', 'neutral'] as const, 'neutral')}`);
      s.append(el('div', 'openui-stat-label', str(p.label, 120)));
      const value = typeof p.value === 'number' ? p.value.toLocaleString() : str(p.value, 60);
      s.append(el('div', 'openui-stat-value', value));
      if(p.delta) s.append(el('div', 'openui-stat-delta', str(p.delta, 40)));
      return s;
    }
    case 'Badge':
      return el('span', `openui-badge openui-tone-${oneOf(p.tone, ['good', 'warn', 'bad', 'info', 'neutral'] as const, 'neutral')}`, str(p.text, 60));
    case 'Table':
      return renderTable(p);
    case 'Progress': {
      const v = Math.max(0, Math.min(100, typeof p.value === 'number' && isFinite(p.value) ? p.value : 0));
      const w = el('div', 'openui-progress');
      const label = el('div', 'openui-progress-label');
      label.append(el('span', '', str(p.label, 120)), el('span', 'openui-progress-pct', `${Math.round(v)}%`));
      const bar = el('div', 'openui-progress-bar');
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuenow', String(Math.round(v)));
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      const fill = el('div', 'openui-progress-fill');
      fill.style.width = `${v}%`;
      bar.append(fill);
      w.append(label, bar);
      return w;
    }
    case 'BarChart':
    case 'LineChart':
    case 'PieChart':
      return renderChart(node.typeName, p);
    case 'Link':
      return renderLink(p, ctx);
    case 'Button': {
      const label = str(p.label, 80);
      const b = el('button', `openui-button openui-button-${oneOf(p.tone, ['primary', 'secondary', 'danger'] as const, 'secondary')}`, label);
      b.type = 'button';
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if(b.disabled) return;
        b.disabled = true;
        b.classList.add('is-sent');
        const payload: CardActionPayload = {v: 1, kind: 'button', action: str(p.action, 200), label, ...(state.title ? {card: state.title} : {})};
        void Promise.resolve(ctx.onAction(payload, `▸ ${readableLabel(label)}`)).catch(() => {
          b.disabled = false;
          b.classList.remove('is-sent');
        });
      });
      return b;
    }
    case 'Form':
      return renderForm(p, state, ctx, coarse);
    case 'Input':
    case 'Select':
    case 'Checkbox':
    case 'DateInput':
      return renderField(node.typeName, p);
    default:
      return null;
  }
}

function renderTable(p: Record<string, any>): HTMLElement {
  const columns = (Array.isArray(p.columns) ? p.columns : []).slice(0, 20).map((c: unknown) => str(c, 120));
  const rows = (Array.isArray(p.rows) ? p.rows : []).slice(0, MAX_TABLE_ROWS);
  const wrap = el('div', 'openui-table');
  const table = el('table');
  const thead = el('thead');
  const htr = el('tr');
  columns.forEach((c: string) => htr.append(el('th', '', c)));
  thead.append(htr);
  const tbody = el('tbody');
  for(const row of rows) {
    const tr = el('tr');
    const cells = Array.isArray(row) ? row : [];
    columns.forEach((c: string, i: number) => {
      const v = cells[i];
      const td = el('td', typeof v === 'number' ? 'is-num' : '', typeof v === 'number' ? v.toLocaleString() : str(v, 500));
      // Stacked layout on narrow bubbles labels each cell with its column.
      td.dataset.label = c;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function renderLink(p: Record<string, any>, ctx: CardContext): HTMLElement {
  const label = str(p.label, 120);
  let url: URL | undefined;
  try {
    url = new URL(str(p.url, 2000));
  } catch{}
  if(!url || url.protocol !== 'https:' || url.username || url.password) {
    // Not a link we open: show the label as text.
    return el('span', 'openui-link is-disabled', label);
  }
  const a = el('a', 'openui-link', label);
  a.href = url.href;
  a.rel = 'noopener noreferrer nofollow';
  a.target = '_blank';
  const host = url.host;
  a.append(el('span', 'openui-link-host', host));
  a.addEventListener('click', async(e) => {
    e.preventDefault();
    e.stopPropagation();
    const ok = await (ctx.confirmOpen ?? ((h: string) => window.confirm(`Open ${h}?`)))(host);
    if(!ok) return;
    (ctx.openUrl ?? ((u: string) => window.open(u, '_blank', 'noopener,noreferrer')))(url!.href);
  });
  return a;
}

const PALETTE = 6;

function renderChart(kind: string, p: Record<string, any>): HTMLElement {
  const labels = strs(p.labels);
  const values = nums(p.values);
  const n = Math.min(labels.length || values.length, values.length);
  const box = el('figure', `openui-chart openui-chart-${kind.replace('Chart', '').toLowerCase()}`);
  if(p.title) box.append(el('figcaption', 'openui-chart-title', str(p.title, 120)));
  const W = 320, H = 160;
  const s = svg('svg', {viewBox: `0 0 ${W} ${H}`, role: 'img', preserveAspectRatio: 'xMidYMid meet'});
  s.setAttribute('aria-label', str(p.title || kind, 120));
  const tip = (g: SVGElement, i: number) => {
    const t = svg('title');
    t.textContent = `${labels[i] ?? ''}: ${values[i].toLocaleString()}`;
    g.append(t);
  };
  if(kind === 'PieChart') {
    const total = values.slice(0, n).reduce((a, b) => a + Math.max(0, b), 0) || 1;
    let a0 = -Math.PI / 2;
    const cx = W / 2, cy = H / 2, r = H / 2 - 8;
    for(let i = 0; i < n; ++i) {
      const frac = Math.max(0, values[i]) / total;
      if(frac <= 0) continue;
      const a1 = a0 + frac * Math.PI * 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const d = frac >= 0.9999 ?
        `M ${cx - r} ${cy} A ${r} ${r} 0 1 1 ${cx + r} ${cy} A ${r} ${r} 0 1 1 ${cx - r} ${cy} Z` :
        `M ${cx} ${cy} L ${cx + r * Math.cos(a0)} ${cy + r * Math.sin(a0)} A ${r} ${r} 0 ${large} 1 ${cx + r * Math.cos(a1)} ${cy + r * Math.sin(a1)} Z`;
      const path = svg('path', {d, class: `openui-series-${i % PALETTE}`});
      tip(path, i);
      s.append(path);
      a0 = a1;
    }
  } else {
    const max = Math.max(0, ...values.slice(0, n));
    const min = Math.min(0, ...values.slice(0, n));
    const span = max - min || 1;
    const pad = 4, plotH = H - 2 * pad;
    const y = (v: number) => pad + (max - v) / span * plotH;
    s.append(svg('line', {x1: 0, x2: W, y1: y(0), y2: y(0), class: 'openui-axis'}));
    if(kind === 'BarChart') {
      const slot = W / Math.max(1, n);
      for(let i = 0; i < n; ++i) {
        const v = values[i];
        const rect = svg('rect', {
          x: i * slot + slot * 0.15, width: slot * 0.7,
          y: Math.min(y(v), y(0)), height: Math.max(1, Math.abs(y(v) - y(0))),
          rx: 2, class: 'openui-series-0'
        });
        tip(rect, i);
        s.append(rect);
      }
    } else {
      const step = n > 1 ? W / (n - 1) : 0;
      const pts = Array.from({length: n}, (_, i) => `${n > 1 ? i * step : W / 2},${y(values[i])}`).join(' ');
      s.append(svg('polyline', {points: pts, class: 'openui-line'}));
      for(let i = 0; i < n; ++i) {
        const c = svg('circle', {cx: n > 1 ? i * step : W / 2, cy: y(values[i]), r: 3, class: 'openui-dot'});
        tip(c, i);
        s.append(c);
      }
    }
  }
  box.append(s);
  // Legend / axis labels as real text, so they wrap on narrow bubbles.
  const legend = el('div', 'openui-chart-legend');
  for(let i = 0; i < n; ++i) {
    const item = el('span', 'openui-legend-item');
    if(kind === 'PieChart') item.append(el('i', `openui-swatch openui-series-${i % PALETTE}`));
    item.append(document.createTextNode(`${labels[i] ?? ''} ${values[i].toLocaleString()}`));
    legend.append(item);
  }
  box.append(legend);
  return box;
}

function renderField(kind: string, p: Record<string, any>): HTMLElement {
  const name = str(p.name, 100);
  const wrap = el('label', `openui-field openui-field-${kind.toLowerCase()}`);
  const caption = el('span', 'openui-field-label', str(p.label, 120));
  let input: HTMLInputElement | HTMLSelectElement;
  if(kind === 'Select') {
    const sel = el('select');
    const options = strs(p.options);
    // A starting value that is not on the list is still what the draft says:
    // show it, rather than quietly answer with the first option.
    const start = str(p.value, 200);
    if(start && !options.includes(start)) options.unshift(start);
    for(const o of options) {
      const opt = el('option', '', o);
      opt.value = o;
      if(o === start) opt.selected = true;
      sel.append(opt);
    }
    input = sel;
  } else {
    const i = el('input');
    i.type = kind === 'Checkbox' ? 'checkbox' : kind === 'DateInput' ? 'date' : 'text';
    if(kind === 'Input' && p.placeholder) i.placeholder = str(p.placeholder, 120);
    if(kind === 'Input') i.maxLength = 1000;
    // The starting value. A date the browser cannot read leaves the field empty.
    if(kind === 'Checkbox') i.checked = p.checked === true;
    else if(p.value !== undefined && p.value !== null) i.value = str(p.value, 1000);
    input = i;
  }
  input.name = name;
  input.dataset.openuiField = kind;
  if(kind === 'Checkbox') wrap.append(input, caption);
  else wrap.append(caption, input);
  return wrap;
}

function collectValues(form: HTMLElement): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  form.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-openui-field]').forEach((f) => {
    if(!f.name) return;
    values[f.name] = f instanceof HTMLInputElement && f.type === 'checkbox' ? f.checked : f.value;
  });
  return values;
}

function summarise(values: Record<string, string | boolean>): string {
  const parts = Object.entries(values).map(([k, v]) => `${readableLabel(k)} ${typeof v === 'boolean' ? (v ? 'yes' : 'no') : readableLabel(v) || '-'}`);
  const s = parts.join(', ');
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

/** Shown under a form whose long answers were cut to fit phantombot's limit. */
export const SHORTENED_NOTE = 'Long answers were shortened to fit (they end in \u2026).';

function renderForm(p: Record<string, any>, state: {nodes: number, title: string}, ctx: CardContext, coarse: boolean): HTMLElement {
  const id = str(p.id, 100);
  const submitLabel = str(p.submitLabel, 60) || 'Submit';
  const form = el('form', 'openui-form');
  form.noValidate = true;
  const fields = renderChildren(p.fields, state, ctx, coarse).filter((f) => f.classList.contains('openui-field'));
  form.append(...fields);
  const submit = el('button', 'openui-button openui-button-primary', submitLabel);
  submit.type = 'submit';
  form.append(submit);
  // Why the last submit did not go out (role=alert so screen readers hear it).
  const note = el('div', 'openui-form-error');
  note.setAttribute('role', 'alert');
  note.hidden = true;
  form.append(note);

  let sheet: HTMLElement | undefined;
  let opener: HTMLButtonElement | undefined;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if(submit.disabled) return;
    submit.disabled = true;
    note.hidden = true;
    note.textContent = '';
    form.classList.add('is-sent');
    form.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-openui-field]').forEach((f) => f.disabled = true);
    const values = collectValues(form);
    const payload: CardActionPayload = {v: 1, kind: 'form', action: id, label: submitLabel, values, ...(state.title ? {card: state.title} : {})};
    // Over phantombot's 4 KB limit the long answers are cut (each ends in
    // "…"); the sent line and the form both say so rather than pass a
    // partial answer off as whole.
    const shortened = isActionShortened(payload);
    const readable = `▸ ${readableLabel(submitLabel)}${Object.keys(values).length ? ': ' + summarise(values) : ''}${shortened ? ' (long answers shortened)' : ''}`;
    if(shortened) {
      note.textContent = SHORTENED_NOTE;
      note.hidden = false;
    }
    sheet?.remove();
    sheet = undefined;
    if(opener) {
      opener.disabled = true;
      opener.classList.add('is-sent');
    }
    let sent: Promise<void>;
    try {
      sent = Promise.resolve(ctx.onAction(payload, readable));
    } catch(err) {
      sent = Promise.reject(err);
    }
    void sent.catch((err: unknown) => {
      note.textContent = err instanceof CardActionTooLargeError ? err.message : 'Could not send. Try again.';
      note.hidden = false;
      if(opener) {
        opener.disabled = false;
        opener.classList.remove('is-sent');
      }
      submit.disabled = false;
      form.classList.remove('is-sent');
      form.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-openui-field]').forEach((f) => f.disabled = false);
    });
  });

  // Touch screens: a long form opens in a bottom sheet instead of stretching
  // the bubble.
  if(coarse && fields.length > 3) {
    opener = el('button', 'openui-button openui-button-primary openui-form-open', submitLabel);
    opener.type = 'button';
    opener.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if(submit.disabled) return;
      sheet = el('div', 'openui-sheet');
      const panel = el('div', 'openui-sheet-panel');
      const close = el('button', 'openui-sheet-close', '×');
      close.type = 'button';
      close.setAttribute('aria-label', 'Close');
      close.addEventListener('click', () => {
        holder.append(form);
        sheet?.remove();
        sheet = undefined;
      });
      sheet.addEventListener('click', (ev) => {
        if(ev.target === sheet) close.click();
      });
      panel.append(close, form);
      sheet.append(panel);
      document.body.append(sheet);
    });
    const holder = el('div', 'openui-form-holder');
    const wrap = el('div', 'openui-form-collapsed');
    wrap.append(opener, holder);
    return wrap;
  }
  return form;
}

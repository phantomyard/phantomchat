// @ts-nocheck
/**
 * Pasting FORMATTED text (bold, italic, a link, a heading copied from a web
 * page or a document) into the group/session name field must land as plain
 * text, and the check button must then save it as the new title.
 *
 *   npx vite --port 8080 &
 *   FUZZ_APP_URL=http://localhost:8080 pnpm exec tsx src/tests/e2e/e2e-group-name-paste-plain.ts
 */
import assert from 'node:assert/strict';
import {bootHarness} from '../fuzz/harness';

const GROUP_EDITOR = '#column-right .phantomchat-group-edit-container';
// The New Group tab PhantomChat opens (openNewGroupFlow -> AppPhantomChatNewGroupTab).
const NEW_GROUP = '#column-left .new-group-container';

async function waitFor(condition, timeout = 20000) {
  const started = Date.now();
  while(Date.now() - started < timeout) {
    if(await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function openChat(page, peerId: number) {
  for(let attempt = 0; attempt < 20; attempt++) {
    await page.evaluate(async(id: number) => {
      await window.appImManager.setPeer({peerId: id});
    }, peerId);
    if(await waitFor(() => page.evaluate((id) => +window.appImManager.chat?.peerId === id, peerId), 3000)) return;
  }
  throw new Error('chat never opened: ' + peerId);
}

async function openEditor(page, peerId: number) {
  await page.evaluate((id: number) => {
    document.querySelectorAll('[data-e2e-row]').forEach((el) => el.remove());
    const list = document.querySelector('.chatlist') as HTMLElement;
    const row = document.createElement('a');
    row.className = 'row chatlist-chat';
    row.setAttribute('data-peer-id', String(id));
    row.setAttribute('data-e2e-row', '1');
    row.textContent = 'Row click';
    row.style.height = '60px';
    list.prepend(row);
  }, peerId);
  const row = page.locator('a[data-e2e-row="1"]').first();
  await row.waitFor({state: 'visible', timeout: 30000});
  await row.evaluate((el: HTMLElement) => {
    el.dispatchEvent(new MouseEvent('mousedown', {button: 0, bubbles: true, cancelable: true}));
  });
  assert.equal(await waitFor(() => page.evaluate((sel) =>
    !!document.querySelector(sel + ' .input-field-input'), GROUP_EDITOR)), true, 'group editor opens');
}

/** Select the whole name and paste `html` (+ its plain-text flavour) over it
 * through a real ClipboardEvent, the way a Ctrl+V of copied rich text arrives. */
async function pasteOverName(page, html: string, text: string, root = GROUP_EDITOR) {
  await page.evaluate(([h, t, sel]) => {
    const input = document.querySelector(sel + ' .input-field-input') as HTMLElement;
    input.focus();
    const range = document.createRange();
    range.selectNodeContents(input);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const data = new DataTransfer();
    data.setData('text/html', h);
    data.setData('text/plain', t);
    input.dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true}));
  }, [html, text, root]);
  await page.waitForTimeout(300);
}

const fieldState = (page, root = GROUP_EDITOR) => page.evaluate((sel) => {
  const input = document.querySelector(sel + ' .input-field-input') as HTMLElement;
  return {
    text: input.textContent,
    formatted: !!input.querySelector('*:not(br)'),
    html: input.innerHTML
  };
}, root);

async function save(page) {
  await page.evaluate((sel) => {
    const btn = document.querySelector(sel + ' ~ .btn-corner, #column-right .btn-corner.is-visible') as HTMLElement;
    btn.click();
  }, GROUP_EDITOR);
}

const storedName = (page, groupId: string) => page.evaluate(async(id: string) => {
  const {getGroupStore} = await import('/src/lib/phantomchat/group-store.ts');
  return (await getGroupStore().get(id)).name;
}, groupId);

const CASES = [
  {label: 'control: plain text', html: '', text: 'Plain Team', expect: 'Plain Team'},
  {label: 'bold', html: '<meta charset="utf-8"><b style="font-weight:700">Bold Team</b>', text: 'Bold Team', expect: 'Bold Team'},
  {label: 'mixed formatting', html: '<span>Plan <strong>for</strong> <em>Q1</em> <a href="https://example.com">kickoff</a></span>', text: 'Plan for Q1 kickoff', expect: 'Plan for Q1 kickoff'},
  {label: 'heading block', html: '<html><body><!--StartFragment--><h2 style="color:red">Launch <code>v2</code></h2><!--EndFragment--></body></html>', text: 'Launch v2\n', expect: 'Launch v2'},
  {label: 'markdown-looking text', html: '<b>**Ship** it</b>', text: '**Ship** it', expect: '**Ship** it'}
];

async function main() {
  const {ctx, teardown} = await bootHarness({consoleBufferMax: 800});
  const A = ctx.users.userA;
  const B = ctx.users.userB;
  try {
    await A.page.waitForFunction(() => window.__phantomchatGroupAPI && window.rootScope?.managers);
    await A.page.setViewportSize({width: 1280, height: 800});
    const groupId = await A.page.evaluate(async([other]: [string]) =>
      window.__phantomchatGroupAPI.createGroup('Paste Target', [other]), [B.pubkeyHex]);
    const peerId = await A.page.evaluate(async(id: string) => {
      const {getGroupStore} = await import('/src/lib/phantomchat/group-store.ts');
      return (await getGroupStore().get(id)).peerId;
    }, groupId);
    await A.page.waitForTimeout(2500);

    for(const c of CASES) {
      await openChat(A.page, peerId);
      await openEditor(A.page, peerId);
      await pasteOverName(A.page, c.html, c.text);
      const field = await fieldState(A.page);
      console.log(`[${c.label}] field after paste:`, JSON.stringify(field));
      assert.equal(field.formatted, false, `${c.label}: pasted name carries no formatting markup (${field.html})`);
      assert.equal(field.text, c.expect, `${c.label}: field holds the plain text`);
      await save(A.page);
      assert.equal(await waitFor(async() => (await storedName(A.page, groupId)) === c.expect, 8000), true,
        `${c.label}: Save stores the pasted name (stored: ${JSON.stringify(await storedName(A.page, groupId))})`);
      console.log(`PASS: ${c.label} paste saves as plain "${c.expect}"`);
      await A.page.waitForTimeout(800);
    }

    // Formatting that arrives some other way than a paste (drag-and-drop,
    // a browser extension, an IME) must not block the save either: the
    // field's value is read as plain text whatever markup it holds.
    await openChat(A.page, peerId);
    await openEditor(A.page, peerId);
    await A.page.evaluate((sel) => {
      const input = document.querySelector(sel + ' .input-field-input') as HTMLElement;
      input.innerHTML = '<b>Dropped</b> <i>Name</i>';
      input.dispatchEvent(new Event('input', {bubbles: true}));
    }, GROUP_EDITOR);
    await save(A.page);
    assert.equal(await waitFor(async() => (await storedName(A.page, groupId)) === 'Dropped Name', 8000), true,
      `formatted (non-paste) content saves as plain text (stored: ${JSON.stringify(await storedName(A.page, groupId))})`);
    console.log('PASS: formatted content that bypassed paste still saves as plain "Dropped Name"');

    // The New Group name field PhantomChat actually opens (the "+" button and
    // the "Create a new" menu both go through openNewGroupFlow, whose takeOut
    // opens AppPhantomChatNewGroupTab, not the Telegram-style newGroup tab).
    await A.page.evaluate(async() => {
      const {default: Tab} = await import('/src/components/sidebarLeft/tabs/phantomchatNewGroup.ts');
      window.appSidebarLeft.createTab(Tab).open({peerIds: []});
    });
    assert.equal(await waitFor(() => A.page.evaluate((sel) =>
      !!document.querySelector(sel + ' .input-field-input'), NEW_GROUP)), true, 'New Group tab opens');
    for(const c of CASES) {
      await pasteOverName(A.page, c.html, c.text, NEW_GROUP);
      const field = await fieldState(A.page, NEW_GROUP);
      console.log(`[New Group: ${c.label}] field after paste:`, JSON.stringify(field));
      assert.equal(field.formatted, false, `New Group ${c.label}: pasted name carries no formatting markup (${field.html})`);
      assert.equal(field.text, c.expect, `New Group ${c.label}: field holds the plain text`);
      console.log(`PASS: New Group ${c.label} paste lands as plain "${c.expect}"`);
    }
  } finally {
    await teardown();
  }
}

main().then(() => process.exit(0), (err) => {
  console.error(err);
  process.exit(1);
});

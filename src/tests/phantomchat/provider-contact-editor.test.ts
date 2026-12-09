/**
 * Provider contact info: change the main provider and model after creation.
 * The stored token stays in the engine (persona.brain / persona.brainCheck).
 */
import 'fake-indexeddb/auto';
import {afterEach, expect, it, vi} from 'vitest';
vi.mock('@lib/apiManagerProxy', () => {
  const anyObj: any = new Proxy(function() {}, {
    get: (_t, prop) => prop === 'then' ? undefined : anyObj,
    apply: () => anyObj
  });
  return {default: anyObj};
});
vi.mock('@components/row', () => ({default: class {
  container = document.createElement('label');
}}));
import {mountProviderModelEditor, mountVoiceOnlyEditor} from '@lib/phantomchat/provider-contact-editor';

const q = (root: ParentNode, id: string) => root.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const pick = (id: string, value: string) => {
  q(document, id).click();
  (document.querySelector(`[data-testid="${id}-option-${value}"]`) as HTMLElement).click();
};
afterEach(() => document.body.replaceChildren());

function fakeCall(brain: any = {provider: 'openrouter', model: 'a/b', hasKey: true}, detected?: any[]) {
  return vi.fn(async(method: string, params?: any): Promise<any> => {
    switch(method) {
      case 'harnesses.detect': return detected ? {ok: true, value: detected} : {ok: false, error: {code: 'not_supported', message: 'old engine'}};
      case 'persona.brain': return {ok: true, value: brain};
      case 'providers.list': return {ok: true, value: [
        {id: 'openrouter', label: 'OpenRouter', checkable: true},
        {id: 'anthropic', label: 'Anthropic', checkable: true}
      ]};
      case 'persona.brainCheck': return {ok: true, value: {status: 'verified', detail: 'ok', models: [{id: 'a/b'}, {id: 'c/d'}]}};
      case 'providers.check': return {ok: true, value: params.apiKey === 'bad' ?
        {status: 'invalid', detail: 'HTTP 401', models: []} :
        {status: 'verified', detail: 'ok', models: [{id: 'claude-x'}]}};
      case 'persona.configure': return {ok: true, value: null};
    }
    return {ok: false, error: {code: 'x', message: 'unexpected ' + method}};
  });
}

it('shows the current provider and dots for the stored token, no Active badge, ONE Save; a model change keeps the token', async() => {
  const call = fakeCall();
  const parent = document.createElement('div'); document.body.append(parent);
  const editor = await mountProviderModelEditor(parent, 'bob', call);
  expect(editor).toBeTruthy();
  expect(q(parent, 'provider-contact-provider-value').textContent).toBe('OpenRouter');
  expect((q(parent, 'provider-contact-token') as HTMLInputElement).placeholder).toBe('••••••••••••');
  expect(q(parent, 'provider-contact-active')).toBeNull();
  expect([...parent.querySelectorAll('button.btn-primary')].map(b => b.textContent)).toEqual(['Save']);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith('persona.brainCheck', {persona: 'bob'}));
  expect(call.mock.calls.some(([m]) => m === 'providers.check')).toBe(false);
  await vi.waitFor(() => expect(q(parent, 'provider-contact-status').textContent).toBe(''));
  pick('provider-contact-model-picker', 'c/d');
  await editor!.save();
  expect(call).toHaveBeenCalledWith('persona.configure', {persona: 'bob', config: {brain: {chain: ['native'], native: {provider: 'openrouter', model: 'c/d'}}}});
});

it('a new provider needs its own token; a rejected token is never written', async() => {
  const call = fakeCall();
  const parent = document.createElement('div'); document.body.append(parent);
  const editor = await mountProviderModelEditor(parent, 'bob', call);
  pick('provider-contact-provider', 'anthropic');
  const token = q(parent, 'provider-contact-token') as HTMLInputElement;
  expect(token.placeholder).toBe('');
  await editor!.save();
  expect(q(parent, 'provider-contact-status').textContent).toBe('Choose a model');
  token.value = 'sk-ant'; token.dispatchEvent(new Event('input')); token.dispatchEvent(new Event('blur'));
  await vi.waitFor(() => expect(q(parent, 'provider-contact-model-picker-value').textContent).toBe('claude-x'));
  // Typed over with a bad token, then Save straight away: tested first, refused.
  token.value = 'bad'; token.dispatchEvent(new Event('input'));
  await editor!.save();
  expect(q(parent, 'provider-contact-status').textContent).toBe('Not saved: the provider rejected this token (HTTP 401)');
  expect(call.mock.calls.some(([m]) => m === 'persona.configure')).toBe(false);
  token.value = 'sk-ant'; token.dispatchEvent(new Event('input')); token.dispatchEvent(new Event('blur'));
  await vi.waitFor(() => expect(q(parent, 'provider-contact-model-picker-value').textContent).toBe('claude-x'));
  await editor!.save();
  expect(call).toHaveBeenCalledWith('persona.configure', {persona: 'bob', config: {brain: {chain: ['native'], native: {provider: 'anthropic', model: 'claude-x', apiKey: 'sk-ant'}}}});
  expect(token.value).toBe('');
  expect(q(parent, 'provider-contact-status').textContent).toBe('Saved: now on Anthropic (claude-x)');
});

it('the Voice ID sits in the same form and the one Save saves it; an unchanged form saves nothing', async() => {
  const call = fakeCall();
  const parent = document.createElement('div'); document.body.append(parent);
  let changed = false;
  const voice = {container: document.createElement('div'), value: () => 'echo', changed: () => changed,
    save: vi.fn(async() => {changed = false;}), destroy: vi.fn()};
  voice.container.setAttribute('data-testid', 'contact-voice-id');
  const editor = await mountProviderModelEditor(parent, 'bob', call, {voice});
  expect(q(parent, 'provider-contact-model').contains(voice.container)).toBe(true);
  await vi.waitFor(() => expect(q(parent, 'provider-contact-model-picker-value').textContent).toBe('a/b'));
  await editor!.save();
  expect(q(parent, 'provider-contact-status').textContent).toBe('Nothing to save');
  changed = true;
  await editor!.save();
  expect(voice.save).toHaveBeenCalledTimes(1);
  expect(call.mock.calls.some(([m]) => m === 'persona.configure')).toBe(false);
  expect(q(parent, 'provider-contact-status').textContent).toBe('Saved: voice echo');
  editor!.destroy();
  expect(voice.destroy).toHaveBeenCalled();
});

it('an older engine mounts nothing', async() => {
  const call = vi.fn(async() => ({ok: false, error: {code: 'not_supported', message: 'Update the engine'}}));
  const parent = document.createElement('div');
  expect(await mountProviderModelEditor(parent, 'bob', call as any)).toBeUndefined();
  expect(parent.children.length).toBe(0);
});

it('a brain that cannot be read reports why, and the Voice ID still mounts alone with its own Save', async() => {
  const call = vi.fn(async(method: string): Promise<any> => method === 'persona.brain' ?
    {ok: false, error: {code: 'engine', message: 'brain unreadable'}} : {ok: true, value: []});
  const container = document.createElement('div');
  container.dataset.testid = 'contact-voice-id';
  let picked = '';
  let current = '';
  const save = vi.fn(async() => {current = picked;});
  const voice = {container, value: () => picked, changed: () => picked !== current, save, destroy: vi.fn()};
  const parent = document.createElement('div');
  document.body.append(parent);
  let why = '';
  expect(await mountProviderModelEditor(parent, 'bob', call, {voice, onUnavailable: (r) => {why = r;}})).toBeUndefined();
  expect(why).toBe('brain unreadable');
  const alone = mountVoiceOnlyEditor(parent, voice, why);
  expect(parent.contains(container)).toBe(true);
  expect(parent.textContent).toContain('Provider and model could not be loaded (brain unreadable)');
  q(parent, 'provider-contact-save').click();
  await vi.waitFor(() => expect(q(parent, 'provider-contact-status').textContent).toBe('Nothing to save'));
  picked = 'nova';
  q(parent, 'provider-contact-save').click();
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(q(parent, 'provider-contact-status').textContent).toBe('Saved: voice nova'));
  alone.destroy();
  expect(voice.destroy).toHaveBeenCalled();
});

const DETECTED = [
  {id: 'claude', label: 'Claude Code', builtIn: false, found: true, path: '/usr/local/bin/claude', loginHint: 'claude auth login'},
  {id: 'codex', label: 'Codex', builtIn: false, found: true, path: '/usr/local/bin/codex', loginHint: 'codex login'}
];
const hidden = (el: HTMLElement) => !!el.closest('[style*="display: none"]');

it('a contact on a CLI of this PC shows that CLI, no token or model; moving it to another CLI writes only the chain', async() => {
  const call = fakeCall({hasKey: false}, DETECTED);
  const saved: Array<string | null> = [];
  const parent = document.createElement('div'); document.body.append(parent);
  const editor = await mountProviderModelEditor(parent, 'claude', call, {harness: 'claude', onHarnessSaved: async(h) => {saved.push(h);}});
  expect(q(parent, 'provider-contact-provider-value').textContent).toBe('Claude Code (on this PC)');
  expect(hidden(q(parent, 'provider-contact-token'))).toBe(true);
  expect(q(parent, 'provider-contact-status').textContent).toContain('claude auth login');
  await editor!.save();
  expect(q(parent, 'provider-contact-status').textContent).toBe('Nothing to save');
  pick('provider-contact-provider', 'harness:codex');
  await editor!.save();
  expect(call).toHaveBeenCalledWith('persona.configure', {persona: 'claude', config: {brain: {chain: ['codex']}}});
  expect(saved).toEqual(['codex']);
  expect(q(parent, 'provider-contact-status').textContent).toBe('Saved: now on Codex');
  expect(call.mock.calls.some(([m]) => m === 'providers.check' || m === 'persona.brainCheck')).toBe(false);
});

it('moving a CLI contact to an API provider writes the native brain and forgets the CLI', async() => {
  const call = fakeCall({provider: 'openrouter', model: 'a/b', hasKey: true}, DETECTED);
  const saved: Array<string | null> = [];
  const parent = document.createElement('div'); document.body.append(parent);
  const editor = await mountProviderModelEditor(parent, 'claude', call, {harness: 'claude', onHarnessSaved: async(h) => {saved.push(h);}});
  pick('provider-contact-provider', 'openrouter');
  expect(hidden(q(parent, 'provider-contact-token'))).toBe(false);
  await vi.waitFor(() => expect(q(parent, 'provider-contact-model-picker-value').textContent).toBe('a/b'));
  // Same provider and model as the old native settings: still a change, the chain moves.
  await editor!.save();
  expect(call).toHaveBeenCalledWith('persona.configure', {persona: 'claude', config: {brain: {chain: ['native'], native: {provider: 'openrouter', model: 'a/b'}}}});
  expect(saved).toEqual([null]);
});

it('a CLI no longer installed is still shown as the contact\'s brain', async() => {
  const call = fakeCall({hasKey: false}, []);
  const parent = document.createElement('div'); document.body.append(parent);
  await mountProviderModelEditor(parent, 'pi', call, {harness: 'pi-host'});
  expect(q(parent, 'provider-contact-provider-value').textContent).toBe('pi-host (not found on this PC)');
});

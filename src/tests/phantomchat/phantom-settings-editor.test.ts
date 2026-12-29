/**
 * The models of one phantom on this PC: its fallbacks in order, and for the
 * Decision Model, Embeddings and Voice the app default, its own, or off.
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
import {mountPhantomSettings} from '@lib/phantomchat/phantom-settings-editor';
import type {PhantomSettings, PhantomTarget} from '@lib/phantomchat/desktop-api';

const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const input = (id: string) => q(id) as HTMLInputElement;
const pick = (id: string, value: string) => {
  q(id).click();
  q(`${id}-option-${value}`).click();
};
const offered = (id: string) => {
  q(id).click();
  const ids = [...document.querySelectorAll(`[data-testid^="${id}-option-"]`)].map((n) => n.getAttribute('data-testid')!.slice(`${id}-option-`.length));
  document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
  return ids;
};
const shown = (id: string) => q(id).style.display !== 'none';
const status = () => q('phantom-settings-status').textContent;
afterEach(() => document.body.replaceChildren());

const SETTINGS: PhantomSettings = {
  chain: ['claude', 'native'],
  native: {provider: 'openrouter', model: 'a/b', hasKey: true},
  decisionModel: {enabled: true, judge: true, router: false, provider: 'typesafe', model: 'jev-1', hasKey: true},
  embeddings: {enabled: true, provider: 'gemini', model: 'gem-1', hasKey: true},
  voice: {
    tts: {enabled: true, provider: 'openai', model: 'say-1', voice: 'alloy', hasKey: true},
    stt: {enabled: true, provider: 'openai', model: 'hear-1', hasKey: true}
  },
  sources: {decisionModel: 'own', embeddings: 'own', voice: 'own'},
  appVoice: ''
};
const LISTS: Record<string, string[]> = {brain: ['a/b', 'c/d'], decisionModel: ['jev-1', 'jev-2'], embeddings: ['gem-1', 'gem-2'], tts: ['say-1'], stt: ['hear-1']};

async function mount(over: Partial<PhantomSettings> = {}, target: PhantomTarget = {persona: 'max', host: true}, extra: Record<string, unknown> = {}) {
  let stored = {...structuredClone(SETTINGS), ...over};
  const api = {
    get: vi.fn(async(): Promise<any> => ({ok: true, value: structuredClone(stored)})),
    check: vi.fn(async(_t: PhantomTarget, slot: any): Promise<any> => ({ok: true, value: slot.apiKey === 'bad' ?
      {ok: false, detail: 'HTTP 401', models: []} :
      {ok: true, detail: 'ok', models: LISTS[slot.slot], ...(slot.slot === 'tts' ? {voices: ['alloy', 'echo']} : {})}})),
    save: vi.fn(async(): Promise<any> => ({ok: true, value: {restarted: true}}))
  };
  const call = vi.fn(async(method: string): Promise<any> => method === 'harnesses.detect' ?
    {ok: true, value: ['claude', 'codex'].map((id) => ({id, label: id, builtIn: false, found: true, path: `/bin/${id}`}))} :
    {ok: true, value: [{id: 'openrouter', label: 'OpenRouter'}, {id: 'anthropic', label: 'Anthropic'}, {id: 'phantomops', label: 'PhantomOps', autoModel: true, defaultModel: 'auto'}]});
  const voiceCall = vi.fn(async(method: string): Promise<any> => ({ok: true, value: method === 'get' ?
    {tts: {enabled: true, voices: ['nova']}, stt: {enabled: true}} :
    [{id: 'openai', label: 'OpenAI'}]}));
  const confirmReembed = vi.fn(async() => true);
  const onHarnessSaved = vi.fn(async() => {});
  const parent = document.createElement('div');
  document.body.append(parent);
  const editor = await mountPhantomSettings(parent, target, {api, call, voiceCall, confirmReembed, onHarnessSaved, ...extra});
  const settle = () => vi.waitFor(() => {
    for(const id of ['api', 'decision', 'embeddings', 'voice']) expect(q(`phantom-settings-${id}-note`).textContent).not.toBe('Loading models...');
  });
  await settle();
  return {api, editor, confirmReembed, onHarnessSaved, settle, store: (next: Partial<PhantomSettings>) => {stored = {...stored, ...next};}};
}

it('shows a headless phantom as it is, and an untouched screen saves nothing', async() => {
  const {api, editor} = await mount();
  expect(q('phantom-settings-main-value').textContent).toBe('claude (on this PC)');
  expect(q('phantom-settings-fallback-1-value').textContent).toBe('OpenRouter');
  expect(q('phantom-settings-api-model-value').textContent).toBe('a/b');
  expect(q('phantom-settings-decision-source-value').textContent).toBe('Own model');
  expect(q('phantom-settings-decision-model-value').textContent).toBe('jev-1');
  expect(q('phantom-settings-voice-id-value').textContent).toBe('alloy');
  await editor.save();
  expect(status()).toBe('Nothing to save');
  expect(api.save).not.toHaveBeenCalled();
});

it('orders the fallbacks; only one can be an API provider', async() => {
  const {api, editor, onHarnessSaved} = await mount();
  // OpenRouter is the fallback, so the main model offers programs only.
  expect(offered('phantom-settings-main')).toEqual(['harness:claude', 'harness:codex']);
  pick('phantom-settings-main', 'harness:codex');
  pick('phantom-settings-fallback-2', 'harness:claude');
  await editor.save();
  expect(api.save).toHaveBeenCalledWith({persona: 'max', host: true}, {config: {brain: {chain: ['codex', 'native', 'claude']}}, sources: {}});
  expect(onHarnessSaved).toHaveBeenCalledWith('codex');
  expect(status()).toBe('Saved: the next message uses it');
});

it('taking a model out of the middle moves the next one up', async() => {
  const {api, editor} = await mount({chain: ['claude', 'native', 'codex']});
  pick('phantom-settings-fallback-1', '');
  expect(q('phantom-settings-fallback-1-value').textContent).toBe('codex (on this PC)');
  expect(shown('phantom-settings-api')).toBe(false);
  await editor.save();
  expect((api.save.mock.calls as any)[0][1].config).toEqual({brain: {chain: ['claude', 'codex']}});
});

it('a new API provider needs its own token, and only the edited part is sent', async() => {
  const {api, editor, settle} = await mount();
  pick('phantom-settings-fallback-1', 'anthropic');
  expect(input('phantom-settings-api-key').placeholder).toBe('');
  await editor.save();
  expect(status()).toBe('Anthropic: enter the token');
  input('phantom-settings-api-key').value = 'bad';
  input('phantom-settings-api-key').dispatchEvent(new Event('blur'));
  await vi.waitFor(() => expect(q('phantom-settings-api-note').textContent).toBe('Could not load models (HTTP 401)'));
  input('phantom-settings-api-key').value = 'sk';
  input('phantom-settings-api-key').dispatchEvent(new Event('blur'));
  await settle();
  pick('phantom-settings-api-model', 'c/d');
  await editor.save();
  expect(api.save).toHaveBeenCalledWith(expect.anything(), {
    config: {brain: {chain: ['claude', 'native'], native: {provider: 'anthropic', model: 'c/d', apiKey: 'sk'}}},
    sources: {}
  });
  // The typed key is gone from the page.
  expect(input('phantom-settings-api-key').value).toBe('');
});

it('its own decision model keeps what it is used for; the app default is sent as a choice, not as a model', async() => {
  const {api, editor} = await mount();
  pick('phantom-settings-decision-model', 'jev-2');
  await editor.save();
  expect(api.save).toHaveBeenLastCalledWith(expect.anything(), {
    config: {decisionModel: {provider: 'typesafe', model: 'jev-2', judge: true, router: false}},
    sources: {decisionModel: 'own'}
  });
  pick('phantom-settings-decision-source', 'app');
  expect(shown('phantom-settings-decision-own')).toBe(false);
  await editor.save();
  expect(api.save).toHaveBeenLastCalledWith(expect.anything(), {config: {}, sources: {decisionModel: 'app'}});
  pick('phantom-settings-decision-source', 'off');
  await editor.save();
  expect(api.save).toHaveBeenLastCalledWith(expect.anything(), {config: {decisionModel: {judge: false, router: false}}, sources: {decisionModel: 'own'}});
});

it('another embeddings model asks first, because every note is indexed again', async() => {
  const {api, editor, confirmReembed} = await mount();
  confirmReembed.mockResolvedValueOnce(false);
  pick('phantom-settings-embeddings-model', 'gem-2');
  await editor.save();
  expect(status()).toBe('Not saved');
  expect(api.save).not.toHaveBeenCalled();
  await editor.save();
  expect(api.save).toHaveBeenCalledWith(expect.anything(), {config: {embeddings: {provider: 'gemini', model: 'gem-2'}}, sources: {embeddings: 'own'}});
});

it('voice: its own voice, or one of the app\'s', async() => {
  const {api, editor} = await mount();
  pick('phantom-settings-voice-id', 'echo');
  await editor.save();
  expect(api.save).toHaveBeenLastCalledWith(expect.anything(), {config: {voice: {
    tts: {provider: 'openai', model: 'say-1', enabled: true, voice: 'echo'},
    stt: {provider: 'openai', model: 'hear-1', enabled: true}
  }}, sources: {voice: 'own'}});
  pick('phantom-settings-voice-source', 'app');
  pick('phantom-settings-voice-id', 'nova');
  await editor.save();
  expect(api.save).toHaveBeenLastCalledWith(expect.anything(), {config: {}, sources: {voice: 'app'}, appVoice: 'nova'});
});

const NO_VOICE = {enabled: false, provider: null as string, model: null as string, hasKey: false};

it('a phantom that only listens stays that way, and needs no voice', async() => {
  LISTS.stt = ['hear-1', 'hear-2'];
  // Its provider is not the first of the list, and its speaking side was never set up.
  const {api, editor} = await mount({voice: {tts: NO_VOICE, stt: {enabled: true, provider: 'groq', model: 'hear-1', hasKey: true}}});
  LISTS.stt = ['hear-1'];
  expect(q('phantom-settings-voice-use-value').textContent).toBe('Listen only');
  expect(q('phantom-settings-voice-provider-value').textContent).toBe('groq');
  expect(q('phantom-settings-voice-id').closest<HTMLElement>('[style*="display: none"]')).toBeTruthy();
  expect(api.check.mock.calls.some(([, slot]) => slot.slot === 'tts')).toBe(false);
  await editor.save();
  expect(status()).toBe('Nothing to save');
  pick('phantom-settings-voice-model-stt', 'hear-2');
  await editor.save();
  expect(api.save).toHaveBeenLastCalledWith(expect.anything(), {config: {voice: {
    tts: {enabled: false},
    stt: {provider: 'groq', model: 'hear-2', enabled: true}
  }}, sources: {voice: 'own'}});
});

it('a phantom that only speaks stays that way', async() => {
  const {api, editor} = await mount({voice: {tts: SETTINGS.voice.tts, stt: NO_VOICE}});
  expect(q('phantom-settings-voice-use-value').textContent).toBe('Speak only');
  await editor.save();
  expect(status()).toBe('Nothing to save');
  pick('phantom-settings-voice-id', 'echo');
  await editor.save();
  expect(api.save).toHaveBeenLastCalledWith(expect.anything(), {config: {voice: {
    tts: {provider: 'openai', model: 'say-1', enabled: true, voice: 'echo'},
    stt: {enabled: false}
  }}, sources: {voice: 'own'}});
});

it('turning a direction on or off is a choice of its own', async() => {
  const stt = {enabled: true, provider: 'groq', model: 'hear-1', hasKey: true};
  const {api, editor, settle, store} = await mount({voice: {tts: SETTINGS.voice.tts, stt}});
  // Each direction has its own provider: the one that is left is shown.
  pick('phantom-settings-voice-use', 'stt');
  await settle();
  expect(q('phantom-settings-voice-provider-value').textContent).toBe('groq');
  store({voice: {tts: {...SETTINGS.voice.tts, enabled: false}, stt}});
  await editor.save();
  expect(api.save).toHaveBeenLastCalledWith(expect.anything(), {config: {voice: {
    tts: {enabled: false}, stt: {provider: 'groq', model: 'hear-1', enabled: true}
  }}, sources: {voice: 'own'}});
  api.save.mockClear();
  // Both on one provider: the key of the other one is not enough.
  pick('phantom-settings-voice-use', 'both');
  await settle();
  await editor.save();
  expect(status()).toBe('Voice: enter the api key');
  expect(api.save).not.toHaveBeenCalled();
});

it('voice settings from before two directions stay until they are replaced', async() => {
  const {api, editor} = await mount({voice: {tts: NO_VOICE, stt: NO_VOICE, older: 'elevenlabs'}});
  expect(q('phantom-settings-voice-source-value').textContent).toBe('Own model');
  pick('phantom-settings-main', 'harness:codex');
  await editor.save();
  expect((api.save.mock.calls as any)[0][1]).toEqual({config: {brain: {chain: ['codex', 'native']}}, sources: {}});
});

it('a phantom of this app starts on the app defaults', async() => {
  const {api, editor} = await mount({sources: {decisionModel: 'app', embeddings: 'app', voice: 'app'}, appVoice: 'nova'}, {persona: 'ana'});
  for(const id of ['decision', 'embeddings', 'voice']) expect(q(`phantom-settings-${id}-source-value`).textContent).toBe('App default');
  expect(q('phantom-settings-voice-id-value').textContent).toBe('nova');
  await editor.save();
  expect(status()).toBe('Nothing to save');
  pick('phantom-settings-voice-id', '');
  await editor.save();
  expect(api.save).toHaveBeenCalledWith({persona: 'ana'}, {config: {}, sources: {voice: 'app'}, appVoice: ''});
});

it('PhantomOps brings its own models to a phantom of this app, and keeps its Voice ID', async() => {
  let changed = false;
  const voice = {container: document.createElement('div'), value: () => 'x', changed: () => changed, save: vi.fn(async() => {}), destroy: vi.fn()};
  const {api, editor} = await mount({chain: ['native'], native: {provider: 'phantomops', model: 'auto', hasKey: true}}, {persona: 'ana'}, {serverVoice: async() => voice});
  expect(q('phantom-settings-server').contains(voice.container)).toBe(true);
  const hidden = (id: string) => {
    for(let n = q(id); n; n = n.parentElement) if(n.style.display === 'none') return true;
    return false;
  };
  expect(['decision', 'embeddings', 'voice', 'server'].map((id) => hidden(`phantom-settings-${id}`))).toEqual([true, true, true, false]);
  changed = true;
  await editor.save();
  expect(voice.save).toHaveBeenCalledTimes(1);
  expect(api.save).not.toHaveBeenCalled();
});

it('says why when the save or the read fails, and keeps the screen', async() => {
  const {api, editor} = await mount();
  pick('phantom-settings-decision-model', 'jev-2');
  api.save.mockResolvedValueOnce({ok: false, error: {code: 'invalid_argument', message: 'Decision model: the test failed (HTTP 401)'}});
  await editor.save();
  expect(status()).toBe('Not saved: Decision model: the test failed (HTTP 401)');
  expect(q('phantom-settings-decision-model-value').textContent).toBe('jev-2');
  api.save.mockResolvedValueOnce({ok: true, value: {restarted: false, restartError: 'no service'}});
  await editor.save();
  expect(status()).toBe('Saved. Restart phantombot to use it (no service)');

  document.body.replaceChildren();
  const parent = document.createElement('div');
  document.body.append(parent);
  await mountPhantomSettings(parent, {persona: 'max', host: true}, {
    api: {...api, get: async() => ({ok: false, error: {code: 'outdated', message: 'Update phantombot to 1.1.570 or later'}})},
    call: async() => ({ok: true, value: []}),
    confirmReembed: async() => true
  });
  expect(q('phantom-settings-loading-note').textContent).toBe('Update phantombot to 1.1.570 or later');
  expect(q('phantom-settings-save')).toBeNull();
});

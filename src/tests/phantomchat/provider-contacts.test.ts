import {describe, expect, it, vi} from 'vitest';
import {
  checkProviderKey,
  createProviderContact,
  harnessStatusText,
  listHarnessOptions,
  listProviderOptions,
  providerPersonaName,
  type BridgeCall,
  type ProviderOption
} from '@lib/phantomchat/provider-contacts';

const ME = 'npub1' + 'q'.repeat(58);
const BOT = 'npub1' + 'p'.repeat(58);
const OPENROUTER: ProviderOption = {id: 'openrouter', label: 'OpenRouter', keyOptional: false, checkable: true, autoModel: false};

function fakeBridge(fail: Record<string, string> = {}, start: any = {state: 'running', npub: BOT}) {
  const calls: Array<[string, any]> = [];
  const call: BridgeCall = vi.fn(async(method: string, params?: any) => {
    calls.push([method, params]);
    if(fail[method]) return {ok: false as const, error: {code: 'failed', message: fail[method]}};
    switch(method) {
      case 'personas.list': return {ok: true as const, value: ['claude']};
      case 'persona.phantomchat.start': return {ok: true as const, value: start};
      case 'persona.phantomchat.info': return {ok: true as const, value: {npub: BOT, configured: true, allowedNpubs: [ME]}};
      default: return {ok: true as const, value: null};
    }
  });
  return {call, calls, methods: () => calls.map(([m]) => m)};
}

describe('provider contacts', () => {
  it('names personas after the contact, avoiding taken names', () => {
    expect(providerPersonaName('Claude', ['claude'])).toBe('claude-2');
    expect(providerPersonaName('My GPT 5!', [])).toBe('mygpt5');
    expect(providerPersonaName('???', [])).toBe('provider');
    expect(providerPersonaName('Phantom Ops', [])).toBe('phantomops');
  });

  it('lists only providers the engine can run without a base URL', async() => {
    const call: BridgeCall = async() => ({ok: true, value: [
      {id: 'openrouter', label: 'OpenRouter', needsBaseUrl: false, checkable: true},
      {id: 'openai-compatible', label: 'OpenAI-Compatible', needsBaseUrl: true}
    ]});
    expect((await listProviderOptions(call)).map((p) => p.id)).toEqual(['openrouter']);
  });

  it('pins PhantomOps and Anthropic above the engine order', async() => {
    const call: BridgeCall = async() => ({ok: true, value: [
      {id: 'cloudflare-ai-gateway', label: 'Cloudflare AI Gateway'},
      {id: 'xai', label: 'xAI'},
      {id: 'anthropic', label: 'Anthropic'},
      {id: 'openrouter', label: 'OpenRouter'},
      {id: 'phantomops', label: 'PhantomOps'}
    ]});
    expect((await listProviderOptions(call)).map((p) => p.id)).toEqual(['phantomops', 'anthropic', 'cloudflare-ai-gateway', 'xai', 'openrouter']);
  });

  it('reads a check verdict and its models', async() => {
    const call: BridgeCall = async() => ({ok: true, value: {status: 'verified', detail: 'HTTP 200', models: [{id: 'a', supportsImages: true}, {bad: 1}]}});
    expect(await checkProviderKey(call, 'openrouter', 'k')).toEqual({status: 'verified', detail: 'HTTP 200', models: [{id: 'a', supportsImages: true}]});
  });

  it('creates, configures, allows only me, starts, and returns the npub', async() => {
    const b = fakeBridge();
    const res = await createProviderContact(b.call, {displayName: 'Claude', provider: OPENROUTER, model: 'anthropic/claude', apiKey: 'sk', ownNpub: ME});
    expect(res).toEqual({persona: 'claude-2', npub: BOT});
    expect(b.methods()).toEqual(['personas.list', 'personas.create', 'persona.configure', 'persona.phantomchat.allow', 'persona.phantomchat.start']);
    expect(b.calls[2][1].config.brain.native).toEqual({provider: 'openrouter', model: 'anthropic/claude', apiKey: 'sk'});
    expect(b.calls[3][1]).toEqual({persona: 'claude-2', npub: ME});
  });

  it('deletes the persona when configure or allow fails', async() => {
    for(const step of ['persona.configure', 'persona.phantomchat.allow']) {
      const b = fakeBridge({[step]: 'nope'});
      await expect(createProviderContact(b.call, {displayName: 'C', provider: OPENROUTER, model: 'm', apiKey: 'sk', ownNpub: ME})).rejects.toThrow('nope');
      expect(b.methods().at(-1)).toBe('personas.delete');
    }
  });

  it('keeps a persona whose channel only failed to start, and says so', async() => {
    const b = fakeBridge({}, {state: 'failed', error: 'no relays'});
    const res = await createProviderContact(b.call, {displayName: 'C', provider: OPENROUTER, model: 'm', apiKey: 'sk', ownNpub: ME});
    expect(res).toEqual({persona: 'c', npub: BOT, channelError: 'no relays'});
    expect(b.methods()).not.toContain('personas.delete');
  });

  it('uses the default model for an auto-model provider and needs a key unless optional', async() => {
    const auto: ProviderOption = {id: 'phantomops', label: 'PhantomOps', keyOptional: false, checkable: true, autoModel: true, defaultModel: 'phantomops/auto'};
    const b = fakeBridge();
    await createProviderContact(b.call, {displayName: 'Ops', provider: auto, model: 'ignored', apiKey: 'k', ownNpub: ME});
    expect(b.calls[2][1].config.brain.native.model).toBe('phantomops/auto');
    await expect(createProviderContact(fakeBridge().call, {displayName: 'X', provider: OPENROUTER, model: 'm', apiKey: '', ownNpub: ME})).rejects.toThrow('token');
  });
});

describe('host CLIs as Provider options (Claude Code, Codex, Pi)', () => {
  const DETECTED = [
    {id: 'native', label: 'Built-in (native)', builtIn: true, found: true, version: 'pi 1.8.0'},
    {id: 'claude', label: 'Claude Code', builtIn: false, found: true, path: '/opt/homebrew/bin/claude', version: '2.1.0 (Claude Code)', loginHint: 'claude auth login'},
    {id: 'codex', label: 'Codex', builtIn: false, found: false, loginHint: 'codex login'},
    {id: 'pi-host', label: 'Pi', builtIn: false, found: true, path: '/home/me/.local/bin/pi', loginHint: 'pi'},
    {id: 'mystery', label: 'Mystery', builtIn: false, found: true}
  ];
  const bridge = (detect: any): BridgeCall => async(method: string) => {
    if(method === 'providers.list') return {ok: true, value: [{id: 'openrouter', label: 'OpenRouter'}, {id: 'anthropic', label: 'Anthropic'}, {id: 'phantomops', label: 'PhantomOps'}]};
    if(method === 'harnesses.detect') return detect;
    return {ok: true, value: null};
  };
  const CLAUDE: ProviderOption = {
    id: 'harness:claude', label: 'Claude Code (on this PC)', keyOptional: true, checkable: false, autoModel: true,
    harness: 'claude', harnessPath: '/opt/homebrew/bin/claude', harnessVersion: '2.1.0 (Claude Code)', loginHint: 'claude auth login'
  };

  it('proposes only the found host CLIs, right after the pinned providers', async() => {
    const options = await listProviderOptions(bridge({ok: true, value: DETECTED}));
    expect(options.map((p) => p.id)).toEqual(['phantomops', 'anthropic', 'harness:claude', 'harness:pi-host', 'openrouter']);
    expect(options[2]).toEqual(CLAUDE);
  });

  it('lists the API providers alone when the engine is too old or detection fails', async() => {
    for(const detect of [{ok: false, error: {code: 'not_supported', message: 'Update the engine'}}, Promise.reject(new Error('gone'))]) {
      expect((await listProviderOptions(bridge(detect))).map((p) => p.id)).toEqual(['phantomops', 'anthropic', 'openrouter']);
    }
    expect(await listHarnessOptions(bridge({ok: true, value: 'nonsense'}))).toEqual([]);
  });

  it('says where the CLI is and how it signs in', () => {
    expect(harnessStatusText(CLAUDE)).toBe('Found 2.1.0 (Claude Code) at /opt/homebrew/bin/claude. Signs in through its own CLI: run "claude auth login" first if you have not');
  });

  it('creates the contact on the CLI alone: no token, no model, no native settings', async() => {
    const b = fakeBridge();
    const res = await createProviderContact(b.call, {displayName: 'Claude', provider: CLAUDE, apiKey: '', ownNpub: ME});
    expect(res).toEqual({persona: 'claude-2', npub: BOT});
    expect(b.calls[1][1].options.identity).toBe('Claude, an AI assistant on Claude Code on this PC, reached as a PhantomChat contact');
    expect(b.calls[2][1].config).toEqual({brain: {chain: ['claude']}});
  });

  it('never sends a typed token to a CLI contact', async() => {
    const b = fakeBridge();
    await createProviderContact(b.call, {displayName: 'Codex', provider: {...CLAUDE, id: 'harness:codex', harness: 'codex'}, apiKey: 'sk-stray', ownNpub: ME});
    expect(JSON.stringify(b.calls)).not.toContain('sk-stray');
    expect(b.calls[2][1].config).toEqual({brain: {chain: ['codex']}});
  });
});

describe('providerNameProblem: a Provider contact name is required and unique', () => {
  const call = (personas: string[]) => vi.fn(async(method: string) => method === 'personas.list' ?
    {ok: true as const, value: personas} : {ok: false as const, error: {code: 'x', message: method}});
  it('requires a name with letters or digits', async() => {
    const {providerNameProblem} = await import('@lib/phantomchat/provider-contacts');
    expect(await providerNameProblem(call([]) as any, '  ')).toBe('Enter a contact name');
    expect(await providerNameProblem(call([]) as any, '!!!')).toBe('Use letters or numbers in the name');
  });
  it('refuses a name another Provider contact already maps to, case and punctuation aside', async() => {
    const {providerNameProblem} = await import('@lib/phantomchat/provider-contacts');
    expect(await providerNameProblem(call(['barry']) as any, 'Barry!')).toBe('A Provider contact named "Barry!" already exists');
    expect(await providerNameProblem(call(['barry']) as any, 'Barry 2')).toBeUndefined();
  });
});

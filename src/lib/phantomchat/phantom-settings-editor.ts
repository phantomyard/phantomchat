/*
 * The models of one phantom on this PC (contact Edit pane, desktop only), the
 * same for a phantom this app runs and for one of an installed phantombot:
 *
 *   Main model -> fallbacks in order -> token and model of its API provider
 *   Decision Model, Embeddings, Voice: "App default", "Own model" or "Off"
 *   -> ONE Test and Apply
 *
 * The app owns the settings and the keys (phantombot, desktop.phantomSettings):
 * a key is typed here once and only `hasKey` ever comes back. A save sends the
 * parts that were edited and nothing else, and tests every model it turns on
 * first, so a phantom is never left on one that cannot answer.
 *
 * Built from the Specialized Models kit; see AGENTS.md ("Settings screens: one
 * design").
 */
import SettingSection from '@components/settingSection';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import {
  createModelChooser,
  formColumn,
  labelledPicker,
  noteLine,
  saveButton,
  showStoredKey,
  textField,
  type ModelChooser
} from '@components/sidebarLeft/tabs/phantomchatModelKit';
import type {
  DesktopPhantomSettingsApi,
  PhantomModel,
  PhantomModelSource,
  PhantomSettings,
  PhantomSettingsResult,
  PhantomSlot,
  PhantomTarget
} from '@lib/phantomchat/desktop-api';
import {
  harnessOptionId,
  harnessStatusText,
  isHostHarnessId,
  listProviderOptions,
  type BridgeCall,
  type HostHarnessId,
  type ProviderOption
} from '@lib/phantomchat/provider-contacts';
import {VOICE_SETUP_HINT, voiceValue, type ContactVoicePicker, type VoiceModelsCall} from '@lib/phantomchat/voice-models';

/** The most models in a row: a main one and three fallbacks. */
const MAX_CHAIN = 4;
const NONE = '';
const PHANTOMOPS = 'phantomops';

export interface SettingsProvider {
  id: string;
  label: string;
  needsBaseUrl?: boolean;
  keyOptional?: boolean;
}

export interface PhantomSettingsDeps {
  api: DesktopPhantomSettingsApi;
  /** The app's engine: providers and the CLIs on this PC. */
  call: BridgeCall;
  voiceCall?: VoiceModelsCall;
  /** The Voice ID of a phantom on PhantomOps, from its server's voices. */
  serverVoice?: () => Promise<ContactVoicePicker | undefined>;
  embeddingProviders?: () => Promise<SettingsProvider[]>;
  /** Confirm before every note is embedded again. */
  confirmReembed: () => Promise<boolean>;
  /** The phantom's main model after a save: a CLI of this PC, or null. */
  onHarnessSaved?: (harness: HostHarnessId | null) => Promise<void>;
}

export interface PhantomSettingsEditor {
  save(): Promise<void>;
  destroy(): void;
}

const DECISION_PROVIDERS: SettingsProvider[] = [
  {id: 'openrouter', label: 'OpenRouter'},
  {id: 'typesafe', label: 'TypeSafe'}
];
const EMBEDDING_PROVIDERS: SettingsProvider[] = [
  {id: 'gemini', label: 'Google Gemini'},
  {id: 'openai-compatible', label: 'OpenAI Compatible', needsBaseUrl: true, keyOptional: true}
];

const sameUrl = (a = '', b = '') => a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');
/** The kit's columns are flex: showing one again must not make it a plain block. */
const showColumn = (node: HTMLElement, on: boolean) => {
  node.style.display = on ? 'flex' : 'none';
};
const reason = (err: unknown) => err instanceof Error && err.message ? err.message : 'no answer';

async function unwrap<T>(answer: Promise<PhantomSettingsResult<T>>): Promise<T> {
  const res = await answer;
  if(res?.ok === false) throw new Error(res.error?.message || 'no answer');
  if(!res?.ok) throw new Error('no answer');
  return res.value;
}

interface BlockSlot {
  slot: PhantomSlot;
  label: string;
  saved?: PhantomModel;
}

/** One provider, its key, and a model per slot. */
interface ModelBlock {
  nodes: HTMLElement[];
  slots: BlockSlot[];
  provider(): string;
  /** For the brain, whose provider is picked in the chain above. */
  setProvider(id: string): void;
  /** What is on screen, per slot; without a typed key, the stored one is kept. */
  value(slot: PhantomSlot): {provider: string; model: string; baseUrl?: string; apiKey?: string};
  /** Why it cannot be saved yet. */
  problem(): string | undefined;
  changed(): boolean;
  /** Load the model lists, when there is a key to ask with. */
  load(): Promise<void>;
  /** The answer of `active` changed. */
  refresh(): void;
  destroy(): void;
}

/**
 * The part every model setting shares: Provider, (Base URL), key and note,
 * Model. Lists load when the key or URL field is left, when a provider with a
 * stored key is picked, and on open. An older answer never wins.
 */
function modelBlock(opts: {
  testId: string;
  keyLabel: string;
  slots: BlockSlot[];
  /** Whether this slot is in use; the others are hidden and not asked for. */
  active?: (slot: PhantomSlot) => boolean;
  providers: SettingsProvider[];
  /** The provider is picked elsewhere. */
  external?: boolean;
  /** This provider picks its own model. */
  automatic?: (provider: string) => string | undefined;
  check: (slot: Record<string, unknown>) => Promise<{ok: boolean | null; detail: string; models: string[]; voices?: string[]}>;
  onVoices?: (voices: string[]) => void;
}): ModelBlock {
  const {testId, slots} = opts;
  const inUse = () => slots.filter((s) => !opts.active || opts.active(s.slot));
  /** The setting the provider and address on screen start from. */
  let first = inUse()[0]?.saved;
  const providers = [...opts.providers];
  for(const {saved} of slots) {
    if(saved?.provider && !providers.some((p) => p.id === saved.provider)) {
      providers.push({id: saved.provider, label: saved.provider, needsBaseUrl: !!saved.baseUrl});
    }
  }
  let external = first?.provider ?? '';
  const {container: providerBox, picker} = labelledPicker({
    testId: `${testId}-provider`, label: 'Provider', placeholder: 'Choose a provider', onChange: () => onProviderChanged()
  });
  picker.setOptions(providers.map((p) => ({value: p.id, label: p.label})), first?.provider ?? (opts.external ? undefined : providers[0]?.id));
  const {container: urlBox, input: url} = textField(`${testId}-base-url`, 'Base URL (including /v1)', {placeholder: 'http://localhost:11434/v1'});
  url.value = first?.baseUrl ?? '';
  const {container: keyBox, input: key} = textField(`${testId}-key`, opts.keyLabel, {secret: true, maxLength: 65536});
  const note = noteLine(`${testId}-note`, true);
  const waiting = () => ownUrl() ? 'Enter the base URL to load models' : `Enter the ${opts.keyLabel.toLowerCase()} to load models`;
  const models = new Map<PhantomSlot, ModelChooser>(slots.map(({slot, label}) => [slot, createModelChooser({
    testId: `${testId}-model${slots.length > 1 ? `-${slot}` : ''}`, label, placeholder: '', allowTyped: true
  })]));

  let generation = 0;
  let asked: string | undefined;
  const provider = () => opts.external ? external : picker.getValue() ?? '';
  const info = () => providers.find((p) => p.id === provider());
  const ownUrl = () => !opts.external && !!info()?.needsBaseUrl;
  const baseUrl = () => ownUrl() ? url.value.trim() : '';
  const typed = () => key.value.trim();
  /** The saved setting is for the provider and address on screen. */
  const fits = (saved?: PhantomModel) => !!saved && saved.provider === provider() && (!ownUrl() || sameUrl(saved.baseUrl, baseUrl()));
  const stored = () => inUse().every(({saved}) => !!saved?.hasKey && fits(saved));
  const askable = () => !!provider() && (ownUrl() ? !!baseUrl() : !!typed() || stored() || !!info()?.keyOptional);
  const automatic = () => opts.automatic?.(provider());
  const savedModel = (s: BlockSlot) => fits(s.saved) ? s.saved!.model ?? undefined : undefined;

  const note0 = () => stored() ? 'Key saved. Leave empty to keep it.' : info()?.keyOptional ? 'Optional for a local server.' : '';
  const show = () => {
    urlBox.style.display = ownUrl() ? '' : 'none';
    showStoredKey(key, stored());
    note.textContent = note0();
    for(const s of slots) {
      const chooser = models.get(s.slot)!;
      showColumn(chooser.container, inUse().includes(s) && !automatic());
      const model = savedModel(s);
      if(model) chooser.setModels([model], model);
      else chooser.clear(waiting());
    }
  };

  function onProviderChanged() {
    ++generation;
    asked = undefined;
    key.value = '';
    url.value = first?.provider === provider() ? first.baseUrl ?? '' : '';
    show();
    void load();
  }

  async function load(): Promise<void> {
    if(!askable()) return;
    const ask = `${provider()}|${baseUrl()}|${typed()}`;
    if(asked === ask) return;
    asked = ask;
    const mine = ++generation;
    note.textContent = 'Loading models...';
    const results = await Promise.all(inUse().map((s) => {
      const model = models.get(s.slot)!.value() || savedModel(s);
      return opts.check({slot: s.slot, provider: provider(), ...(baseUrl() ? {baseUrl: baseUrl()} : {}), ...(typed() ? {apiKey: typed()} : {}), ...(model ? {model} : {})})
      .then((r) => ({s, r, why: r.ok === false ? r.detail || 'rejected' : undefined}), (err) => ({s, r: undefined as undefined, why: reason(err)}));
    }));
    if(mine !== generation) return;
    const failed = results.find((r) => r.why !== undefined);
    // A failed check may be asked again.
    if(failed) asked = undefined;
    note.textContent = failed ? `Could not load models (${failed.why})` : note0();
    for(const {s, r} of results) {
      if(!r) continue;
      const chooser = models.get(s.slot)!;
      if(r.ok !== false || r.models.length) chooser.setModels(r.models, chooser.value() || savedModel(s));
      if(r.voices) opts.onVoices?.(r.voices);
    }
  }

  for(const input of [key, url]) {
    input.addEventListener('blur', () => void load());
  }
  url.addEventListener('input', () => {
    ++generation;
    showStoredKey(key, stored());
  });
  show();

  /** What was on screen before anyone touched it. */
  const screen = () => JSON.stringify(slots.map((s) => {
    const {provider: id, model, baseUrl: at} = block.value(s.slot);
    return [id, model, (at ?? '').replace(/\/+$/, '')];
  }));

  const block: ModelBlock = {
    nodes: [...(opts.external ? [] : [providerBox, urlBox]), keyBox, note, ...slots.map((s) => models.get(s.slot)!.container)],
    slots,
    provider,
    setProvider: (id) => {
      if(external === id) return;
      external = id;
      onProviderChanged();
    },
    value: (slot) => ({
      provider: provider(),
      model: automatic() ?? models.get(slot)!.value(),
      ...(baseUrl() ? {baseUrl: baseUrl()} : {}),
      ...(typed() ? {apiKey: typed()} : {})
    }),
    problem: () => {
      if(!provider()) return 'choose a provider';
      if(ownUrl() && !baseUrl()) return 'enter the base URL';
      if(!typed() && !stored() && !info()?.keyOptional) return `enter the ${opts.keyLabel.toLowerCase()}`;
      if(inUse().some((s) => !block.value(s.slot).model)) return 'choose a model';
      return undefined;
    },
    changed: () => !!typed() || screen() !== untouched,
    load,
    refresh: () => {
      const was = first;
      first = inUse()[0]?.saved;
      // Each slot may have its own provider: follow, unless another was picked.
      const follow = !typed() && fits(was) && !!first?.provider && !fits(first);
      if(follow) {
        picker.setOptions(providers.map((p) => ({value: p.id, label: p.label})), first!.provider!);
        return onProviderChanged();
      }
      // The models already picked stay; one that was not shown gets its list.
      for(const s of slots) {
        const chooser = models.get(s.slot)!;
        showColumn(chooser.container, inUse().includes(s) && !automatic());
      }
      showStoredKey(key, stored());
      note.textContent = note0();
      ++generation;
      asked = undefined;
      void load();
    },
    destroy: () => {
      ++generation;
      key.value = '';
      picker.destroy();
      models.forEach((m) => m.destroy());
    }
  };
  const untouched = screen();
  return block;
}

type SourceChoice = PhantomModelSource | 'off';
/** What voice is used for: each direction works without the other. */
type VoiceUse = 'both' | 'tts' | 'stt';

/**
 * Mount the settings of `target` into `parent` (sections append in order).
 * When they cannot be read, one line says why, e.g. an installed phantombot
 * that is too old.
 */
export async function mountPhantomSettings(
  parent: {append(...nodes: Node[]): void},
  target: PhantomTarget,
  deps: PhantomSettingsDeps
): Promise<PhantomSettingsEditor> {
  const {api, call} = deps;
  const host = !!target.host;
  const holder = document.createElement('div');
  holder.setAttribute('data-testid', 'phantom-settings');
  parent.append(holder);

  let destroyed = false;
  let busy = false;
  let view: {collect(): Collected | string; loaded(): void; destroy(): void} | undefined;
  let options: ProviderOption[] = [];
  let voices: {enabled: boolean; voices: string[]; providers: SettingsProvider[]} = {enabled: false, voices: [], providers: []};
  let embeddingProviders = EMBEDDING_PROVIDERS;

  const status = noteLine('phantom-settings-status', true);
  const saveBtn = saveButton('phantom-settings-save', 'Test and Apply');
  attachClickEvent(saveBtn, () => void save());

  const section = (title: string, testId: string, caption?: string) => {
    const name = document.createElement('span');
    name.textContent = title;
    const s = new SettingSection({name, ...(caption ? {caption: true} : {})});
    if(caption) s.caption.textContent = caption;
    const column = formColumn(testId);
    s.content.append(column);
    return {container: s.container, column};
  };

  interface Collected {
    config: Record<string, unknown>;
    sources: Record<string, PhantomModelSource>;
    appVoice?: string;
    reembeds: boolean;
    harness?: HostHarnessId | null;
    serverVoice?: ContactVoicePicker;
  }

  function render(state: PhantomSettings, serverVoice?: ContactVoicePicker) {
    const check = (slot: Record<string, unknown>) => unwrap(api.check(target, slot));
    const nodes: HTMLElement[] = [];

    // --- Models in order ---------------------------------------------------
    const chainSection = section('Models', 'phantom-settings-chain',
      'The first model answers. When it cannot, the next one in the list does. One of them can be an API provider; the others run on programs of this computer.');
    const list = [...options];
    const api0 = state.native?.provider;
    if(api0 && !list.some((p) => p.id === api0)) {
      list.push({id: api0, label: api0, keyOptional: !!state.native?.baseUrl, checkable: false, autoModel: false});
    }
    for(const id of state.chain) {
      if(isHostHarnessId(id) && !list.some((p) => p.harness === id)) {
        list.push({id: harnessOptionId(id), label: `${id} (not found on this PC)`, keyOptional: true, checkable: false, autoModel: true, harness: id});
      }
    }
    const byId = (id: string) => list.find((p) => p.id === id);
    const initial = state.chain.map((id) => id === 'native' ? api0 ?? NONE : isHostHarnessId(id) ? harnessOptionId(id) : NONE).filter(Boolean);
    /** Harness ids this app has no name for: kept, by leaving the chain alone. */
    const size = Math.max(MAX_CHAIN, initial.length);
    let chain = [...initial];
    const rows = Array.from({length: size}, (_, i) => labelledPicker({
      testId: i ? `phantom-settings-fallback-${i}` : 'phantom-settings-main',
      label: i ? `Fallback ${i}` : 'Main model',
      placeholder: i ? 'None' : 'Choose a model',
      onChange: (id) => {
        chain[i] = id;
        chain = chain.filter(Boolean);
        showChain();
      }
    }));
    const brain = modelBlock({
      testId: 'phantom-settings-api',
      keyLabel: 'Token',
      slots: [{slot: 'brain', label: 'Model', saved: state.native}],
      providers: list.filter((p) => !p.harness),
      external: true,
      automatic: (id) => byId(id)?.autoModel ? byId(id)!.defaultModel : undefined,
      check
    });
    const chainNote = noteLine('phantom-settings-chain-note');
    chainNote.style.overflowWrap = 'anywhere'; // it names the program's path
    const apiBox = formColumn('phantom-settings-api');
    apiBox.style.padding = '0';
    apiBox.append(...brain.nodes);
    chainSection.column.append(...rows.map((r) => r.container), chainNote, apiBox);
    const apiProvider = () => chain.map(byId).find((p) => p && !p.harness);
    const showChain = () => {
      rows.forEach(({container, picker}, i) => {
        showColumn(container, i <= chain.length);
        const elsewhere = chain.filter((_, at) => at !== i);
        const apiElsewhere = elsewhere.some((id) => !byId(id)?.harness);
        const free = list.filter((p) => !elsewhere.includes(p.id) && (p.harness || !apiElsewhere));
        picker.setOptions([...(i ? [{value: NONE, label: 'None'}] : []), ...free.map((p) => ({value: p.id, label: p.label}))], chain[i] ?? (i ? NONE : undefined));
      });
      chainNote.textContent = chain.map(byId).filter((p) => p?.harness && p.harnessPath).map((p) => `${p!.label.replace(/ \(on this PC\)$/, '')}: ${harnessStatusText(p!)}`).join(' ');
      const provider = apiProvider();
      showColumn(apiBox, !!provider);
      if(provider) brain.setProvider(provider.id);
      for(const slot of slots) slot.container.style.display = shared() ? '' : 'none';
      serverNote.style.display = shared() ? 'none' : '';
    };
    /** A PhantomOps server brings its own models to a phantom of this app. */
    const shared = () => host || byId(chain[0] ?? NONE)?.id !== PHANTOMOPS;
    const serverSection = section('Decision Model, Embeddings and Voice', 'phantom-settings-server');
    const serverNote = serverSection.container;
    const serverLine = noteLine('phantom-settings-server-note');
    serverLine.textContent = 'This phantom gets these from its PhantomOps server.';
    serverSection.column.append(serverLine);
    if(serverVoice) serverSection.column.append(serverVoice.container);

    // --- App default, own, or off -----------------------------------------
    interface Slot {
      container: HTMLElement;
      choice(): SourceChoice;
      was: SourceChoice;
      block: ModelBlock;
      load(): void;
    }
    const slot = (title: string, testId: string, caption: string, id: 'decisionModel' | 'embeddings' | 'voice', enabled: boolean, block: ModelBlock,
      extra?: {node: HTMLElement; show: (choice: SourceChoice) => void; destroy: () => void}): Slot & {destroy(): void} => {
      const {container, column} = section(title, testId, caption);
      const was: SourceChoice = state.sources[id] === 'app' ? 'app' : enabled ? 'own' : 'off';
      const own = formColumn(`${testId}-own`);
      own.style.padding = '0';
      own.append(...block.nodes);
      const choice = () => (picker.getValue() ?? was) as SourceChoice;
      const show = () => {
        showColumn(own, choice() === 'own');
        extra?.show(choice());
      };
      const load = () => {
        if(choice() === 'own') void block.load();
      };
      const {container: box, picker} = labelledPicker({testId: `${testId}-source`, label: 'Use', placeholder: 'Choose', onChange: () => {
        show();
        load();
      }});
      picker.setOptions([
        {value: 'app', label: 'App default', hint: 'The model in Settings > Specialized Models'},
        {value: 'own', label: 'Own model', hint: 'Only for this phantom'},
        {value: 'off', label: 'Off'}
      ], was);
      column.append(box, own, ...(extra ? [extra.node] : []));
      show();
      return {container, choice, was, block, load, destroy: () => {
        picker.destroy();
        block.destroy();
        extra?.destroy();
      }};
    };

    const decision = slot('Decision Model', 'phantom-settings-decision',
      'Screens messages from anyone you have not allowed, and picks the main or coding model for each turn.',
      'decisionModel', state.decisionModel.enabled, modelBlock({
        testId: 'phantom-settings-decision',
        keyLabel: 'API key',
        slots: [{slot: 'decisionModel', label: 'Model', saved: state.decisionModel}],
        providers: DECISION_PROVIDERS,
        check
      }));
    const embeddings = slot('Embeddings', 'phantom-settings-embeddings',
      'Lets memory search find notes by meaning, not just by matching words.',
      'embeddings', state.embeddings.enabled, modelBlock({
        testId: 'phantom-settings-embeddings',
        keyLabel: 'API key',
        slots: [{slot: 'embeddings', label: 'Model', saved: state.embeddings}],
        providers: embeddingProviders,
        check
      }));

    // The Voice ID: the app's voices, or those of the phantom's own model.
    const {container: voiceBox, picker: voicePicker} = labelledPicker({testId: 'phantom-settings-voice-id', label: 'Voice ID', placeholder: 'No voice', limit: 20});
    const {tts, stt, older} = state.voice;
    let ownVoices: string[] = [];
    let ownVoice = tts.voice ?? '';
    let appVoice = state.appVoice ?? '';
    let voiceShown: SourceChoice | undefined;
    const rememberVoice = () => {
      if(voiceShown === 'app' && voices.enabled) appVoice = voicePicker.getValue() ?? '';
      if(voiceShown === 'own') ownVoice = voicePicker.getValue() ?? '';
    };
    const fillVoices = (ids: string[], current: string, none: boolean) => {
      const all = current && !ids.includes(current) ? [...ids, current] : ids;
      voicePicker.setPlaceholder(all.length ? 'Choose a voice' : 'Load the models first');
      voicePicker.setOptions([...(none ? [{value: '', label: 'No voice'}] : []), ...all.map((v) => ({value: v, label: v}))], none ? current : current || undefined);
      voicePicker.setDisabled(!none && !all.length);
    };
    const savedUse: VoiceUse = state.sources.voice === 'app' || !!tts.enabled === !!stt.enabled ? 'both' : tts.enabled ? 'tts' : 'stt';
    const {container: useBox, picker: usePicker} = labelledPicker({testId: 'phantom-settings-voice-use', label: 'Voice notes', placeholder: 'Choose', onChange: () => {
      voiceBlock.refresh();
      showVoice(voice.choice());
    }});
    usePicker.setOptions([
      {value: 'both', label: 'Speak and listen'},
      {value: 'tts', label: 'Speak only', hint: 'Answers with voice, does not hear yours'},
      {value: 'stt', label: 'Listen only', hint: 'Reads your voice notes, answers in text'}
    ], savedUse);
    const voiceUse = () => (usePicker.getValue() ?? savedUse) as VoiceUse;
    const uses = (direction: PhantomSlot) => voiceUse() === 'both' || voiceUse() === direction;
    const showVoice = (choice: SourceChoice) => {
      rememberVoice();
      voiceShown = choice;
      showColumn(voiceBox, choice === 'app' || choice === 'own' && uses('tts'));
      if(choice === 'own') return fillVoices(ownVoices, ownVoice, false);
      if(voices.enabled) return fillVoices(voices.voices, appVoice, true);
      voicePicker.setOptions([]);
      voicePicker.setPlaceholder(VOICE_SETUP_HINT);
      voicePicker.setDisabled(true);
    };
    const mixed = !!stt.enabled && !!tts.enabled && (stt.provider !== tts.provider || !sameUrl(stt.baseUrl ?? '', tts.baseUrl ?? ''));
    const voiceBlock = modelBlock({
      testId: 'phantom-settings-voice',
      keyLabel: 'API key',
      slots: [{slot: 'tts', label: 'Text-to-speech model', saved: tts}, {slot: 'stt', label: 'Speech-to-text model', saved: stt}],
      active: uses,
      providers: voices.providers,
      check,
      onVoices: (ids) => {
        ownVoices = ids;
        if(voiceShown !== 'own') return;
        rememberVoice();
        fillVoices(ids, ids.includes(ownVoice) || !ids.length ? ownVoice : '', false);
      }
    });
    voiceBlock.nodes.unshift(useBox);
    const voice = slot('Voice', 'phantom-settings-voice',
      older ? `Now on ${older}, set up with phantombot; choosing models here replaces that.` :
        mixed ? `Now on ${tts.provider} for speaking and ${stt.provider} for listening; a change here puts both on one provider.` :
          'How it answers with voice, and how it reads your voice notes.',
      'voice', !!(tts.enabled || stt.enabled || older), voiceBlock, {node: voiceBox, show: showVoice, destroy: () => {
        voicePicker.destroy();
        usePicker.destroy();
      }});
    const slots = [decision, embeddings, voice];

    nodes.push(chainSection.container, serverSection.container, ...slots.map((s) => s.container));
    const footer = new SettingSection({noDelimiter: true});
    const footerColumn = formColumn('phantom-settings-footer');
    footerColumn.append(status, saveBtn);
    footer.content.append(footerColumn);
    nodes.push(footer.container);
    showChain();
    holder.replaceChildren(...nodes);

    const collect = (): Collected | string => {
      const out: Collected = {config: {}, sources: {}, reembeds: false};
      if(!chain.length) return 'Choose a main model';
      const provider = apiProvider();
      const chainChanged = chain.join('\n') !== initial.join('\n');
      const brainChanged = !!provider && brain.changed();
      if(chainChanged || brainChanged) {
        const problem = provider && brain.problem();
        if(problem) return `${provider!.label}: ${problem}`;
        const {model, apiKey} = brain.value('brain');
        out.config.brain = {
          chain: chain.map((id) => byId(id)?.harness ?? 'native'),
          ...(brainChanged ? {native: {provider: provider!.id, model, ...(apiKey ? {apiKey} : {})}} : {})
        };
        out.harness = byId(chain[0])?.harness ?? null;
      }
      if(!shared()) {
        if(serverVoice?.changed()) out.serverVoice = serverVoice;
        return out;
      }

      const plan = (s: Slot, id: 'decisionModel' | 'embeddings' | 'voice', title: string, changed: boolean, off: unknown, on: () => unknown): string | undefined => {
        const now = s.choice();
        if(now === s.was && !(now === 'own' && changed)) return;
        if(now === 'app') {
          out.sources[id] = 'app';
          return;
        }
        if(now === 'own') {
          const problem = s.block.problem();
          if(problem) return `${title}: ${problem}`;
        }
        out.config[id] = now === 'off' ? off : on();
        // Off is a choice of its own too: the app default must not undo it.
        out.sources[id] = 'own';
      };
      const {judge, router, enabled} = state.decisionModel;
      const consumers = enabled ? {judge: !!judge, router: !!router} : {judge: true, router: true};
      let problem = plan(decision, 'decisionModel', 'Decision Model', decision.block.changed(), {judge: false, router: false},
        () => ({...decision.block.value('decisionModel'), ...consumers}));
      if(problem) return problem;
      problem = plan(embeddings, 'embeddings', 'Embeddings', embeddings.block.changed(), {provider: 'none'},
        () => embeddings.block.value('embeddings'));
      if(problem) return problem;
      out.reembeds = 'embeddings' in out.sources && embeddings.choice() !== 'off';

      rememberVoice();
      const voiceId = voice.choice() === 'own' ? ownVoice : appVoice;
      if(voice.choice() === 'own' && voice.was === 'own' && voiceUse() === savedUse && ownVoice === (tts.voice ?? '') && !voice.block.changed()) return out;
      problem = plan(voice, 'voice', 'Voice', true, {tts: {enabled: false}, stt: {enabled: false}}, () => ({
        // A direction that is not used is only switched off: its model stays stored.
        tts: uses('tts') ? {...voice.block.value('tts'), enabled: true, voice: voiceId} : {enabled: false},
        stt: uses('stt') ? {...voice.block.value('stt'), enabled: true} : {enabled: false}
      }));
      if(problem) return problem;
      if(voice.choice() === 'own' && uses('tts') && !voiceId) return 'Voice: choose a voice';
      if(voice.choice() === 'app' && (voice.was !== 'app' || appVoice !== (state.appVoice ?? ''))) {
        out.sources.voice = 'app';
        out.appVoice = appVoice;
      }
      return out;
    };

    return {
      collect,
      // Stored keys load their lists straight away.
      loaded: () => {
        if(apiProvider()) void brain.load();
        if(shared()) slots.forEach((s) => s.load());
      },
      destroy: () => {
        rows.forEach((r) => r.picker.destroy());
        brain.destroy();
        slots.forEach((s) => s.destroy());
        serverVoice?.destroy();
      }
    };
  }

  async function show(): Promise<void> {
    const state = await unwrap(api.get(target));
    const onServer = !host && state.chain[0] === 'native' && state.native?.provider === PHANTOMOPS;
    const serverVoice = onServer ? await deps.serverVoice?.().catch((): undefined => undefined) : undefined;
    if(destroyed) {
      serverVoice?.destroy();
      return;
    }
    view?.destroy();
    view = render(state, serverVoice);
    view.loaded();
  }

  async function save(): Promise<void> {
    if(busy || !view) return;
    const wanted = view.collect();
    if(typeof wanted === 'string') {
      status.textContent = wanted;
      return;
    }
    const {config, sources, appVoice, harness, serverVoice} = wanted;
    const settings = !!(Object.keys(config).length || Object.keys(sources).length);
    if(!settings && !serverVoice) {
      status.textContent = 'Nothing to save';
      return;
    }
    busy = true;
    saveBtn.disabled = true;
    try {
      if(wanted.reembeds && !(await deps.confirmReembed())) {
        status.textContent = 'Not saved';
        return;
      }
      status.textContent = host ? 'Testing, then restarting phantombot...' : 'Testing...';
      const saved = settings ? await unwrap(api.save(target, {config, sources, ...(appVoice === undefined ? {} : {appVoice})})) : undefined;
      await serverVoice?.save();
      if(harness !== undefined) await deps.onHarnessSaved?.(harness);
      const done = 'Saved: the next message uses it' + (wanted.reembeds ? '. Notes are being indexed again in the background' : '');
      // Read back, so the screen shows what is stored and no typed key stays.
      const shown = await show().then((): undefined => undefined, (err) => reason(err));
      status.textContent = saved?.restartError ? `Saved. Restart phantombot to use it (${saved.restartError})` :
        shown ? `${done}. Could not read it back (${shown})` : done;
    } catch(err) {
      status.textContent = `Not saved: ${reason(err)}`;
    } finally {
      busy = false;
      saveBtn.disabled = false;
    }
  }

  const loading = section('Models', 'phantom-settings-loading');
  const line = noteLine('phantom-settings-loading-note', true);
  line.textContent = 'Loading its models...';
  loading.column.append(line);
  holder.append(loading.container);
  try {
    const [listed, settings, voiceProviders, embedders] = await Promise.all([
      listProviderOptions(call),
      deps.voiceCall ? voiceValue(deps.voiceCall, 'get').catch((): undefined => undefined) : undefined,
      deps.voiceCall ? voiceValue(deps.voiceCall, 'providers').catch((): undefined => undefined) : undefined,
      deps.embeddingProviders?.().catch((): undefined => undefined)
    ]);
    options = listed;
    voices = {
      enabled: !!settings?.tts?.enabled && !!settings?.stt?.enabled,
      voices: Array.isArray(settings?.tts?.voices) ? settings.tts.voices : [],
      providers: Array.isArray(voiceProviders) ? voiceProviders : []
    };
    if(embedders?.length) embeddingProviders = embedders;
    await show();
  } catch(err) {
    line.textContent = reason(err);
  }

  return {
    save,
    destroy: () => {
      destroyed = true;
      view?.destroy();
    }
  };
}

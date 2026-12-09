/*
 * Provider contacts: change the main provider and model after the contact
 * was created (contact Edit pane, desktop only). Same parts as the
 * Specialized Models screens: Provider -> Token (dots when one is stored) ->
 * Model -> Voice ID (only when Voice Models is on) -> status -> ONE Save.
 * Save tests a new token before it is written.
 *
 * The stored token never reaches the page: `persona.brain` says what is
 * configured and whether a token is stored, `persona.brainCheck` checks that
 * stored token inside the engine (only with its own provider). A typed token
 * is checked with `providers.check`, as on the add-contact pane.
 *
 * A contact can also run on a CLI of this PC (Claude Code, Codex, Pi). The
 * brain readback has no chain, so which one comes from the contact's prefs
 * (`harness`); such a contact has no token and no model to edit.
 */
import {
  createModelChooser,
  formColumn,
  labelledPicker,
  noteLine,
  saveButton,
  showStoredKey,
  textField
} from '@components/sidebarLeft/tabs/phantomchatModelKit';
import type {ContactVoicePicker} from '@lib/phantomchat/voice-models';
import {
  checkProviderKey,
  harnessOptionId,
  harnessStatusText,
  isHostHarnessId,
  listProviderOptions,
  providerBrainConfig,
  type BridgeCall,
  type HostHarnessId,
  type ProviderCheckResult,
  type ProviderOption
} from '@lib/phantomchat/provider-contacts';

interface BrainInfo {provider?: string; model?: string; hasKey: boolean}

async function value<T>(call: BridgeCall, method: string, params?: Record<string, unknown>): Promise<T> {
  const res = await call(method, params);
  if(!res?.ok) throw new Error((res as any)?.error?.message ?? `${method} failed`);
  return res.value as T;
}

export interface ProviderModelEditor {
  section: HTMLElement;
  save(): Promise<void>;
  destroy(): void;
}

/**
 * Mount the editor for `persona` into `parent`. Resolves to undefined (and
 * mounts nothing) when this app's engine cannot read a persona's brain yet.
 */
export async function mountProviderModelEditor(parent: HTMLElement, persona: string, call: BridgeCall,
  opts: {
    voice?: ContactVoicePicker;
    onUnavailable?: (why: string) => void;
    /** The CLI this contact runs on (contact prefs), when it is not an API provider. */
    harness?: string;
    /** Record the contact's CLI after a save (null: it moved to an API provider). */
    onHarnessSaved?: (harness: HostHarnessId | null) => Promise<void>;
  } = {}): Promise<ProviderModelEditor | undefined> {
  const voice = opts.voice;
  let brain: BrainInfo;
  let providers: ProviderOption[];
  try {
    [brain, providers] = await Promise.all([value<BrainInfo>(call, 'persona.brain', {persona}), listProviderOptions(call)]);
  } catch(err) {
    if(opts.onUnavailable) opts.onUnavailable(err instanceof Error && err.message ? err.message : 'no answer');
    return undefined;
  }
  if(brain.provider && !providers.some((p) => p.id === brain.provider)) {
    providers = [...providers, {id: brain.provider, label: brain.provider, keyOptional: false, checkable: false, autoModel: false}];
  }
  let harness: HostHarnessId | undefined = isHostHarnessId(opts.harness) ? opts.harness : undefined;
  if(harness && !providers.some((p) => p.harness === harness)) {
    // Uninstalled since: still shown, so the editor says what the contact is on.
    providers = [...providers, {id: harnessOptionId(harness), label: `${harness} (not found on this PC)`, keyOptional: true, checkable: false, autoModel: true, harness}];
  }

  const section = formColumn('provider-contact-model');
  const {container: providerBox, picker: providerPicker} = labelledPicker({
    testId: 'provider-contact-provider', label: 'Provider', placeholder: 'Choose a provider', onChange: () => onProviderChanged()
  });
  providerPicker.setOptions(providers.map((p) => ({value: p.id, label: p.label})), harness ? harnessOptionId(harness) : brain.provider ?? providers[0]?.id);
  const {container: keyBox, input: keyInput} = textField('provider-contact-token', 'Token', {secret: true, maxLength: 4096});
  const keyNote = noteLine('provider-contact-token-note');
  const models = createModelChooser({testId: 'provider-contact-model-picker', placeholder: 'Enter the token to load models', allowTyped: true});
  const status = noteLine('provider-contact-status', true);
  const saveBtn = saveButton('provider-contact-save', 'Save');
  section.append(providerBox, keyBox, keyNote, models.container, ...(voice ? [voice.container] : []), status, saveBtn);

  let generation = 0;
  let checked: string | undefined;
  let busy = false;
  const current = () => providers.find((p) => p.id === providerPicker.getValue());
  const storedFits = () => brain.hasKey && current()?.id === brain.provider;
  const showFields = () => {
    const p = current();
    // A CLI on this PC signs in and picks its model itself.
    keyBox.style.display = keyNote.style.display = p?.harness ? 'none' : '';
    if(p?.harness) {
      models.container.style.display = 'none';
      status.textContent = harnessStatusText(p);
      return;
    }
    showStoredKey(keyInput, storedFits());
    keyNote.textContent = storedFits() ? 'Token saved. Leave empty to keep it.' :
      brain.hasKey ? `A new provider needs its own token; the saved one stays with ${brain.provider}.` : '';
    models.container.style.display = p?.autoModel ? 'none' : '';
  };

  let lastCheck: ProviderCheckResult | undefined;
  const showResult = (p: ProviderOption, r: ProviderCheckResult) => {
    lastCheck = r;
    if(r.status === 'invalid') {
      status.textContent = `Token rejected (${r.detail})`;
      models.clear('Enter the token to load models');
      return;
    }
    status.textContent = '';
    const preferred = models.value() || (p.id === brain.provider ? brain.model : p.defaultModel);
    models.setModels(r.models.map((m) => m.id), preferred);
  };

  async function check(): Promise<void> {
    const p = current();
    if(!p || p.harness) return;
    const token = keyInput.value.trim();
    const ask = `${p.id}|${token}`;
    if(checked === ask) return;
    if(!token && !storedFits() && !p.keyOptional) return;
    const mine = ++generation;
    lastCheck = undefined;
    status.textContent = 'Loading models...';
    try {
      const r = token || !storedFits() ?
        await checkProviderKey(call, p.id, token) :
        await value<ProviderCheckResult>(call, 'persona.brainCheck', {persona});
      if(mine !== generation) return;
      checked = ask;
      showResult(p, {status: r.status, detail: r.detail ?? '', models: Array.isArray(r.models) ? r.models : []});
    } catch(err) {
      if(mine === generation) status.textContent = `Could not check the token (${err instanceof Error ? err.message : 'no answer'})`;
    }
  }

  function onProviderChanged() {
    ++generation;
    checked = undefined;
    keyInput.value = '';
    status.textContent = '';
    lastCheck = undefined;
    models.clear('Enter the token to load models');
    showFields();
    const p = current();
    if(p?.id === brain.provider && brain.model) models.setModels([brain.model], brain.model);
    void check();
  }

  keyInput.addEventListener('input', () => {
    checked = undefined;
  });
  keyInput.addEventListener('blur', () => void check());

  async function save(): Promise<void> {
    const p = current();
    if(busy || !p) return;
    busy = true;
    saveBtn.disabled = true;
    try {
      if(p.harness) {
        await saveHarness(p.harness, p.label);
        return;
      }
      const token = keyInput.value.trim();
      const model = p.autoModel ? p.defaultModel : models.value();
      if(!model) {
        status.textContent = 'Choose a model';
        return;
      }
      if(!token && !storedFits() && !p.keyOptional) {
        status.textContent = `Enter the ${p.label} token`;
        return;
      }
      // Leaving a CLI for an API provider is a change even with the same provider and model.
      const brainChanged = !!harness || p.id !== brain.provider || model !== brain.model || !!token;
      const voiceChanged = !!voice?.changed();
      if(!brainChanged && !voiceChanged) {
        status.textContent = 'Nothing to save';
        return;
      }
      const done: string[] = [];
      if(brainChanged) {
        // A new token is tested before it is written.
        if(token && (checked !== `${p.id}|${token}` || !lastCheck)) {
          checked = undefined;
          await check();
        }
        if(token && !lastCheck) {
          status.textContent = 'Not saved: the token could not be tested';
          return;
        }
        if(token && lastCheck?.status === 'invalid') {
          status.textContent = `Not saved: the provider rejected this token (${lastCheck.detail})`;
          return;
        }
        status.textContent = 'Saving...';
        await value(call, 'persona.configure', {
          persona,
          config: {brain: providerBrainConfig(p, model, token || undefined)}
        });
        brain = {provider: p.id, model, hasKey: brain.hasKey && p.id === brain.provider || !!token};
        if(harness) {
          harness = undefined;
          await opts.onHarnessSaved?.(null);
        }
        keyInput.value = '';
        checked = undefined;
        showFields();
        done.push(`now on ${p.label} (${model})`);
      }
      if(voiceChanged) {
        status.textContent = 'Saving voice...';
        await voice!.save();
        done.push(voice!.value() ? `voice ${voice!.value()}` : 'no voice');
      }
      status.textContent = `Saved: ${done.join(', ')}`;
    } catch(err) {
      status.textContent = err instanceof Error ? err.message : 'Could not save';
    } finally {
      busy = false;
      saveBtn.disabled = false;
    }
  }
  /** Move the contact onto a CLI of this PC (and save a changed voice). Runs inside save()'s busy guard. */
  async function saveHarness(next: HostHarnessId, label: string): Promise<void> {
    const brainChanged = next !== harness;
    const voiceChanged = !!voice?.changed();
    if(!brainChanged && !voiceChanged) {
      status.textContent = 'Nothing to save';
      return;
    }
    const done: string[] = [];
    if(brainChanged) {
      status.textContent = 'Saving...';
      await value(call, 'persona.configure', {persona, config: {brain: {chain: [next]}}});
      harness = next;
      await opts.onHarnessSaved?.(next);
      done.push(`now on ${label.replace(/ \((on|not found on) this PC\)$/, '')}`);
    }
    if(voiceChanged) {
      status.textContent = 'Saving voice...';
      await voice!.save();
      done.push(voice!.value() ? `voice ${voice!.value()}` : 'no voice');
    }
    status.textContent = `Saved: ${done.join(', ')}`;
  }
  saveBtn.addEventListener('click', () => void save());

  showFields();
  if(brain.model && current()?.id === brain.provider) models.setModels([brain.model], brain.model);
  parent.append(section);
  // A stored token loads the model list straight away.
  void check();

  return {
    section,
    save,
    destroy: () => {
      ++generation;
      keyInput.value = '';
      providerPicker.destroy();
      models.destroy();
      voice?.destroy();
    }
  };
}

/**
 * When the provider editor cannot mount (the brain cannot be read), the
 * Voice ID still shows, with its own Save, and a line saying why Provider and
 * Model are missing. A broken provider read never takes the Voice ID with it.
 */
export function mountVoiceOnlyEditor(parent: HTMLElement, voice: ContactVoicePicker, why: string): ProviderModelEditor {
  const section = formColumn('provider-contact-voice-only');
  const note = noteLine('provider-contact-unavailable');
  note.textContent = `Provider and model could not be loaded (${why})`;
  const status = noteLine('provider-contact-status', true);
  const saveBtn = saveButton('provider-contact-save', 'Save');
  section.append(note, voice.container, status, saveBtn);
  let busy = false;
  async function save(): Promise<void> {
    if(busy) return;
    if(!voice.changed()) {
      status.textContent = 'Nothing to save';
      return;
    }
    busy = true;
    saveBtn.disabled = true;
    try {
      status.textContent = 'Saving voice...';
      await voice.save();
      status.textContent = `Saved: ${voice.value() ? `voice ${voice.value()}` : 'no voice'}`;
    } catch(err) {
      status.textContent = err instanceof Error ? err.message : 'Could not save';
    } finally {
      busy = false;
      saveBtn.disabled = false;
    }
  }
  saveBtn.addEventListener('click', () => void save());
  parent.append(section);
  return {section, save, destroy: () => voice.destroy()};
}

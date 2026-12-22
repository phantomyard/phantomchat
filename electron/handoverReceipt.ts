/*
 * PhantomChat desktop: the hand-over receipt for the single-binary migration
 * (phantombot #861 S-last c, phantomchat #554).
 *
 * The app keeps its decision-model, embeddings and voice-model API keys under
 * Electron safeStorage. When the desktop app becomes part of the single
 * phantombot binary, the migration removes this Electron profile — but only
 * after a receipt written HERE proves that every key that lived in the profile
 * reached the persona vaults. The Rust half (`migrate/handover.rs`) verifies
 * the receipt against the vaults and only then removes the profile.
 *
 * This module is the Electron half:
 *   1. decrypts every key original still in the profile (the same cipher
 *      main.ts builds over safeStorage, with the Linux `basic_text` refusal);
 *   2. hands each key to the vault of every persona that holds it
 *      (`persona.secrets.set`, the same vault name the engine reads);
 *   3. writes `<userData>/phantomyard-handover.json` atomically, one row per
 *      (persona, vault secret name), carrying the SHA-256 of the plaintext and
 *      of the encrypted original the Rust side compares.
 *
 * `complete: true` only when every key original was processed and handed over.
 * Anything that fails (no cipher, a ciphertext that will not decrypt, a
 * persona that refused, a voice key no contact can hold) lands in `error` and
 * sets `complete: false` — the migration then leaves the profile alone and
 * names the keys the user has to enter again. A file that holds no key to hand
 * over (a keyless `voice-models.enc`, which still carries the provider and
 * model picks) is never deleted: it is recorded in `keyless` with its exact
 * encrypted digest so the Rust verifier does not ask for a key row for it.
 *
 * No Electron import, so vitest drives it with a fake bridge and cipher.
 */
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {BridgeCall, KeyCipher} from './decisionModel';
import {platformPersonas} from './platformModels';

/** The receipt file, in `app.getPath('userData')`. */
export const HANDOVER_FILE = 'phantomyard-handover.json';
/** The only receipt version the Rust reader understands. */
export const HANDOVER_VERSION = 1;

export const DECISION_MODEL_FILE = 'decision-model.json';
export const EMBEDDINGS_FILE = 'embeddings.json';
export const VOICE_MODELS_FILE = 'voice-models.enc';

/** The vault secret names the engine reads these keys from. */
export const DECISION_MODEL_SECRET = 'PHANTOMBOT_JEV_API_KEY';
export const EMBEDDINGS_GEMINI_SECRET = 'PHANTOMBOT_GEMINI_API_KEY';
export const EMBEDDINGS_OPENAI_COMPATIBLE_SECRET = 'PHANTOMBOT_OPENAI_COMPATIBLE_API_KEY';
export const VOICE_SECRETS = {
  tts: 'PHANTOMBOT_VOICE_TTS_API_KEY',
  stt: 'PHANTOMBOT_VOICE_STT_API_KEY'
} as const;

/** One handed-over key: where it landed and both digests that prove it. */
export interface HandoverKey {
  persona: string;
  name: string;
  /** SHA-256 of the plaintext key, lower-case hex. */
  sha256: string;
  /** SHA-256 of the encrypted original in the profile, lower-case hex. */
  encrypted_sha256: string;
}

export interface HandoverReceipt {
  version: number;
  complete: boolean;
  /** Present when complete is false: what stopped the hand-over. */
  error?: string;
  keys: HandoverKey[];
  /** Encrypted originals that hold no key to hand over, proven by their exact digest. */
  keyless?: KeylessOriginal[];
}

/** One encrypted original that carries no key (e.g. a voice file with no apiKey). */
export interface KeylessOriginal {
  /** File name inside the profile (`voice-models.enc`). */
  source: string;
  /** SHA-256 of the encrypted original bytes, lower-case hex. */
  encrypted_sha256: string;
}

export interface HandoverOptions {
  /** `app.getPath('userData')`: where the three key files and the receipt live. */
  profileDir: string;
  call: BridgeCall;
  cipher: KeyCipher;
  log?: (line: string) => void;
}

const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

type ReadResult =
  | {kind: 'absent'}
  | {kind: 'invalid'; reason: string}
  | {kind: 'value'; value: Record<string, unknown>};

function readJson(file: string): ReadResult {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch(err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if(code === 'ENOENT') return {kind: 'absent'};
    return {kind: 'invalid', reason: `could not be read: ${err instanceof Error ? err.message : String(err)}`};
  }
  if(!raw.trim()) return {kind: 'absent'};
  try {
    const value = JSON.parse(raw);
    if(typeof value !== 'object' || value === null || Array.isArray(value)) return {kind: 'invalid', reason: 'is not a JSON object'};
    return {kind: 'value', value: value as Record<string, unknown>};
  } catch(err) {
    return {kind: 'invalid', reason: `is not valid JSON: ${err instanceof Error ? err.message : String(err)}`};
  }
}

/** The base64 `key` field of a stored settings file, if it holds one. */
function storedKey(value: Record<string, unknown>): string | undefined {
  return typeof value.key === 'string' && value.key ? value.key : undefined;
}

/** Decrypt one base64 safeStorage ciphertext; undefined when it will not open. */
function openStoredKey(cipher: KeyCipher, base64: string): {plaintext?: string; reason?: string} {
  try {
    if(!cipher.available()) return {reason: 'this PC cannot decrypt safeStorage keys'};
  } catch{
    return {reason: 'this PC cannot decrypt safeStorage keys'};
  }
  let plaintext: string;
  try {
    plaintext = cipher.decrypt(Buffer.from(base64, 'base64'));
  } catch(err) {
    return {reason: `could not decrypt the stored key: ${err instanceof Error ? err.message : String(err)}`};
  }
  if(!plaintext) return {reason: 'the stored key decrypted to an empty key'};
  return {plaintext};
}

/**
 * Read every key original still in the profile, hand it to the vaults and
 * write `<profileDir>/phantomyard-handover.json` atomically. Never throws for
 * a key problem: those land in the receipt (`complete: false` + `error`). Only
 * a receipt that cannot be WRITTEN throws — there is nothing to prove then.
 */
export async function writeHandoverReceipt(opts: HandoverOptions): Promise<HandoverReceipt> {
  const {profileDir, call, cipher, log} = opts;
  const failures: string[] = [];
  const handed: HandoverKey[] = [];
  const keyless: KeylessOriginal[] = [];

  let names: string[] = [];
  const listed = await call('personas.list', {}).catch(() => ({ok: false as const, error: {code: 'failed', message: 'personas.list failed'}}));
  if(!listed.ok) failures.push(`could not list personas: ${listed.error.message}`);
  else names = Array.isArray(listed.value) ? listed.value.filter((n): n is string => typeof n === 'string') : [];
  // PhantomOps contacts take their models from their server; the app-wide
  // settings never touch them, so their vaults never hold these keys.
  const platform = await platformPersonas(call, names).catch(() => new Set<string>());
  const personas = names.filter((n) => !platform.has(n));

  /** Write one secret into one persona's vault, one receipt row per success. */
  const handOver = async(name: string, plaintext: string, encrypted_sha256: string, recipients: readonly string[], source: string) => {
    if(!recipients.length) {
      // No vault can hold it, so the key original stays uncovered: the Rust
      // verifier would see an encrypted key with no receipt row and refuse the
      // profile without naming anything to re-enter.
      failures.push(`${source}: no persona vault can hold ${name} — no eligible persona to hand it to`);
      return;
    }
    const sha256 = sha256Hex(plaintext);
    for(const persona of recipients) {
      let ok = false;
      let reason = 'persona.secrets.set failed';
      try {
        const res = await call('persona.secrets.set', {persona, name, value: plaintext});
        ok = res.ok;
        if(!res.ok) reason = res.error.message;
      } catch(err) {
        reason = err instanceof Error ? err.message : String(err);
      }
      if(ok) handed.push({persona, name, sha256, encrypted_sha256});
      else failures.push(`${source}: could not hand ${name} to ${persona}: ${reason}`);
    }
  };

  // ── decision-model.json ────────────────────────────────────────────────
  const dm = readJson(join(profileDir, DECISION_MODEL_FILE));
  if(dm.kind === 'invalid') failures.push(`${DECISION_MODEL_FILE} ${dm.reason}`);
  else if(dm.kind === 'value') {
    const key = storedKey(dm.value);
    if(key) {
      const encrypted_sha256 = sha256Hex(Buffer.from(key, 'utf8'));
      const opened = openStoredKey(cipher, key);
      if(opened.plaintext === undefined) failures.push(`${DECISION_MODEL_FILE}: ${opened.reason}`);
      else await handOver(DECISION_MODEL_SECRET, opened.plaintext, encrypted_sha256, personas, DECISION_MODEL_FILE);
    }
  }

  // ── embeddings.json ────────────────────────────────────────────────────
  const em = readJson(join(profileDir, EMBEDDINGS_FILE));
  if(em.kind === 'invalid') failures.push(`${EMBEDDINGS_FILE} ${em.reason}`);
  else if(em.kind === 'value') {
    const key = storedKey(em.value);
    if(key) {
      const encrypted_sha256 = sha256Hex(Buffer.from(key, 'utf8'));
      const opened = openStoredKey(cipher, key);
      if(opened.plaintext === undefined) failures.push(`${EMBEDDINGS_FILE}: ${opened.reason}`);
      else {
        // Gemini has its own vault name; openai-compatible and the Pi presets
        // all resolve to the openai-compatible transport in the engine.
        const name = em.value.provider === 'gemini' ? EMBEDDINGS_GEMINI_SECRET : EMBEDDINGS_OPENAI_COMPATIBLE_SECRET;
        await handOver(name, opened.plaintext, encrypted_sha256, personas, EMBEDDINGS_FILE);
      }
    }
  }

  // ── voice-models.enc ───────────────────────────────────────────────────
  const voicePath = join(profileDir, VOICE_MODELS_FILE);
  let voice: Buffer | undefined;
  try {
    if(statSync(voicePath).isFile()) voice = readFileSync(voicePath);
    else failures.push(`${VOICE_MODELS_FILE} is not a regular file`);
  } catch(err) {
    if((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      failures.push(`${VOICE_MODELS_FILE} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if(voice) {
    const encrypted_sha256 = sha256Hex(voice);
    let parsed: Record<string, any> | undefined;
    let reason = '';
    try {
      if(!cipher.available()) reason = 'this PC cannot decrypt safeStorage keys';
      else parsed = JSON.parse(cipher.decrypt(voice));
      if(parsed !== undefined && (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))) {
        parsed = undefined;
        reason = 'does not hold a voice settings object';
      }
    } catch(err) {
      reason = `could not be decrypted: ${err instanceof Error ? err.message : String(err)}`;
    }
    if(parsed === undefined) failures.push(`${VOICE_MODELS_FILE}: ${reason || 'could not be read'}`);
    else {
      const voiceKey = (direction: 'tts' | 'stt'): string => {
        const key = parsed?.defaults?.[direction]?.apiKey;
        return typeof key === 'string' ? key : '';
      };
      if(!voiceKey('tts') && !voiceKey('stt')) {
        // The file holds no key in either direction (a disabled direction with
        // the key cleared) — but it still carries the provider/model picks and
        // the voice choices the app reads, so it is left in place and never
        // deleted. Record its exact encrypted digest as keyless: the Rust
        // verifier counts any existing voice-models.enc as an encrypted
        // original, and this proves there is no key in it to hand over.
        keyless.push({source: VOICE_MODELS_FILE, encrypted_sha256});
      }
      // Only a contact with a Voice ID picked carries the voice keys. The
      // picker's loader (voiceModels.ts load()) also carries a legacy
      // per-contact `overrides[persona].tts.voice` pick over when `voices` has
      // no entry (skipping `remote:` ones), so the recipients follow the same
      // rule or a pre-#468 profile fails as "no contact has a Voice ID".
      const picks: Record<string, unknown> = parsed.voices && typeof parsed.voices === 'object' && !Array.isArray(parsed.voices)
        ? {...parsed.voices as Record<string, unknown>} : {};
      if(parsed.overrides && typeof parsed.overrides === 'object' && !Array.isArray(parsed.overrides)) {
        for(const [persona, o] of Object.entries(parsed.overrides as Record<string, any>)) {
          if(!persona.startsWith('remote:') && typeof o?.tts?.voice === 'string' && o.tts.voice) picks[persona] ??= o.tts.voice;
        }
      }
      const recipients = personas.filter((p) => Object.hasOwn(picks, p));
      for(const direction of ['tts', 'stt'] as const) {
        const apiKey = voiceKey(direction);
        if(!apiKey) continue;
        const name = VOICE_SECRETS[direction];
        if(!recipients.length) {
          failures.push(`${VOICE_MODELS_FILE}: no contact has a Voice ID, so ${name} cannot be handed over`);
          continue;
        }
        await handOver(name, apiKey, encrypted_sha256, recipients, VOICE_MODELS_FILE);
      }
    }
  }

  // One row per (persona, name); the same key handed twice is one row.
  const seen = new Map<string, HandoverKey>();
  for(const key of handed) seen.set(`${key.persona}\u0000${key.name}`, key);
  const complete = failures.length === 0;
  const receipt: HandoverReceipt = {
    version: HANDOVER_VERSION,
    complete,
    ...(complete ? {} : {error: failures.join('; ')}),
    keys: [...seen.values()],
    ...(keyless.length ? {keyless} : {})
  };
  writeReceipt(profileDir, receipt);
  log?.(`handover: ${complete ? 'complete' : 'incomplete'}, ${receipt.keys.length} key(s)${complete ? '' : `: ${receipt.error}`}`);
  return receipt;
}

/** Write the receipt atomically (tmp + rename), owner-only like the key files. */
export function writeReceipt(profileDir: string, receipt: HandoverReceipt): void {
  mkdirSync(profileDir, {recursive: true});
  const file = join(profileDir, HANDOVER_FILE);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n', {mode: 0o600});
  renameSync(tmp, file);
}

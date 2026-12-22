import {describe, expect, it, vi} from 'vitest';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {BridgeCall, KeyCipher} from './decisionModel';
import {
  DECISION_MODEL_FILE, DECISION_MODEL_SECRET, EMBEDDINGS_GEMINI_SECRET, EMBEDDINGS_OPENAI_COMPATIBLE_SECRET, HANDOVER_FILE,
  VOICE_MODELS_FILE, VOICE_SECRETS, writeHandoverReceipt
} from './handoverReceipt';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** Reversible stand-in for safeStorage, like decisionModel.test.ts. */
function fakeCipher(opts: {available?: boolean} = {}): KeyCipher {
  return {
    available: () => opts.available ?? true,
    encrypt: (plain) => Buffer.from(`enc:${[...plain].reverse().join('')}`),
    decrypt: (enc) => {
      const s = enc.toString();
      if(!s.startsWith('enc:')) throw new Error('bad ciphertext');
      return [...s.slice(4)].reverse().join('');
    }
  };
}

/** safeStorage.encryptString(...) as the base64 string the stored JSON holds. */
function stored(cipher: KeyCipher, plain: string): string {
  return cipher.encrypt(plain).toString('base64');
}

interface Fake {
  call: BridgeCall & ReturnType<typeof vi.fn>;
  secrets: {persona: string; name: string; value: string}[];
  personas: string[];
}

function fakeBridge(opts: {personas?: string[]; platform?: string[]; failPersonas?: string[]} = {}): Fake {
  const fake: Fake = {secrets: [], personas: opts.personas ?? ['aria', 'bob'], call: undefined as any};
  fake.call = vi.fn(async(method: string, params: Record<string, unknown>) => {
    switch(method) {
      case 'personas.list':
        return {ok: true as const, value: [...fake.personas]};
      case 'platformModels.supported':
        return {ok: true as const, value: (opts.platform?.length ?? 0) > 0};
      case 'persona.brain':
        return {ok: true as const, value: {provider: opts.platform?.includes(params.persona as string) ? 'phantomops' : 'native'}};
      case 'persona.secrets.set':
        if(opts.failPersonas?.includes(params.persona as string)) {
          return {ok: false as const, error: {code: 'write_failed', message: 'vault locked'}};
        }
        fake.secrets.push({persona: params.persona as string, name: params.name as string, value: params.value as string});
        return {ok: true as const, value: null};
      default:
        return {ok: false as const, error: {code: 'invalid_argument', message: `unexpected ${method}`}};
    }
  }) as any;
  return fake;
}

function setup(opts: {bridge?: Fake; cipher?: KeyCipher} = {}) {
  const profileDir = mkdtempSync(join(tmpdir(), 'pc-handover-'));
  const bridge = opts.bridge ?? fakeBridge();
  const cipher = opts.cipher ?? fakeCipher();
  const log = vi.fn();
  return {profileDir, bridge, cipher, log};
}

function writeDecisionModel(profileDir: string, cipher: KeyCipher, key: string, enabled = true) {
  writeFileSync(join(profileDir, 'decision-model.json'), JSON.stringify({
    enabled, provider: 'typesafe', model: 'typesafe/jev-1.13', key: stored(cipher, key)
  }));
}

function writeEmbeddings(profileDir: string, cipher: KeyCipher, provider: string, key: string) {
  writeFileSync(join(profileDir, 'embeddings.json'), JSON.stringify({
    enabled: true, provider, baseUrl: '', model: 'gemini-embedding-001', dims: 1536, key: stored(cipher, key)
  }));
}

function writeVoice(profileDir: string, cipher: KeyCipher, opts: {ttsKey?: string; sttKey?: string; voices?: Record<string, string>}) {
  const json = {
    defaults: {
      tts: {enabled: true, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'tts-a', apiKey: opts.ttsKey ?? 'sk-tts', models: [], voices: []},
      stt: {enabled: true, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'stt-a', apiKey: opts.sttKey ?? 'sk-stt', models: [], voices: []}
    },
    voices: opts.voices ?? {aria: 'alloy'},
    overrides: {}
  };
  writeFileSync(join(profileDir, VOICE_MODELS_FILE), cipher.encrypt(JSON.stringify(json)));
}

const readReceipt = (profileDir: string) => JSON.parse(readFileSync(join(profileDir, HANDOVER_FILE), 'utf8'));

describe('writeHandoverReceipt — decision-model.json', () => {
  it('hands the key to every persona and records both digests', async() => {
    const {profileDir, bridge, cipher, log} = setup();
    writeDecisionModel(profileDir, cipher, 'sk-jev-1');
    const key = JSON.parse(readFileSync(join(profileDir, 'decision-model.json'), 'utf8')).key;

    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher, log});

    expect(receipt.version).toBe(1);
    expect(receipt.complete).toBe(true);
    expect(receipt.error).toBeUndefined();
    expect(receipt.keys).toEqual([
      {persona: 'aria', name: DECISION_MODEL_SECRET, sha256: sha256('sk-jev-1'), encrypted_sha256: sha256(key)},
      {persona: 'bob', name: DECISION_MODEL_SECRET, sha256: sha256('sk-jev-1'), encrypted_sha256: sha256(key)}
    ]);
    expect(bridge.secrets).toEqual([
      {persona: 'aria', name: DECISION_MODEL_SECRET, value: 'sk-jev-1'},
      {persona: 'bob', name: DECISION_MODEL_SECRET, value: 'sk-jev-1'}
    ]);
    // The receipt on disk is the same object (atomic tmp + rename leaves no tmp behind).
    expect(readReceipt(profileDir)).toEqual(receipt);
  });

  it('covers a stored key even while the decision model is switched off', async() => {
    const {profileDir, bridge, cipher} = setup();
    writeDecisionModel(profileDir, cipher, 'sk-jev-off', false);
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(true);
    expect(bridge.secrets.map((s) => s.persona)).toEqual(['aria', 'bob']);
  });

  it('skips PhantomOps contacts (their models come from their server)', async() => {
    const bridge = fakeBridge({personas: ['aria', 'ops1'], platform: ['ops1']});
    const {profileDir, cipher} = setup({bridge});
    writeDecisionModel(profileDir, cipher, 'sk-jev-1');
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(true);
    expect(receipt.keys.map((k) => k.persona)).toEqual(['aria']);
    expect(bridge.secrets.map((s) => s.persona)).toEqual(['aria']);
  });

  it('complete:false when no eligible persona can hold the key', async() => {
    for(const bridge of [fakeBridge({personas: []}), fakeBridge({personas: ['ops1'], platform: ['ops1']})]) {
      const {profileDir, cipher} = setup({bridge});
      writeDecisionModel(profileDir, cipher, 'sk-jev-1');
      const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
      // An empty recipients list is NOT a silent success: the Rust verifier
      // would still require decision-model.json's encrypted key to be covered.
      expect(receipt.complete).toBe(false);
      expect(receipt.error).toContain(DECISION_MODEL_FILE);
      expect(receipt.error).toContain(DECISION_MODEL_SECRET);
      expect(receipt.keys).toEqual([]);
      expect(bridge.secrets).toEqual([]);
    }
  });

  it('complete:false with the key named when the ciphertext will not decrypt', async() => {
    const {profileDir, bridge, cipher, log} = setup();
    writeDecisionModel(profileDir, cipher, 'sk-jev-1');
    const broken: KeyCipher = {...cipher, decrypt: () => { throw new Error('wrong keyring'); }};
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher: broken, log});
    expect(receipt.complete).toBe(false);
    expect(receipt.error).toContain('decision-model.json');
    expect(receipt.error).toContain('could not decrypt the stored key');
    expect(receipt.keys).toEqual([]);
    expect(bridge.secrets).toEqual([]);
    expect(readReceipt(profileDir).complete).toBe(false);
  });

  it('complete:false when this PC cannot decrypt safeStorage at all', async() => {
    const cipher = fakeCipher();
    const {profileDir, bridge} = setup({cipher: fakeCipher({available: false})});
    writeDecisionModel(profileDir, cipher, 'sk-jev-1');
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher: fakeCipher({available: false})});
    expect(receipt.complete).toBe(false);
    expect(receipt.error).toContain('cannot decrypt safeStorage keys');
  });

  it('complete:false naming the persona when a vault write fails, keeping the rows that landed', async() => {
    const bridge = fakeBridge({failPersonas: ['bob']});
    const {profileDir, cipher} = setup({bridge});
    writeDecisionModel(profileDir, cipher, 'sk-jev-1');
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(false);
    expect(receipt.error).toContain('bob');
    expect(receipt.error).toContain('vault locked');
    expect(receipt.keys.map((k) => k.persona)).toEqual(['aria']);
  });
});

describe('writeHandoverReceipt — embeddings.json', () => {
  it('uses the Gemini vault name for gemini', async() => {
    const {profileDir, bridge, cipher} = setup();
    writeEmbeddings(profileDir, cipher, 'gemini', 'sk-gem');
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(true);
    expect(receipt.keys.map((k) => k.name)).toEqual([EMBEDDINGS_GEMINI_SECRET, EMBEDDINGS_GEMINI_SECRET]);
    expect(bridge.secrets.map((s) => s.name)).toEqual([EMBEDDINGS_GEMINI_SECRET, EMBEDDINGS_GEMINI_SECRET]);
    expect(receipt.keys[0].sha256).toBe(sha256('sk-gem'));
  });

  it('uses the openai-compatible vault name for openai-compatible and Pi presets', async() => {
    for(const provider of ['openai-compatible', 'openai']) {
      const {profileDir, bridge, cipher} = setup();
      writeEmbeddings(profileDir, cipher, provider, 'sk-compat');
      const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
      expect(receipt.complete).toBe(true);
      expect(receipt.keys.every((k) => k.name === EMBEDDINGS_OPENAI_COMPATIBLE_SECRET)).toBe(true);
    }
  });
});

describe('writeHandoverReceipt — voice-models.enc', () => {
  it('covers the whole file digest for both voice secrets, only for contacts with a Voice ID', async() => {
    const bridge = fakeBridge({personas: ['aria', 'bob', 'cara']});
    const {profileDir, cipher} = setup({bridge});
    writeVoice(profileDir, cipher, {ttsKey: 'sk-tts', sttKey: 'sk-stt', voices: {aria: 'alloy', cara: 'nova'}});
    const file = readFileSync(join(profileDir, VOICE_MODELS_FILE));
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(true);
    expect(receipt.keys.map((k) => `${k.persona}:${k.name}`)).toEqual([
      `aria:${VOICE_SECRETS.tts}`, `cara:${VOICE_SECRETS.tts}`, `aria:${VOICE_SECRETS.stt}`, `cara:${VOICE_SECRETS.stt}`
    ]);
    expect(receipt.keys.every((k) => k.encrypted_sha256 === sha256(file))).toBe(true);
    expect(receipt.keys.find((k) => k.name === VOICE_SECRETS.tts)!.sha256).toBe(sha256('sk-tts'));
    expect(receipt.keys.find((k) => k.name === VOICE_SECRETS.stt)!.sha256).toBe(sha256('sk-stt'));
    expect(bridge.secrets.some((s) => s.persona === 'bob')).toBe(false);
  });

  it('complete:false when no contact has a Voice ID to hold the key', async() => {
    const {profileDir, bridge, cipher} = setup();
    writeVoice(profileDir, cipher, {voices: {}});
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(false);
    expect(receipt.error).toContain('no contact has a Voice ID');
    expect(receipt.error).toContain(VOICE_SECRETS.tts);
  });

  it('complete:false when the voice file will not decrypt', async() => {
    const {profileDir, bridge, cipher} = setup();
    writeFileSync(join(profileDir, VOICE_MODELS_FILE), Buffer.from('not a ciphertext'));
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(false);
    expect(receipt.error).toContain(VOICE_MODELS_FILE);
    expect(receipt.keys).toEqual([]);
  });

  it('records a keyless voice file as keyless and leaves it in place', async() => {
    const {profileDir, bridge, cipher} = setup();
    // A disabled direction with the key cleared: persist() still wrote the file.
    writeVoice(profileDir, cipher, {ttsKey: '', sttKey: '', voices: {aria: 'alloy'}});
    const file = readFileSync(join(profileDir, VOICE_MODELS_FILE));
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(true);
    expect(receipt.keys).toEqual([]);
    expect(bridge.secrets).toEqual([]);
    // The settings file is never deleted (the app still reads its picks); its
    // exact encrypted digest is recorded as keyless so the Rust verifier does
    // not demand a key row for it.
    expect(readFileSync(join(profileDir, VOICE_MODELS_FILE))).toEqual(file);
    expect(receipt.keyless).toEqual([{source: VOICE_MODELS_FILE, encrypted_sha256: sha256(file)}]);
    expect(readReceipt(profileDir).keyless).toEqual(receipt.keyless);
  });

  it('reads a legacy overrides[persona].tts.voice pick the way VoiceModels.load() does', async() => {
    const bridge = fakeBridge({personas: ['aria', 'bob']});
    const {profileDir, cipher} = setup({bridge});
    // Pre-#468 layout: picks live in per-contact overrides, there is no voices map.
    const json = {
      defaults: {
        tts: {enabled: true, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'tts-a', apiKey: 'sk-tts', models: [], voices: []},
        stt: {enabled: true, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'stt-a', apiKey: 'sk-stt', models: [], voices: []}
      },
      overrides: {aria: {tts: {voice: 'alloy'}}, bob: {tts: {voice: ''}}, 'remote:npub1x': {tts: {voice: 'nova'}}}
    };
    writeFileSync(join(profileDir, VOICE_MODELS_FILE), cipher.encrypt(JSON.stringify(json)));
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(true);
    expect(receipt.keys.map((k) => `${k.persona}:${k.name}`)).toEqual([
      `aria:${VOICE_SECRETS.tts}`, `aria:${VOICE_SECRETS.stt}`
    ]);
    expect(bridge.secrets.map((s) => s.persona)).toEqual(['aria', 'aria']);
  });
});

describe('writeHandoverReceipt — all three files together', () => {
  it('one complete receipt covering every key original in the profile', async() => {
    const {profileDir, bridge, cipher} = setup();
    writeDecisionModel(profileDir, cipher, 'sk-jev-1');
    writeEmbeddings(profileDir, cipher, 'gemini', 'sk-gem');
    writeVoice(profileDir, cipher, {voices: {aria: 'alloy'}});
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt.complete).toBe(true);
    // Every encrypted original is covered by at least one row.
    const dm = JSON.parse(readFileSync(join(profileDir, 'decision-model.json'), 'utf8')).key;
    const em = JSON.parse(readFileSync(join(profileDir, 'embeddings.json'), 'utf8')).key;
    const voice = readFileSync(join(profileDir, VOICE_MODELS_FILE));
    for(const digest of [sha256(dm), sha256(em), sha256(voice)]) {
      expect(receipt.keys.some((k) => k.encrypted_sha256 === digest)).toBe(true);
    }
    // aria gets decision model, embeddings, tts and stt; bob the first two only.
    expect(bridge.secrets.filter((s) => s.persona === 'aria').map((s) => s.name)).toEqual([
      DECISION_MODEL_SECRET, EMBEDDINGS_GEMINI_SECRET, VOICE_SECRETS.tts, VOICE_SECRETS.stt
    ]);
    expect(bridge.secrets.filter((s) => s.persona === 'bob').map((s) => s.name)).toEqual([
      DECISION_MODEL_SECRET, EMBEDDINGS_GEMINI_SECRET
    ]);
  });

  it('an empty profile is a complete receipt with no keys', async() => {
    const {profileDir, bridge, cipher} = setup();
    const receipt = await writeHandoverReceipt({profileDir, call: bridge.call, cipher});
    expect(receipt).toEqual({version: 1, complete: true, keys: []});
    expect(readReceipt(profileDir)).toEqual(receipt);
  });
});

describe('hand-over receipt wiring in main.ts', () => {
  it('rewrites the receipt after every settings-screen key change', () => {
    const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    // Decision Model and Embeddings saves bypass desktop:phantombot:call.
    // Unconditional: save() can fail AFTER writing the file (personas.list failed).
    expect(main).toMatch(/const result = await ensureDecisionModel\(\)\.save\(input\);\n[^]*?scheduleHandover\(\);\n  return result;/);
    expect(main).toMatch(/const result = await ensureEmbeddings\(\)\.save\(input\);\n[^]*?scheduleHandover\(\);\n  return result;/);
    // Voice save and Voice ID pick persist voice-models.enc; unconditional
    // because save() can fail after rewriting the file.
    expect(main).toContain("if(method === 'save' || method === 'setContact') scheduleHandover();");
    expect(main).not.toContain("result.ok && (method === 'save'");
    // Persona key/persona calls may land before a late failure too.
    expect(main).toContain('if(HANDOVER_TRIGGERS.has(request.method)) scheduleHandover();');
    expect(main).not.toContain('result.ok && HANDOVER_TRIGGERS');
    // Platform-model follow and adoption also rewrite keys.
    expect(main).toContain('if(touched) scheduleHandover();');
    expect(main).toContain(').then(() => scheduleHandover()), 45_000)');
  });
});

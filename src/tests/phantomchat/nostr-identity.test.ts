import {describe, it, expect} from 'vitest';
import {
  generateNostrIdentity,
  importFromMnemonic,
  importFromNsec,
  importFromStored,
  importStoredAccount,
  validateMnemonic,
  npubEncode,
  nsecEncode,
  decodePubkey
} from '@lib/phantomchat/nostr-identity';

describe('nostr-identity', () => {
  describe('NIP-06 test vector', () => {
    const testMnemonic = 'leader monkey parrot ring guide accident before fence cannon height naive bean';
    const expectedPrivkeyHex = '7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a';
    const expectedPubkeyHex = '17162c921dc4d2518f9a101db33695df1afb56ab82f5ff3e5da6eec3ca5cd917';

    it('derives correct private key from test vector mnemonic', () => {
      const identity = importFromMnemonic(testMnemonic);
      expect(identity.privateKey).toBe(expectedPrivkeyHex);
    });

    it('derives correct public key from test vector mnemonic', () => {
      const identity = importFromMnemonic(testMnemonic);
      expect(identity.publicKey).toBe(expectedPubkeyHex);
    });
  });

  describe('generateNostrIdentity', () => {
    it('returns object with mnemonic, privateKey, publicKey, npub, nsec', () => {
      const identity = generateNostrIdentity();
      expect(identity).toHaveProperty('mnemonic');
      expect(identity).toHaveProperty('privateKey');
      expect(identity).toHaveProperty('publicKey');
      expect(identity).toHaveProperty('npub');
      expect(identity).toHaveProperty('nsec');
    });

    it('generates valid 12-word mnemonic', () => {
      const identity = generateNostrIdentity();
      const words = identity.mnemonic.split(' ');
      expect(words.length).toBe(12);
    });

    it('generates npub starting with npub1', () => {
      const identity = generateNostrIdentity();
      expect(identity.npub.startsWith('npub1')).toBe(true);
    });

    it('generates nsec starting with nsec1', () => {
      const identity = generateNostrIdentity();
      expect(identity.nsec.startsWith('nsec1')).toBe(true);
    });

    it('generates different identities each call', () => {
      const a = generateNostrIdentity();
      const b = generateNostrIdentity();
      expect(a.privateKey).not.toBe(b.privateKey);
    });
  });

  describe('importFromMnemonic', () => {
    it('returns same structure as generateNostrIdentity', () => {
      const identity = importFromMnemonic('leader monkey parrot ring guide accident before fence cannon height naive bean');
      expect(identity).toHaveProperty('mnemonic');
      expect(identity).toHaveProperty('privateKey');
      expect(identity).toHaveProperty('publicKey');
      expect(identity).toHaveProperty('npub');
      expect(identity).toHaveProperty('nsec');
    });

    it('throws on invalid mnemonic', () => {
      expect(() => importFromMnemonic('invalid words that are not a real mnemonic phrase at all')).toThrow();
    });
  });

  describe('validateMnemonic', () => {
    it('returns true for valid mnemonic', () => {
      expect(validateMnemonic('leader monkey parrot ring guide accident before fence cannon height naive bean')).toBe(true);
    });

    it('returns false for invalid mnemonic', () => {
      expect(validateMnemonic('foo bar baz')).toBe(false);
    });
  });

  describe('npubEncode', () => {
    it('returns string starting with npub1', () => {
      const result = npubEncode('17162c921dc4d2518f9a101db33695df1afb56ab82f5ff3e5da6eec3ca5cd917');
      expect(result.startsWith('npub1')).toBe(true);
    });
  });

  describe('nsecEncode', () => {
    it('returns string starting with nsec1', () => {
      const {hexToBytes} = require('nostr-tools/utils');
      const privBytes = hexToBytes('7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a');
      const result = nsecEncode(privBytes);
      expect(result.startsWith('nsec1')).toBe(true);
    });
  });

  describe('decodePubkey', () => {
    it('returns hex when given hex', () => {
      const hex = '17162c921dc4d2518f9a101db33695df1afb56ab82f5ff3e5da6eec3ca5cd917';
      expect(decodePubkey(hex)).toBe(hex);
    });

    it('returns hex when given npub', () => {
      const hex = '17162c921dc4d2518f9a101db33695df1afb56ab82f5ff3e5da6eec3ca5cd917';
      const npub = npubEncode(hex);
      expect(decodePubkey(npub)).toBe(hex);
    });
  });
});

describe('importFromNsec (0xchat key portability)', () => {
  const testMnemonic = 'leader monkey parrot ring guide accident before fence cannon height naive bean';
  const expectedPrivkeyHex = '7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a';
  const expectedPubkeyHex = '17162c921dc4d2518f9a101db33695df1afb56ab82f5ff3e5da6eec3ca5cd917';

  it('round-trips an nsec to the same keypair', () => {
    const fromMnemonic = importFromMnemonic(testMnemonic);
    const fromNsec = importFromNsec(fromMnemonic.nsec);
    expect(fromNsec.privateKey).toBe(expectedPrivkeyHex);
    expect(fromNsec.publicKey).toBe(expectedPubkeyHex);
    expect(fromNsec.npub).toBe(fromMnemonic.npub);
    expect(fromNsec.nsec).toBe(fromMnemonic.nsec);
  });

  it('has no mnemonic (a raw key has no recovery phrase)', () => {
    const id = importFromNsec(importFromMnemonic(testMnemonic).nsec);
    expect(id.mnemonic).toBe('');
  });

  it('accepts a 64-char hex secret key', () => {
    const id = importFromNsec(expectedPrivkeyHex);
    expect(id.publicKey).toBe(expectedPubkeyHex);
  });

  it('rejects garbage / wrong key type', () => {
    expect(() => importFromNsec('not-a-key')).toThrow();
    expect(() => importFromNsec('npub1xxxx')).toThrow();
    expect(() => importFromNsec('')).toThrow();
  });
});

describe('importFromStored (reload from key-storage)', () => {
  const testMnemonic = 'leader monkey parrot ring guide accident before fence cannon height naive bean';
  const expectedPrivkeyHex = '7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a';

  it('reconstructs a generated account from its stored seed', () => {
    const {seed, nsec} = {seed: testMnemonic, nsec: importFromMnemonic(testMnemonic).nsec};
    const id = importFromStored({seed, nsec});
    expect(id.privateKey).toBe(expectedPrivkeyHex);
  });

  it('reconstructs an nsec-imported account whose stored seed is empty', () => {
    // An account adopted via nsec has no mnemonic — key-storage persists
    // {seed: '', nsec: 'nsec1…'}. This is the regression: routing through
    // importFromMnemonic('') threw "Invalid mnemonic phrase".
    const nsec = importFromMnemonic(testMnemonic).nsec;
    const id = importFromStored({seed: '', nsec});
    expect(id.privateKey).toBe(expectedPrivkeyHex);
    expect(id.mnemonic).toBe('');
  });

  it('treats a whitespace-only seed as no seed and falls back to nsec', () => {
    const nsec = importFromMnemonic(testMnemonic).nsec;
    const id = importFromStored({seed: '   ', nsec});
    expect(id.privateKey).toBe(expectedPrivkeyHex);
  });

  it('throws when neither seed nor nsec is present', () => {
    expect(() => importFromStored({seed: '', nsec: ''})).toThrow();
    expect(() => importFromStored({})).toThrow();
  });
});

describe('importStoredAccount (load without PBKDF2)', () => {
  const testMnemonic = 'leader monkey parrot ring guide accident before fence cannon height naive bean';
  const expectedPrivkeyHex = '7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a';
  const account = importFromMnemonic(testMnemonic);
  const other = generateNostrIdentity();

  it('boots a generated account from its nsec when it reproduces the account npub', () => {
    const id = importStoredAccount({seed: testMnemonic, nsec: account.nsec}, account.npub);
    expect(id.privateKey).toBe(expectedPrivkeyHex);
    expect(id.publicKey).toBe(account.publicKey);
    expect(id.npub).toBe(account.npub);
    expect(id.nsec).toBe(account.nsec);
    // Same shape as the seed route: the mnemonic is still the stored seed.
    expect(id.mnemonic).toBe(testMnemonic);
    expect(id).toEqual(importFromStored({seed: testMnemonic, nsec: account.nsec}));
  });

  it('takes the seed route when the nsec does not belong to the account', () => {
    // A record whose nsec disagrees with its own npub: the seed decides, as
    // importFromStored always did.
    const id = importStoredAccount({seed: testMnemonic, nsec: other.nsec}, account.npub);
    expect(id.privateKey).toBe(expectedPrivkeyHex);
  });

  it('takes the seed route when the nsec is missing or unreadable', () => {
    expect(importStoredAccount({seed: testMnemonic, nsec: ''}, account.npub).privateKey).toBe(expectedPrivkeyHex);
    expect(importStoredAccount({seed: testMnemonic, nsec: 'nsec1garbage'}, account.npub).privateKey).toBe(expectedPrivkeyHex);
    expect(importStoredAccount({seed: testMnemonic}, account.npub).privateKey).toBe(expectedPrivkeyHex);
  });

  it('takes the seed route when the record has no npub to verify against', () => {
    expect(importStoredAccount({seed: testMnemonic, nsec: other.nsec}, '').privateKey).toBe(expectedPrivkeyHex);
  });

  it('boots an nsec-imported account (no seed) like importFromStored', () => {
    const id = importStoredAccount({seed: '', nsec: account.nsec}, account.npub);
    expect(id.privateKey).toBe(expectedPrivkeyHex);
    expect(id.mnemonic).toBe('');
  });

  it('throws when neither seed nor nsec is present', () => {
    expect(() => importStoredAccount({seed: '', nsec: ''}, account.npub)).toThrow();
  });
});

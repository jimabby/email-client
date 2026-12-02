const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
test('mobile and desktop recovery encryption are interoperable, including Unicode drafts', async () => {
  const { sealRecovery, openRecovery } = await import('../../shared/recoveryBundle.ts');
  const { recoveryCrypto: desktop } = await import('../../desktop/frontend/src/lib/recoveryCrypto.ts');
  const { pbkdf2Async } = await import('@noble/hashes/pbkdf2.js');
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const { gcm } = await import('@noble/ciphers/aes.js');
  const mobile = {
    random: async size => crypto.randomBytes(size),
    derive: (password, salt) => pbkdf2Async(sha256, new TextEncoder().encode(password), salt, { c: 600000, dkLen: 32 }),
    encrypt: async (key, iv, data) => gcm(key, iv).encrypt(data),
    decrypt: async (key, iv, data) => gcm(key, iv).decrypt(data),
  };
  const data = { version: 1, id: crypto.randomUUID(), createdAt: new Date().toISOString(), backend: null,
    drafts: [{ accountEmail: 'me@example.test', subject: '回信', text: 'Private mail 🔒', pgp: { encrypt: true, sign: true } }], deviceKeys: [] };
  const password = 'portable recovery passphrase';
  assert.deepEqual(await openRecovery(await sealRecovery(data, password, desktop), password, mobile), data);
  assert.deepEqual(await openRecovery(await sealRecovery(data, password, mobile), password, desktop), data);
});

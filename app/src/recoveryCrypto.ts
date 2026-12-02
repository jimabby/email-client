import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { gcm } from '@noble/ciphers/aes.js';
import * as Crypto from 'expo-crypto';
import type { RecoveryCrypto } from '../../shared/recoveryBundle';
export const recoveryCrypto: RecoveryCrypto = {
  random: size => Crypto.getRandomBytesAsync(size),
  derive: (password, salt) => pbkdf2Async(sha256, new TextEncoder().encode(password), salt, { c: 600000, dkLen: 32 }),
  encrypt: async (key, iv, data) => gcm(key, iv).encrypt(data),
  decrypt: async (key, iv, data) => gcm(key, iv).decrypt(data),
};

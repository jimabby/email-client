export interface RecoveryData { version: 1; id: string; createdAt: string; backend: any; drafts: any[]; deviceKeys: { email: string; armored: string }[] }
export interface RecoveryCrypto {
  random: (size: number) => Promise<Uint8Array>;
  derive: (password: string, salt: Uint8Array) => Promise<unknown>;
  encrypt: (key: any, iv: Uint8Array, data: Uint8Array) => Promise<Uint8Array>;
  decrypt: (key: any, iv: Uint8Array, data: Uint8Array) => Promise<Uint8Array>;
}
const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
const bytes = (value: string) => Uint8Array.from(value.match(/../g) || [], v => parseInt(v, 16));
const MAX = 30 * 1024 * 1024;
export function validateRecovery(value: any): asserts value is RecoveryData {
  if (value?.version !== 1 || typeof value.id !== 'string' || !/^[a-f0-9-]{16,64}$/i.test(value.id) || !Array.isArray(value.drafts) || !Array.isArray(value.deviceKeys) || value.drafts.length > 1000 || value.deviceKeys.length > 200) throw new Error('Unsupported or invalid recovery contents.');
  for (const d of value.drafts) {
    if (!d || typeof d.accountEmail !== 'string' || !d.accountEmail.includes('@') || !['to', 'cc', 'bcc', 'subject', 'text', 'html'].every(k => d[k] === undefined || typeof d[k] === 'string') || (d.attachments !== undefined && !Array.isArray(d.attachments))) throw new Error('A recovered draft is invalid.');
    if (d.attachments?.some((a: any) => !a || typeof a.filename !== 'string' || typeof a.content !== 'string' || typeof a.contentType !== 'string')) throw new Error('A recovered attachment is invalid.');
    if (d.pgp && (typeof d.pgp.encrypt !== 'boolean' || (d.pgp.sign !== undefined && typeof d.pgp.sign !== 'boolean'))) throw new Error('Invalid draft protection settings.');
  }
  for (const k of value.deviceKeys) if (!k || typeof k.email !== 'string' || typeof k.armored !== 'string' || k.armored.length > 1000000) throw new Error('Invalid device key.');
}
export async function sealRecovery(data: RecoveryData, password: string, crypto: RecoveryCrypto): Promise<string> {
  if (password.length < 12) throw new Error('Use a recovery passphrase of at least 12 characters.');
  validateRecovery(data);
  const plain = new TextEncoder().encode(JSON.stringify(data));
  if (plain.length > MAX) throw new Error('Recovery bundle exceeds 30 MB. Export large drafts separately.');
  const salt = await crypto.random(16); const iv = await crypto.random(12);
  const key = await crypto.derive(password, salt);
  return JSON.stringify({ format: 'hermes-encrypted-recovery', version: 1, kdf: 'PBKDF2-SHA256', iterations: 600000, cipher: 'AES-256-GCM', salt: hex(salt), iv: hex(iv), data: hex(await crypto.encrypt(key, iv, plain)) });
}
export async function openRecovery(text: string, password: string, crypto: RecoveryCrypto): Promise<RecoveryData> {
  if (text.length > MAX * 2 + 1024) throw new Error('Recovery file is too large.');
  const sealed = JSON.parse(text);
  if (sealed.format !== 'hermes-encrypted-recovery' || sealed.version !== 1 || sealed.kdf !== 'PBKDF2-SHA256' || sealed.iterations !== 600000 || sealed.cipher !== 'AES-256-GCM' || !/^[a-f0-9]{32}$/.test(sealed.salt) || !/^[a-f0-9]{24}$/.test(sealed.iv) || typeof sealed.data !== 'string' || sealed.data.length % 2 || !/^[a-f0-9]{32,}$/.test(sealed.data)) throw new Error('Unsupported or damaged recovery file.');
  let plain;
  try { plain = await crypto.decrypt(await crypto.derive(password, bytes(sealed.salt)), bytes(sealed.iv), bytes(sealed.data)); }
  catch { throw new Error('Wrong passphrase or damaged recovery file. Nothing was restored.'); }
  const value = JSON.parse(new TextDecoder().decode(plain)); validateRecovery(value); return value;
}

const crypto = require('crypto');
const openpgp = require('openpgp');
const store = require('../store');
const settings = require('./settingsTransferService');
function snapshot() {
  const accounts = store.getAccounts().map(a => ({ id: a.id, email: a.email }));
  return { version: 1, settings: settings.snapshot(), keys: store.getPgpKeys(),
    accounts, drafts: require('./sharedDraftService').list().map(d => ({ ...d, accountEmail: accounts.find(a => a.id === d.accountId)?.email })) };
}
async function validate(data) {
  if (data?.version !== 1 || data.settings?.format !== 'hermes-settings' || data.settings.version !== 1 || !data.keys?.identities || !data.keys?.contacts) throw new Error('Invalid server recovery data.');
  settings.validate(data.settings);
  for (const group of ['identities', 'contacts']) {
    if (Object.keys(data.keys[group]).length > 200) throw new Error('Too many keys.');
    for (const [email, entry] of Object.entries(data.keys[group])) {
      if (!/^[^\s@]+@[^\s@]+$/.test(email) || typeof entry.publicKey !== 'string' || entry.publicKey.length > 1000000) throw new Error('Invalid recovery key.');
      const key = await openpgp.readKey({ armoredKey: entry.publicKey });
      if (!require('./pgpService')._internals.emailsOf(key).includes(email.toLowerCase())) throw new Error('Key address does not match.');
      if (group === 'identities') {
        if (typeof entry.privateKey !== 'string' || entry.privateKey.length > 1000000) throw new Error('Invalid private key.');
        const privateKey = await openpgp.readPrivateKey({ armoredKey: entry.privateKey });
        if (privateKey.getFingerprint() !== key.getFingerprint()) throw new Error('Public and private key fingerprints differ.');
      }
    }
  }
  const digest = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const existing = store.getPgpKeys();
  return { digest, identities: Object.keys(data.keys.identities).length, contacts: Object.keys(data.keys.contacts).length,
    existingKeys: Object.keys(data.keys.identities).filter(k => existing.identities[k]).length,
    rules: data.settings.rules?.length || 0, templates: data.settings.templates?.length || 0 };
}
async function restore(data, confirmation) {
  const preview = await validate(data);
  if (confirmation !== preview.digest) throw new Error('Preview this recovery bundle before restoring.');
  const prior = snapshot();
  const keys = store.getPgpKeys();
  for (const group of ['identities', 'contacts']) for (const [email, entry] of Object.entries(data.keys[group])) {
    if (!keys[group][email]) keys[group][email] = { publicKey: entry.publicKey, ...(group === 'identities' ? { privateKey: entry.privateKey, locked: !(await openpgp.readPrivateKey({ armoredKey: entry.privateKey })).isDecrypted() } : {}), addedAt: new Date().toISOString(), source: 'recovery' };
  }
  try {
    // Restored automation is always disabled until the user reviews it.
    const result = settings.restore({ ...data.settings, rules: (data.settings.rules || []).map(r => ({ ...r, enabled: false })) });
    store.savePgpKeys(keys);
    store.saveDigestSettings({ enabled: false });
    store.saveScreenerSettings({ enabled: false });
    store.saveAiPrivacy({ ...store.getAiPrivacy(), automaticAccounts: [], automaticReaderAccounts: [] });
    store.flush();
    return result;
  } catch (e) {
    try { settings.restore(prior.settings); store.savePgpKeys(prior.keys); } catch { /* Preserve original failure; backups remain available. */ }
    throw e;
  }
}
module.exports = { snapshot, validate, restore };

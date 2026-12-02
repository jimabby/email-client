const crypto = require('crypto');
const storage = require('./workflowStore');
const devices = require('./deviceAccessService');
const digest = code => crypto.createHash('sha256').update(String(code).replace(/\s|-/g, '').toLowerCase()).digest('hex');
function create(name, scope = 'mail') {
  if (!String(name || '').trim() || !['mail', 'read', 'full'].includes(scope)) throw new Error('Enter a device name and valid access level.');
  const code = crypto.randomBytes(16).toString('hex');
  const expiresAt = Date.now() + 5 * 60000;
  storage.update(s => {
    s.pairing ||= {};
    for (const [key, item] of Object.entries(s.pairing)) if (item.expiresAt < Date.now()) delete s.pairing[key];
    if (Object.keys(s.pairing).length >= 20) throw new Error('Too many active pairing codes. Wait five minutes.');
    s.pairing[digest(code)] = { name: String(name).trim().slice(0, 80), scope, expiresAt };
  });
  return { code: code.match(/.{4}/g).join('-'), expiresAt: new Date(expiresAt).toISOString() };
}
function redeem(code) {
  const key = digest(code);
  const item = storage.read().pairing?.[key];
  if (!item || item.expiresAt < Date.now()) throw new Error('Pairing code is invalid or expired.');
  storage.update(s => { delete s.pairing[key]; }); // single use, including concurrent requests
  return devices.create(item.name, item.scope);
}
module.exports = { create, redeem };

const crypto = require('crypto');
const store = require('../store');
const { SCOPES, normalizeScope } = require('../middleware/deviceScope');
const events = new (require('events').EventEmitter)();
// A token nobody has used for this long is probably on a phone that was
// replaced, sold, or lost. It is flagged so it can be revoked.
const STALE_MS = 90 * 24 * 60 * 60 * 1000;

function isStale(device, now = Date.now()) {
  if (device.revokedAt) return false;
  const last = Date.parse(device.lastUsedAt || device.createdAt || '') || 0;
  return now - last > STALE_MS;
}

function list(now = Date.now()) {
  return store.getAccessDevices().map(({ hash, ...device }) => ({ ...device, scope: normalizeScope(device.scope), stale: isStale(device, now) }));
}
function create(name, scope = 'full') {
  if (!String(name || '').trim()) throw new Error('Device name is required');
  if (!SCOPES.includes(scope)) throw new Error(`Access must be one of: ${SCOPES.join(', ')}`);
  const token = 'hermes_' + crypto.randomBytes(32).toString('hex');
  const device = { id: crypto.randomUUID(), name: String(name).trim().slice(0, 80), createdAt: new Date().toISOString(), scope, hash: crypto.createHash('sha256').update(token).digest('hex') };
  store.saveAccessDevices([...store.getAccessDevices(), device]);
  const { hash, ...publicDevice } = device;
  return { ...publicDevice, token };
}
function authenticate(token) {
  if (typeof token !== 'string' || !token.startsWith('hermes_')) return null;
  const hash = crypto.createHash('sha256').update(token).digest();
  return store.getAccessDevices().find(d => !d.revokedAt && crypto.timingSafeEqual(Buffer.from(d.hash, 'hex'), hash)) || null;
}
// Last use is written at most every few minutes per device — a phone polling
// the API must not rewrite the state file on every request — and at once
// when the address or client changes, since that is what someone reviewing
// the list wants to notice.
const WRITE_EVERY_MS = 5 * 60 * 1000;
const lastWritten = new Map(); // id -> ms

function recordUse(id, { ip, userAgent } = {}, now = Date.now()) {
  const devices = store.getAccessDevices();
  const device = devices.find(d => d.id === id);
  if (!device) return;
  const address = String(ip || '').replace(/^::ffff:/, '').slice(0, 64) || null;
  const client = String(userAgent || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 160) || null;
  const changed = device.lastIp !== address || device.lastUserAgent !== client;
  if (!changed && now - (lastWritten.get(id) || 0) < WRITE_EVERY_MS) return;
  lastWritten.set(id, now);
  store.saveAccessDevices(devices.map(d => d.id === id
    ? { ...d, lastUsedAt: new Date(now).toISOString(), lastIp: address, lastUserAgent: client }
    : d));
}

function revoke(id) {
  const devices = store.getAccessDevices();
  if (!devices.some(d => d.id === id)) throw new Error('Device not found');
  store.saveAccessDevices(devices.map(d => d.id === id ? { ...d, revokedAt: new Date().toISOString() } : d));
  for (const device of store.getDevices()) if (device.accessDeviceId === id) store.removeDevice(device.token);
  events.emit('revoke', id);
}
module.exports = { list, create, authenticate, revoke, recordUse, isStale, events, _internals: { lastWritten, STALE_MS } };

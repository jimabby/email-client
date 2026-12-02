const https = require('https');
const http = require('http');
const crypto = require('crypto');
const storage = require('./workflowStore');
const enabled = () => process.env.HERMES_DESKTOP_SHELL === '1';
const config = () => enabled() ? storage.read().connection : null;
function normalize(value) {
  const url = new URL(String(value));
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Use the server origin only, for example https://mail.example.com.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('Shared servers require HTTPS.');
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.port === String(process.env.PORT || 3001)) throw new Error('This is the local Hermes server. Choose local mode instead.');
  return url.origin;
}
function status() { const c = config(); return { available: enabled(), mode: c ? 'remote' : 'local', url: c?.url || '', scope: c?.scope || 'admin' }; }
function storageScope() { return config()?.storageScope || ''; }
async function connect({ url, code, token }) {
  if (!enabled()) throw new Error('Connection switching is available in the desktop app.');
  const origin = normalize(url);
  let credential = String(token || '').trim();
  if (code) {
    const response = await fetch(origin + '/api/pair/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(15000), redirect: 'error' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Pairing failed.');
    credential = result.token;
  }
  if (!credential || /[\r\n]/.test(credential)) throw new Error('Enter a pairing code or device token.');
  const response = await fetch(origin + '/api/auth-check', { headers: { Authorization: `Bearer ${credential}` }, signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new Error('The shared server rejected this credential.');
  const result = await response.json();
  if (result.authenticated !== true) throw new Error('The address is not an authenticated Hermes server.');
  storage.update(s => { s.connection = { url: origin, token: credential, scope: result.scope,
    storageScope: crypto.createHash('sha256').update(origin + '\n' + credential).digest('hex').slice(0, 24) }; });
  return status();
}
function disconnect() { storage.update(s => { delete s.connection; }); return status(); }
function proxy(req, res, next) {
  const c = config();
  if (/^\/(connection(?:\/|$)|health$)/i.test(req.path)) return next();
  const binding = req.get('X-Hermes-Connection') || req.query.connection;
  const ticket = /^\/emails\/(attachment-ticket|export-ticket)\//.test(req.path);
  if (enabled() && !ticket && ((c && binding !== c.storageScope) || (!c && binding && binding !== 'local'))) return res.status(409).json({ error: 'The desktop connection changed. Keep any draft open, then reload to use the current connection.' });
  if (!c) return next();
  const target = new URL(c.url + req.originalUrl);
  // The local session token must never leave this computer.
  target.searchParams.delete('access_token');
  target.searchParams.delete('connection');
  const headers = { Authorization: `Bearer ${c.token}` };
  for (const name of ['content-type', 'x-hermes-action-id', 'x-hermes-action-created']) if (req.get(name)) headers[name] = req.get(name);
  const request = (target.protocol === 'https:' ? https : http).request(target, { method: req.method, headers }, response => {
    res.status(response.statusCode);
    for (const name of ['content-type', 'content-disposition', 'cache-control']) if (response.headers[name]) res.set(name, response.headers[name]);
    response.pipe(res);
  });
  request.setTimeout(180000, () => request.destroy(new Error('Shared server timed out.')));
  request.on('error', () => { if (!res.headersSent) res.status(502).json({ error: 'Shared server is unavailable. Saved drafts and queued actions remain on this device.' }); else res.destroy(); });
  res.on('close', () => request.destroy());
  if (req.body && Object.keys(req.body).length) request.end(JSON.stringify(req.body));
  else if (['GET', 'HEAD'].includes(req.method) || req.readableEnded) request.end();
  else req.pipe(request);
}
module.exports = { status, connect, disconnect, proxy, storageScope, normalize };

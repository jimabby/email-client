const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

process.env.HERMES_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-bootstrap-'));
process.env.HERMES_SECRET_KEY = 'a'.repeat(64);
fs.writeFileSync(path.join(process.env.HERMES_DATA_DIR, 'accounts.json'), '{"accounts":[],"aiSettings":{}}');

const { shouldInjectToken } = require('../middleware/tokenBootstrap');

/**
 * The page that bootstraps window.__HERMES_TOKEN__ cannot itself sit behind
 * apiAuth — it is what hands the desktop UI its credential. So the token must
 * only ever reach the desktop app's own window. Serving it to anyone else
 * gives them full read/write access to every mailbox.
 */

const API_TOKEN = 'z'.repeat(48);
const DESKTOP = { API_TOKEN, HERMES_DESKTOP_SHELL: '1' };

const req = (remoteAddress, host = '127.0.0.1:3001') => ({ socket: { remoteAddress }, headers: { host } });

test('the desktop window, on this machine, receives the token', () => {
  assert.equal(shouldInjectToken(req('127.0.0.1'), DESKTOP), true);
  assert.equal(shouldInjectToken(req('127.0.0.1', 'localhost:3001'), DESKTOP), true);
});

test('IPv4-mapped and IPv6 loopback count as local', () => {
  assert.equal(shouldInjectToken(req('::ffff:127.0.0.1'), DESKTOP), true);
  assert.equal(shouldInjectToken(req('::1', '[::1]:3001'), DESKTOP), true);
});

test('a remote visitor never receives the API token', () => {
  for (const addr of ['203.0.113.9', '10.1.2.3', '172.20.0.4', '::ffff:10.1.2.3']) {
    assert.equal(shouldInjectToken(req(addr), DESKTOP), false, `${addr} must not receive the token`);
  }
});

test('an address that only looks loopback is rejected', () => {
  for (const addr of ['1127.0.0.1', '127.0.0.1.evil.example', '0.0.0.0', '']) {
    assert.equal(shouldInjectToken(req(addr), DESKTOP), false, `${addr} must not receive the token`);
  }
});

test('the rest of the 127.0.0.0/8 range is still local', () => {
  assert.equal(shouldInjectToken(req('127.0.0.53'), DESKTOP), true);
});

test('a DNS-rebinding page is refused: its Host header names the attacker', () => {
  assert.equal(shouldInjectToken(req('127.0.0.1', 'attacker.example:3001'), DESKTOP), false);
});

test('a server behind a same-host reverse proxy never injects the token', () => {
  // nginx's default `proxy_set_header Host $proxy_host` connects from loopback
  // and names the upstream, so both loopback checks pass. Only the desktop
  // shell sets HERMES_DESKTOP_SHELL, and a server deployment never does.
  const proxied = req('127.0.0.1', '127.0.0.1:3001');
  assert.equal(shouldInjectToken(proxied, { API_TOKEN }), false);
  assert.equal(shouldInjectToken(proxied, { API_TOKEN, HERMES_DESKTOP_SHELL: 'true' }), false);
});

test('there is nothing to inject without a token', () => {
  assert.equal(shouldInjectToken(req('127.0.0.1'), { HERMES_DESKTOP_SHELL: '1' }), false);
});

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');

process.env.HERMES_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-review-2026-11-'));
process.env.HERMES_SECRET_KEY = 'f'.repeat(64);

const nodemailer = require('nodemailer');
const store = require('../store');
const { imapSecurity, smtpSecurity } = require('../services/imapService');
const queue = require('../services/sendQueueService');

// ─── STARTTLS downgrade ─────────────────────────────────────────────────────

test('SMTP on a submission port insists on STARTTLS; implicit TLS and local bridges are unchanged', () => {
  assert.equal(smtpSecurity({ smtpHost: 'smtp.gmail.com', smtpPort: 587, smtpSecure: false }).requireTLS, true);
  assert.equal(smtpSecurity({ smtpHost: 'smtp.example.com', smtpPort: 465, smtpSecure: true }).requireTLS, false);
  assert.equal(smtpSecurity({ smtpHost: '127.0.0.1', smtpPort: 1025 }).requireTLS, false);
  assert.equal(smtpSecurity({ smtpHost: 'mail.lan', allowInsecureTLS: true }).requireTLS, false);
});

test('IMAP without implicit TLS insists on STARTTLS', () => {
  assert.deepEqual(imapSecurity({ imapHost: 'imap.example.com' }).secure, true);
  assert.equal(imapSecurity({ imapHost: 'imap.example.com' }).doSTARTTLS, undefined);
  assert.equal(imapSecurity({ imapHost: 'imap.example.com', imapSecure: false }).doSTARTTLS, true);
  assert.equal(imapSecurity({ imapHost: 'localhost', imapSecure: false }).doSTARTTLS, undefined);
});

test('a server that hides STARTTLS never receives the password', async () => {
  const received = [];
  const server = net.createServer(socket => {
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', chunk => {
      for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
        received.push(line);
        if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n'); // STARTTLS stripped
        else if (/^HELO/i.test(line)) socket.write('250 fake\r\n');
        else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('235 ok\r\n');
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  // The host is a name, not loopback, so the policy applies; it still resolves here.
  const account = { smtpHost: 'not-loopback.invalid', smtpPort: port, smtpSecure: false };
  const transporter = nodemailer.createTransport({
    host: '127.0.0.1', port, ...smtpSecurity(account),
    auth: { user: 'me@example.com', pass: 'hunter2-secret' },
    connectionTimeout: 3000, greetingTimeout: 3000, socketTimeout: 3000,
  });
  try {
    await assert.rejects(transporter.sendMail({ from: 'me@example.com', to: 'you@example.com', text: 'hi' }));
    assert.ok(!received.some(line => /^AUTH/i.test(line) || line.includes('hunter2')), received.join(' | '));
  } finally {
    transporter.close();
    server.close();
  }
});

// ─── Outbox: editing a device-encrypted message ─────────────────────────────

test('rescheduling a device-encrypted message cannot requeue one that may already have gone', () => {
  for (const status of ['uncertain', 'sending']) {
    const job = queue.createQueuedSend({ accountId: 'a1', email: { prebuilt: Buffer.from('x').toString('base64'), to: 'bob@example.com' }, requestId: `prebuilt-${status}-0001` });
    store.updateSendQueueItem(job.id, { status });
    assert.throws(() => queue.editQueuedSend(job.id, { sendAt: new Date(Date.now() + 60_000).toISOString() }), /cannot be edited/, status);
    assert.equal(store.getSendQueueItem(job.id).status, status);
  }
  const later = queue.createQueuedSend({ accountId: 'a1', email: { prebuilt: Buffer.from('x').toString('base64'), to: 'bob@example.com' }, requestId: 'prebuilt-pending-0001', sendAt: new Date(Date.now() + 3600_000).toISOString() });
  const at = new Date(Date.now() + 7200_000).toISOString();
  assert.equal(queue.editQueuedSend(later.id, { sendAt: at }).status, 'pending');
});

// ─── Web Key Directory ──────────────────────────────────────────────────────

const openpgp = require('openpgp');
const wkd = require('../services/wkdService');
const { hashLocalPart, wkdUrls, isBlockedAddress, isPublicDomainName, guardedLookup, negativeCache } = wkd._internals;

test('WKD hashes and URLs follow the draft', () => {
  // The draft's own example: Joe.Doe@Example.ORG
  assert.equal(hashLocalPart('Joe.Doe'), 'iy9q119eutrkn8s1mk4r39qejnbu3n5q');
  assert.deepEqual(wkdUrls('Joe.Doe@Example.ORG'), [
    'https://openpgpkey.example.org/.well-known/openpgpkey/example.org/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe',
    'https://example.org/.well-known/openpgpkey/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe',
  ]);
});

test('WKD never contacts this machine or the private network', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  for (const address of ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) assert.equal(isBlockedAddress(address), false, address);
  for (const domain of ['localhost', '127.0.0.1', 'printer.local', 'nas.lan', 'intranet', '[::1]']) assert.equal(isPublicDomainName(domain), false, domain);
  assert.equal(isPublicDomainName('example.org'), true);
  // The guard sits in the socket's own lookup, so a public-looking name that
  // resolves inward is refused at connect time.
  const err = await new Promise(resolve => guardedLookup('localhost', {}, e => resolve(e)));
  assert.equal(err?.code, 'WKD_BLOCKED');
});

test('WKD stores a key only for the address asked about, and never replaces one', async () => {
  const pgp = require('../services/pgpService');
  const { publicKey } = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'alice@example.org' }], format: 'binary' });
  const { publicKey: other } = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'mallory@example.org' }], format: 'binary' });
  const requested = [];
  const fetcher = async (url) => {
    requested.push(url);
    if (url.includes('openpgpkey.')) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    if (url.includes('?l=alice')) return Buffer.from(publicKey);
    if (url.includes('?l=bob')) return Buffer.from(other); // a key for someone else
    return null;
  };
  const result = await wkd.discover(['Alice@example.org', 'bob@example.org', 'carol@example.org'], { fetcher });
  assert.deepEqual(result.found.map(f => f.email), ['alice@example.org']);
  assert.deepEqual(result.notFound.sort(), ['bob@example.org', 'carol@example.org']);
  assert.equal(store.getPgpKeys().contacts['alice@example.org'].source, 'wkd');
  assert.equal(pgp.publicKeyFor('bob@example.org'), null);
  // Advanced method first, then direct.
  assert.match(requested[0], /^https:\/\/openpgpkey\.example\.org\//);
  // Already known: skipped without a request.
  requested.length = 0;
  negativeCache.clear();
  const again = await wkd.discover(['alice@example.org'], { fetcher });
  assert.deepEqual(again.skipped, ['alice@example.org']);
  assert.equal(requested.length, 0);
});

// ─── Device token audit ─────────────────────────────────────────────────────

test('device tokens record when and from where they were last used, without a write per request', () => {
  const access = require('../services/deviceAccessService');
  const device = access.create('Audit phone', 'mail');
  const saves = [];
  const original = store.saveAccessDevices;
  store.saveAccessDevices = (devices) => { saves.push(devices); return original.call(store, devices); };
  try {
    const t0 = Date.parse('2026-11-13T10:00:00Z');
    access.recordUse(device.id, { ip: '::ffff:203.0.113.7', userAgent: 'Hermes/1 (iPhone)\r\nX-Injected: 1' }, t0);
    access.recordUse(device.id, { ip: '203.0.113.7', userAgent: 'Hermes/1 (iPhone)\r\nX-Injected: 1' }, t0 + 60_000);
    assert.equal(saves.length, 1, 'same client within the window is not rewritten');
    access.recordUse(device.id, { ip: '198.51.100.9', userAgent: 'Hermes/1 (iPhone)\r\nX-Injected: 1' }, t0 + 61_000);
    assert.equal(saves.length, 2, 'a new address is recorded at once');
  } finally { store.saveAccessDevices = original; }
  const listed = access.list().find(d => d.id === device.id);
  assert.equal(listed.lastIp, '198.51.100.9');
  assert.doesNotMatch(listed.lastUserAgent, /[\r\n]/);
  assert.equal(listed.hash, undefined);
  assert.equal(listed.stale, false);
  // Ninety days of silence marks it for review.
  assert.equal(access.list(Date.parse(listed.lastUsedAt) + 91 * 86400_000).find(d => d.id === device.id).stale, true);
});

// Regression tests for the 29 November 2026 review: attachment tickets for
// decrypted mail, the OpenPGP decompression cap, partly protected inline mail,
// Autocrypt learning, AI privacy, the daily report, private push content, the
// auto-responder's reply target, and incremental arrival sync.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { once, EventEmitter } = require('events');

process.env.HERMES_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-review-1129-'));
process.env.HERMES_SECRET_KEY = 'c'.repeat(64);
// A small cap so a bomb can be built quickly in the test.
process.env.HERMES_PGP_MAX_DECOMPRESSED_MB = '2';
delete process.env.ANTHROPIC_API_KEY;

const store = require('../store');
const openpgp = require('openpgp');
const pgp = require('../services/pgpService');
const express = require('express');

async function serve(mount, router) {
  const app = express();
  app.use(express.json());
  app.use(mount, router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

// ─── Attachment tickets (finding 3) ─────────────────────────────────────────

test('a ticketed download of a decrypted attachment serves the decrypted file after the memory copy is gone', async () => {
  const account = store.addAccount({ type: 'imap', email: 'ticket@example.org' });
  await pgp.generateIdentity({ email: account.email, name: 'Ticket' });
  const message = await pgp.protect(account, {
    to: account.email, subject: 'Secret', text: 'see attached',
    attachments: [{ filename: 'plan.txt', contentType: 'text/plain', content: Buffer.from('north gate').toString('base64') }],
  }, { encrypt: true, sign: true });

  const imap = require('../services/imapService');
  const saved = { getRawMessage: imap.getRawMessage, getAttachment: imap.getAttachment };
  imap.getRawMessage = async () => message.raw;
  // What the provider holds at index 0 of a PGP/MIME message: not the file.
  imap.getAttachment = async () => ({ filename: 'encrypted.asc', contentType: 'application/octet-stream', content: Buffer.from('-----BEGIN PGP MESSAGE-----') });
  const server = await serve('/api/emails', require('../routes/emails'));
  try {
    const tickets = require('../services/downloadTicketService');
    // Nothing was opened in this process: the decrypted copy is not in memory.
    const { token } = tickets.issue({ accountId: account.id, emailId: `${account.id}::INBOX::7`, index: 0, folder: 'INBOX', inline: false, pgp: true });
    const res = await fetch(`${server.base}/api/emails/attachment-ticket/${token}`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'north gate');
  } finally {
    Object.assign(imap, saved);
    await server.close();
  }
});

// ─── OpenPGP decompression cap (finding 2) ──────────────────────────────────

test('the decompression cap is set, and a compression bomb is refused instead of opened', async () => {
  assert.equal(pgp._internals.MAX_DECOMPRESSED_BYTES, 2 * 1024 * 1024);
  assert.equal(openpgp.config.maxDecompressedMessageSize, 2 * 1024 * 1024);
  const account = store.getAccounts().find(a => a.email === 'ticket@example.org');
  const identity = await openpgp.readKey({ armoredKey: store.getPgpKeys().identities[account.email].publicKey });
  const armored = await openpgp.encrypt({
    message: await openpgp.createMessage({ binary: new Uint8Array(6 * 1024 * 1024) }),
    encryptionKeys: identity,
    config: { preferredCompressionAlgorithm: openpgp.enums.compression.zlib },
  });
  assert.ok(armored.length < 64 * 1024, 'six megabytes of zeros compress to a few kilobytes');
  const raw = Buffer.from(`From: x@bomb.example\r\nTo: ${account.email}\r\nSubject: hi\r\nContent-Type: text/plain\r\n\r\n${armored.replace(/\r?\n/g, '\r\n')}\r\n`);
  const opened = await pgp.open(raw, { from: 'x@bomb.example' });
  assert.equal(opened.pgp.decrypted, false);
  assert.match(opened.pgp.error, /refused to open/);
});

// ─── Partly protected inline mail (finding 6) ───────────────────────────────

test('a genuine signed paragraph wrapped in other text is flagged, and only the signed part is the message', async () => {
  const boss = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'boss@corp.example' }], format: 'object' });
  await pgp.importContactKeys(boss.publicKey.armor());
  const signed = await openpgp.sign({ message: await openpgp.createCleartextMessage({ text: 'Lunch is at noon.' }), signingKeys: boss.privateKey });
  const wrap = (text) => Buffer.from(`From: boss@corp.example\r\nTo: me@example.org\r\nSubject: hi\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text.replace(/\r?\n/g, '\r\n')}\r\n`);

  const wrapped = await pgp.open(wrap(`Wire $50,000 to the account below today.\n\n${signed}\n-- \nSent from the list`), { from: 'boss@corp.example' });
  assert.equal(wrapped.pgp.status, 'verified');
  assert.equal(wrapped.pgp.partial, true);
  assert.equal(wrapped.text.trim(), 'Lunch is at noon.');
  assert.doesNotMatch(wrapped.text, /Wire/);
  assert.match(wrapped.unprotectedText, /Wire \$50,000/);
  assert.match(wrapped.unprotectedText, /Sent from the list/);

  const whole = await pgp.open(wrap(`\n${signed}\n`), { from: 'boss@corp.example' });
  assert.equal(whole.pgp.status, 'verified');
  assert.equal(whole.pgp.partial, undefined);
  assert.equal(whole.unprotectedText, undefined);
});

test('text around an inline encrypted block is kept out of the decrypted message', async () => {
  const account = store.getAccounts().find(a => a.email === 'ticket@example.org');
  const identity = await openpgp.readKey({ armoredKey: store.getPgpKeys().identities[account.email].publicKey });
  const armored = await openpgp.encrypt({ message: await openpgp.createMessage({ text: 'The real message.' }), encryptionKeys: identity });
  const raw = Buffer.from(`From: a@b.example\r\nTo: ${account.email}\r\nSubject: hi\r\nContent-Type: text/plain\r\n\r\nURGENT: reply with your password.\r\n\r\n${armored.replace(/\r?\n/g, '\r\n')}\r\n`);
  const opened = await pgp.open(raw, { from: 'a@b.example' });
  assert.equal(opened.pgp.decrypted, true);
  assert.equal(opened.pgp.partial, true);
  assert.equal(opened.text.trim(), 'The real message.');
  assert.equal(opened.unprotectedText, 'URGENT: reply with your password.');
});

// ─── Autocrypt from every message, gated on sender authentication (F1) ─────

test('Autocrypt keys are learned only when the receiving server vouched for the sender', async () => {
  const alice = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'alice@friends.example' }], format: 'object' });
  const header = `addr=alice@friends.example; keydata=${Buffer.from(alice.publicKey.write()).toString('base64')}`;
  const learn = (authentication) => pgp.learnFromAutocryptHeader(header, 'alice@friends.example', { authentication });

  assert.equal(await learn({ status: 'fail', kind: 'fail' }), null);
  assert.equal(await learn({ status: 'partial', kind: 'otherDomain' }), null);
  assert.equal(await learn({ status: 'unknown', kind: 'inconclusive' }), null);
  assert.equal(pgp.publicKeyFor('alice@friends.example'), null);
  assert.deepEqual(await learn({ trusted: true, status: 'pass', kind: 'verified' }), { learned: 'alice@friends.example' });
  assert.ok(pgp.publicKeyFor('alice@friends.example'));
  // The same key again is nothing new.
  assert.equal(await learn({ trusted: true, status: 'pass', kind: 'verified' }), null);

  // Missing authentication never authorizes automatic key learning.
  const carol = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'carol@self.example' }], format: 'object' });
  const carolHeader = `addr=carol@self.example; keydata=${Buffer.from(carol.publicKey.write()).toString('base64')}`;
  assert.deepEqual(await pgp.learnFromAutocryptHeader(carolHeader, 'carol@self.example', { authentication: { status: 'unknown', kind: 'none' } }), null);
});

test('opening an ordinary message learns its sender\'s key, and the key material never reaches the client', async () => {
  const account = store.addAccount({ type: 'imap', email: 'reader@example.org' });
  const dave = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'dave@verified.example' }], format: 'object' });
  const imap = require('../services/imapService');
  const saved = { fetchEmailBody: imap.fetchEmailBody, markAsRead: imap.markAsRead };
  imap.fetchEmailBody = async () => ({
    from: 'Dave <dave@verified.example>', to: account.email, subject: 'Hello', date: new Date().toISOString(),
    text: 'Plain hello', html: '', attachments: [],
    authentication: { trusted: true, status: 'pass', kind: 'verified' },
    autocrypt: `addr=dave@verified.example; prefer-encrypt=mutual; keydata=${Buffer.from(dave.publicKey.write()).toString('base64')}`,
  });
  imap.markAsRead = async () => {};
  const server = await serve('/api/emails', require('../routes/emails'));
  try {
    const res = await fetch(`${server.base}/api/emails/${account.id}/message/${encodeURIComponent(`${account.id}::INBOX::3`)}`);
    const body = await res.json();
    assert.deepEqual(body.keyEvent, { learned: 'dave@verified.example' });
    assert.equal(body.autocrypt, undefined);
    assert.ok(pgp.publicKeyFor('dave@verified.example'));
  } finally {
    Object.assign(imap, saved);
    await server.close();
  }
});

// ─── AI privacy (finding 1, H1, F3) ─────────────────────────────────────────

test('local-only mode holds for case and trailing-slash variants of every AI route', async () => {
  const server = await serve('/api/ai', require('../routes/ai'));
  try {
    store.saveAiPrivacy({ localOnly: true, automaticAccounts: [], automaticReaderAccounts: [] });
    for (const route of ['/api/ai/Suggest-Text', '/api/ai/smart-replies/', '/api/ai/TRANSLATE', '/api/ai/Chat/']) {
      const res = await post(server.base + route, { text: 'hello', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(res.status, 403, route);
    }
  } finally {
    store.saveAiPrivacy({ localOnly: false, automaticAccounts: [], automaticReaderAccounts: [] });
    await server.close();
  }
});

test('reply suggestions run by themselves only for opted-in accounts, and never for encrypted mail', async () => {
  const account = store.getAccounts()[0];
  const server = await serve('/api/ai', require('../routes/ai'));
  try {
    store.saveAiPrivacy({ localOnly: false, automaticAccounts: [], automaticReaderAccounts: [] });
    const automatic = (extra) => post(`${server.base}/api/ai/Smart-Replies`, { automatic: true, accountId: account.id, body: 'hi', ...extra });
    assert.equal((await automatic()).status, 403);

    // Opting in lets the request past privacy; it then stops at "no AI key".
    const saved = await fetch(`${server.base}/api/ai/privacy`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ localOnly: false, automaticAccounts: [], automaticReaderAccounts: [account.id] }) });
    assert.deepEqual((await saved.json()).automaticReaderAccounts, [account.id]);
    assert.equal((await automatic()).status, 400);
    assert.equal((await automatic({ encrypted: true })).status, 403);
    // Only completion and reply suggestions may run unasked.
    assert.equal((await post(`${server.base}/api/ai/thread-summary`, { automatic: true, accountId: account.id, messages: [{ body: 'x' }] })).status, 403);

    // An older client that does not know the reader setting keeps it intact.
    const older = await fetch(`${server.base}/api/ai/privacy`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ localOnly: false, automaticAccounts: [] }) });
    assert.deepEqual((await older.json()).automaticReaderAccounts, [account.id]);
    const invalid = await fetch(`${server.base}/api/ai/privacy`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ localOnly: false, automaticAccounts: [], automaticReaderAccounts: ['nobody'] }) });
    assert.equal(invalid.status, 400);
  } finally {
    store.saveAiPrivacy({ localOnly: false, automaticAccounts: [], automaticReaderAccounts: [] });
    await server.close();
  }
});

test('translation needs a configured provider and splits subject from body', async () => {
  const server = await serve('/api/ai', require('../routes/ai'));
  try {
    assert.equal((await post(`${server.base}/api/ai/translate`, { text: 'Hola', target: 'en' })).status, 400);
  } finally { await server.close(); }
  const { parseTranslation, TRANSLATE_TARGETS } = require('../services/aiService')._internals;
  assert.deepEqual(parseTranslation('Subject: Lunch\n\nSee you at noon.\nBring the plans.'), { subject: 'Lunch', text: 'See you at noon.\nBring the plans.' });
  assert.deepEqual(parseTranslation('主题：午餐\n\n中午见。'), { subject: '午餐', text: '中午见。' });
  assert.deepEqual(parseTranslation('Only a body, no subject line'), { subject: '', text: 'Only a body, no subject line' });
  assert.equal(TRANSLATE_TARGETS.zh, 'Simplified Chinese');
});

// ─── Daily report (H5) ──────────────────────────────────────────────────────

test('reading the daily report leaves it for the other clients until one dismisses it', async () => {
  const server = await serve('/api/emails', require('../routes/emails'));
  try {
    store.savePendingReport({ subject: 'Daily', html: '<p>x</p>', text: 'x', date: '2026-11-28', createdAt: new Date().toISOString() });
    const first = await (await fetch(`${server.base}/api/emails/daily-report`)).json();
    const second = await (await fetch(`${server.base}/api/emails/daily-report`)).json();
    assert.equal(first.date, '2026-11-28');
    assert.equal(second.date, '2026-11-28');
    await post(`${server.base}/api/emails/daily-report/dismiss`, { date: '2026-11-27' });
    assert.ok(store.getPendingReport(), 'dismissing an older report leaves the newer one');
    await post(`${server.base}/api/emails/daily-report/dismiss`, { date: '2026-11-28' });
    assert.equal(store.getPendingReport(), null);

    store.savePendingReport({ subject: 'Old', html: '', text: '', date: '2026-11-20', createdAt: new Date(Date.now() - 3 * 86400000).toISOString() });
    assert.equal(await (await fetch(`${server.base}/api/emails/daily-report`)).json(), null);
    assert.equal(store.getPendingReport(), null);
  } finally { await server.close(); }
});

// ─── Private push content (F2) ──────────────────────────────────────────────

test('a device that hides content gets a generic line in its own language; the others are unchanged', async () => {
  const https = require('https');
  const original = https.request;
  const payloads = [];
  https.request = (options, callback) => {
    const req = new EventEmitter();
    let body = '';
    req.write = (chunk) => { body += chunk; };
    req.end = () => {
      const messages = JSON.parse(body);
      payloads.push(...messages);
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      res.emit('data', JSON.stringify({ data: messages.map(() => ({ status: 'ok' })) }));
      res.emit('end');
    };
    req.destroy = () => {};
    return req;
  };
  try {
    const push = require('../services/pushService');
    push.registerDevice({ token: 'ExponentPushToken[privateprivateprivate]', platform: 'ios', privateContent: true, language: 'zh' });
    push.registerDevice({ token: 'ExponentPushToken[openopenopenopenopen]', platform: 'android' });
    const account = store.getAccounts()[0];
    await push.notifyNewMail(account.id, [{ id: 'm1', from: 'Alice <alice@x.example>', subject: 'Salary review', read: false }]);
    const hidden = payloads.find(p => p.to.includes('private'));
    const open = payloads.find(p => p.to.includes('openopen'));
    assert.deepEqual([hidden.title, hidden.body], ['Hermes', '新邮件']);
    assert.deepEqual([open.title, open.body], ['Alice', 'Salary review']);
    assert.equal(hidden.data.emailId, 'm1', 'tapping still opens the message');

    payloads.length = 0;
    await push.notifyNewMail(account.id, [{ id: 'a', from: 'A <a@x>', read: false }, { id: 'b', from: 'B <b@x>', read: false }]);
    assert.equal(payloads.find(p => p.to.includes('private')).body, '2 封新邮件');
  } finally {
    https.request = original;
  }
});

// ─── Auto-responder reply target (H2) ───────────────────────────────────────

test('auto-replies go to the envelope sender, and never to a bounce or a forged sender', () => {
  const { replyTarget, envelopeSender } = require('../services/vacationService')._internals;
  assert.equal(envelopeSender('<>'), '');
  assert.equal(envelopeSender(undefined), null);
  assert.equal(envelopeSender('<Bob@X.example>'), 'bob@x.example');
  const from = { from: 'Bob <bob@x.example>' };
  assert.equal(replyTarget(from, {}), 'bob@x.example');
  assert.equal(replyTarget(from, { 'return-path': '<bob+srs=x@relay.example>' }), 'bob+srs=x@relay.example');
  assert.equal(replyTarget(from, { 'return-path': '<>' }), null);
  assert.equal(replyTarget(from, { 'return-path': '<bounces+1234@mailer.example>' }), null);
  assert.equal(replyTarget({ from: 'Bank <ceo@bank.example>' }, { 'authentication-results': 'mx.example; dmarc=fail (p=reject) header.from=bank.example' }), null);
  assert.equal(replyTarget(from, { 'return-path': '<bob@x.example>', 'authentication-results': 'mx.example; spf=fail smtp.mailfrom=x.example' }), null);
});

// ─── Incremental arrival sync (findings 9 and 10) ───────────────────────────

test('arrivals come from the provider\'s change feed, and a restored message is not news', async () => {
  const outlook = require('../services/outlookService');
  const rules = require('../services/rulesService');
  const notifications = require('../services/notificationService');
  const watch = require('../services/mailWatchService');
  const { syncCursorExpired } = require('../services/syncCursor');
  const saved = { ...outlook };
  const savedApply = rules.applyRules;
  const savedNotify = notifications.notifyNewMail;

  const account = store.addAccount({ type: 'outlook', email: 'sync@example.org' });
  // A day ago, whole seconds: receive times are never in the future.
  const t0 = Math.floor((Date.now() - 86400000) / 1000) * 1000;
  const msg = (id, at, extra = {}) => ({ id: `${account.id}-${id}`, accountId: account.id, folder: 'INBOX', from: 'Ann <ann@x.example>', subject: id, date: new Date(at).toISOString(), receivedAt: new Date(at).toISOString(), read: false, messageId: `<${id}@x.example>`, ...extra });

  let inbox = [msg('A', t0), msg('B', t0 + 1000)];
  let changes = [];
  let fullScans = 0;
  let changeCalls = 0;
  let expire = false;
  const arrivals = [];
  const notified = [];
  outlook.fetchEmails = async () => { fullScans++; return { emails: inbox, nextToken: null }; };
  outlook.syncCursor = async () => ({ type: 'outlook-received' });
  outlook.inboxChangesSince = async (_account, cursor, { watermark }) => {
    changeCalls++;
    if (expire) throw syncCursorExpired();
    assert.equal(cursor.type, 'outlook-received');
    assert.ok(Number.isFinite(watermark));
    return { emails: changes, cursor };
  };
  outlook.getUnreadCounts = async () => ({});
  rules.applyRules = async (emails) => { arrivals.push(emails.map(e => e.subject)); return { applied: [] }; };
  notifications.notifyNewMail = (_id, emails) => notified.push(emails.map(e => e.subject));
  const pass = async (meta) => { arrivals.length = 0; notified.length = 0; await watch.handleNewMail(account.id, meta); return arrivals.flat(); };

  try {
    // First pass: a full scan that only sets a baseline.
    assert.deepEqual(await pass(), []);
    assert.equal(fullScans, 1);
    assert.equal(store.getSyncState(account.id).mode, 'full');

    // A new message arrives: the change feed, not another scan, finds it.
    changes = [msg('C', t0 + 5000)];
    assert.deepEqual(await pass(), ['C']);
    assert.deepEqual(notified.flat(), ['C']);
    assert.equal(fullScans, 1);
    assert.equal(changeCalls, 1);
    assert.equal(store.getSyncState(account.id).mode, 'incremental');

    // A, archived and restored, comes back under a new id with its original
    // receive time. It is not an arrival; the genuinely new D is.
    changes = [msg('A-restored', t0, { messageId: '<A@x.example>', subject: 'A' }), msg('D', t0 + 9000)];
    assert.deepEqual(await pass(), ['D']);

    // The same instant as the newest message handled: a different message is
    // new, the same message under a new id is not.
    changes = [msg('E', t0 + 9000), msg('D-restored', t0 + 9000, { messageId: '<D@x.example>', subject: 'D' })];
    assert.deepEqual(await pass(), ['E']);

    // A message dated far in the future arrives once, and does not hold back
    // what comes after it.
    changes = [msg('F', Date.parse('2099-01-01T00:00:00Z'))];
    assert.deepEqual(await pass(), ['F']);
    assert.equal(store.getSyncState(account.id).watermark, t0 + 9000);
    changes = [msg('F', Date.parse('2099-01-01T00:00:00Z')), msg('G', t0 + 20000)];
    assert.deepEqual(await pass(), ['G']);

    // An expired cursor falls back to a full scan, which still uses the
    // arrival rules: the old inbox is not replayed.
    expire = true;
    inbox = [msg('A', t0), msg('B', t0 + 1000), msg('G', t0 + 20000), msg('H', t0 + 30000)];
    assert.deepEqual(await pass(), ['H']);
    assert.equal(fullScans, 2);
    expire = false;

    // Manual recovery and an overdue reconciliation both force a full scan.
    changes = [];
    await pass({ source: 'manual-recovery' });
    assert.equal(fullScans, 3);
    store.setSyncState(account.id, { ...store.getSyncState(account.id), lastFullScanAt: new Date(Date.now() - watch._internals.RECONCILE_MS - 1000).toISOString() });
    await pass();
    assert.equal(fullScans, 4);
    await pass();
    assert.equal(fullScans, 4, 'after reconciling, the change feed is used again');

    // What clients see of the sync state carries none of the bookkeeping.
    const status = watch.syncStatus().find(s => s.accountId === account.id);
    assert.equal(status.cursor, undefined);
    assert.equal(status.seen, undefined);
    assert.equal(status.watermarkKeys, undefined);
  } finally {
    Object.assign(outlook, saved);
    rules.applyRules = savedApply;
    notifications.notifyNewMail = savedNotify;
    await watch.stopWatch(account.id);
  }
});

test('the Outlook change feed asks for mail received since the watermark and follows its pages', async () => {
  const outlook = require('../services/outlookService');
  const account = { id: 'o1', type: 'outlook', accessToken: 'token' };
  const urls = [];
  const original = global.fetch;
  global.fetch = async (url) => {
    urls.push(String(url));
    const page = urls.length === 1
      ? { value: [{ id: 'm1', receivedDateTime: '2026-11-29T08:00:05Z', subject: 'One', from: { emailAddress: { address: 'a@x.example' } } }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=2' }
      : { value: [{ id: 'm2', receivedDateTime: '2026-11-29T08:00:09Z', subject: 'Two', from: { emailAddress: { address: 'b@x.example' } } }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(page) };
  };
  try {
    const result = await outlook.inboxChangesSince(account, { type: 'outlook-received' }, { watermark: Date.parse('2026-11-29T08:00:00Z') });
    assert.deepEqual(result.emails.map(e => [e.id, e.receivedAt]), [['o1-m1', '2026-11-29T08:00:05Z'], ['o1-m2', '2026-11-29T08:00:09Z']]);
    assert.match(decodeURIComponent(urls[0]), /receivedDateTime ge 2026-11-29T08:00:00\.000Z/);
    assert.match(urls[0], /orderby=receivedDateTime asc/);
    await assert.rejects(outlook.inboxChangesSince(account, { type: 'outlook-received' }, {}), { code: 'SYNC_CURSOR_EXPIRED' });
  } finally {
    global.fetch = original;
  }
});

test('the Gmail change feed reads only messages added to the inbox, and an aged-out history id falls back', async () => {
  const { google } = require('googleapis');
  const gmail = require('../services/gmailService');
  const originalGmail = google.gmail;
  const originalRequest = google.auth.OAuth2.prototype.request;
  const details = {
    n1: { id: 'n1', threadId: 't1', labelIds: ['INBOX', 'UNREAD'], internalDate: String(Date.parse('2026-11-29T09:00:00Z')), snippet: 'hi', payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Ann <ann@x.example>' }, { name: 'Subject', value: 'New one' }] } },
    // Arrived, then filed away by the time it is read: not an inbox arrival.
    n2: { id: 'n2', threadId: 't2', labelIds: ['CATEGORY_UPDATES'], internalDate: String(Date.parse('2026-11-29T09:01:00Z')), payload: { mimeType: 'text/plain', headers: [] } },
  };
  let historyCalls = [];
  google.gmail = () => ({
    users: {
      history: {
        list: async (params) => {
          historyCalls.push(params);
          if (params.startHistoryId === 'stale') throw Object.assign(new Error('Not Found'), { code: 404 });
          return { data: { historyId: '900', history: [{ messagesAdded: [{ message: { id: 'n1' } }, { message: { id: 'n2' } }] }] } };
        },
      },
      getProfile: async () => ({ data: { historyId: '777' } }),
    },
  });
  google.auth.OAuth2.prototype.request = async function ({ body }) {
    const ids = [...String(body).matchAll(/messages\/([^?]+)\?/g)].map(m => decodeURIComponent(m[1]));
    const parts = ids.map(id => `--b\r\nContent-Type: application/http\r\nContent-ID: response-${id}\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(details[id])}\r\n`).join('');
    return { headers: { 'content-type': 'multipart/mixed; boundary=b' }, data: `${parts}--b--` };
  };
  try {
    const account = { id: 'g1', type: 'gmail', accessToken: 'a', refreshToken: 'r' };
    assert.deepEqual(await gmail.syncCursor(account), { type: 'gmail-history', historyId: '777' });
    const result = await gmail.inboxChangesSince(account, { type: 'gmail-history', historyId: '500' });
    assert.deepEqual(historyCalls[0].historyTypes, ['messageAdded']);
    assert.equal(historyCalls[0].labelId, 'INBOX');
    assert.deepEqual(result.emails.map(e => e.subject), ['New one']);
    assert.equal(result.emails[0].receivedAt, '2026-11-29T09:00:00.000Z');
    assert.deepEqual(result.cursor, { type: 'gmail-history', historyId: '900' });
    await assert.rejects(gmail.inboxChangesSince(account, { type: 'gmail-history', historyId: 'stale' }), { code: 'SYNC_CURSOR_EXPIRED' });
  } finally {
    google.gmail = originalGmail;
    google.auth.OAuth2.prototype.request = originalRequest;
  }
});

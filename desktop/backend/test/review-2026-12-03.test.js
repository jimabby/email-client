const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { once } = require('events');
process.env.HERMES_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-review-1203-'));
process.env.HERMES_SECRET_KEY = 'd'.repeat(64);
const store = require('../store');
const express = require('express');
const imap = require('../services/imapService');
async function serve(router, auth) {
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.auth = auth; next(); }); app.use('/api/emails', router);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}
test('forged and absent authentication headers cannot authorize key learning', () => {
  const auth = require('../services/authResultsService');
  const trusted = require('../services/pgpService')._internals.autocryptTrusted;
  const forged = 'attacker.test; spf=pass smtp.mailfrom=sender.test; dkim=pass header.d=sender.test; dmarc=pass';
  assert.equal(auth.summarizeTrusted(forged, 'user@sender.test', ['mx.google.com']).status, 'unknown');
  assert.equal(trusted({ status: 'pass' }), false); assert.equal(trusted(undefined), false);
  assert.equal(trusted(auth.summarizeTrusted(forged.replace('attacker.test', 'mx.google.com'), 'user@sender.test', ['mx.google.com'])), true);
});
test('read-only GET and HEAD never mark the provider message read', async () => {
  const account = store.addAccount({ type: 'imap', email: 'reader@example.test' });
  const prior = { fetchEmailBody: imap.fetchEmailBody, markAsRead: imap.markAsRead };
  let marked = 0; imap.fetchEmailBody = async () => ({ subject: 'Test', text: 'Body', from: 'friend@example.test', attachments: [] }); imap.markAsRead = async () => { marked++; };
  const server = await serve(require('../routes/emails'), { deviceId: 'read-device', scope: 'read' });
  try {
    for (const method of ['GET', 'HEAD']) assert.equal((await fetch(`${server.base}/api/emails/${account.id}/message/${encodeURIComponent(account.id + '::INBOX::1')}`, { method })).status, 200);
    assert.equal(marked, 0);
  } finally { Object.assign(imap, prior); await server.close(); }
});
test('partial SMTP delivery is visible and retry excludes accepted recipients', async () => {
  const queue = require('../services/sendQueueService');
  const account = store.addAccount({ type: 'imap', email: 'sender@example.test' });
  const original = imap.sendEmail; let calls = 0;
  imap.sendEmail = async (_, mail) => {
    calls++;
    if (calls === 1) return { accepted: ['ok@example.test'], rejected: ['bad@example.test'] };
    assert.deepEqual(mail.smtpRecipients, ['bad@example.test']);
    return { accepted: ['bad@example.test'], rejected: [] };
  };
  try {
    const item = queue.createQueuedSend({ accountId: account.id, email: { to: 'ok@example.test,bad@example.test', text: 'Synthetic test' } });
    await queue.processDueSends(); let result = store.getSendQueueItem(item.id);
    assert.equal(result.status, 'partial'); assert.deepEqual(result.delivery.rejected, ['bad@example.test']);
    assert.throws(() => queue.editQueuedSend(item.id, { to: 'other@example.test' }), /cannot be edited/);
    queue.retryQueuedSend(item.id); await queue.processDueSends(); result = store.getSendQueueItem(item.id);
    assert.equal(result.status, 'sent'); assert.equal(result.delivery.accepted.length, 2); assert.equal(calls, 2);
  } finally { imap.sendEmail = original; }
});
test('mailbox receipts deduplicate moves and refuse a reused or uncertain request', async () => {
  const account = store.addAccount({ type: 'imap', email: 'actions@example.test' });
  const saved = { fetchEmailBody: imap.fetchEmailBody, moveEmail: imap.moveEmail };
  let moves = 0; imap.fetchEmailBody = async () => ({ messageId: '<original@example.test>' });
  imap.moveEmail = async () => { moves++; return { uid: 2, folder: 'Archive' }; };
  const server = await serve(require('../routes/emails'));
  const url = `${server.base}/api/emails/${account.id}/message/${encodeURIComponent(account.id + '::INBOX::1')}/move?folder=INBOX`;
  const id = crypto.randomUUID(); const created = String(Date.now());
  const send = (actionId = id, value = 'Archive', expectedMessageId = '<original@example.test>') => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hermes-Action-Id': actionId, 'X-Hermes-Action-Created': created }, body: JSON.stringify({ folder: value, expectedMessageId }) });
  try {
    assert.equal((await send()).status, 200); assert.equal((await send()).status, 200); assert.equal(moves, 1);
    assert.equal((await send(id, 'Trash')).status, 409);
    assert.equal((await send(crypto.randomUUID(), 'Archive', '<different@example.test>')).status, 409); assert.equal(moves, 1);
    imap.moveEmail = async () => { moves++; throw new Error('Connection lost after MOVE'); };
    const uncertain = crypto.randomUUID(); assert.equal((await send(uncertain)).status, 500); assert.equal((await send(uncertain)).status, 409); assert.equal(moves, 2);
  } finally { Object.assign(imap, saved); await server.close(); }
});
test('offline queue supports undo, stable retries and reconciliation', async () => {
  const { createMailboxQueue } = await import('../../../shared/mailboxQueue.ts');
  let items = [], identity = 'one', calls = [], fail = true;
  const q = createMailboxQueue({ read: async () => structuredClone(items), update: async fn => { items = fn(items); }, uuid: crypto.randomUUID, identity: () => identity,
    send: async item => { calls.push(item.id); if (fail) throw new Error('Offline'); } });
  await q.enqueue({ accountId: 'one', emailId: 'a', folder: 'INBOX', kind: 'read' });
  await q.flush(); assert.equal(calls.length, 0); await q.dismiss(items[0].id); assert.equal(items.length, 0);
  await q.enqueue({ accountId: 'one', emailId: 'a', folder: 'INBOX', kind: 'read' });
  await q.enqueue({ accountId: 'one', emailId: 'a', folder: 'INBOX', kind: 'unread' }); assert.equal(items.length, 1); assert.equal(items[0].kind, 'unread'); await q.dismiss(items[0].id);
  await q.enqueue({ accountId: 'one', emailId: 'a', folder: 'INBOX', kind: 'move', value: 'Archive' }); items[0].created -= 11000;
  await q.flush(); assert.equal(items[0].status, 'sending'); await assert.rejects(q.dismiss(items[0].id), /reconciled/);
  fail = false; items[0].nextAttemptAt = 0; await q.flush(); assert.equal(items[0].status, 'done'); assert.equal(calls[0], calls[1]);
});
test('pairing codes are expiring, single use and preserve the selected scope', () => {
  const pairing = require('../services/pairingService');
  const code = pairing.create('Test phone', 'read');
  assert.ok(Date.parse(code.expiresAt) > Date.now()); const device = pairing.redeem(code.code); assert.equal(device.scope, 'read');
  assert.throws(() => pairing.redeem(code.code), /invalid or expired/);
  const expired = pairing.create('Expired');
  require('../services/workflowStore').update(s => { for (const item of Object.values(s.pairing)) item.expiresAt = 0; });
  assert.throws(() => pairing.redeem(expired.code), /invalid or expired/);
  assert.equal(fs.readFileSync(path.join(process.env.HERMES_DATA_DIR, 'workflows.json'), 'utf8').includes(device.token), false);
});
test('AI history stores request metadata but never content or provider errors', async () => {
  const activity = require('../services/aiActivityService'); activity.clear();
  await assert.rejects(activity.context.run({ feature: 'summary', accountId: 'one' }, () => activity.record({ provider: 'test', model: 'synthetic', characters: 7 }, async () => { throw new Error('SENSITIVE-MAIL-AND-SECRET'); })));
  const entry = activity.list()[0]; assert.equal(entry.status, 'failed'); assert.equal(entry.feature, 'summary');
  assert.equal(JSON.stringify(activity.list()).includes('SENSITIVE'), false); activity.clear(); assert.deepEqual(activity.list(), []);
});
test('AI history records each Gemini fallback model and result for text and streams', async () => {
  const https = require('https'); const { EventEmitter } = require('events');
  const activity = require('../services/aiActivityService');
  const ai = require('../services/aiService');
  const previousRequest = https.request, previousSettings = store.getAiSettings();
  try {
    for (const streaming of [false, true]) {
      activity.clear();
      store.saveAiSettings({ provider: 'gemini', apiKey: 'synthetic-key', model: `unavailable-${streaming}` });
      const models = []; let written = '';
      https.request = (options, callback) => {
        const request = new EventEmitter(); request.write = () => {};
        request.end = () => queueMicrotask(() => {
          models.push(options.path.match(/models\/([^:]+)/)[1]);
          const unavailable = models.length === 1;
          const response = new EventEmitter(); response.statusCode = unavailable ? 404 : 200;
          callback(response);
          const body = unavailable ? { error: { message: 'Model not found' } } : { candidates: [{ content: { parts: [{ text: 'Synthetic answer' }] } }] };
          response.emit('data', streaming && !unavailable ? `data: ${JSON.stringify(body)}\n\n` : JSON.stringify(body));
          response.emit('end');
        });
        return request;
      };
      const params = { mode: 'custom', customPrompt: 'Synthetic instruction', body: 'Synthetic input' };
      if (streaming) {
        await ai.streamSuggestion({ setHeader() {}, flushHeaders() {}, write(value) { written += value; }, end() {} }, params);
        assert.match(written, /Synthetic answer/); assert.doesNotMatch(written, /"error"/);
      } else assert.equal(await ai.suggestText(params), 'Synthetic answer');
      assert.equal(models.length, 2);
      assert.deepEqual(activity.list().map(e => [e.model, e.status]), [[models[1], 'completed'], [models[0], 'failed']]);
      assert.equal(JSON.stringify(activity.list()).includes('Synthetic input'), false);
    }
  } finally { https.request = previousRequest; store.saveAiSettings(previousSettings); activity.clear(); }
});
test('recovery encryption round-trips and rejects wrong passwords, tampering and unsupported versions', async () => {
  const { sealRecovery, openRecovery } = await import('../../../shared/recoveryBundle.ts');
  const { recoveryCrypto } = await import('../../frontend/src/lib/recoveryCrypto.ts');
  const input = { version: 1, id: crypto.randomUUID(), createdAt: new Date().toISOString(), backend: null, drafts: [{ accountEmail: 'one@example.test', text: 'RECOVERY-SENSITIVE-MARKER', pgp: { encrypt: true } }], deviceKeys: [] };
  const sealed = await sealRecovery(input, 'a-long-recovery-passphrase', recoveryCrypto);
  assert.equal(sealed.includes('RECOVERY-SENSITIVE-MARKER'), false);
  assert.deepEqual(await openRecovery(sealed, 'a-long-recovery-passphrase', recoveryCrypto), input);
  await assert.rejects(openRecovery(sealed, 'wrong', recoveryCrypto), /Wrong passphrase/);
  const changed = JSON.parse(sealed); changed.data = (changed.data[0] === 'a' ? 'b' : 'a') + changed.data.slice(1);
  await assert.rejects(openRecovery(JSON.stringify(changed), 'a-long-recovery-passphrase', recoveryCrypto), /Wrong passphrase/);
  changed.version = 9; await assert.rejects(openRecovery(JSON.stringify(changed), 'a-long-recovery-passphrase', recoveryCrypto), /Unsupported/);
});
test('recovery preview never writes; restore requires its digest and disables automation', async () => {
  const recovery = require('../services/recoveryService'); const data = recovery.snapshot();
  data.settings.templates = [{ id: 'recovery', name: 'Recovered', subject: 'Hello', body: 'Test' }];
  data.settings.rules = [{ id: 'rule-recovered', name: 'Recovered rule', enabled: true, conditions: [], actions: [] }];
  const preview = await recovery.validate(data); assert.equal(store.getTemplates().some(t => t.id === 'recovery'), false);
  await assert.rejects(recovery.restore(data, 'wrong'), /Preview/);
  await recovery.restore(data, preview.digest); assert.equal(store.getTemplates()[0].name, 'Recovered');
  assert.equal(store.getRules().some(r => r.enabled), false);
});
test('remote connection URLs reject insecure public origins and credential-bearing URLs', () => {
  const { normalize } = require('../services/connectionService');
  assert.equal(normalize('https://mail.example.test'), 'https://mail.example.test');
  for (const url of ['http://mail.example.test', 'https://user:pass@mail.example.test', 'https://mail.example.test/path', 'http://127.0.0.1:3001']) assert.throws(() => normalize(url));
});
test('desktop gateway forwards only the remote token and isolates connection storage', async () => {
  const remoteApp = express(); remoteApp.use(express.json()); const seen = [];
  remoteApp.get('/api/auth-check', (req, res) => res.json({ authenticated: true, scope: 'mail' }));
  remoteApp.post('/api/test', (req, res) => { seen.push({ auth: req.get('Authorization'), url: req.originalUrl, body: req.body }); res.json({ success: true }); });
  const remote = remoteApp.listen(0, '127.0.0.1'); await once(remote, 'listening');
  const connection = require('../services/connectionService'); process.env.HERMES_DESKTOP_SHELL = '1';
  const localApp = express(); localApp.use(express.json()); localApp.use('/api', connection.proxy);
  const local = localApp.listen(0, '127.0.0.1'); await once(local, 'listening');
  try {
    await connection.connect({ url: `http://127.0.0.1:${remote.address().port}`, token: 'remote-secret-one' });
    const namespace = connection.storageScope();
    const response = await fetch(`http://127.0.0.1:${local.address().port}/api/test?access_token=local-secret`, { method: 'POST', headers: { Authorization: 'Bearer local-secret', 'X-Hermes-Connection': namespace, 'Content-Type': 'application/json' }, body: JSON.stringify({ synthetic: true }) });
    assert.equal(response.status, 200); assert.deepEqual(seen, [{ auth: 'Bearer remote-secret-one', url: '/api/test', body: { synthetic: true } }]);
    await connection.connect({ url: `http://127.0.0.1:${remote.address().port}`, token: 'remote-secret-two' });
    assert.notEqual(namespace, connection.storageScope());
    const stale = await fetch(`http://127.0.0.1:${local.address().port}/api/test`, { method: 'POST', headers: { 'X-Hermes-Connection': namespace } });
    assert.equal(stale.status, 409); assert.equal(seen.length, 1);
    connection.disconnect(); assert.equal(connection.storageScope(), '');
  } finally { delete process.env.HERMES_DESKTOP_SHELL; await Promise.all([new Promise(r => local.close(r)), new Promise(r => remote.close(r))]); }
});
test('actual SMTP partial rejection retries only the failed RCPT address', async () => {
  const net = require('net'); const sockets = new Set(); const recipients = []; let accepting = false;
  const smtp = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.write('220 synthetic.test ESMTP\r\n');
    let buffer = '', data = false;
    socket.on('data', chunk => {
      buffer += chunk.toString(); let at;
      while ((at = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 2);
        if (data) { if (line === '.') { data = false; socket.write('250 accepted\r\n'); } continue; }
        if (/^(EHLO|HELO)/.test(line)) socket.write('250-synthetic.test\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH/.test(line)) socket.write('235 authenticated\r\n');
        else if (/^RCPT/.test(line)) { recipients.push(line); socket.write(!accepting && line.includes('bad@example.test') ? '550 rejected\r\n' : '250 accepted\r\n'); }
        else if (/^DATA/.test(line)) { data = true; socket.write('354 continue\r\n'); }
        else if (/^QUIT/.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  smtp.listen(0, '127.0.0.1'); await once(smtp, 'listening');
  const account = store.addAccount({ type: 'imap', email: 'synthetic@example.test', password: 'test-only', smtpHost: '127.0.0.1', smtpPort: smtp.address().port, smtpSecure: false, saveSentCopy: false });
  const queue = require('../services/sendQueueService');
  try {
    const job = queue.createQueuedSend({ accountId: account.id, email: { to: 'ok@example.test,bad@example.test', text: 'Local SMTP integration test only' } });
    await queue.processDueSends(); assert.equal(store.getSendQueueItem(job.id).status, 'partial');
    accepting = true; queue.retryQueuedSend(job.id); await queue.processDueSends();
    assert.equal(store.getSendQueueItem(job.id).status, 'sent');
    assert.equal(recipients.filter(line => line.includes('ok@example.test')).length, 1);
    assert.equal(recipients.filter(line => line.includes('bad@example.test')).length, 2);
  } finally { await imap.closeConnection(account.id); for (const socket of sockets) socket.destroy(); await new Promise(resolve => smtp.close(resolve)); }
});
test.after(() => store.flush());

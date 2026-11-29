const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');

// A damaged accounts.json must be kept, never replaced. It used to be read as
// an empty store, and the save that runs at startup wrote that empty store
// over it: every account, credential, rule, and signature gone.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-recovery-'));
process.env.HERMES_DATA_DIR = dir;
process.env.HERMES_SECRET_KEY = 'd'.repeat(64);
const original = JSON.stringify({ accounts: [{ id: 'acc-1', type: 'imap', email: 'me@example.com' }], rules: [{ id: 'r1', name: 'Keep me' }] }, null, 2);
fs.writeFileSync(path.join(dir, 'accounts.json'), original.slice(0, -1));

const store = require('../store');

test('an unreadable accounts.json is set aside untouched and reported', () => {
  assert.equal(store.getAccounts().length, 0);
  store.flush();
  const problems = store.storageProblems();
  assert.equal(problems.length, 1);
  assert.match(problems[0].file, /^accounts\.json\.unreadable-\d+$/);
  // The original bytes are still there, byte for byte.
  assert.equal(fs.readFileSync(path.join(dir, problems[0].file), 'utf8'), original.slice(0, -1));
});

test('new settings go to a fresh file and never touch the kept copy', () => {
  store.addAccount({ type: 'imap', email: 'new@example.com' });
  store.flush();
  const kept = store.storageProblems()[0].file;
  assert.equal(fs.readFileSync(path.join(dir, kept), 'utf8'), original.slice(0, -1));
  assert.match(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'), /new@example\.com/);
});

test('the storage-status route tells the client where the original went', async () => {
  const express = require('express');
  const app = express();
  app.use('/api/auth', require('../routes/auth'));
  const server = app.listen(0, '127.0.0.1');
  await require('events').once(server, 'listening');
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/storage-status`);
    const body = await res.json();
    assert.equal(body.setAside.length, 1);
    assert.match(body.setAside[0].file, /^accounts\.json\.unreadable-/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-shards-'));
process.env.HERMES_DATA_DIR = DATA_DIR;
process.env.HERMES_SECRET_KEY = 'a'.repeat(64);

const secrets = require('../services/secretStore');

// A single-file index from before sharding, present before the service loads.
const legacyDocs = Array.from({ length: 40 }, (_, i) => ({
  id: `acc1::INBOX::${i}`, accountId: 'acc1', folder: 'INBOX', from: 'old@legacy.example',
  subject: `Legacy ${i} quarterly`, body: 'migrated body', date: '2026-01-01T00:00:00Z', ts: 1767225600000 + i,
}));
fs.writeFileSync(path.join(DATA_DIR, 'search-index.json'), secrets.sealText(JSON.stringify({ version: 2, docs: legacyDocs })));

const index = require('../services/searchIndexService');
const { INDEX_DIR, LEGACY_INDEX_FILE, SHARD_COUNT, shardOf, dirtyShards } = index._internals;

const shardPath = (n) => path.join(INDEX_DIR, `shard-${String(n).padStart(2, '0')}.bin`);
const readShards = () => Object.fromEntries(Array.from({ length: SHARD_COUNT }, (_, n) => [n, fs.existsSync(shardPath(n)) ? fs.readFileSync(shardPath(n)) : null]));

test('a single-file index migrates into shards and the old file is retired', () => {
  index.load();
  assert.equal(index.stats().documents, 40);
  index.flush();
  assert.equal(fs.existsSync(LEGACY_INDEX_FILE), false);
  const present = Object.values(readShards()).filter(Boolean).length;
  assert.equal(present, SHARD_COUNT);
  assert.equal(index.search('quarterly', { limit: 100 }).length, 40);
});

test('a change rewrites only the shard holding that message', () => {
  index.flush();
  const before = readShards();
  const id = 'acc1::INBOX::7';
  index.setFlags(id, { starred: true });
  index.flush();
  const after = readShards();
  for (let n = 0; n < SHARD_COUNT; n++) {
    const changed = !before[n].equals(after[n]);
    assert.equal(changed, n === shardOf(id), `shard ${n}`);
  }
});

test('documents and flags survive a reload from shards', () => {
  index.indexSummaries([{ id: 'acc1::INBOX::new', accountId: 'acc1', folder: 'INBOX', from: 'new@example.com', subject: 'Fresh arrival', date: '2026-11-01T00:00:00Z' }]);
  index.remove('acc1::INBOX::3');
  index.flush();
  // Read the shards back the way a fresh process would.
  const loaded = [];
  for (let n = 0; n < SHARD_COUNT; n++) loaded.push(...JSON.parse(secrets.openText(fs.readFileSync(shardPath(n)))).docs);
  const ids = new Set(loaded.map(d => d.id));
  assert.ok(ids.has('acc1::INBOX::new'));
  assert.ok(!ids.has('acc1::INBOX::3'));
  assert.equal(loaded.find(d => d.id === 'acc1::INBOX::7').starred, true);
});

test('a shard that fails to write stays pending and is retried', () => {
  const id = 'acc1::INBOX::9';
  const shard = shardOf(id);
  index.setFlags(id, { read: true });
  // Make the shard's temp path unwritable by occupying it with a directory.
  const blocker = `${shardPath(shard)}.tmp`;
  fs.mkdirSync(blocker);
  const errors = console.error;
  console.error = () => {};
  try { index.flush(); } finally { console.error = errors; }
  assert.ok(dirtyShards.has(shard));
  fs.rmdirSync(blocker);
  index.flush();
  assert.ok(!dirtyShards.has(shard));
});

const fs = require('fs');
const path = require('path');
const { randomUUID: uuidv4 } = require('crypto');
const secrets = require('./services/secretStore');

// In packaged Electron app, HERMES_DATA_DIR points to the writable AppData folder.
// In dev mode it falls back to the backend directory.
const DATA_DIR  = process.env.HERMES_DATA_DIR || __dirname;
const STORE_FILE = path.join(DATA_DIR, 'accounts.json');
// The offline copy of message lists and bodies. Each entry is its own sealed
// file: the cache used to be one file of up to 300 entries, and every message
// opened re-encrypted and rewrote all of it on the event loop.
const CACHE_DIR = path.join(DATA_DIR, 'email-cache');
const CACHE_INDEX_FILE = path.join(CACHE_DIR, 'index.json');
const MAX_CACHE_ENTRIES = 300;
// Older builds kept the whole cache in this one file; it is migrated on load.
const LEGACY_CACHE_FILE = path.join(DATA_DIR, 'email-cache.json');
// Categories churn on every inbox load and grow to thousands of entries.
// Keeping them out of accounts.json means a category refresh never rewrites
// the file holding credentials.
const CATEGORIES_FILE = path.join(DATA_DIR, 'categories.json');
// Queued and recently sent mail, with bodies and base64 attachments of up to
// 30 MB. It used to live in accounts.json, so every token refresh or rule run
// rewrote — and re-sealed — tens of megabytes alongside the credentials.
const OUTBOX_FILE = path.join(DATA_DIR, 'outbox.json');
// Bookkeeping that changes on nearly every arrival: which messages the rule
// engine has handled and who has had an auto-reply. It used to live in
// accounts.json, so each arrival re-sealed every credential just to record a
// timestamp.
const STATE_FILE = path.join(DATA_DIR, 'state.json');

// A fresh install has no accounts to seed, so nothing is ever copied in from
// the bundle. An earlier version seeded from a developer's own accounts.json
// sitting next to this module, which meant real credentials rode along inside
// the installer — the data directory is created empty instead.
function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    }
  } catch (e) {
    console.error('Failed to initialise data directory:', e.message);
  }
}

ensureDataDir();

function readJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`Failed to load ${path.basename(file)}:`, e.message);
  }
  return fallback;
}

function writeJsonAtomic(file, data) {
  const tmpFile = `${file}.tmp`;
  const fd = fs.openSync(tmpFile, 'w', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmpFile, file);
}

/**
 * Read a file written by the sealed writer. Message content is encrypted at
 * rest; a plaintext file from an older build is read as-is and sealed on its
 * next write. When the key no longer opens the file, the unreadable copy is
 * set aside rather than overwritten — for the outbox that is unsent mail.
 */
function readSealedJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(secrets.openText(fs.readFileSync(file)));
  } catch (e) {
    console.error(`Failed to load ${path.basename(file)}:`, e.message);
    const moved = `${file}.unreadable-${Date.now()}`;
    try {
      fs.renameSync(file, moved);
      setAside.push({ file: path.basename(moved), reason: e.message, at: new Date().toISOString() });
    } catch { /* leave it */ }
    return fallback;
  }
}

// Files found unreadable at startup and moved aside, so the UI can say so
// instead of silently showing an empty install.
const setAside = [];

function loadStore() {
  // Credentials are sealed on disk; the in-memory copy is plaintext so the
  // provider services keep working with ordinary strings.
  //
  // An unreadable accounts.json is moved aside, never overwritten. It used to
  // fall back to an empty store, and the first save afterwards (one runs at
  // startup) replaced the damaged file — every account, credential, rule, and
  // signature gone for a truncated last byte. The sealed files below already
  // worked this way.
  const empty = { accounts: [], aiSettings: {} };
  if (!fs.existsSync(STORE_FILE)) return empty;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a settings object');
    if (!Array.isArray(parsed.accounts)) parsed.accounts = [];
  } catch (e) {
    const moved = `${STORE_FILE}.unreadable-${Date.now()}`;
    try {
      fs.renameSync(STORE_FILE, moved);
      setAside.push({ file: path.basename(moved), reason: e.message, at: new Date().toISOString() });
      console.error(`[store] accounts.json could not be read (${e.message}). It was kept as ${path.basename(moved)}; Hermes starts empty and never writes over it.`);
    } catch (renameError) {
      // Could not move it out of the way: refuse to run rather than risk
      // replacing the only copy on the next save.
      throw new Error(`accounts.json is unreadable (${e.message}) and could not be set aside (${renameError.message}). Move it somewhere safe and start Hermes again.`);
    }
    return empty;
  }
  return secrets.openObject(parsed);
}

// ─── Debounced, flushable writers ───────────────────────────────────────────
// Coalesce bursts of mutations into one write, but always leave a way to force
// the pending write out (process exit, tests).

function makeWriter(file, serialize) {
  let queued = false;
  let timer = null;

  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!queued) return;
    queued = false;
    try {
      writeJsonAtomic(file, serialize());
    } catch (e) {
      console.error(`Failed to save ${path.basename(file)}:`, e.message);
    }
  };

  const schedule = () => {
    queued = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, 50);
    timer.unref?.();
  };

  return { schedule, flush };
}

const store = loadStore();
try { fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 }); } catch { /* reported on first write */ }
// key -> cachedAt, in least- to most-recently-written order.
const cacheIndex = readSealedJson(CACHE_INDEX_FILE, {});
const categories = readJson(CATEGORIES_FILE, {});
const outbox = readSealedJson(OUTBOX_FILE, { items: [] });
if (!Array.isArray(outbox.items)) outbox.items = [];
const state = readSealedJson(STATE_FILE, {});
if (!state.ruleRuns || typeof state.ruleRuns !== 'object') state.ruleRuns = {};
if (!state.autoReplies || typeof state.autoReplies !== 'object') state.autoReplies = {};

const storeWriter = makeWriter(STORE_FILE, () => JSON.stringify(secrets.sealObject(store), null, 2));
const cacheWriter = makeWriter(CACHE_INDEX_FILE, () => secrets.sealText(JSON.stringify(cacheIndex)));
const categoriesWriter = makeWriter(CATEGORIES_FILE, () => JSON.stringify(categories));
const outboxWriter = makeWriter(OUTBOX_FILE, () => secrets.sealText(JSON.stringify(outbox)));
const stateWriter = makeWriter(STATE_FILE, () => secrets.sealText(JSON.stringify(state)));

const saveStore = () => storeWriter.schedule();
const saveCache = () => cacheWriter.schedule();
const saveCategories = () => categoriesWriter.schedule();
const saveOutbox = () => outboxWriter.schedule();
const saveState = () => stateWriter.schedule();

function flushAll() {
  storeWriter.flush();
  cacheWriter.flush();
  categoriesWriter.flush();
  outboxWriter.flush();
  stateWriter.flush();
}

// Never lose the last few mutations when the process goes away.
process.on('exit', flushAll);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { flushAll(); process.exit(0); });
}

// ─── Offline message cache ──────────────────────────────────────────────────

function cacheEntryFile(key) {
  const name = require('crypto').createHash('sha256').update(key).digest('hex');
  return path.join(CACHE_DIR, `${name}.bin`);
}

function dropCacheEntry(key) {
  delete cacheIndex[key];
  try { fs.unlinkSync(cacheEntryFile(key)); } catch { /* already gone */ }
}

function writeCacheEntry(key, entry) {
  try {
    writeJsonAtomic(cacheEntryFile(key), secrets.sealText(JSON.stringify(entry)));
  } catch (e) {
    console.error('Failed to save cache entry:', e.message);
    return;
  }
  // Delete first so a refreshed entry moves to the end of the insertion order,
  // which is what makes the trim below evict the least recently cached.
  delete cacheIndex[key];
  cacheIndex[key] = entry.cachedAt;
  const keys = Object.keys(cacheIndex);
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_CACHE_ENTRIES))) dropCacheEntry(old);
  saveCache();
}

function readCacheEntry(key) {
  if (!cacheIndex[key]) return null;
  try {
    return JSON.parse(secrets.openText(fs.readFileSync(cacheEntryFile(key))));
  } catch {
    dropCacheEntry(key);
    saveCache();
    return null;
  }
}

// ─── One-time migrations ────────────────────────────────────────────────────

// Older builds kept the cache in one file (and before that, in accounts.json).
{
  const legacy = { ...(store.emailCache && typeof store.emailCache === 'object' ? store.emailCache : {}) };
  if (fs.existsSync(LEGACY_CACHE_FILE)) Object.assign(legacy, readSealedJson(LEGACY_CACHE_FILE, {}));
  for (const [key, entry] of Object.entries(legacy)) {
    if (entry && typeof entry === 'object' && entry.value !== undefined) writeCacheEntry(key, entry);
  }
  try { fs.unlinkSync(LEGACY_CACHE_FILE); } catch { /* not there */ }
  if (store.emailCache) { delete store.emailCache; saveStore(); }
}

// Older builds stored categories inside accounts.json.
if (store.categories && typeof store.categories === 'object') {
  Object.assign(categories, store.categories);
  delete store.categories;
  saveCategories();
  saveStore();
}

// Older builds kept the send queue inside accounts.json.
if (Array.isArray(store.sendQueue)) {
  const known = new Set(outbox.items.map(i => i.id));
  for (const item of store.sendQueue) if (!known.has(item.id)) outbox.items.push(item);
  delete store.sendQueue;
  saveOutbox();
  saveStore();
}

// Older builds kept the rule-run and auto-reply logs inside accounts.json.
for (const key of ['ruleRuns', 'autoReplies']) {
  if (store[key] && typeof store[key] === 'object') {
    state[key] = { ...store[key], ...state[key] };
    delete store[key];
    saveState();
    saveStore();
  }
}

// IMAP ids gained their folder ("acc::uid" -> "acc::INBOX::uid"). A snooze
// saved under the old form would never match the message it hides.
if (Array.isArray(store.snoozes)) {
  let migrated = false;
  for (const snooze of store.snoozes) {
    const parts = String(snooze.emailId || '').split('::');
    if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      const folder = snooze.folder || snooze.email?.folder || 'INBOX';
      snooze.emailId = `${parts[0]}::${folder}::${parts[1]}`;
      if (snooze.email) snooze.email.id = snooze.emailId;
      migrated = true;
    }
  }
  if (migrated) saveStore();
}

// Rules gained structured conditions; keep old single-field rules working by
// promoting them to the new shape on read.
function normalizeRule(rule) {
  if (Array.isArray(rule.conditions) && rule.conditions.length && Array.isArray(rule.actions)) return rule;
  const conditions = Array.isArray(rule.conditions) && rule.conditions.length ? rule.conditions : [];
  if (!conditions.length) {
    if (rule.from) conditions.push({ field: 'from', op: 'contains', value: rule.from });
    if (rule.subject) conditions.push({ field: 'subject', op: 'contains', value: rule.subject });
  }
  const actions = Array.isArray(rule.actions) && rule.actions.length
    ? rule.actions
    : [{ type: rule.action || 'markRead', targetFolder: rule.targetFolder || '' }];
  return { ...rule, match: rule.match || 'all', conditions, actions };
}

// The rule-based categorizer changed in a way that re-sorts existing mail
// (sender matching moved from substrings of the From text to the domain).
// Drop categories computed under older rules so they are worked out again.
{
  const { RULES_VERSION } = require('./services/categorizationService');
  if (store.categoriesVersion !== RULES_VERSION) {
    for (const key of Object.keys(categories)) delete categories[key];
    store.categoriesVersion = RULES_VERSION;
    saveCategories();
    saveStore();
  }
}

// Rewrite accounts.json once so any existing plaintext credentials get sealed.
if (Array.isArray(store.accounts) && store.accounts.length) saveStore();

module.exports = {
  flush: flushAll,
  dataDir: DATA_DIR,
  secretsBackend: secrets.backend,
  /** Files that could not be read at startup and were kept aside, untouched. */
  storageProblems() { return setAside.map(entry => ({ ...entry })); },

  getAccounts() {
    return store.accounts;
  },

  getAccount(id) {
    return store.accounts.find(a => a.id === id);
  },

  addAccount(accountData) {
    const account = {
      id: uuidv4(),
      createdAt: new Date().toISOString(),
      ...accountData
    };
    store.accounts.push(account);
    saveStore();
    return account;
  },

  updateAccount(id, updates) {
    const idx = store.accounts.findIndex(a => a.id === id);
    if (idx === -1) return null;
    store.accounts[idx] = { ...store.accounts[idx], ...updates };
    saveStore();
    return store.accounts[idx];
  },

  removeAccount(id) {
    const idx = store.accounts.findIndex(a => a.id === id);
    if (idx === -1) return false;
    store.accounts.splice(idx, 1);
    saveStore();
    // A removed account's mail must not linger on disk.
    this.purgeAccountCache(id);
    return true;
  },

  // ─── Send-as aliases ──────────────────────────────────────────────────────
  // Extra identities the user may send from on a given account.
  getAliases(accountId) {
    const account = store.accounts.find(a => a.id === accountId);
    return Array.isArray(account?.aliases) ? account.aliases : [];
  },

  saveAliases(accountId, aliases) {
    const account = store.accounts.find(a => a.id === accountId);
    if (!account) return null;
    account.aliases = aliases;
    saveStore();
    return account.aliases;
  },

  getAiSettings() {
    return store.aiSettings || {};
  },

  getAiPrivacy() {
    const raw = store.aiPrivacy || {};
    return {
      localOnly: raw.localOnly === true,
      // Draft completion after a typing pause, per account.
      automaticAccounts: Array.isArray(raw.automaticAccounts) ? raw.automaticAccounts : [],
      // Reply suggestions requested as a message opens, per account. Off by
      // default: it sends every opened message to the provider.
      automaticReaderAccounts: Array.isArray(raw.automaticReaderAccounts) ? raw.automaticReaderAccounts : [],
    };
  },
  saveAiPrivacy(value) { store.aiPrivacy = value; saveStore(); storeWriter.flush(); },
  saveAiSettings({ provider, apiKey, model }) {
    store.aiSettings = { provider, apiKey, model: model || null };
    saveStore();
  },

  /** Change only the model, keeping the saved provider and key. */
  saveAiModel(model) {
    store.aiSettings = { ...(store.aiSettings || {}), model: model || null };
    saveStore();
  },

  getRules() { return (Array.isArray(store.rules) ? store.rules : []).map(normalizeRule); },
  saveRules(rules) { store.rules = Array.isArray(rules) ? rules : []; saveStore(); },

  getTemplates() { return Array.isArray(store.templates) ? store.templates : []; },
  saveTemplates(templates) { store.templates = Array.isArray(templates) ? templates : []; saveStore(); },

  // Ids of messages the rule engine has already processed, so re-listing a
  // folder never re-applies destructive actions to the same message.
  hasRuleRun(emailId) {
    return !!state.ruleRuns[emailId];
  },

  markRuleRun(emailId) {
    state.ruleRuns[emailId] = Date.now();
    const keys = Object.keys(state.ruleRuns);
    if (keys.length > 5000) for (const k of keys.slice(0, keys.length - 5000)) delete state.ruleRuns[k];
    saveState();
  },

  getEmailCache(key) { return readCacheEntry(key); },
  saveEmailCache(key, value) {
    // Keep the cache useful but bounded: attachment bytes can be tens of MB and
    // remain available online, while message text is what offline reading needs.
    const safeValue = JSON.parse(JSON.stringify(value, (name, item) => name === 'content' ? null : item));
    if (JSON.stringify(safeValue).length > 1024 * 1024) return;
    writeCacheEntry(key, { value: safeValue, cachedAt: new Date().toISOString() });
  },

  /** Forget every cached list and body belonging to one account. */
  purgeAccountCache(accountId) {
    let dropped = 0;
    for (const key of Object.keys(cacheIndex)) {
      if (key.split(':')[1] === accountId) { dropCacheEntry(key); dropped++; }
    }
    if (dropped) saveCache();
    return dropped;
  },

  // ─── Email categories cache ───────────────────────────────────────────────
  getEmailCategories() {
    return categories;
  },

  saveEmailCategories(map) {
    Object.assign(categories, map);
    saveCategories();
  },

  // Categories the user chose by hand, by exact sender or by domain. They win
  // over both the AI and the rule-based categorizer.
  getCategoryOverrides() {
    const value = store.categoryOverrides || {};
    return { senders: { ...(value.senders || {}) }, domains: { ...(value.domains || {}) } };
  },
  saveCategoryOverrides(overrides) {
    store.categoryOverrides = {
      senders: { ...(overrides?.senders || {}) },
      domains: { ...(overrides?.domains || {}) },
    };
    saveStore();
  },

  // ─── Daily report run tracking ───────────────────────────────────────────
  getLastReportDate() {
    return store.lastReportDate || null;
  },

  saveLastReportDate(dateStr) {
    store.lastReportDate = dateStr;
    saveStore();
  },

  // ─── Daily report (one-shot, cleared after read) ──────────────────────────
  getPendingReport() {
    return store.pendingReport || null;
  },

  savePendingReport(report) {
    store.pendingReport = report;
    saveStore();
  },

  clearPendingReport() {
    delete store.pendingReport;
    saveStore();
  },

  // ─── Send queue / outbox ──────────────────────────────────────────────────
  // Search backfill jobs, so one interrupted by a restart resumes from the
  // last page it finished rather than being forgotten.
  getBackfillJobs() { return { ...(state.backfills || {}) }; },
  saveBackfillJob(accountId, job) {
    state.backfills = { ...(state.backfills || {}) };
    if (job) state.backfills[accountId] = job; else delete state.backfills[accountId];
    saveState();
  },
  // OpenPGP keys. They live in the sealed state file, never accounts.json:
  // identities hold private keys (unlocked, so mail can be decrypted without
  // a prompt), contacts hold other people's public keys.
  getPgpKeys() {
    const raw = state.pgp || {};
    return {
      identities: { ...(raw.identities || {}) },
      contacts: { ...(raw.contacts || {}) },
    };
  },
  savePgpKeys(value) {
    state.pgp = { identities: { ...(value?.identities || {}) }, contacts: { ...(value?.contacts || {}) } };
    saveState();
    stateWriter.flush();
  },
  getSyncState(accountId) { return state.sync?.[accountId] || null; },
  setSyncState(accountId, value) {
    const previous = state.sync;
    state.sync = { ...previous, [accountId]: value };
    try { writeJsonAtomic(STATE_FILE, secrets.sealText(JSON.stringify(state))); }
    catch (error) { state.sync = previous; throw error; }
  },
  getAccessDevices() { return state.accessDevices || []; },
  saveAccessDevices(devices) {
    const previous = state.accessDevices;
    state.accessDevices = devices;
    try { writeJsonAtomic(STATE_FILE, secrets.sealText(JSON.stringify(state))); }
    catch (error) { state.accessDevices = previous; throw error; }
  },
  getSendReceipt(accountId, requestId) { return outbox.receipts?.[`${accountId}:${requestId}`] || null; },
  getSendQueue() {
    return outbox.items;
  },

  addSendQueueItem(item) {
    const previous = outbox.items;
    outbox.items = [...previous, item];
    const previousReceipts = outbox.receipts;
    if (item.requestId) {
      const { email, ...receipt } = item;
      outbox.receipts = { ...previousReceipts, [`${item.accountId}:${item.requestId}`]: receipt };
    }
    try { writeJsonAtomic(OUTBOX_FILE, secrets.sealText(JSON.stringify(outbox))); }
    catch (error) { outbox.items = previous; outbox.receipts = previousReceipts; throw error; }
    return item;
  },

  updateSendQueueItem(id, updates) {
    const idx = outbox.items.findIndex(i => i.id === id);
    if (idx === -1) return null;
    const next = { ...outbox.items[idx], ...updates };
    // Once a message is out, its body and attachments are never needed again
    // (the provider's Sent folder has them) — keep only the outbox summary.
    if (next.status === 'sent') delete next.email;
    const previous = outbox.items[idx];
    const at = new Date().toISOString();
    next.history = [...(previous.history || []), { at, status: next.status, detail: updates.error || (updates.email ? 'Message edited' : '') }].slice(-100);
    outbox.items[idx] = next;
    const previousReceipts = outbox.receipts;
    if (next.requestId) {
      const { email, ...receipt } = next;
      outbox.receipts = { ...previousReceipts, [`${next.accountId}:${next.requestId}`]: receipt };
    }
    try { writeJsonAtomic(OUTBOX_FILE, secrets.sealText(JSON.stringify(outbox))); }
    catch (error) { outbox.items[idx] = previous; outbox.receipts = previousReceipts; throw error; }
    return next;
  },

  getSendQueueItem(id) {
    return outbox.items.find(i => i.id === id) || null;
  },

  removeSendQueueItem(id) {
    const idx = outbox.items.findIndex(i => i.id === id);
    if (idx === -1) return false;
    if (outbox.items[idx].status === 'sending') throw new Error('Message is being sent');
    const previous = [...outbox.items];
    outbox.items.splice(idx, 1);
    try { writeJsonAtomic(OUTBOX_FILE, secrets.sealText(JSON.stringify(outbox))); }
    catch (error) { outbox.items = previous; throw error; }
    return true;
  },

  // Retain delivery history for 30 days; request receipts remain for deduplication.
  // Remove sent/cancelled items older than 30 days. Failed items stay until
  // the user deals with them — that is the whole point of an outbox.
  pruneSendQueue() {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const before = outbox.items.length;
    outbox.items = outbox.items.filter(item => {
      if (item.status !== 'sent' && item.status !== 'cancelled') return true;
      const doneAt = item.sentAt || item.cancelledAt;
      return doneAt && new Date(doneAt).getTime() > cutoff;
    });
    if (outbox.items.length !== before) saveOutbox();
  },

  // ─── Snooze ────────────────────────────────────────────────────────────────
  // A snooze hides an email from the inbox until `until`, then a scheduler
  // removes it so the message resurfaces. Each entry keeps the full email
  // summary so the "Snoozed" view can render without re-fetching.
  getSnoozes() {
    if (!Array.isArray(store.snoozes)) store.snoozes = [];
    return store.snoozes;
  },

  addSnooze(item) {
    if (!Array.isArray(store.snoozes)) store.snoozes = [];
    const idx = store.snoozes.findIndex(s => s.emailId === item.emailId);
    if (idx === -1) store.snoozes.push(item);
    else store.snoozes[idx] = item;
    saveStore();
    return item;
  },

  removeSnooze(emailId) {
    if (!Array.isArray(store.snoozes)) return false;
    const idx = store.snoozes.findIndex(s => s.emailId === emailId);
    if (idx === -1) return false;
    store.snoozes.splice(idx, 1);
    saveStore();
    return true;
  },

  // Snoozes whose wake time has passed
  getDueSnoozes(now = Date.now()) {
    if (!Array.isArray(store.snoozes)) return [];
    return store.snoozes.filter(s => new Date(s.until).getTime() <= now);
  },

  // Drop snoozes for accounts that no longer exist
  pruneSnoozes() {
    if (!Array.isArray(store.snoozes)) return;
    const validIds = new Set(store.accounts.map(a => a.id));
    const before = store.snoozes.length;
    store.snoozes = store.snoozes.filter(s => validIds.has(s.accountId));
    if (store.snoozes.length !== before) saveStore();
  },

  // ─── Vacation auto-responder ──────────────────────────────────────────────
  // Settings plus a log of who has already been auto-replied to, so a busy
  // correspondent gets one out-of-office rather than one per message.
  getVacationSettings() {
    return store.vacation || { enabled: false };
  },

  saveVacationSettings(settings) {
    store.vacation = settings;
    saveStore();
    return store.vacation;
  },

  /** ISO timestamp of the last auto-reply sent to `email`, or null. */
  lastAutoReplyTo(email) {
    const key = String(email || '').toLowerCase();
    return state.autoReplies[key] || null;
  },

  recordAutoReply(email) {
    const key = String(email || '').toLowerCase();
    state.autoReplies[key] = new Date().toISOString();

    // Bound the log. Oldest entries go first, which is also the least useful
    // half — a sender not written to in months should get a fresh reply anyway.
    const keys = Object.keys(state.autoReplies);
    if (keys.length > 2000) {
      const sorted = keys.sort((a, b) => String(state.autoReplies[a]).localeCompare(String(state.autoReplies[b])));
      for (const stale of sorted.slice(0, keys.length - 2000)) delete state.autoReplies[stale];
    }
    saveState();
  },

  clearAutoReplyLog() {
    state.autoReplies = {};
    saveState();
  },

  // ─── Follow-up reminders ──────────────────────────────────────────────────
  // "Remind me if nobody replies": one entry per sent message being watched.
  getFollowups() {
    if (!Array.isArray(store.followups)) store.followups = [];
    return store.followups;
  },

  addFollowup(item) {
    const list = this.getFollowups();
    list.push(item);
    if (list.length > 500) list.splice(0, list.length - 500);
    saveStore();
    return item;
  },

  updateFollowup(id, updates) {
    const list = this.getFollowups();
    const idx = list.findIndex(f => f.id === id);
    if (idx === -1) return null;
    list[idx] = { ...list[idx], ...updates };
    saveStore();
    return list[idx];
  },

  removeFollowup(id) {
    const list = this.getFollowups();
    const idx = list.findIndex(f => f.id === id);
    if (idx === -1) return false;
    list.splice(idx, 1);
    saveStore();
    return true;
  },

  // ─── Muted conversations ──────────────────────────────────────────────────
  // New replies to a muted thread skip the inbox and never notify.
  getMutedThreads() {
    if (!Array.isArray(store.mutedThreads)) store.mutedThreads = [];
    return store.mutedThreads;
  },

  isThreadMuted(accountId, threadId) {
    if (!threadId) return false;
    return this.getMutedThreads().some(m => m.accountId === accountId && m.threadId === threadId);
  },

  muteThread(item) {
    const list = this.getMutedThreads();
    if (!list.some(m => m.accountId === item.accountId && m.threadId === item.threadId)) {
      list.push(item);
      if (list.length > 1000) list.splice(0, list.length - 1000);
      saveStore();
    }
    return item;
  },

  unmuteThread(accountId, threadId) {
    const list = this.getMutedThreads();
    const idx = list.findIndex(m => m.accountId === accountId && m.threadId === threadId);
    if (idx === -1) return false;
    list.splice(idx, 1);
    saveStore();
    return true;
  },

  // ─── Notification preferences ─────────────────────────────────────────────
  // VIP-only alerts and quiet hours. Mail still arrives and is badged; these
  // only decide whether it interrupts.
  getNotificationSettings() {
    const raw = store.notificationSettings || {};
    return {
      vipOnly: raw.vipOnly === true,
      vips: Array.isArray(raw.vips) ? raw.vips : [],
      // The zone quiet hours are read in; the cloud server's own clock is UTC.
      timeZone: typeof raw.timeZone === 'string' && raw.timeZone ? raw.timeZone : null,
      quietHours: {
        enabled: raw.quietHours?.enabled === true,
        start: typeof raw.quietHours?.start === 'string' ? raw.quietHours.start : '22:00',
        end: typeof raw.quietHours?.end === 'string' ? raw.quietHours.end : '07:00',
        allowVips: raw.quietHours?.allowVips !== false,
      },
    };
  },

  saveNotificationSettings(settings) {
    store.notificationSettings = settings;
    saveStore();
    return this.getNotificationSettings();
  },

  // ─── Newsletter digest ────────────────────────────────────────────────────
  // Senders are bare lower-case addresses, or "@domain" for a whole domain,
  // exactly as for the screener.
  getDigestSettings() {
    const raw = store.digest || {};
    const list = (value) => (Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);
    return {
      enabled: raw.enabled === true,
      folder: typeof raw.folder === 'string' && raw.folder.trim() ? raw.folder : 'Digest',
      deliverAt: typeof raw.deliverAt === 'string' && /^\d{1,2}:\d{2}$/.test(raw.deliverAt) ? raw.deliverAt : '17:00',
      // Read newsletters out of the categorizer's Promotions, not only the
      // senders listed below.
      autoDetect: raw.autoDetect !== false,
      senders: list(raw.senders),
      excluded: list(raw.excluded),
    };
  },

  saveDigestSettings(settings) {
    const given = Object.fromEntries(Object.entries(settings || {}).filter(([, v]) => v !== undefined));
    store.digest = { ...this.getDigestSettings(), ...given };
    saveStore();
    return this.getDigestSettings();
  },

  // Delivery bookkeeping lives in the sealed state file, not accounts.json.
  getDigestState() {
    const raw = state.digest || {};
    return {
      lastDeliveredAt: raw.lastDeliveredAt || null,
      lastDeliveredDate: raw.lastDeliveredDate || null,
      // accountId -> messages filed into the digest since the last delivery.
      collected: raw.collected && typeof raw.collected === 'object' ? { ...raw.collected } : {},
      lastCount: Number(raw.lastCount) || 0,
    };
  },

  saveDigestState(value) {
    state.digest = { ...this.getDigestState(), ...value };
    saveState();
    return this.getDigestState();
  },

  // ─── Sender screener ──────────────────────────────────────────────────────
  // Senders are bare lower-case addresses, or "@domain" for a whole domain.
  getScreenerSettings() {
    const raw = store.screener || {};
    const list = (value) => (Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);
    return {
      enabled: raw.enabled === true,
      folder: typeof raw.folder === 'string' && raw.folder.trim() ? raw.folder : 'Screener',
      allowed: list(raw.allowed),
      blocked: list(raw.blocked),
      enabledAt: raw.enabledAt || null,
    };
  },

  saveScreenerSettings(settings) {
    const given = Object.fromEntries(Object.entries(settings || {}).filter(([, v]) => v !== undefined));
    store.screener = { ...this.getScreenerSettings(), ...given };
    saveStore();
    return this.getScreenerSettings();
  },

  // ─── Registered mobile devices ────────────────────────────────────────────
  // Expo push tokens, keyed by token so a re-registration (which the app does
  // on every launch) updates rather than piles up. Not a secret — a push token
  // only lets its holder send a notification to that device — so it is not run
  // through the secret store.
  getDevices() {
    if (!Array.isArray(store.devices)) store.devices = [];
    return store.devices;
  },

  saveDevice(device) {
    if (!Array.isArray(store.devices)) store.devices = [];
    const idx = store.devices.findIndex(d => d.token === device.token);
    if (idx === -1) store.devices.push(device);
    else store.devices[idx] = { ...store.devices[idx], ...device };
    // A phone that is reinstalled repeatedly should not grow this unbounded.
    if (store.devices.length > 50) store.devices = store.devices.slice(-50);
    saveStore();
    return device;
  },

  removeDevice(token) {
    if (!Array.isArray(store.devices)) return false;
    const idx = store.devices.findIndex(d => d.token === token);
    if (idx === -1) return false;
    store.devices.splice(idx, 1);
    saveStore();
    return true;
  },

  // ─── Per-account signatures ───────────────────────────────────────────────
  // Keyed by account id, and by `${accountId}:${aliasEmail}` for an alias, so
  // sending from a second identity signs with that identity's signature.
  getSignatures() {
    return store.signatures || {};
  },

  saveSignatures(signatures) {
    store.signatures = signatures && typeof signatures === 'object' ? signatures : {};
    saveStore();
    return store.signatures;
  },

  // Limit categories cache to prevent unbounded growth
  pruneCategories(maxEntries = 5000) {
    const keys = Object.keys(categories);
    if (keys.length <= maxEntries) return;
    for (const k of keys.slice(0, keys.length - maxEntries)) delete categories[k];
    saveCategories();
  }
};

const { EventEmitter } = require('events');
const { ImapFlow } = require('imapflow');
const store = require('../store');
const searchIndex = require('./searchIndexService');
const notifications = require('./notificationService');
const rules = require('./rulesService');
const accountHealth = require('./accountHealth');
const { isCursorExpired } = require('./syncCursor');

const emitter = new EventEmitter();
emitter.setMaxListeners(50); // Allow many SSE clients
const watchers = new Map(); // accountId -> watcher

function getService(accountType) {
  if (accountType === 'gmail') return require('./gmailService');
  if (accountType === 'outlook') return require('./outlookService');
  return require('./imapService');
}

function emitNewMail(accountId, payload = {}) {
  emitter.emit('new-mail', {
    accountId,
    at: new Date().toISOString(),
    ...payload,
  });
}

// ─── New-mail pipeline ──────────────────────────────────────────────────────
// Every delivery mechanism (IDLE, Gmail push, Graph webhook, polling) funnels
// here so indexing, rules, notifications, and the badge behave identically no
// matter how the arrival was detected.

const syncProgress = new Map();
const inFlight = new Map(); // accountId -> Promise, so bursts collapse
const rerunRequested = new Set(); // accountIds that saw an arrival mid-check

// ─── Incremental sync ───────────────────────────────────────────────────────
// An arrival used to rescan the entire inbox: on a 20,000-message Gmail inbox
// that was about 100,000 quota units, minutes of the per-user rate limit, for
// every new message. Providers now report what changed since a cursor (see
// services/syncCursor.js); a full scan runs only without a cursor, when one
// expires, on request, and as a periodic reconciliation.
const RECONCILE_MS = 12 * 60 * 60 * 1000;
// Ids remembered for messages that have no usable receive time.
const SEEN_LIMIT = 20000;
// A receive time further ahead than this is not believed: one imported
// message dated years from now would otherwise hold every arrival back.
const FUTURE_SKEW_MS = 60 * 60 * 1000;

function receivedMs(email) {
  const at = Date.parse(email?.receivedAt || '');
  return Number.isFinite(at) ? at : null;
}

/** Saved sync state without the bookkeeping clients have no use for. */
function publicState(state) {
  const { seen, seenIds, watermarkKeys, cursor, ...rest } = state || {};
  return rest;
}

/** What the previous pass knew. Older builds saved only `seenIds`. */
function markFrom(saved) {
  return {
    watermark: Number.isFinite(saved?.watermark) ? saved.watermark : null,
    watermarkKeys: new Set(Array.isArray(saved?.watermarkKeys) ? saved.watermarkKeys : []),
    seen: new Set(Array.isArray(saved?.seen) ? saved.seen : Array.isArray(saved?.seenIds) ? saved.seenIds : []),
  };
}

/**
 * The candidates that are arrivals.
 *
 * A message counts only if it was delivered after the newest one already
 * handled — judged by the server's own receive time (Gmail internalDate, IMAP
 * INTERNALDATE, Outlook receivedDateTime), never the sender's Date header. A
 * message moved back into the inbox (Undo of an archive or delete, a screener
 * "allow", a digest "release") keeps its original receive time, so it is not
 * news. "Seen" used to mean "in the inbox at the last check", so each of those
 * re-ran the rules, screener, digest, auto-reply, and a new-mail notification.
 */
function selectArrivals(candidates, mark, now = Date.now()) {
  return candidates.filter((email) => {
    if (mark.seen.has(email.id)) return false;
    const at = receivedMs(email);
    // No usable receive time, or no watermark yet: provider ids decide alone.
    if (at === null || at > now + FUTURE_SKEW_MS || mark.watermark === null) return true;
    if (at > mark.watermark) return true;
    if (at < mark.watermark) return false;
    // Delivered in the same instant as the newest message handled: new,
    // unless it is that very message under a new id (a MOVE gives one).
    return !mark.watermarkKeys.has(email.id) && !(email.messageId && mark.watermarkKeys.has(`mid:${email.messageId}`));
  });
}

/** The state after handling `candidates`. A full scan sees the whole inbox, so it rebuilds the id list. */
function advanceMark(mark, candidates, { full }, now = Date.now()) {
  const ceiling = now + FUTURE_SKEW_MS;
  let watermark = mark.watermark;
  for (const email of candidates) {
    const at = receivedMs(email);
    if (at !== null && at <= ceiling && (watermark === null || at > watermark)) watermark = at;
  }
  const keys = new Set(watermark === mark.watermark ? mark.watermarkKeys : []);
  const seen = full ? [] : [...mark.seen];
  for (const email of candidates) {
    const at = receivedMs(email);
    if (at !== null && at === watermark) {
      keys.add(email.id);
      if (email.messageId) keys.add(`mid:${email.messageId}`);
    }
    if (at === null || at > ceiling) seen.push(email.id);
  }
  // Most recent last; the bound drops the oldest.
  const unique = [...new Set(seen.reverse())].reverse().slice(-SEEN_LIMIT);
  return { watermark, watermarkKeys: [...keys].slice(-500), seen: unique };
}

/** Every message in the inbox, page by page. */
async function scanInbox(service, account, onProgress) {
  let token = null;
  const tokens = new Set();
  const ids = new Set();
  const emails = [];
  do {
    const result = await service.fetchEmails(account, 'INBOX', 100, token);
    for (const email of result?.emails || []) if (!ids.has(email.id)) { ids.add(email.id); emails.push(email); }
    onProgress(emails.length);
    token = result?.nextToken || null;
    // Scan to exhaustion: message Date headers are not trustworthy cursors.
    if (token && tokens.has(String(token))) throw new Error('Provider repeated a page token; synchronization is incomplete');
    tokens.add(String(token));
    if (tokens.size > 1000) throw new Error('Synchronization exceeded 100,000 messages; narrow the mailbox and retry');
  } while (token);
  return emails;
}

/** Where "archive" sends mail for this account: its Archive or All Mail folder. */
async function archiveFolderFor(account) {
  try {
    const folders = await getService(account.type).getFolders(account);
    const match = folders.find(f => /^archive$/i.test(f.name)) || folders.find(f => /all mail/i.test(f.name));
    return match?.path || null;
  } catch {
    return null;
  }
}

/**
 * Replies to a muted conversation are marked read and archived, so they never
 * reach the inbox or interrupt. Returns the ids that were handled.
 */
async function applyMutes(account, emails) {
  const muted = emails.filter(e => store.isThreadMuted(account.id, e.threadId));
  if (!muted.length) return new Set();
  const archiveFolder = await archiveFolderFor(account);
  const handled = new Set();
  for (const email of muted) {
    try {
      await rules.runAction(account, email, { type: 'markRead' });
      await rules.runAction(account, email, { type: 'archive' }, archiveFolder);
      handled.add(email.id);
    } catch (err) {
      console.warn(`[watch] Could not archive muted reply ${email.id}: ${err.message}`);
    }
  }
  return handled;
}

function handleNewMail(accountId, meta = {}) {
  if (inFlight.has(accountId)) {
    // The running check may have listed the inbox before this arrival, so it
    // would miss it — and the next check only happens on the next arrival.
    // Ask for one more pass once it finishes.
    rerunRequested.add(accountId);
    return inFlight.get(accountId);
  }

  const task = (async () => {
    const account = store.getAccount(accountId);
    if (!account) return [];

    const saved = store.getSyncState(accountId);
    const startedAt = new Date().toISOString();
    syncProgress.set(accountId, { ...publicState(saved), syncing: true, scanned: 0, error: null });
    const service = getService(account.type);
    const mark = markFrom(saved);
    let emails = null;
    let cursor = saved?.cursor || null;
    let full = false;
    let scanned = 0;
    try {
      const reconcileDue = !saved?.lastFullScanAt || Date.now() - Date.parse(saved.lastFullScanAt) > RECONCILE_MS;
      if (saved && cursor && !reconcileDue && meta.source !== 'manual-recovery' && typeof service.inboxChangesSince === 'function') {
        try {
          const changes = await service.inboxChangesSince(account, cursor, { watermark: mark.watermark });
          emails = changes?.emails || [];
          cursor = changes?.cursor || cursor;
        } catch (err) {
          // An aged-out history id, a new UIDVALIDITY, a flood of changes:
          // a full scan settles it. Anything else is a real failure.
          if (!isCursorExpired(err)) throw err;
          emails = null;
        }
      }
      if (!emails) {
        full = true;
        // Taken before the scan, so whatever lands during it is picked up by
        // the next pass; the arrival rules drop the overlap.
        cursor = null;
        if (typeof service.syncCursor === 'function') {
          try { cursor = await service.syncCursor(account); } catch { cursor = null; }
        }
        emails = await scanInbox(service, account, (count) => {
          scanned = count;
          syncProgress.set(accountId, { ...publicState(saved), syncing: true, scanned: count, error: null });
        });
      }
      scanned = emails.length;
      accountHealth.noteSuccess(accountId);
    } catch (err) {
      syncProgress.set(accountId, { ...publicState(saved), syncing: false, scanned, error: err.message, incomplete: true });
      accountHealth.noteFailure(accountId, err);
      console.warn(`[watch] Could not fetch new mail for ${account.email}: ${err.message}`);
      emitNewMail(accountId, meta);
      return [];
    }

    // Always index — cheap, and keeps search fresh even for already-seen mail.
    searchIndex.indexSummaries(emails);

    // On the very first pass everything looks new; that is a cold start, not
    // an arrival (see below).
    const isFirstPass = !saved;
    const fresh = isFirstPass ? emails : selectArrivals(emails, mark);

    // On the very first pass everything looks new; that's a cold start, not an
    // arrival, so don't fire notifications or rules for the whole inbox.
    if (!isFirstPass && fresh.length) {
      let applied = [];
      try {
        const archiveFolders = {};
        const needsArchive = store.getRules().some(r => r.enabled !== false && r.actions?.some(a => a.type === 'archive'));
        if (needsArchive) {
          // Archive rules fall back to "Archive" when no folder is found.
          const folder = await archiveFolderFor(account);
          if (folder) archiveFolders[account.id] = folder;
        }
        applied = (await rules.applyRules(fresh, { archiveFolders })).applied || [];
      } catch (err) {
        console.warn('[watch] Rule run failed:', err.message);
      }

      // What the rules did decides what happens next. A message a rule moved,
      // archived, deleted, or reported as spam was handled — notifying about it
      // (or auto-replying to a blocked sender, which confirms the address to a
      // spammer) defeats the rule. One a rule marked read is not news either.
      const removed = new Set(applied.filter(a => rules.TERMINAL_ACTIONS.has(a.action)).map(a => a.emailId));
      const markedRead = new Set(applied.filter(a => a.action === 'markRead').map(a => a.emailId));

      // A muted conversation is handled the same way: out of the inbox, silent.
      try {
        for (const id of await applyMutes(account, fresh.filter(e => !removed.has(e.id)))) removed.add(id);
      } catch (err) {
        console.warn('[watch] Muting failed:', err.message);
      }

      // First-time senders wait in the screener instead of the inbox. Neither
      // an auto-reply nor a notification goes to someone not yet approved.
      try {
        const screener = require('./screenerService');
        for (const id of await screener.screenArrivals(account, fresh.filter(e => !removed.has(e.id)))) removed.add(id);
      } catch (err) {
        console.warn('[watch] Screener failed:', err.message);
      }

      // Newsletters go to the digest folder and are announced once a day, not
      // one notification each. Runs after the screener: a first-time sender
      // is screened before anything else is decided about them.
      try {
        const digest = require('./digestService');
        for (const id of await digest.collectArrivals(account, fresh.filter(e => !removed.has(e.id)))) removed.add(id);
      } catch (err) {
        console.warn('[watch] Digest failed:', err.message);
      }

      const kept = fresh.filter(e => !removed.has(e.id));
      const notable = kept.filter(e => !markedRead.has(e.id));

      // Auto-replies go out through the same send queue as anything else, so a
      // reply composed while the network is down is retried rather than lost.
      require('./vacationService').respondTo(kept, account)
        .catch(err => console.warn('[watch] Vacation responder failed:', err.message));

      try { notifications.notifyNewMail(accountId, notable); } catch { /* best effort */ }
    }

    const now = new Date().toISOString();
    const completed = {
      lastSuccessAt: now,
      lastStartedAt: startedAt,
      lastFullScanAt: full ? now : (saved?.lastFullScanAt || null),
      mode: full ? 'full' : 'incremental',
      cursor,
      ...advanceMark(mark, emails, { full }),
      scanned: emails.length,
      incomplete: false,
      error: null,
    };
    try { store.setSyncState(accountId, completed); }
    catch (error) { syncProgress.set(accountId, { ...publicState(saved), syncing: false, scanned: emails.length, incomplete: true, error: 'Could not save synchronization checkpoint: ' + error.message }); throw error; }
    syncProgress.set(accountId, { ...publicState(completed), syncing: false });
    refreshBadge().catch(() => {});
    emitNewMail(accountId, { ...meta, count: fresh.length });
    return fresh;
  })().finally(() => {
    inFlight.delete(accountId);
    if (rerunRequested.delete(accountId)) {
      handleNewMail(accountId, { ...meta, source: `${meta.source || 'watch'}-rerun` }).catch(() => {});
    }
  });

  inFlight.set(accountId, task);
  return task;
}

// ─── Unread counts ──────────────────────────────────────────────────────────

// Keyed by the folder set, not just by time. refreshBadge() asks for INBOX
// alone while the sidebar asks for every folder it shows; a time-only cache let
// whichever ran first answer the other, so sidebar badges intermittently read
// zero for every folder but the inbox.
let cachedCounts = { at: 0, key: '', byAccount: {} };

function countsKey(folders) {
  return Array.from(new Set(folders)).sort().join(',');
}

/**
 * Unread/total per folder for every account. Cached briefly because the
 * sidebar asks for it often and each call hits the provider.
 */
async function getUnreadCounts({ maxAgeMs = 20000, folders } = {}) {
  const requested = folders && folders.length ? folders : ['INBOX'];
  const key = countsKey(requested);
  if (cachedCounts.key === key && Date.now() - cachedCounts.at < maxAgeMs) {
    return cachedCounts.byAccount;
  }

  const byAccount = {};
  await Promise.all(store.getAccounts().map(async (account) => {
    try {
      const service = getService(account.type);
      if (!service.getUnreadCounts) { byAccount[account.id] = {}; return; }
      byAccount[account.id] = await service.getUnreadCounts(account, requested);
    } catch {
      byAccount[account.id] = {};
    }
  }));

  cachedCounts = { at: Date.now(), key, byAccount };
  return byAccount;
}

async function refreshBadge() {
  const counts = await getUnreadCounts({ maxAgeMs: 10000 });
  let total = 0;
  for (const folders of Object.values(counts)) {
    for (const value of Object.values(folders)) total += value.unread || 0;
  }
  notifications.updateBadge(total);
  return total;
}

function invalidateCounts() {
  cachedCounts = { at: 0, key: '', byAccount: {} };
}

// ─── Watchers ───────────────────────────────────────────────────────────────

function startImapWatcher(account) {
  const watcher = {
    type: 'imap',
    accountId: account.id,
    client: null,
    reconnectTimer: null,
    lastExists: 0,
    stopped: false,
    backoffMs: 5000,
  };

  const connect = async () => {
    if (watcher.stopped) return;
    if (watcher.client) {
      // Remove all listeners before disposing old client to prevent leaks
      watcher.client.removeAllListeners();
      try { await watcher.client.logout(); } catch {}
      watcher.client = null;
    }

    const fresh = store.getAccount(account.id) || account;
    const client = new ImapFlow({
      host: fresh.imapHost,
      port: fresh.imapPort || 993,
      ...require('./imapService').imapSecurity(fresh),
      auth: { user: fresh.email, pass: fresh.password },
      greetingTimeout: 15000,
      connectionTimeout: 30000,
      logger: false,
    });

    watcher.client = client;

    client.on('exists', (event) => {
      const total = event?.count ?? watcher.lastExists;
      if (total > watcher.lastExists) {
        handleNewMail(account.id, { source: 'imap-idle', delta: total - watcher.lastExists }).catch(() => {});
      }
      watcher.lastExists = total;
    });

    client.on('expunge', () => {
      watcher.lastExists = Math.max(0, watcher.lastExists - 1);
      invalidateCounts();
    });

    client.on('error', () => { scheduleReconnect(); });
    client.on('close', () => { scheduleReconnect(); });

    try {
      await client.connect();
      const mailbox = await client.mailboxOpen('INBOX');
      watcher.lastExists = mailbox.exists || 0;
      watcher.backoffMs = 5000; // healthy again
      // Seed the seen-set so the first real arrival is recognised as new.
      handleNewMail(account.id, { source: 'imap-connect' }).catch(() => {});
    } catch (err) {
      accountHealth.noteFailure(account.id, err);
      scheduleReconnect();
    }
  };

  const scheduleReconnect = () => {
    if (watcher.stopped) return;
    if (watcher.reconnectTimer) return;
    // Exponential backoff: a server that is down shouldn't be hammered every
    // 5 seconds for hours.
    const delay = watcher.backoffMs;
    watcher.backoffMs = Math.min(watcher.backoffMs * 2, 5 * 60 * 1000);
    watcher.reconnectTimer = setTimeout(() => {
      watcher.reconnectTimer = null;
      connect().catch(() => {});
    }, delay);
    watcher.reconnectTimer.unref?.();
  };

  watcher.stop = async () => {
    watcher.stopped = true;
    if (watcher.reconnectTimer) {
      clearTimeout(watcher.reconnectTimer);
      watcher.reconnectTimer = null;
    }
    if (watcher.client) {
      watcher.client.removeAllListeners();
      try { await watcher.client.logout(); } catch {}
      watcher.client = null;
    }
  };

  connect().catch(() => {});
  return watcher;
}

function startApiPollWatcher(account) {
  const watcher = {
    type: account.type,
    accountId: account.id,
    timer: null,
    lastSeenMessageId: null,
  };

  const tick = async () => {
    const fresh = store.getAccount(account.id);
    if (!fresh) return;
    try {
      const service = getService(fresh.type);
      const result = await service.fetchEmails(fresh, 'INBOX', 1, null);
      accountHealth.noteSuccess(fresh.id);
      const first = result?.emails?.[0];
      const newestId = first?.id || '__empty__';
      const status = syncProgress.get(account.id);
      if (newestId !== watcher.lastSeenMessageId || status?.incomplete) {
        await handleNewMail(account.id, { source: `${account.type}-poll` });
        const completed = syncProgress.get(account.id);
        if (completed && !completed.incomplete && !completed.error) watcher.lastSeenMessageId = newestId;
      }
    } catch (err) {
      // Transient polling failures are ignored; a revoked grant is recorded
      // so the client can ask the user to reconnect.
      accountHealth.noteFailure(fresh.id, err);
    }
  };

  watcher.stop = async () => {
    if (watcher.timer) clearInterval(watcher.timer);
  };

  watcher.tick = tick;
  tick().catch(() => {});
  watcher.timer = setInterval(() => tick().catch(() => {}), 30000);
  watcher.timer.unref?.();
  return watcher;
}

function startPushWatcher(account) {
  const service = getService(account.type);
  const watcher = {
    type: `${account.type}-push`,
    accountId: account.id,
    renewTimer: null,
    pollFallback: null,
    stop: async () => {
      if (watcher.renewTimer) clearTimeout(watcher.renewTimer);
      if (watcher.pollFallback) { await watcher.pollFallback.stop?.(); watcher.pollFallback = null; }
    },
  };
  // If push registration fails we have no delivery mechanism, so start an API
  // poller as a fallback. Once push registration later succeeds, tear it down.
  const ensurePollFallback = () => {
    if (!watcher.pollFallback) watcher.pollFallback = startApiPollWatcher(account);
  };
  const clearPollFallback = () => {
    if (watcher.pollFallback) { watcher.pollFallback.stop?.(); watcher.pollFallback = null; }
  };
  const renew = async () => {
    const fresh = store.getAccount(account.id);
    if (!fresh) return;
    try {
      if (fresh.type === 'gmail') await service.registerPushWatch(fresh, process.env.GMAIL_PUBSUB_TOPIC);
      else {
        const subscription = await service.registerPushWatch(fresh, `${process.env.PUBLIC_WEBHOOK_URL.replace(/\/$/, '')}/api/webhooks/outlook`, process.env.WEBHOOK_CLIENT_STATE);
        if (subscription?.id) store.updateAccount(fresh.id, { graphSubscriptionId: subscription.id });
      }
      clearPollFallback();
      // Seed the seen-set so the first pushed arrival is recognised as new.
      handleNewMail(account.id, { source: `${fresh.type}-push-init` }).catch(() => {});
    } catch (err) {
      console.warn(`[watch] ${fresh.type} push registration failed, falling back to polling:`, err.message);
      ensurePollFallback();
    }
    watcher.renewTimer = setTimeout(renew, fresh.type === 'gmail' ? 6 * 24 * 60 * 60 * 1000 : 2 * 24 * 60 * 60 * 1000);
    watcher.renewTimer.unref?.();
  };
  renew().catch(() => {});
  return watcher;
}

function ensureWatch(accountOrId) {
  const account = typeof accountOrId === 'string'
    ? store.getAccount(accountOrId)
    : accountOrId;

  if (!account) return null;
  if (watchers.has(account.id)) return watchers.get(account.id);

  const canPush = account.type === 'gmail' ? !!process.env.GMAIL_PUBSUB_TOPIC
    : account.type === 'outlook' ? !!(process.env.PUBLIC_WEBHOOK_URL && process.env.WEBHOOK_CLIENT_STATE) : false;
  const watcher = account.type === 'imap' ? startImapWatcher(account) : canPush ? startPushWatcher(account) : startApiPollWatcher(account);

  watchers.set(account.id, watcher);
  return watcher;
}

/** Start a watcher for every configured account (called at boot). */
function watchAll() {
  for (const account of store.getAccounts()) ensureWatch(account);
}

async function stopWatch(accountId) {
  const watcher = watchers.get(accountId);
  rerunRequested.delete(accountId);
  invalidateCounts();
  if (!watcher) return;
  watchers.delete(accountId);
  await watcher.stop?.();
}

function subscribe(listener) {
  emitter.on('new-mail', listener);
  return () => emitter.off('new-mail', listener);
}

module.exports = {
  _internals: { startApiPollWatcher, selectArrivals, advanceMark, markFrom, RECONCILE_MS },
  syncStatus: () => {
    // One pass over the index for every account, not one per account.
    const indexed = new Map();
    for (const doc of searchIndex.allDocuments()) indexed.set(doc.accountId, (indexed.get(doc.accountId) || 0) + 1);
    return store.getAccounts().map(account => {
      const status = publicState(syncProgress.get(account.id) || store.getSyncState(account.id) || {});
      return { accountId: account.id, email: account.email, ...status, indexedMessages: indexed.get(account.id) || 0,
        indexScope: 'Inbox summaries and message bodies opened in Hermes' };
    });
  },
  ensureWatch,
  watchAll,
  stopWatch,
  subscribe,
  handleNewMail,
  getUnreadCounts,
  invalidateCounts,
  refreshBadge,
  // Allow other services (e.g. the snooze scheduler) to push a synthetic
  // new-mail event so connected SSE clients refresh the inbox.
  notifyNewMail: emitNewMail,
};

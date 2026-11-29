const express = require('express');
const router = express.Router();
const store = require('../store');
const { categorizeEmails, overrideFor, senderAddress, senderDomain, VALID_CATEGORIES } = require('../services/categorizationService');
const { categorizeEmailsWithAI } = require('../services/aiService');
const { createQueuedSend, cancelQueuedSend, retryQueuedSend, listOutbox } = require('../services/sendQueueService');
const { ensureWatch, subscribe, getUnreadCounts, invalidateCounts } = require('../services/mailWatchService');
const searchIndex = require('../services/searchIndexService');
const rulesService = require('../services/rulesService');
const contactsService = require('../services/contactsService');
const vacationService = require('../services/vacationService');
const exportService = require('../services/exportService');
const calendarService = require('../services/calendarService');
const downloadTickets = require('../services/downloadTicketService');
const pushService = require('../services/pushService');
const followupService = require('../services/followupService');
const importService = require('../services/importService');
const screenerService = require('../services/screenerService');
const { randomUUID: uuidv4 } = require('crypto');

function getService(accountType) {
  if (accountType === 'gmail') return require('../services/gmailService');
  if (accountType === 'outlook') return require('../services/outlookService');
  return require('../services/imapService');
}

const { gmailOrOutlookId, imapUid, imapFolder } = require('../services/emailIds');
const accountHealth = require('../services/accountHealth');
const unsubscribeService = require('../services/unsubscribeService');

// Caps on client-supplied page sizes. A provider asked for 100k messages in
// one go answers slowly, if at all, and holds the account's connection.
const MAX_PAGE = 200;
const pageSize = (value, fallback = 50) => Math.min(Math.max(parseInt(value, 10) || fallback, 1), MAX_PAGE);

/**
 * The provider id and mailbox for an IMAP message. The id records its own
 * folder, which beats the `?folder=` the client sent alongside — a UID means
 * nothing in the wrong mailbox.
 */
function imapTarget(emailId, fallbackFolder) {
  return { uid: imapUid(emailId), folder: imapFolder(emailId, fallbackFolder || 'INBOX') };
}

/**
 * Rebuild the client-facing composite id after a provider-side move.
 *
 * Gmail keeps a message's id across a label change, but Outlook mints a new one
 * and IMAP assigns a fresh UID in the destination mailbox. An "Undo" that sent
 * back the old id would address nothing, so the move routes hand the caller the
 * id the message has *now*.
 *
 * @returns {string|null} the new composite id, or null when it is unchanged or
 *          the provider did not tell us (an IMAP server without UIDPLUS).
 */
function recomposeId(account, previousId, moveResult) {
  if (!moveResult) return null;
  if (account.type === 'imap') {
    return moveResult.uid && moveResult.folder
      ? require('../services/imapService').composeId(account.id, moveResult.folder, moveResult.uid)
      : null;
  }
  if (!moveResult.id) return null;
  const previousProviderId = gmailOrOutlookId(previousId);
  if (moveResult.id === previousProviderId) return null;
  return `${account.id}-${moveResult.id}`;
}

/**
 * The id an Undo must address after a move, or null when undo is impossible.
 *
 * Gmail keeps ids across moves, so the original id is a correct fallback
 * there. IMAP never does: a UID is only meaningful in its own mailbox, so the
 * old id read against Trash or Junk names some *other* message — an Undo of a
 * spam report then rescued an unrelated message from Junk.
 */
function undoIdAfterMove(account, previousId, moveResult) {
  const recomposed = recomposeId(account, previousId, moveResult);
  if (recomposed) return recomposed;
  if (account.type === 'imap') return null;
  return previousId;
}

/** Drop a snooze whose message has left the folder it was snoozed in. */
function forgetSnooze(emailId) {
  try { store.removeSnooze(emailId); } catch { /* nothing snoozed */ }
}

// Attachment entries carry provider handles used only by the download
// endpoint. Strip them so ids and inline bytes never reach the client.
function publicBody(body) {
  if (!body) return body;
  // The Autocrypt header is a few KB of key material the backend learns
  // from (see autocryptEvent); clients have no use for it.
  const { autocrypt: _autocrypt, ...rest } = body;
  return {
    ...rest,
    attachments: (body.attachments || []).map(({ attachmentId, inlineData, graphAttachmentId, ...meta }) => meta),
  };
}

/**
 * Learn a correspondent's OpenPGP key from the Autocrypt header of a message
 * being opened, as long as the receiving server vouched for its sender.
 * Encrypted mail learns inside pgpService.open instead. This is what makes
 * "Encrypt" available after someone's first ordinary message: Autocrypt keys
 * used to be read only from mail that already looked encrypted.
 */
async function autocryptEvent(body) {
  if (!body?.autocrypt) return null;
  const sender = String(body.from || '').match(/<([^>]+)>/)?.[1] || String(body.from || '').trim();
  try {
    return await pgpService.learnFromAutocryptHeader(body.autocrypt, sender, { authentication: body.authentication });
  } catch {
    return null;
  }
}

// Types a browser renders without any chance of executing script. Anything
// else — text/html, image/svg+xml, application/xhtml+xml — is forced to a
// download, whatever the sender labelled it or named the file.
const INLINE_SAFE_TYPES = new Set([
  'application/pdf',
  'text/plain',
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4',
  'video/mp4', 'video/webm', 'video/ogg',
]);

/** @returns {string|null} the safe type to serve inline, or null to force download. */
function safeInlineType(contentType) {
  const base = String(contentType || '').split(';')[0].trim().toLowerCase();
  return INLINE_SAFE_TYPES.has(base) ? base : null;
}

/**
 * Write attachment bytes to the response.
 *
 * Both the authenticated route and the single-use ticket route go through here
 * so the content-type allowlist and the sandbox headers can never drift apart
 * between them — the ticket path is the one reachable without the API token,
 * so it is the one that most needs them.
 */
function sendAttachment(res, attachment, index, wantsInlineRequested) {
  const filename = String(attachment.filename || `attachment-${index}`).replace(/["\r\n]/g, '');
  // Node refuses a header value with characters beyond Latin-1, so a name like
  // "报告.pdf" made setHeader throw and the download fail. The quoted form gets
  // an ASCII stand-in; filename* carries the real name for every modern client.
  const asciiFilename = filename.replace(/[^\x20-\x7e]/g, '_');
  // The declared type comes from the sender. Serving it back verbatim with
  // Content-Disposition: inline would let a message render attacker HTML on
  // this origin — the same origin as the app, which holds the API token. Only
  // types that cannot execute script are ever shown inline.
  const declared = safeInlineType(attachment.contentType);
  const wantsInline = wantsInlineRequested && declared !== null;
  const disposition = wantsInline ? 'inline' : 'attachment';

  res.setHeader('Content-Type', wantsInline ? declared : 'application/octet-stream');
  res.setHeader('Content-Length', attachment.content.length);
  res.setHeader('Content-Disposition', `${disposition}; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  // Defence in depth: even for an allowlisted type, deny the response its own
  // origin, scripts, and plugins, so a parser quirk cannot become execution.
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; object-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Attachment bytes are private to this user; never let a proxy keep them.
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(attachment.content);
}

/** Pull one attachment's bytes, whichever provider the account uses. */
// ─── OpenPGP on read ─────────────────────────────────────────────────────────
// A protected message is opened from its raw source. What comes out is held
// in memory only, for a short while, so its attachments can be downloaded:
// it is never written to the offline cache or the search index, which keep
// the message as the provider stores it.
const pgpService = require('../services/pgpService');
const PGP_TTL_MS = 10 * 60 * 1000;
const pgpOpened = new Map(); // `${accountId}:${emailId}` -> { at, attachments }

function rememberOpened(key, attachments) {
  pgpOpened.delete(key);
  pgpOpened.set(key, { at: Date.now(), attachments });
  while (pgpOpened.size > 50) pgpOpened.delete(pgpOpened.keys().next().value);
}

async function rawSource(account, emailId, folder) {
  const service = getService(account.type);
  if (!service.getRawMessage) return null;
  if (account.type === 'imap') {
    const target = imapTarget(emailId, folder);
    return service.getRawMessage(account, target.uid, target.folder);
  }
  return service.getRawMessage(account, gmailOrOutlookId(emailId));
}

/**
 * Decrypt and/or verify a message whose body looks OpenPGP-protected.
 * @returns the body to show (with `pgp` status), or null to show it as-is.
 */
async function openProtected(account, emailId, folder, body, { force = false } = {}) {
  if (!force && !pgpService.looksProtected(body)) return null;
  const raw = await rawSource(account, emailId, folder);
  if (!raw) return null;
  // The provider's sender verdict decides whether an Autocrypt key is learned.
  const opened = await pgpService.open(raw, { from: body?.from, fallbackText: body?.text, authentication: body?.authentication });
  if (!opened) return null;
  rememberOpened(`${account.id}:${emailId}`, opened.attachments || []);
  const { unprotectedText: _stale, ...rest } = body || {};
  return {
    ...rest,
    // The protected subject, when the encrypted part carries one (the
    // provider only ever saw "[...]").
    ...(typeof opened.subject === 'string' ? { subject: opened.subject } : {}),
    text: opened.text,
    html: opened.html,
    attachments: (opened.attachments || []).map(({ content, ...meta }) => ({ ...meta, content: null })),
    // Partly protected inline mail: what sat outside the block, shown apart.
    ...(opened.unprotectedText ? { unprotectedText: opened.unprotectedText } : {}),
    pgp: opened.pgp,
  };
}

async function loadAttachment(account, emailId, index, folder, { pgp = false } = {}) {
  const key = `${account.id}:${emailId}`;
  let opened = pgpOpened.get(key);
  if (opened && Date.now() - opened.at > PGP_TTL_MS) { pgpOpened.delete(key); opened = null; }
  // The client says the message was opened with OpenPGP (its attachment list
  // came from the decrypted content), but the memory copy has gone: open again.
  if (!opened && pgp) {
    await openProtected(account, emailId, folder, null, { force: true });
    opened = pgpOpened.get(key);
  }
  if (opened) {
    const attachment = opened.attachments[index];
    if (!attachment) throw new Error('Attachment not found');
    return attachment;
  }
  const service = getService(account.type);
  if (!service.getAttachment) throw new Error('Attachments are not supported for this account');
  if (account.type === 'imap') {
    const target = imapTarget(emailId, folder);
    return service.getAttachment(account, target.uid, target.folder, index);
  }
  return service.getAttachment(account, gmailOrOutlookId(emailId), index);
}

// ─── Static routes ──────────────────────────────────────────────────────────
// Everything with a fixed first segment MUST be declared before the
// '/:accountId' wildcard below, or Express matches the literal as an account id.

/**
 * Server-sent events for one account, or for every account when `accountId`
 * is null.
 *
 * The all-accounts form exists because a browser allows only six HTTP/1.1
 * connections per origin and each open EventSource holds one forever. One
 * stream per account meant a user with six accounts had none left for API
 * calls, and the whole app stalled.
 */
function openStream(req, res, accountId) {
  if (accountId) ensureWatch(accountId);
  else for (const account of store.getAccounts()) ensureWatch(account);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: 'ready', accountId })}\n\n`);

  const unsubscribe = subscribe((evt) => {
    if (accountId && evt.accountId !== accountId) return;
    res.write(`data: ${JSON.stringify({ type: 'new-mail', ...evt })}\n\n`);
  });

  const accessEvents = require('../services/deviceAccessService').events;
  const onRevoke = id => { if (id === req.auth?.deviceId) res.end(); };
  accessEvents.on('revoke', onRevoke);
  const heartbeat = setInterval(() => {
    res.write(`data: ${JSON.stringify({ type: 'ping', at: new Date().toISOString() })}\n\n`);
  }, 25000);

  req.on('close', () => {
    accessEvents.off('revoke', onRevoke);
    clearInterval(heartbeat);
    unsubscribe();
  });
}

// GET /api/emails/stream — every account on one connection.
router.get('/stream', (req, res) => openStream(req, res, null));

// GET /api/emails/stream/:accountId (SSE for near real-time updates)
router.get('/stream/:accountId', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  openStream(req, res, account.id);
});

// GET /api/emails/unread-counts?folders=INBOX,Sent
// Real per-folder unread totals from the provider, not a count of the page the
// client happens to have loaded.
router.get('/unread-counts', async (req, res) => {
  const folders = String(req.query.folders || 'INBOX').split(',').map(f => f.trim()).filter(Boolean);
  try {
    res.json(await getUnreadCounts({ folders }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/emails/search-index?q=...&accountId=&folder=&limit=
// Instant local search across every indexed message and account.
router.get('/search-index', (req, res) => {
  const query = String(req.query.q || '');
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const hits = searchIndex.search(query, {
    accountId: req.query.accountId || null,
    folder: req.query.folder || null,
    limit,
  });
  res.json({ emails: hits.map(searchIndex.toSummary), stats: searchIndex.stats() });
});

// GET /api/emails/search-all?q=...&folder=INBOX&limit=50
// Local index first (instant, cross-account), then the providers to catch
// anything not yet indexed. Results are merged and de-duplicated.
router.get('/search-all', async (req, res) => {
  const query = req.query.q || '';
  const folder = req.query.folder || 'INBOX';
  const limit = pageSize(req.query.limit);

  try {
    const accounts = store.getAccounts();
    if (!accounts.length) return res.json([]);

    const local = searchIndex.search(query, { limit }).map(searchIndex.toSummary);

    const remote = await Promise.all(accounts.map(async (account) => {
      try {
        const service = getService(account.type);
        if (account.type === 'imap') {
          return await service.searchEmails(account, query, folder, limit);
        }
        return await service.searchEmails(account, query, limit);
      } catch {
        return [];
      }
    }));

    const merged = new Map();
    for (const email of [...local, ...remote.flat()]) {
      if (email?.id && !merged.has(email.id)) merged.set(email.id, email);
    }
    const results = Array.from(merged.values());
    results.sort((a, b) => {
      const ta = Date.parse(a.date || '');
      const tb = Date.parse(b.date || '');
      return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
    });
    res.json(results.slice(0, limit));
  } catch (err) {
    console.error('Search-all emails error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/emails/search-attachments-all?q=...&type=...&folder=INBOX&limit=50
router.get('/search-attachments-all', async (req, res) => {
  const query = req.query.q || '';
  const type = req.query.type || '';
  const folder = req.query.folder || 'INBOX';
  const limit = pageSize(req.query.limit);

  try {
    const accounts = store.getAccounts();
    if (!accounts.length) return res.json([]);

    const results = await Promise.all(accounts.map(async (account) => {
      try {
        const service = getService(account.type);
        if (!service.searchAttachments) return [];
        return await service.searchAttachments(account, query, type, folder, limit);
      } catch {
        return [];
      }
    }));

    const merged = results.flat();
    merged.sort((a, b) => {
      const ta = Date.parse(a.date || '');
      const tb = Date.parse(b.date || '');
      return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
    });
    res.json(merged.slice(0, limit));
  } catch (err) {
    console.error('Search-attachments-all error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/emails/snoozed — list all active (not-yet-due) snoozes across accounts.
router.get('/snoozed', (req, res) => {
  res.json(store.getSnoozes());
});

// GET /api/emails/daily-report — the pending report, if any. Reading it no
// longer clears it: that made it one-shot across every client, so whichever
// device polled first (often a phone in a pocket) swallowed it and the desktop
// never showed it. It stays until dismissed or until it is two days old.
const REPORT_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
router.get('/daily-report', (req, res) => {
  const report = store.getPendingReport();
  const madeAt = Date.parse(report?.createdAt || report?.date || '');
  if (report && Number.isFinite(madeAt) && Date.now() - madeAt > REPORT_MAX_AGE_MS) {
    store.clearPendingReport();
    return res.json(null);
  }
  res.json(report || null);
});

// POST /api/emails/daily-report/dismiss  Body: { date? } — the reader closed it.
// The date guards against dismissing a newer report than the one on screen.
router.post('/daily-report/dismiss', (req, res) => {
  const report = store.getPendingReport();
  const date = req.body?.date;
  if (report && (!date || date === report.date)) store.clearPendingReport();
  res.json({ success: true });
});

// ─── Outbox ─────────────────────────────────────────────────────────────────

// Every queued, retrying, failed, and recently sent message.
router.get('/outbox/:jobId', (req, res) => {
  const item = store.getSendQueueItem(req.params.jobId);
  if (!item) return res.status(404).json({ error: 'Message not found' });
  res.json(item);
});
router.patch('/outbox/:jobId', (req, res) => {
  try { res.json(require('../services/sendQueueService').editQueuedSend(req.params.jobId, req.body)); }
  catch (error) { res.status(400).json({ error: error.message }); }
});

router.get('/search-coverage', (req, res) => res.json(require('../services/searchCoverageService').coverage()));
router.post('/search-backfill', (req, res) => { try { const coverage = require('../services/searchCoverageService'); res.status(202).json(coverage.publicJob(coverage.start(req.body || {}))); } catch (e) { res.status(400).json({ error: e.message }); } });
router.get('/shared-drafts', (req, res) => { try { res.json(require('../services/sharedDraftService').list()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/sync-status', (req, res) => res.json(require('../services/mailWatchService').syncStatus()));
router.post('/sync/:accountId', (req, res) => {
  if (!store.getAccount(req.params.accountId)) return res.status(404).json({ error: 'Account not found' });
  require('../services/mailWatchService').handleNewMail(req.params.accountId, { source: 'manual-recovery' }).catch(console.error);
  res.status(202).json({ accepted: true });
});

router.get('/outbox', (req, res) => res.json(listOutbox()));

router.post('/outbox/:jobId/retry', (req, res) => {
  try {
    res.json({ success: true, job: retryQueuedSend(req.params.jobId, { acknowledgeUncertain: req.body.acknowledgeUncertain === true }) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/outbox/:jobId/cancel', (req, res) => {
  try {
    res.json({ success: true, job: cancelQueuedSend(req.params.jobId) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/outbox/:jobId', (req, res) => {
  try { res.json({ success: store.removeSendQueueItem(req.params.jobId) }); }
  catch (error) { res.status(400).json({ error: error.message }); }
});

// ─── Rules & templates ──────────────────────────────────────────────────────

router.get('/rules', (req, res) => res.json(store.getRules()));

router.put('/rules', (req, res) => {
  const rules = rulesService.sanitizeRules(req.body.rules);
  store.saveRules(rules);
  res.json(rules);
});

// Preview which of the supplied emails a candidate rule would match — no
// action is taken, so the user can check a rule before enabling it.
router.post('/rules/preview', (req, res) => {
  const emails = Array.isArray(req.body.emails) ? req.body.emails.slice(0, 500) : [];
  const rule = rulesService.sanitizeRule({ ...req.body.rule, enabled: true });
  const matched = rulesService.previewRule(rule, emails);
  res.json({ matched, messages: emails.filter(e => matched.includes(e.id)).map(e => ({ id: e.id, subject: e.subject, from: e.from, actions: rule.actions })) });
});

// Run the stored rules over a batch of messages. Rules also run automatically
// server-side on arrival; this is the manual "apply to existing mail" path.
router.post('/rules/run', async (req, res) => {
  const emails = Array.isArray(req.body.emails) ? req.body.emails.slice(0, 200) : [];
  try {
    const result = await rulesService.applyRules(emails, { force: req.body.force === true });
    if (result.applied.length) invalidateCounts();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/rules/schema', (req, res) => res.json({
  fields: rulesService.FIELDS,
  operators: rulesService.OPS,
  actions: rulesService.ACTIONS,
}));

router.get('/templates', (req, res) => res.json(store.getTemplates()));
router.put('/templates', (req, res) => {
  const templates = (Array.isArray(req.body.templates) ? req.body.templates : []).slice(0, 100).map(t => ({
    id: t.id || uuidv4(), name: String(t.name || 'Template').slice(0, 80), subject: String(t.subject || '').slice(0, 300), body: String(t.body || '').slice(0, 50000)
  }));
  store.saveTemplates(templates); res.json(templates);
});

// POST /api/emails/categorize
router.post('/categorize', async (req, res) => {
  if (!Array.isArray(req.body?.emails)) return res.status(400).json({ error: 'emails array required' });
  // Every uncached message is sent to the paid AI provider, so a request is
  // bounded the same way /api/ai/priority is.
  const emails = req.body.emails.slice(0, 200);

  const cached = store.getEmailCategories();
  const overrides = store.getCategoryOverrides();
  // A sender the user has sorted by hand never goes to the AI at all.
  const uncached = emails.filter(e => !overrideFor(e.from, overrides) && (!cached[e.id] || !VALID_CATEGORIES.has(cached[e.id])));

  if (uncached.length) {
    let fresh = await categorizeEmailsWithAI(uncached);
    if (!fresh) fresh = categorizeEmails(uncached);
    // The AI may omit some ids from its response. Fill any gaps with the
    // rule-based categorizer so every requested email gets cached — otherwise
    // the missing ones default to 'Primary' and are re-sent to the AI forever.
    const missing = uncached.filter(e => !fresh[e.id]);
    if (missing.length) Object.assign(fresh, categorizeEmails(missing));
    store.saveEmailCategories(fresh);
    Object.assign(cached, fresh);
  }

  const result = {};
  for (const e of emails) result[e.id] = overrideFor(e.from, overrides) || cached[e.id] || 'Primary';
  res.json({ categories: result });
});

// ─── Category overrides ("always put this sender in…") ──────────────────────
// GET    /api/emails/category-overrides
// PUT    /api/emails/category-overrides  Body: { from, scope: 'sender'|'domain', category }
// DELETE /api/emails/category-overrides  Body: { key, scope }
router.get('/category-overrides', (req, res) => res.json(store.getCategoryOverrides()));

router.put('/category-overrides', (req, res) => {
  const { from, scope = 'sender', category } = req.body || {};
  if (!VALID_CATEGORIES.has(category)) return res.status(400).json({ error: 'Unknown category' });
  if (!['sender', 'domain'].includes(scope)) return res.status(400).json({ error: 'scope must be "sender" or "domain"' });
  const key = scope === 'sender' ? senderAddress(from) : senderDomain(from);
  if (!key || !/^[^\s@]*@?[a-z0-9.-]+\.[a-z0-9-]+$/i.test(key)) return res.status(400).json({ error: 'Could not read a sender address' });
  const overrides = store.getCategoryOverrides();
  const bucket = scope === 'sender' ? overrides.senders : overrides.domains;
  if (!bucket[key] && Object.keys(bucket).length >= 2000) return res.status(400).json({ error: 'Too many category overrides' });
  bucket[key] = category;
  store.saveCategoryOverrides(overrides);
  res.json({ success: true, key, scope, category, overrides });
});

router.delete('/category-overrides', (req, res) => {
  const { key, scope = 'sender' } = req.body || {};
  const overrides = store.getCategoryOverrides();
  const bucket = scope === 'domain' ? overrides.domains : overrides.senders;
  delete bucket[String(key || '').toLowerCase()];
  store.saveCategoryOverrides(overrides);
  res.json({ success: true, overrides });
});

// POST /api/emails/trigger-report — force-run the daily report immediately.
// It sends real mail, so it stays a development-only affordance.
router.post('/trigger-report', async (req, res) => {
  if (process.env.NODE_ENV === 'production' && process.env.HERMES_ALLOW_TRIGGER_REPORT !== 'true') {
    return res.status(403).json({ error: 'Disabled in production. Set HERMES_ALLOW_TRIGGER_REPORT=true to allow.' });
  }
  const { runDailyReport } = require('../services/reportService');
  store.saveLastReportDate(''); // reset so it runs
  try {
    await runDailyReport();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Mobile push registration ───────────────────────────────────────────────
// The arrival pipeline already indexes, runs rules, and notifies the desktop
// shell; these let a phone subscribe to the same events.

// POST /api/emails/devices — register (or refresh) this device's push token.
// Body: { token, platform, accountIds? }
router.post('/devices', (req, res) => {
  try {
    const device = pushService.registerDevice({ ...req.body, accessDeviceId: req.auth?.deviceId });
    res.json({ success: true, device: { platform: device.platform, accountIds: device.accountIds, privateContent: device.privateContent } });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/emails/devices — stop sending push to this device.
router.delete('/devices', (req, res) => {
  res.json({ success: pushService.unregisterDevice(req.body?.token || req.query.token) });
});

// ─── Contacts ───────────────────────────────────────────────────────────────
// Derived from indexed mail rather than a synced address book — see
// contactsService for why frequency plus recency is the right ranking.

// GET /api/emails/contacts?q=al&limit=10&accountId=
router.get('/contacts', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 10, 50);
  res.json(contactsService.search(req.query.q || '', {
    limit,
    accountId: req.query.accountId || null,
  }));
});

// ─── Unified inbox ──────────────────────────────────────────────────────────

// GET /api/emails/unified?folder=INBOX&limit=50
// One date-ordered list across every account. Page tokens are per-account, so
// the client sends back the whole map it received to continue.
//
// An account with no further pages is reported as an explicit `null` rather
// than being left out of the map. Omitting it read back as `undefined` on the
// next request, which is indistinguishable from "first page", so every
// exhausted account had its first page fetched and appended again on each
// "Load more" — the same fifty messages, over and over.
router.get('/unified', async (req, res) => {
  const folder = req.query.folder || 'INBOX';
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);

  let tokens = {};
  if (req.query.pageTokens) {
    try { tokens = JSON.parse(req.query.pageTokens) || {}; } catch { tokens = {}; }
  }

  const accounts = store.getAccounts();
  if (!accounts.length) return res.json({ emails: [], nextTokens: {}, errors: [] });

  const nextTokens = {};
  const errors = [];

  // A continuation request is one that carried tokens. On a first load the map
  // is empty and every account is fetched from the start.
  const isContinuation = Object.keys(tokens).length > 0;

  const pages = await Promise.all(accounts.map(async (account) => {
    const token = tokens[account.id];
    // An account that has already run out must not be asked again. Both an
    // explicit null and a missing entry on a continuation mean "exhausted".
    if (token === null || (isContinuation && token === undefined)) {
      nextTokens[account.id] = null;
      return [];
    }
    try {
      const service = getService(account.type);
      const result = await service.fetchEmails(account, folder, limit, token || null);
      nextTokens[account.id] = result?.nextToken || null;
      if (!token) store.saveEmailCache(`list:${account.id}:${folder}:`, result);
      searchIndex.indexSummaries(result?.emails || []);
      accountHealth.noteSuccess(account.id);
      return result?.emails || [];
    } catch (err) {
      accountHealth.noteFailure(account.id, err);
      errors.push({ accountId: account.id, email: account.email, error: err.message });
      // A provider being down should not blank out the other accounts. Keep
      // its token as-is so a later retry resumes where it left off instead of
      // treating the failure as the end of the mailbox.
      nextTokens[account.id] = token ?? null;
      // The cached copy is of the first page only. Serving it for a "load
      // more" appended fifty messages the list already showed.
      if (token) return [];
      const cached = store.getEmailCache(`list:${account.id}:${folder}:`);
      return cached ? (cached.value.emails || []) : [];
    }
  }));

  // De-duplicate before sorting: a provider can return the same message on two
  // sides of a cursor, and the client appends whatever arrives.
  const seen = new Set();
  const merged = [];
  for (const email of pages.flat()) {
    if (!email?.id || seen.has(email.id)) continue;
    seen.add(email.id);
    merged.push(email);
  }
  merged.sort((a, b) => {
    const ta = Date.parse(a.date || '');
    const tb = Date.parse(b.date || '');
    return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
  });

  // Everything fetched is returned. Trimming the merge to `limit` dropped the
  // tail of every account's page while its token still advanced past it, so
  // with three accounts two thirds of each "load more" was never seen again.
  res.json({ emails: merged, nextTokens, errors });
});

// ─── Vacation auto-responder ────────────────────────────────────────────────

router.get('/vacation', (req, res) => {
  const config = vacationService.settings();
  res.json({ ...config, active: vacationService.isActive() });
});

router.put('/vacation', (req, res) => {
  const body = req.body || {};
  const iso = (value) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };

  const saved = store.saveVacationSettings({
    enabled: body.enabled === true,
    subject: String(body.subject || 'Out of office').slice(0, 300),
    message: String(body.message || '').slice(0, 20000),
    startAt: iso(body.startAt),
    endAt: iso(body.endAt),
    accountIds: Array.isArray(body.accountIds) ? body.accountIds.slice(0, 20) : [],
    knownContactsOnly: body.knownContactsOnly === true,
    cooldownDays: Math.min(Math.max(Number(body.cooldownDays) || 4, 1), 30),
  });

  // Turning the responder on starts a fresh conversation with everyone; the
  // old log would otherwise suppress replies left over from a past trip.
  if (saved.enabled && body.resetLog !== false) store.clearAutoReplyLog();

  const config = vacationService.settings();
  res.json({ ...config, active: vacationService.isActive() });
});

// ─── Signatures ─────────────────────────────────────────────────────────────
// Keyed by account id, and by `${accountId}:${aliasEmail}` for an alias, so
// sending from a second identity signs with that identity.

router.get('/signatures', (req, res) => res.json(store.getSignatures()));

router.put('/signatures', (req, res) => {
  const incoming = req.body?.signatures;
  const out = {};
  if (incoming && typeof incoming === 'object') {
    for (const [key, value] of Object.entries(incoming).slice(0, 100)) {
      out[String(key).slice(0, 200)] = String(value ?? '').slice(0, 20000);
    }
  }
  res.json(store.saveSignatures(out));
});

// ─── Follow-up reminders ────────────────────────────────────────────────────

router.get('/followups', (req, res) => {
  const order = { due: 0, waiting: 1, replied: 2 };
  const list = [...store.getFollowups()].sort((a, b) =>
    (order[a.status] ?? 3) - (order[b.status] ?? 3) || Date.parse(a.dueAt) - Date.parse(b.dueAt));
  res.json(list);
});

// POST /api/emails/followups  Body: { accountId, to, cc?, subject, threadId?, sentAt?, days }
// For a message already sent; the composer sets one up through /send instead.
router.post('/followups', (req, res) => {
  const account = store.getAccount(req.body?.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  try {
    res.json(followupService.createFollowup({ ...req.body, accountId: account.id }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/followups/:id/remind', (req, res) => {
  try {
    res.json(followupService.remindAgain(req.params.id, req.body?.days));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/followups/:id', (req, res) => {
  res.json({ success: store.removeFollowup(req.params.id) });
});

// ─── Sender screener ────────────────────────────────────────────────────────

// GET /api/emails/screener — settings plus everything waiting, by sender.
router.get('/screener', async (req, res) => {
  try {
    res.json(await screenerService.listPending());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/emails/screener  Body: { enabled?, folder? }
router.put('/screener', (req, res) => {
  res.json(screenerService.configure(req.body || {}));
});

// POST /api/emails/screener/decide  Body: { sender, decision: 'allow'|'block' }
router.post('/screener/decide', async (req, res) => {
  try {
    const result = await screenerService.decide(req.body || {});
    invalidateCounts();
    res.json({ success: result.failed === 0, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/emails/screener/senders  Body: { sender } — undo a decision.
router.delete('/screener/senders', (req, res) => {
  res.json(screenerService.forget(req.body?.sender || req.query.sender));
});

// ─── Muted conversations ────────────────────────────────────────────────────

// ─── Newsletter digest ──────────────────────────────────────────────────────
// GET  /api/emails/digest                    what is waiting, grouped by sender
// PUT  /api/emails/digest                    { enabled?, folder?, deliverAt?, autoDetect? }
// POST /api/emails/digest/senders            { sender, decision: 'digest'|'keep'|'remove' }
// POST /api/emails/digest/release            { sender } — not a newsletter: back to the inbox
// POST /api/emails/digest/read-all           mark everything waiting as read
router.get('/digest', async (req, res) => {
  try { res.json(await require('../services/digestService').list()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
router.put('/digest', (req, res) => {
  try { res.json(require('../services/digestService').configure(req.body || {})); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/digest/senders', (req, res) => {
  try { res.json(require('../services/digestService').setSender(req.body?.sender, req.body?.decision)); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/digest/release', async (req, res) => {
  try { const result = await require('../services/digestService').release(req.body?.sender); invalidateCounts(); res.json(result); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/digest/read-all', async (req, res) => {
  try { const result = await require('../services/digestService').markAllRead(); invalidateCounts(); res.json(result); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/muted', (req, res) => res.json(store.getMutedThreads()));

// ─── Notification preferences ───────────────────────────────────────────────

router.get('/notification-settings', (req, res) => res.json(store.getNotificationSettings()));

router.put('/notification-settings', (req, res) => {
  const body = req.body || {};
  const time = (value, fallback) => (/^\d{1,2}:\d{2}$/.test(String(value || '')) ? String(value) : fallback);
  let timeZone = null;
  if (typeof body.timeZone === 'string' && body.timeZone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: body.timeZone }); timeZone = body.timeZone.slice(0, 64); } catch { /* unknown zone */ }
  }
  res.json(store.saveNotificationSettings({
    vipOnly: body.vipOnly === true,
    vips: (Array.isArray(body.vips) ? body.vips : [])
      .map(v => String(v || '').trim().toLowerCase().slice(0, 200))
      .filter(v => /^@?[^\s@]+(@[^\s@]+)?\.[^\s@]+$/.test(v))
      .slice(0, 200),
    timeZone,
    quietHours: {
      enabled: body.quietHours?.enabled === true,
      start: time(body.quietHours?.start, '22:00'),
      end: time(body.quietHours?.end, '07:00'),
      allowVips: body.quietHours?.allowVips !== false,
    },
  }));
});

// ─── Settings backup ────────────────────────────────────────────────────────
// Rules, templates, signatures, aliases, and the auto-responder, as one JSON
// file. Credentials are deliberately not part of it: a settings backup is
// something people email to themselves.

router.get('/settings-export', (req, res) => {
  const accounts = store.getAccounts();
  const emailOf = Object.fromEntries(accounts.map(a => [a.id, a.email]));
  // Account ids are per-installation; key everything by address instead so a
  // backup restores onto a fresh install with the same accounts re-added.
  const byEmail = (id) => emailOf[id] || null;
  const signatures = {};
  for (const [key, value] of Object.entries(store.getSignatures())) {
    const [id, ...alias] = key.split(':');
    const email = byEmail(id);
    if (email) signatures[[email, ...alias].join(':')] = value;
    else if (!key.includes(':')) signatures[key] = value;
  }
  const { enabled, subject, message, startAt, endAt, accountIds, knownContactsOnly, cooldownDays } = store.getVacationSettings();
  res.setHeader('Content-Disposition', `attachment; filename="hermes-settings-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json({
    format: 'hermes-settings',
    version: 1,
    exportedAt: new Date().toISOString(),
    rules: store.getRules().map(r => ({ ...r, accountEmail: r.accountId ? byEmail(r.accountId) : undefined, accountId: undefined })),
    templates: store.getTemplates(),
    signatures,
    aliases: Object.fromEntries(accounts.map(a => [a.email, store.getAliases(a.id)])),
    vacation: {
      enabled, subject, message, startAt, endAt, knownContactsOnly, cooldownDays,
      accountEmails: (accountIds || []).map(byEmail).filter(Boolean),
    },
    notifications: store.getNotificationSettings(),
    screener: (({ enabled, folder, allowed, blocked }) => ({ enabled, folder, allowed, blocked }))(store.getScreenerSettings()),
    categoryOverrides: store.getCategoryOverrides(),
    digest: (({ folder, deliverAt, autoDetect, senders, excluded }) => ({ folder, deliverAt, autoDetect, senders, excluded }))(store.getDigestSettings()),
  });
});

// POST /api/emails/settings-import  Body: the file settings-export produced.
// Replaces rules and templates; merges signatures and aliases for accounts that
// exist here; anything addressed to an unknown account is reported, not lost.
router.post('/settings-import', (req, res) => {
  const data = req.body || {};
  if (data.format !== 'hermes-settings') return res.status(400).json({ error: 'Not a Hermes settings file' });

  const accounts = store.getAccounts();
  const idOf = Object.fromEntries(accounts.map(a => [String(a.email).toLowerCase(), a.id]));
  const lookup = (email) => idOf[String(email || '').toLowerCase()] || null;
  const skipped = [];

  if (Array.isArray(data.rules)) {
    const rules = data.rules.map(r => {
      const accountId = r.accountEmail ? lookup(r.accountEmail) : undefined;
      if (r.accountEmail && !accountId) skipped.push(`rule "${r.name}" (no account ${r.accountEmail})`);
      return { ...r, accountId };
    }).filter(r => !r.accountEmail || r.accountId);
    store.saveRules(rulesService.sanitizeRules(rules));
  }

  if (Array.isArray(data.templates)) {
    store.saveTemplates(data.templates.slice(0, 100).map(t => ({
      id: t.id || uuidv4(), name: String(t.name || 'Template').slice(0, 80), subject: String(t.subject || '').slice(0, 300), body: String(t.body || '').slice(0, 50000),
    })));
  }

  if (data.signatures && typeof data.signatures === 'object') {
    const merged = { ...store.getSignatures() };
    for (const [key, value] of Object.entries(data.signatures).slice(0, 200)) {
      const [email, ...alias] = key.split(':');
      const id = email.includes('@') ? lookup(email) : null;
      if (email.includes('@') && !id) { skipped.push(`signature for ${email}`); continue; }
      merged[id ? [id, ...alias].join(':') : key] = String(value ?? '').slice(0, 20000);
    }
    store.saveSignatures(merged);
  }

  if (data.aliases && typeof data.aliases === 'object') {
    for (const [email, list] of Object.entries(data.aliases)) {
      const id = lookup(email);
      if (!id) { if (Array.isArray(list) && list.length) skipped.push(`aliases for ${email}`); continue; }
      const clean = (Array.isArray(list) ? list : []).slice(0, 20)
        .map(a => ({ email: String(a.email || '').trim().slice(0, 200), name: String(a.name || '').trim().slice(0, 120), isDefault: a.isDefault === true }))
        .filter(a => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email));
      store.saveAliases(id, clean);
    }
  }

  if (data.vacation && typeof data.vacation === 'object') {
    const v = data.vacation;
    store.saveVacationSettings({
      // Never switch an auto-responder on as a side effect of a restore.
      enabled: false,
      subject: String(v.subject || 'Out of office').slice(0, 300),
      message: String(v.message || '').slice(0, 20000),
      startAt: v.startAt || null,
      endAt: v.endAt || null,
      accountIds: (v.accountEmails || []).map(lookup).filter(Boolean),
      knownContactsOnly: v.knownContactsOnly === true,
      cooldownDays: Math.min(Math.max(Number(v.cooldownDays) || 4, 1), 30),
    });
  }

  if (data.notifications && typeof data.notifications === 'object') {
    const n = data.notifications;
    const time = (value, fallback) => (/^\d{1,2}:\d{2}$/.test(String(value || '')) ? String(value) : fallback);
    store.saveNotificationSettings({
      vipOnly: n.vipOnly === true,
      vips: (Array.isArray(n.vips) ? n.vips : []).map(v => String(v || '').trim().toLowerCase().slice(0, 200)).filter(Boolean).slice(0, 200),
      timeZone: typeof n.timeZone === 'string' ? n.timeZone.slice(0, 64) : null,
      quietHours: {
        enabled: n.quietHours?.enabled === true,
        start: time(n.quietHours?.start, '22:00'),
        end: time(n.quietHours?.end, '07:00'),
        allowVips: n.quietHours?.allowVips !== false,
      },
    });
  }

  if (data.digest && typeof data.digest === 'object') {
    const clean = (list) => (Array.isArray(list) ? list : []).map(screenerService.normalizeSender).filter(Boolean).slice(0, 5000);
    const d = data.digest;
    store.saveDigestSettings({
      // Never switched on by a restore: it would start moving mail unannounced.
      folder: typeof d.folder === 'string' && d.folder.trim() ? d.folder.trim().slice(0, 100) : undefined,
      deliverAt: /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(d.deliverAt || '')) ? String(d.deliverAt) : undefined,
      autoDetect: typeof d.autoDetect === 'boolean' ? d.autoDetect : undefined,
      senders: clean(d.senders),
      excluded: clean(d.excluded),
    });
  }

  if (data.categoryOverrides && typeof data.categoryOverrides === 'object') {
    const clean = (map) => Object.fromEntries(Object.entries(map && typeof map === 'object' ? map : {})
      .filter(([key, value]) => VALID_CATEGORIES.has(value) && /^[^\s@]*@?[a-z0-9.-]+\.[a-z0-9-]+$/i.test(key))
      .slice(0, 2000)
      .map(([key, value]) => [key.toLowerCase(), value]));
    const current = store.getCategoryOverrides();
    store.saveCategoryOverrides({
      senders: { ...current.senders, ...clean(data.categoryOverrides.senders) },
      domains: { ...current.domains, ...clean(data.categoryOverrides.domains) },
    });
  }

  if (data.screener && typeof data.screener === 'object') {
    const clean = (list) => (Array.isArray(list) ? list : []).map(screenerService.normalizeSender).filter(Boolean).slice(0, 5000);
    store.saveScreenerSettings({
      // Like the auto-responder, never switched on as a side effect of a
      // restore — it would start moving mail out of the inbox unannounced.
      folder: typeof data.screener.folder === 'string' && data.screener.folder.trim() ? data.screener.folder.trim().slice(0, 100) : undefined,
      allowed: clean(data.screener.allowed),
      blocked: clean(data.screener.blocked),
    });
  }

  res.json({ success: true, skipped });
});

// ─── Mailbox export ─────────────────────────────────────────────────────────

// GET /api/emails/export?accountId=...&folder=INBOX&limit=5000
// Streams the folder as mbox, the format every other mail client imports.
router.get('/export', (req, res) => streamExport(req, res, {
  accountId: req.query.accountId,
  folder: req.query.folder,
  limit: req.query.limit,
}));

// POST /api/emails/export-ticket  Body: { accountId, folder, limit }
// A browser download cannot send the Authorization header, and the query-string
// token is accepted on the live-update stream only. A single-use ticket makes
// the export a plain link without the master token in it.
router.post('/export-ticket', (req, res) => {
  const account = store.getAccount(req.body?.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const { token, expiresIn } = downloadTickets.issue({
    kind: 'export',
    accountId: account.id,
    folder: String(req.body?.folder || 'INBOX'),
    limit: req.body?.limit,
  });
  res.json({ url: `/api/emails/export-ticket/${token}`, expiresIn });
});

// GET /api/emails/export-ticket/:token — reachable without the API token; the
// ticket is the credential.
router.get('/export-ticket/:token', (req, res) => {
  const claim = downloadTickets.redeem(req.params.token);
  if (!claim || claim.kind !== 'export') return res.status(404).json({ error: 'This download link has expired' });
  return streamExport(req, res, { accountId: claim.accountId, folder: claim.folder, limit: claim.limit });
});

async function streamExport(req, res, { accountId, folder: requestedFolder, limit: requestedLimit }) {
  const account = store.getAccount(accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const folder = requestedFolder || 'INBOX';
  const limit = Math.min(parseInt(requestedLimit, 10) || 5000, 50000);
  const filename = exportService.suggestFilename(account, folder);

  res.setHeader('Content-Type', 'application/mbox');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  // The total size is unknown until the last message is written, so this has
  // to be a chunked response rather than one with a Content-Length.
  res.setHeader('Transfer-Encoding', 'chunked');

  let aborted = false;
  req.on('close', () => { aborted = true; });

  try {
    const result = await exportService.exportFolder(account, res, {
      folder,
      limit,
      onProgress: () => { if (aborted) throw new Error('Client disconnected'); },
    });
    console.log(`[export] ${account.email}/${folder}: ${result.exported} exported, ${result.failed} skipped`);
    res.end();
  } catch (err) {
    console.error('Export error:', err.message);
    // Headers are long gone by this point, so the only honest signal left is
    // an mbox comment at the tail and a truncated stream.
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else if (!res.destroyed) res.end(`\n\nX-Hermes-Export-Error: ${String(err.message).replace(/[\r\n]+/g, ' ')}\n`);
  }
}

// GET /api/emails/attachment-ticket/:token
// Redeem a download ticket. Reachable without the API token by design — the
// ticket is the credential — so it is single-use, expires in two minutes, and
// is bound to exactly one attachment.
router.get('/attachment-ticket/:token', async (req, res) => {
  const claim = downloadTickets.redeem(req.params.token);
  // Unknown, expired, and already-spent are deliberately indistinguishable.
  if (!claim || claim.kind !== 'attachment') return res.status(404).json({ error: 'This download link has expired' });

  const account = store.getAccount(claim.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    const attachment = await loadAttachment(account, claim.emailId, claim.index, claim.folder, { pgp: claim.pgp === true });
    sendAttachment(res, attachment, claim.index, claim.inline !== false);
  } catch (err) {
    console.error('Ticketed attachment error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Per-account routes ─────────────────────────────────────────────────────

// GET /api/emails/:accountId?folder=INBOX&limit=50&pageToken=...
router.get('/:accountId', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const folder = req.query.folder || 'INBOX';
  const limit = pageSize(req.query.limit);
  const pageToken = req.query.pageToken || null;

  try {
    const service = getService(account.type);
    const result = await service.fetchEmails(account, folder, limit, pageToken);
    store.saveEmailCache(`list:${account.id}:${folder}:${pageToken || ''}`, result);
    searchIndex.indexSummaries(result.emails || []);
    accountHealth.noteSuccess(account.id);
    res.json(result); // { emails, nextToken }
  } catch (err) {
    accountHealth.noteFailure(account.id, err);
    console.error('Fetch emails error:', err);
    const cached = store.getEmailCache(`list:${account.id}:${folder}:${pageToken || ''}`);
    if (cached) return res.json({ ...cached.value, offline: true, cachedAt: cached.cachedAt });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/emails/:accountId/search?q=...&folder=INBOX&limit=50
router.get('/:accountId/search', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const query = req.query.q || '';
  const folder = req.query.folder || 'INBOX';
  const limit = pageSize(req.query.limit);

  try {
    const service = getService(account.type);
    // IMAP search is folder-scoped (account, query, folder, limit); Gmail/Outlook
    // search across the whole mailbox (account, query, limit).
    const emails = account.type === 'imap'
      ? await service.searchEmails(account, query, folder, limit)
      : await service.searchEmails(account, query, limit);
    res.json(emails);
  } catch (err) {
    // The local index still answers when the provider is unreachable.
    const local = searchIndex.search(query, { accountId: account.id, folder, limit });
    if (local.length) return res.json(local.map(searchIndex.toSummary));
    console.error('Search emails error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/emails/:accountId/folders
router.get('/:accountId/folders', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    const service = getService(account.type);
    if (!service.getFolders) {
      return res.json([
        { name: 'Inbox', path: 'INBOX' },
        { name: 'Sent', path: 'Sent' },
        { name: 'Drafts', path: 'Drafts' },
        { name: 'Trash', path: 'Trash' }
      ]);
    }
    const folders = await service.getFolders(account);
    res.json(folders);
  } catch (err) {
    console.error('Get folders error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Send-as aliases ────────────────────────────────────────────────────────

router.get('/:accountId/aliases', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  res.json(store.getAliases(account.id));
});

router.put('/:accountId/aliases', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const aliases = (Array.isArray(req.body.aliases) ? req.body.aliases : [])
    .slice(0, 20)
    .map(a => ({
      email: String(a.email || '').trim().slice(0, 200),
      name: String(a.name || '').trim().slice(0, 120),
      isDefault: a.isDefault === true,
    }))
    .filter(a => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email));

  // Only one default makes sense.
  let seenDefault = false;
  for (const alias of aliases) {
    if (alias.isDefault && seenDefault) alias.isDefault = false;
    if (alias.isDefault) seenDefault = true;
  }

  res.json(store.saveAliases(account.id, aliases));
});

// GET /api/emails/:accountId/message/:emailId
router.get('/:accountId/message/:emailId', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const emailId = req.params.emailId;
  const folder = req.query.folder || 'INBOX';

  try {
    const service = getService(account.type);

    const target = imapTarget(emailId, folder);
    let body;
    if (account.type === 'imap') {
      body = await service.fetchEmailBody(account, target.uid, target.folder);
    } else {
      body = await service.fetchEmailBody(account, gmailOrOutlookId(emailId));
    }

    // Mark as read (best-effort)
    try {
      if (service.markAsRead && req.query.markRead !== 'false') {
        if (account.type === 'imap') {
          await service.markAsRead(account, target.uid, target.folder);
        } else {
          await service.markAsRead(account, gmailOrOutlookId(emailId));
        }
        searchIndex.setFlags(emailId, { read: true });
        invalidateCounts();
      }
    } catch { /* ignore */ }

    const clientBody = publicBody(body);
    store.saveEmailCache(`body:${account.id}:${emailId}:${folder}`, clientBody);
    searchIndex.indexBody(emailId, body);
    // After caching and indexing, which keep the provider's copy: decrypted
    // text is shown, never stored.
    let protectedBody = null;
    try { protectedBody = await openProtected(account, emailId, folder, clientBody); }
    catch (err) { console.warn('[pgp] Could not open message:', err.message); }
    const response = protectedBody || clientBody;
    if (!protectedBody) {
      const keyEvent = await autocryptEvent(body);
      if (keyEvent) response.keyEvent = keyEvent;
    }
    res.json(response);
  } catch (err) {
    console.error('Fetch email body error:', err);
    const cached = store.getEmailCache(`body:${account.id}:${emailId}:${folder}`);
    if (cached) return res.json({ ...cached.value, offline: true, cachedAt: cached.cachedAt });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/emails/:accountId/message/:emailId/attachment/:index
// Attachment bytes are fetched on demand and streamed straight through, so
// opening a message never has to buffer a 20 MB PDF into a JSON response.
router.get('/:accountId/message/:emailId/attachment/:index', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const index = parseInt(req.params.index, 10);
  if (!Number.isInteger(index) || index < 0) return res.status(400).json({ error: 'Invalid attachment index' });

  try {
    const attachment = await loadAttachment(account, req.params.emailId, index, req.query.folder, { pgp: req.query.pgp === '1' });
    sendAttachment(res, attachment, index, req.query.inline === 'true');
  } catch (err) {
    console.error('Fetch attachment error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/message/:emailId/attachment/:index/ticket
// Mint a single-use, two-minute URL for one attachment.
//
// The mobile app hands attachment URLs to the OS viewer, so the URL leaves the
// app. It used to carry the master API token, which then sat in the system
// browser's history — often synced across the user's devices. A ticket is
// scoped to one file and worthless within minutes.
router.post('/:accountId/message/:emailId/attachment/:index/ticket', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const index = parseInt(req.params.index, 10);
  if (!Number.isInteger(index) || index < 0) return res.status(400).json({ error: 'Invalid attachment index' });

  const { token, expiresIn } = downloadTickets.issue({
    accountId: account.id,
    emailId: req.params.emailId,
    index,
    folder: req.query.folder || 'INBOX',
    // A desktop "Download" wants a file; the phone opens tickets in a viewer.
    inline: req.query.inline !== 'false',
    pgp: req.query.pgp === '1',
  });

  res.json({ url: `/api/emails/attachment-ticket/${token}`, expiresIn });
});

router.get('/:accountId/thread/:threadId', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const service = getService(account.type);
  if (!service.fetchThread) return res.json([]);
  try {
    const items = account.type === 'imap'
      ? await service.fetchThread(account, req.params.threadId, req.query.folder || 'INBOX')
      : await service.fetchThread(account, req.params.threadId);
    for (const item of items) {
      if (item?.summary?.id) searchIndex.indexBody(item.summary.id, item.body);
    }
    const out = [];
    for (const item of items) {
      const body = publicBody(item.body);
      let opened = null;
      if (item?.summary?.id) {
        try { opened = await openProtected(account, item.summary.id, item.summary.folder || req.query.folder || 'INBOX', body); }
        catch (err) { console.warn('[pgp] Could not open thread message:', err.message); }
      }
      out.push({ ...item, body: opened || body });
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/message/:emailId/unsubscribe
// RFC 8058 one-click where the sender supports it, else a mailto request,
// else the URL for the client to open. The headers are re-read here rather
// than taken from the client, so a request can only unsubscribe using what
// the message itself advertised.
router.post('/:accountId/message/:emailId/unsubscribe', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  try {
    const service = getService(account.type);
    const target = imapTarget(req.params.emailId, req.query.folder);
    const body = account.type === 'imap'
      ? await service.fetchEmailBody(account, target.uid, target.folder)
      : await service.fetchEmailBody(account, gmailOrOutlookId(req.params.emailId));
    const result = await unsubscribeService.unsubscribe({
      listUnsubscribe: body?.listUnsubscribe,
      listUnsubscribePost: body?.listUnsubscribePost,
    }, {
      sendMail: (mail) => createQueuedSend({ accountId: account.id, email: mail, undoWindowSec: 0 }),
    });
    res.json({ success: result.method !== 'none', ...result });
  } catch (err) {
    console.error('Unsubscribe error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// POST/DELETE /api/emails/:accountId/thread/:threadId/mute
// Body (POST): { subject? } — kept only so the muted list can be read.
router.post('/:accountId/thread/:threadId/mute', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const item = store.muteThread({
    accountId: account.id,
    threadId: req.params.threadId,
    subject: String(req.body?.subject || '').slice(0, 300),
    mutedAt: new Date().toISOString(),
  });
  res.json({ success: true, muted: item });
});

router.delete('/:accountId/thread/:threadId/mute', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  res.json({ success: store.unmuteThread(account.id, req.params.threadId) });
});

// POST /api/emails/:accountId/import?folder=INBOX
// Body: the raw .mbox or .eml file (application/octet-stream).
router.post('/:accountId/import', express.raw({ type: () => true, limit: '200mb' }), async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Upload an .mbox or .eml file' });

  const folder = String(req.query.folder || 'INBOX');
  try {
    const result = await importService.importInto(account, req.body, folder);
    if (!result.total) return res.status(400).json({ error: 'No messages were found in that file' });
    invalidateCounts();
    console.log(`[import] ${account.email}/${folder}: ${result.imported} of ${result.total} imported`);
    res.json({ success: result.failed === 0 && !result.skipped, folder, ...result });
  } catch (err) {
    console.error('Import error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/:accountId/folders', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  if (!String(req.body.name || '').trim()) return res.status(400).json({ error: 'Folder name is required' });
  try { res.json(await getService(account.type).createFolder(account, String(req.body.name).trim())); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/:accountId/folders/:folderId', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Folder name is required' });
  try { res.json(await getService(account.type).renameFolder(account, req.params.folderId, name)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/emails/:accountId/send
// Optional threading fields for replies: inReplyTo (original Message-ID),
// references (original References), threadId (Gmail), replyToEmailId +
// replyToFolder (composite id — resolved server-side when headers are absent).
router.post('/:accountId/send', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const {
    to, cc, bcc, subject, text, html, attachments, sendAt, undoWindowSec, requestId,
    inReplyTo, references, threadId, replyToEmailId, replyToFolder, sendAs, followUpDays, pgp: pgpRequest,
  } = req.body;
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(requestId))) return res.status(400).json({ error: 'Invalid requestId' });
  // An empty subject is legal mail; the composer asks before sending one.
  if (!String(to || '').trim()) return res.status(400).json({ error: 'At least one recipient is required' });
  if (followUpDays !== undefined && followUpDays !== null) {
    const days = Number(followUpDays);
    if (!Number.isFinite(days) || days <= 0 || days > 60) {
      return res.status(400).json({ error: 'followUpDays must be between 1 hour and 60 days' });
    }
  }

  // A send-as address must be one the account actually registered, or the
  // provider will reject the message (or silently rewrite the From).
  if (sendAs?.email && String(sendAs.email).toLowerCase() !== String(account.email).toLowerCase()) {
    const known = store.getAliases(account.id)
      .some(a => String(a.email).toLowerCase() === String(sendAs.email).toLowerCase());
    if (!known) return res.status(400).json({ error: `${sendAs.email} is not a configured alias for this account` });
  }

  // OpenPGP: checked here, before anything is queued, so a missing key is an
  // error the composer can show rather than a failed send in the outbox. The
  // queue re-checks at send time and never falls back to plaintext.
  const pgpOptions = pgpRequest && (pgpRequest.encrypt === true || pgpRequest.sign === true)
    ? { encrypt: pgpRequest.encrypt === true, sign: pgpRequest.sign === true }
    : null;
  if (pgpOptions) {
    const fromAddress = sendAs?.email || account.email;
    const ready = require('../services/pgpService').readiness({ from: fromAddress, to, cc, bcc });
    if (!ready.canSign) return res.status(400).json({ error: `You have no OpenPGP key for ${fromAddress}. Create or import one in Settings → Encryption.`, code: 'PGP_NO_IDENTITY' });
    if (ready.locked) return res.status(400).json({ error: `Your OpenPGP key for ${fromAddress} is locked. Unlock it first.`, code: 'PGP_LOCKED' });
    if (pgpOptions.encrypt && ready.missing.length) {
      return res.status(400).json({ error: `No OpenPGP key for ${ready.missing.join(', ')}.`, code: 'PGP_MISSING_KEYS', missing: ready.missing });
    }
  }

  try {
    const email = { to, cc, bcc, subject, text, html, attachments, inReplyTo, references, threadId, sendAs };
    if (pgpOptions) email.pgp = pgpOptions;

    // Threading is best-effort: resolve what the client didn't supply.
    try {
      if (replyToEmailId) {
        if (account.type === 'outlook' && !pgpOptions) {
          // Outlook threads via the Graph reply endpoint, not headers.
          email.replyToProviderId = gmailOrOutlookId(replyToEmailId);
        } else if (account.type === 'outlook') {
          // A PGP/MIME message goes to Graph as raw MIME, which threads by its
          // own In-Reply-To/References headers like any other client's mail.
          const meta = await getService('outlook').getThreadingInfo?.(account, gmailOrOutlookId(replyToEmailId));
          if (meta) { email.inReplyTo = email.inReplyTo || meta.inReplyTo; email.references = email.references || meta.references; }
        } else if (!email.inReplyTo) {
          const service = getService(account.type);
          const meta = account.type === 'gmail'
            ? await service.getThreadingInfo(account, gmailOrOutlookId(replyToEmailId))
            : await service.getThreadingInfo(account, imapUid(replyToEmailId), imapFolder(replyToEmailId, replyToFolder));
          if (meta) {
            email.inReplyTo = meta.inReplyTo || email.inReplyTo;
            email.references = meta.references || email.references;
            email.threadId = meta.threadId || email.threadId;
          }
        }
      }
    } catch { /* send without threading rather than failing */ }

    // Everything goes through the queue: it is what makes a send survive a
    // dropped connection, and it is what "Undo send" cancels.
    const queued = createQueuedSend({
      accountId: account.id,
      requestId,
      requestHash: require('crypto').createHash('sha256').update(JSON.stringify(req.body)).digest('hex'),
      email,
      sendAt,
      undoWindowSec: Number(undoWindowSec) || 0,
    });

    // "Remind me if no reply": the clock starts when the message actually
    // goes, and an undone send drops the reminder with it.
    let followup = null;
    if (followUpDays && !store.getFollowups().some(f => f.jobId === queued.id)) {
      try {
        followup = followupService.createFollowup({
          accountId: account.id,
          jobId: queued.id,
          to, cc, subject,
          threadId: email.threadId || null,
          sentAt: queued.sendAt,
          days: Number(followUpDays),
        });
      } catch (err) {
        console.warn('[followup] Not created:', err.message);
      }
    }

    return res.json({
      success: true,
      queued: true,
      jobId: queued.id,
      sendAt: queued.sendAt,
      canUndoUntil: queued.canUndoUntil,
      followupId: followup?.id || null,
    });
  } catch (err) {
    console.error('Send email error:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/drafts — save a draft to the provider's Drafts folder.
// Body: { to, cc, bcc, subject, text, html, attachments, replaceRef? }
// Returns { ref } identifying the server draft so a later save can replace it.
router.post('/:accountId/drafts', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const {
    to, cc, bcc, subject, text, html, attachments, replaceRef, draftId,
    inReplyTo, references, sendAs, replyToEmailId, replyToFolder, pgp: pgpRequest,
  } = req.body;
  try {
    const providerService = getService(account.type);
    if (!providerService.saveDraft) return res.status(400).json({ error: 'Drafts are not supported for this account' });

    // A message the author means to encrypt is not left readable in the
    // provider's Drafts folder: it is stored there encrypted to the author's
    // own key (subject included). Hermes opens it like any encrypted mail.
    // The shared-draft record on this backend stays sealed at rest as before.
    let service = providerService;
    if (pgpRequest?.encrypt === true) {
      if (!providerService.saveRawDraft) return res.status(400).json({ error: `Encrypted drafts are not supported for ${account.type} accounts` });
      const pgpDrafts = require('../services/pgpService');
      if (!pgpDrafts.readiness({ from: sendAs?.email || account.email }).canSign) {
        return res.status(400).json({ error: `You have no OpenPGP key for ${sendAs?.email || account.email}. Create or import one in Settings → Encryption.`, code: 'PGP_NO_IDENTITY' });
      }
      service = {
        ...providerService,
        saveDraft: async (acc, input) => providerService.saveRawDraft(acc, await pgpDrafts.protect(acc, input, { encrypt: true, sign: true, selfOnly: true })),
      };
    }

    const ref = await require('../services/sharedDraftService').save(account, {
      to, cc, bcc, subject, text, html, attachments, inReplyTo, references, sendAs, replyToEmailId, replyToFolder, replaceRef, draftId,
      ...(pgpRequest?.encrypt === true ? { pgp: { encrypt: true } } : {}),
    }, service);
    res.json({ success: true, ref });
  } catch (err) {
    console.error('Save draft error:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// DELETE /api/emails/:accountId/drafts — remove a previously saved server draft.
// Body: { ref }
router.delete('/:accountId/drafts', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const { ref } = req.body || {};
  try {
    const service = getService(account.type);
    if (ref) await require('../services/sharedDraftService').remove(account, ref, service);
    res.json({ success: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// GET /api/emails/:accountId/search-attachments?q=...&type=...&folder=INBOX&limit=50
router.get('/:accountId/search-attachments', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const query = req.query.q || '';
  const type = req.query.type || '';
  const folder = req.query.folder || 'INBOX';
  const limit = pageSize(req.query.limit);

  try {
    const service = getService(account.type);
    if (!service.searchAttachments) {
      return res.json([]);
    }
    const emails = await service.searchAttachments(account, query, type, folder, limit);
    res.json(emails);
  } catch (err) {
    console.error('Search attachments error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/send-queue/:jobId/cancel
// GET /api/emails/:accountId/message/:emailId/pgp-payload?folder=
// The still-encrypted part of a message, for a client that holds its own
// key. The backend needs no key for this and learns nothing new.
router.get('/:accountId/message/:emailId/pgp-payload', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  try {
    const raw = await rawSource(account, req.params.emailId, req.query.folder || 'INBOX');
    if (!raw) return res.status(404).json({ error: 'Message not found' });
    const payload = await pgpService.encryptedPayload(raw);
    if (!payload) return res.status(404).json({ error: 'This message is not OpenPGP-encrypted' });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** The original's Message-ID, References and (Gmail) thread, for a reply. */
async function threadingInfo(account, emailId, folder) {
  const service = getService(account.type);
  if (!service.getThreadingInfo) return null;
  return account.type === 'imap'
    ? service.getThreadingInfo(account, imapUid(emailId), imapFolder(emailId, folder))
    : service.getThreadingInfo(account, gmailOrOutlookId(emailId));
}

// GET /api/emails/:accountId/message/:emailId/threading?folder=
// What a client that builds its own reply (an encrypted one, on the phone)
// needs to put in In-Reply-To and References so the reply threads.
router.get('/:accountId/message/:emailId/threading', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  try {
    const meta = await threadingInfo(account, req.params.emailId, req.query.folder);
    res.json({ inReplyTo: meta?.inReplyTo || null, references: meta?.references || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/send-prebuilt
// Body: { raw: base64 RFC 822 message, requestId?, sendAt?, undoWindowSec?,
//         replyToEmailId?, replyToFolder? }. The reply fields only let Gmail
// file the sent copy in the original's thread; the headers are the client's.
// A message the client built and (usually) encrypted itself. The backend
// reads only the envelope headers and delivers the bytes unchanged, through
// the same durable queue as every other send.
router.post('/:accountId/send-prebuilt', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const { raw, requestId, sendAt, undoWindowSec, replyToEmailId, replyToFolder } = req.body || {};
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(requestId))) return res.status(400).json({ error: 'Invalid requestId' });
  if (typeof raw !== 'string' || !raw) return res.status(400).json({ error: 'raw (base64 message) is required' });
  const bytes = Buffer.from(raw, 'base64');
  if (!bytes.length || bytes.length > 30 * 1024 * 1024) return res.status(400).json({ error: 'Message is empty or too large' });

  const message = pgpService.readPrebuilt(bytes);
  const own = [account.email, ...store.getAliases(account.id).map(a => a.email)].map(e => String(e || '').toLowerCase());
  if (!own.includes(message.from)) return res.status(400).json({ error: `From must be ${account.email} or one of its aliases` });
  if (!message.envelope.to.length) return res.status(400).json({ error: 'At least one recipient is required' });
  if (!getService(account.type).sendRaw) return res.status(400).json({ error: `Prebuilt messages are not supported for ${account.type} accounts` });

  let threadId;
  if (account.type === 'gmail' && typeof replyToEmailId === 'string' && replyToEmailId) {
    try { threadId = (await threadingInfo(account, replyToEmailId, replyToFolder))?.threadId || undefined; }
    catch { /* deliver unthreaded rather than not at all */ }
  }

  try {
    const queued = createQueuedSend({
      accountId: account.id,
      requestId,
      requestHash: require('crypto').createHash('sha256').update(raw).digest('hex'),
      // The real subject is inside the encryption; the outbox shows "[...]".
      email: { prebuilt: raw, to: message.to, cc: message.cc, bcc: message.bcc, subject: message.encrypted ? '[...]' : '(prebuilt message)', ...(threadId ? { threadId } : {}) },
      sendAt,
      undoWindowSec: Number(undoWindowSec) || 0,
    });
    res.json({ success: true, queued: true, jobId: queued.id, sendAt: queued.sendAt, canUndoUntil: queued.canUndoUntil });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/:accountId/send-queue/:jobId/cancel', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    const job = store.getSendQueueItem(req.params.jobId);
    if (!job || job.accountId !== account.id) {
      return res.status(404).json({ error: 'Scheduled send not found' });
    }
    const cancelled = cancelQueuedSend(req.params.jobId);
    res.json({ success: true, jobId: cancelled.id, status: cancelled.status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/emails/:accountId/message/:emailId
router.delete('/:accountId/message/:emailId', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    const service = getService(account.type);
    let result;
    if (account.type === 'imap') {
      const target = imapTarget(req.params.emailId, req.query.folder);
      result = await service.deleteEmail(account, target.uid, target.folder);
    } else {
      result = await service.deleteEmail(account, gmailOrOutlookId(req.params.emailId), req.query.folder);
    }
    searchIndex.remove(req.params.emailId);
    store.removeSnooze(req.params.emailId);
    invalidateCounts();
    // `undoId` addresses the message in Trash. Absent means the delete was
    // permanent (already in Trash, or an IMAP server with no Trash / UIDPLUS).
    const undoId = result?.permanent ? null : undoIdAfterMove(account, req.params.emailId, result);
    res.json({ success: true, permanent: !!result?.permanent, undoId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/message/:emailId/untrash
// Undo a delete. Body: { folder } — where to put it back (default INBOX).
//
// Gmail and Outlook both keep a message's id stable through the bin, so the
// original can be restored exactly. IMAP does not: the message gets a new UID
// in the Trash mailbox and the old one no longer addresses anything, so undo is
// honestly unavailable there rather than silently doing nothing.
router.post('/:accountId/message/:emailId/untrash', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const service = getService(account.type);
  if (!service.untrashEmail) {
    return res.status(400).json({ error: 'Undo is not available for this account' });
  }

  try {
    let result;
    if (account.type === 'imap') {
      // The id is the one the delete handed back: the message's UID in Trash.
      const { uid, folder: trashFolder } = imapTarget(req.params.emailId, req.query.folder);
      result = await service.untrashEmail(account, uid, trashFolder, req.body?.folder || 'INBOX');
    } else {
      result = await service.untrashEmail(account, gmailOrOutlookId(req.params.emailId), req.body?.folder || 'INBOX');
    }
    invalidateCounts();
    res.json({ success: true, restoredId: recomposeId(account, req.params.emailId, result) || req.params.emailId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/message/:emailId/read
router.post('/:accountId/message/:emailId/read', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    const service = getService(account.type);
    if (service.markAsRead) {
      if (account.type === 'imap') {
        const target = imapTarget(req.params.emailId, req.query.folder);
        await service.markAsRead(account, target.uid, target.folder);
      } else {
        await service.markAsRead(account, gmailOrOutlookId(req.params.emailId));
      }
    }
    searchIndex.setFlags(req.params.emailId, { read: true });
    invalidateCounts();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/message/:emailId/unread
router.post('/:accountId/message/:emailId/unread', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  try {
    const service = getService(account.type);
    if (account.type === 'imap') {
      const target = imapTarget(req.params.emailId, req.query.folder);
      await service.markAsUnread(account, target.uid, target.folder);
    } else {
      await service.markAsUnread(account, gmailOrOutlookId(req.params.emailId));
    }
    searchIndex.setFlags(req.params.emailId, { read: false });
    invalidateCounts();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:accountId/message/:emailId/spam', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  try {
    const service = getService(account.type);
    const id = account.type === 'imap' ? imapUid(req.params.emailId) : gmailOrOutlookId(req.params.emailId);
    const folder = account.type === 'imap' ? imapFolder(req.params.emailId, req.query.folder) : (req.query.folder || 'INBOX');
    const result = await service.reportSpam(account, id, folder);
    searchIndex.remove(req.params.emailId);
    forgetSnooze(req.params.emailId);
    invalidateCounts();
    // `undoId` is what an Undo must address; absent means undo is unavailable.
    res.json({ success: true, undoId: undoIdAfterMove(account, req.params.emailId, result) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/emails/:accountId/message/:emailId/unspam
// Undo a spam report. Body/query: { folder } — where to put it back.
router.post('/:accountId/message/:emailId/unspam', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const service = getService(account.type);
  if (!service.unreportSpam) {
    return res.status(400).json({ error: 'Undo is not available for this account' });
  }

  try {
    const id = account.type === 'imap' ? imapUid(req.params.emailId) : gmailOrOutlookId(req.params.emailId);
    const folder = req.body?.folder || req.query.folder || 'INBOX';
    await service.unreportSpam(account, id, folder);
    invalidateCounts();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:accountId/message/:emailId/block', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const sender = String(req.body.sender || '').match(/<([^>]+)>/)?.[1] || String(req.body.sender || '');
  if (!sender.trim()) return res.status(400).json({ error: 'Sender is required' });

  const rules = store.getRules();
  const alreadyBlocked = rules.some(r =>
    r.accountId === account.id &&
    r.actions?.some(a => a.type === 'spam') &&
    r.conditions?.some(c => (c.field === 'from' || c.field === 'fromAddress') && c.value.toLowerCase() === sender.toLowerCase())
  );
  if (!alreadyBlocked) {
    rules.push(rulesService.sanitizeRule({
      name: `Block ${sender}`,
      enabled: true,
      accountId: account.id,
      match: 'all',
      // An exact address match. `from contains` also caught every address
      // that merely ended in this one: blocking a@b.com blocked xa@b.com.
      conditions: [{ field: 'fromAddress', op: 'equals', value: sender.toLowerCase().trim() }],
      actions: [{ type: 'spam' }],
      stopProcessing: true,
    }));
    store.saveRules(rules);
  }

  try {
    const service = getService(account.type);
    const id = account.type === 'imap' ? imapUid(req.params.emailId) : gmailOrOutlookId(req.params.emailId);
    const folder = account.type === 'imap' ? imapFolder(req.params.emailId, req.query.folder) : (req.query.folder || 'INBOX');
    await service.reportSpam(account, id, folder);
    searchIndex.remove(req.params.emailId);
    forgetSnooze(req.params.emailId);
    invalidateCounts();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/emails/:accountId/message/:emailId/star
router.post('/:accountId/message/:emailId/star', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const { starred } = req.body;

  try {
    const service = getService(account.type);
    if (account.type === 'imap') {
      const target = imapTarget(req.params.emailId, req.query.folder);
      await service.toggleStar(account, target.uid, target.folder, starred);
    } else {
      await service.toggleStar(account, gmailOrOutlookId(req.params.emailId), starred);
    }
    searchIndex.setFlags(req.params.emailId, { starred: !!starred });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/message/:emailId/move
router.post('/:accountId/message/:emailId/move', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const { folder: toFolder } = req.body;
  if (!toFolder) return res.status(400).json({ error: 'folder is required' });

  try {
    const service = getService(account.type);
    const sourceFolder = account.type === 'imap'
      ? imapFolder(req.params.emailId, req.query.folder)
      : (req.query.folder || 'INBOX');
    let result;
    if (account.type === 'imap') {
      result = await service.moveEmail(account, imapUid(req.params.emailId), sourceFolder, toFolder);
    } else if (account.type === 'gmail') {
      result = await service.moveEmail(account, gmailOrOutlookId(req.params.emailId), sourceFolder, toFolder);
    } else {
      result = await service.moveEmail(account, gmailOrOutlookId(req.params.emailId), toFolder);
    }
    // The message still exists, just elsewhere — drop it from the index so a
    // stale folder isn't reported, and let the next fetch re-index it.
    searchIndex.remove(req.params.emailId);
    forgetSnooze(req.params.emailId);
    invalidateCounts();
    // The id to use when moving it back. An IMAP server that does not report
    // COPYUID leaves this null, and the client hides Undo rather than offering
    // one that would fail.
    res.json({ success: true, undoId: recomposeId(account, req.params.emailId, result), fromFolder: sourceFolder });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/emails/:accountId/message/:emailId/snooze
// Body: { until: ISO-timestamp, email?: EmailSummary }
router.post('/:accountId/message/:emailId/snooze', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const { until, email } = req.body;
  if (!until || Number.isNaN(new Date(until).getTime()) || new Date(until).getTime() <= Date.now()) {
    return res.status(400).json({ error: 'until must be a future timestamp' });
  }

  const item = store.addSnooze({
    emailId: req.params.emailId,
    accountId: account.id,
    folder: req.query.folder || email?.folder || 'INBOX',
    email: email || null,
    until: new Date(until).toISOString(),
    createdAt: new Date().toISOString(),
  });
  res.json({ success: true, snooze: item });
});

// DELETE /api/emails/:accountId/message/:emailId/snooze — wake an email early
router.delete('/:accountId/message/:emailId/snooze', (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  store.removeSnooze(req.params.emailId);
  res.json({ success: true });
});

// POST /api/emails/:accountId/message/:emailId/rsvp
// Body: { response: 'accepted' | 'declined' | 'tentative', comment?: string }
// Sends the organiser a METHOD:REPLY calendar part, which is what turns an
// invitation into an accepted meeting in their calendar.
router.post('/:accountId/message/:emailId/rsvp', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  const choice = String(req.body?.response || '').toLowerCase();
  const PARTSTAT = { accepted: 'ACCEPTED', declined: 'DECLINED', tentative: 'TENTATIVE' };
  if (!PARTSTAT[choice]) {
    return res.status(400).json({ error: 'response must be "accepted", "declined", or "tentative"' });
  }

  try {
    const service = getService(account.type);
    const emailId = req.params.emailId;
    const target = imapTarget(emailId, req.query.folder);
    const body = account.type === 'imap'
      ? await service.fetchEmailBody(account, target.uid, target.folder)
      : await service.fetchEmailBody(account, gmailOrOutlookId(emailId));

    const invite = body?.calendarInvite;
    if (!invite) return res.status(400).json({ error: 'This message contains no calendar invitation' });
    if (!invite.organizer?.email) {
      return res.status(400).json({ error: 'This invitation names no organiser to reply to' });
    }

    const ics = calendarService.buildReply(invite, account.email, PARTSTAT[choice]);
    const verb = { accepted: 'Accepted', declined: 'Declined', tentative: 'Tentatively accepted' }[choice];

    const queued = createQueuedSend({
      accountId: account.id,
      email: {
        to: invite.organizer.email,
        subject: `${verb}: ${invite.summary || '(no subject)'}`,
        text: req.body?.comment
          ? String(req.body.comment).slice(0, 5000)
          : `${verb} the invitation "${invite.summary || '(no subject)'}".`,
        attachments: [{
          filename: 'invite.ics',
          contentType: 'text/calendar; method=REPLY; charset=utf-8',
          content: Buffer.from(ics, 'utf8').toString('base64'),
        }],
        inReplyTo: body.messageId || undefined,
      },
      undoWindowSec: 0,
    });

    res.json({ success: true, response: choice, jobId: queued.id });
  } catch (err) {
    console.error('RSVP error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Bulk actions ───────────────────────────────────────────────────────────

// A select-all can hand us thousands of ids. Firing them at a provider all at
// once earns a 429 and a temporary ban, and on IMAP they queue behind a single
// connection anyway — so the parallelism bought nothing and just held the
// request open. Bounded batch, bounded concurrency.
const BULK_MAX_IDS = 500;
const BULK_CONCURRENCY = { imap: 1, gmail: 8, outlook: 8 };

async function runBulk(emailIds, worker, accountType = 'imap') {
  const results = { succeeded: 0, failed: 0, errors: [], skipped: 0 };

  let ids = emailIds;
  if (ids.length > BULK_MAX_IDS) {
    results.skipped = ids.length - BULK_MAX_IDS;
    ids = ids.slice(0, BULK_MAX_IDS);
  }

  const limit = BULK_CONCURRENCY[accountType] || 4;
  let cursor = 0;

  const runOne = async (emailId) => {
    try {
      await worker(emailId);
      results.succeeded++;
    } catch (err) {
      results.failed++;
      if (results.errors.length < 5) results.errors.push(String(err?.message || err));
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, ids.length) }, async () => {
    while (cursor < ids.length) await runOne(ids[cursor++]);
  }));

  return results;
}

/**
 * IMAP bulk: one UID-set command per source folder instead of one command per
 * message. `op(folder, uids)` does the provider work; `after(id)` runs for
 * every message that succeeded. Same result shape as runBulk.
 */
async function runImapBulk(emailIds, fallbackFolder, op, after) {
  const results = { succeeded: 0, failed: 0, errors: [], skipped: 0 };
  let ids = emailIds;
  if (ids.length > BULK_MAX_IDS) {
    results.skipped = ids.length - BULK_MAX_IDS;
    ids = ids.slice(0, BULK_MAX_IDS);
  }

  const byFolder = new Map();
  for (const id of ids) {
    const folder = imapFolder(id, fallbackFolder);
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(id);
  }

  for (const [folder, group] of byFolder) {
    try {
      await op(folder, group.map(imapUid));
      results.succeeded += group.length;
      for (const id of group) after(id);
    } catch (err) {
      results.failed += group.length;
      if (results.errors.length < 5) results.errors.push(String(err?.message || err));
    }
  }
  return results;
}

/** Bulk action dispatch: batched on IMAP, bounded-concurrency elsewhere. */
function bulk(account, emailIds, folder, { imap, each, after }) {
  if (account.type === 'imap') return runImapBulk(emailIds, folder, imap, after);
  return runBulk(emailIds, async (emailId) => { await each(emailId); after(emailId); }, account.type);
}

function bulkIds(req, res) {
  const { emailIds } = req.body || {};
  if (!Array.isArray(emailIds) || !emailIds.length) {
    res.status(400).json({ error: 'emailIds array required' });
    return null;
  }
  return emailIds.map(String);
}

// POST /api/emails/:accountId/bulk/delete
router.post('/:accountId/bulk/delete', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const emailIds = bulkIds(req, res);
  if (!emailIds) return;

  const folder = req.query.folder || 'INBOX';
  const service = getService(account.type);

  const results = await bulk(account, emailIds, folder, {
    imap: (from, uids) => service.bulkDelete(account, uids, from),
    each: (emailId) => service.deleteEmail(account, gmailOrOutlookId(emailId), folder),
    after: (emailId) => { searchIndex.remove(emailId); forgetSnooze(emailId); },
  });

  invalidateCounts();
  res.json({ success: results.failed === 0 && !results.skipped, ...results });
});

// POST /api/emails/:accountId/bulk/read
router.post('/:accountId/bulk/read', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const emailIds = bulkIds(req, res);
  if (!emailIds) return;

  const folder = req.query.folder || 'INBOX';
  const service = getService(account.type);
  if (!service.markAsRead) return res.json({ success: true, succeeded: emailIds.length, failed: 0, errors: [] });

  const results = await bulk(account, emailIds, folder, {
    imap: (from, uids) => service.bulkSetFlag(account, uids, from, '\\Seen', true),
    each: (emailId) => service.markAsRead(account, gmailOrOutlookId(emailId)),
    after: (emailId) => searchIndex.setFlags(emailId, { read: true }),
  });

  invalidateCounts();
  res.json({ success: results.failed === 0 && !results.skipped, ...results });
});

// POST /api/emails/:accountId/bulk/unread
router.post('/:accountId/bulk/unread', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const emailIds = bulkIds(req, res);
  if (!emailIds) return;

  const folder = req.query.folder || 'INBOX';
  const service = getService(account.type);

  const results = await bulk(account, emailIds, folder, {
    imap: (from, uids) => service.bulkSetFlag(account, uids, from, '\\Seen', false),
    each: (emailId) => service.markAsUnread(account, gmailOrOutlookId(emailId)),
    after: (emailId) => searchIndex.setFlags(emailId, { read: false }),
  });

  invalidateCounts();
  res.json({ success: results.failed === 0 && !results.skipped, ...results });
});

// POST /api/emails/:accountId/bulk/move
router.post('/:accountId/bulk/move', async (req, res) => {
  const account = store.getAccount(req.params.accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const emailIds = bulkIds(req, res);
  if (!emailIds) return;
  const toFolder = req.body.folder;
  if (!toFolder) return res.status(400).json({ error: 'folder is required' });

  const sourceFolder = req.query.folder || 'INBOX';
  const service = getService(account.type);

  const results = await bulk(account, emailIds, sourceFolder, {
    imap: (from, uids) => service.bulkMove(account, uids, from, toFolder),
    each: (emailId) => (account.type === 'gmail'
      ? service.moveEmail(account, gmailOrOutlookId(emailId), sourceFolder, toFolder)
      : service.moveEmail(account, gmailOrOutlookId(emailId), toFolder)),
    after: (emailId) => { searchIndex.remove(emailId); forgetSnooze(emailId); },
  });

  invalidateCounts();
  res.json({ success: results.failed === 0 && !results.skipped, ...results });
});

router._internals = { loadAttachment, openProtected };
module.exports = router;

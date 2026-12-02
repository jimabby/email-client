const { randomUUID: uuidv4 } = require('crypto');
const store = require('../store');

let intervalHandle = null;
const processingIds = new Set(); // IDs currently being sent

// Every send goes through this queue, so a message composed while the network
// is down is retried rather than lost. Transient failures back off; permanent
// ones (a rejected recipient, an auth error) stop immediately and surface in
// the outbox for the user to fix.
const MAX_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 15000;
const BACKOFF_MAX_MS = 15 * 60 * 1000;

function getService(accountType) {
  if (accountType === 'gmail') return require('./gmailService');
  if (accountType === 'outlook') return require('./outlookService');
  return require('./imapService');
}

function asDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function normalizeSendAt(sendAt, undoWindowSec = 0) {
  const now = Date.now();
  const parsed = asDate(sendAt);
  let sendAtMs = parsed ? parsed.getTime() : now;
  if (sendAtMs < now) sendAtMs = now;
  if (undoWindowSec > 0) {
    sendAtMs = Math.max(sendAtMs, now + undoWindowSec * 1000);
  }
  return new Date(sendAtMs).toISOString();
}

// Network-level problems are worth retrying; a 5xx from the provider is too.
// A malformed address or a revoked token will never succeed on retry.
function isTransient(err) {
  const message = String(err?.message || '');
  const code = String(err?.code || '');
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|ESOCKET/i.test(code)) return true;
  if (/network|timeout|socket|temporarily|try again|rate ?limit|too many requests/i.test(message)) return true;
  if (/\b(429|500|502|503|504)\b/.test(message)) return true;
  if (/getaddrinfo|connect\s/i.test(message)) return true;
  return false;
}

function backoffMs(attempts) {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attempts - 1)));
}

function createQueuedSend({ accountId, email, sendAt, undoWindowSec = 0, requestId, requestHash }) {
  if (requestId) {
    const existing = store.getSendQueue().find(item => item.accountId === accountId && item.requestId === requestId) || store.getSendReceipt?.(accountId, requestId);
    if (existing) {
      if (requestHash && existing.requestHash !== requestHash) throw Object.assign(new Error('This send request was already used for different content'), { status: 409 });
      return existing;
    }
  }
  const normalizedSendAt = normalizeSendAt(sendAt, undoWindowSec);
  const job = {
    id: uuidv4(),
    requestId, requestHash,
    history: [{ at: new Date().toISOString(), status: 'pending', detail: 'Accepted into durable queue' }],
    createdAt: new Date().toISOString(),
    accountId,
    email,
    sendAt: normalizedSendAt,
    nextAttemptAt: normalizedSendAt,
    canUndoUntil: undoWindowSec > 0 ? normalizedSendAt : null,
    status: 'pending',
    attempts: 0,
    error: null,
    // A short summary so the outbox UI never has to hold the full body.
    subject: email?.subject || '(no subject)',
    to: email?.to || '',
  };
  store.addSendQueueItem(job);
  return job;
}

function cancelQueuedSend(jobId) {
  const job = store.getSendQueueItem(jobId);
  if (!job) throw new Error('Scheduled send not found');
  if (job.status !== 'pending' && job.status !== 'retrying' && job.status !== 'failed') {
    throw new Error('Message can no longer be cancelled');
  }
  if (processingIds.has(jobId)) throw new Error('Message is already being sent');
  return store.updateSendQueueItem(jobId, {
    status: 'cancelled',
    cancelledAt: new Date().toISOString(),
  });
}

/** Move a failed job back into the queue for an immediate retry. */
function retryQueuedSend(jobId, { acknowledgeUncertain = false } = {}) {
  const job = store.getSendQueueItem(jobId);
  if (!job) throw new Error('Queued message not found');
  if (job.status === 'uncertain' && !acknowledgeUncertain) throw new Error('Delivery may have succeeded. Check Sent mail and explicitly confirm before retrying.');
  if (job.status === 'sent') throw new Error('Message has already been sent');
  // Re-queueing a job mid-send would send it a second time on the next tick.
  if (job.status === 'sending' || processingIds.has(jobId)) throw new Error('Message is already being sent');
  if (!job.email) throw new Error('This message can no longer be retried');
  return store.updateSendQueueItem(jobId, {
    ...(job.delivery?.rejected?.length ? { email: { ...job.email, smtpRecipients: job.delivery.rejected } } : {}),
    status: 'pending',
    nextAttemptAt: new Date().toISOString(),
    error: null,
    attempts: 0,
  });
}

// Each account drains its own due messages one at a time, but accounts run
// side by side: an SMTP server that hangs for minutes used to hold up every
// other account's mail behind it.
const busyAccounts = new Map(); // accountId -> Promise of its current drain

async function processDueSends() {
  const now = Date.now();
  const due = store.getSendQueue()
    .filter(item => item.status === 'pending' || item.status === 'retrying')
    .filter(item => new Date(item.nextAttemptAt || item.sendAt).getTime() <= now)
    .sort((a, b) => new Date(a.sendAt).getTime() - new Date(b.sendAt).getTime());

  const byAccount = new Map();
  for (const item of due) {
    if (!byAccount.has(item.accountId)) byAccount.set(item.accountId, []);
    byAccount.get(item.accountId).push(item);
  }

  const runs = [];
  for (const [accountId, items] of byAccount) {
    // Already draining: whatever is due now is picked up on a later tick.
    if (busyAccounts.has(accountId)) { runs.push(busyAccounts.get(accountId)); continue; }
    const run = (async () => {
      for (const item of items) await sendOne(item);
    })().finally(() => busyAccounts.delete(accountId));
    busyAccounts.set(accountId, run);
    runs.push(run);
  }

  await Promise.all(runs);
  // Prune sent/cancelled items; failed ones stay visible in the outbox.
  store.pruneSendQueue();
}

async function sendOne(item) {
  // Re-check status in case it was cancelled since the queue was read.
  const fresh = store.getSendQueueItem(item.id);
  if (!fresh || (fresh.status !== 'pending' && fresh.status !== 'retrying')) return;

  if (new Date(fresh.nextAttemptAt || fresh.sendAt).getTime() > Date.now()) return;
  processingIds.add(item.id);
  let providerAccepted = false;
  try {
    const attempts = (fresh.attempts || 0) + 1;
    store.updateSendQueueItem(item.id, {
      status: 'sending',
      sendingAt: new Date().toISOString(),
      attempts,
      error: null,
    });

    try {
      const account = store.getAccount(item.accountId);
      if (!account) throw new Error('Account no longer exists');
      const service = getService(account.type);
      let receipt;
      if (fresh.email?.prebuilt) {
        // Built and encrypted on the client; delivered byte for byte.
        if (!service.sendRaw) throw new Error(`Prebuilt messages are not supported for ${account.type} accounts`);
        const message = require('./pgpService').readPrebuilt(Buffer.from(fresh.email.prebuilt, 'base64'));
        receipt = await service.sendRaw(account, message, fresh.email);
      } else if (fresh.email?.pgp && (fresh.email.pgp.encrypt || fresh.email.pgp.sign)) {
        // Built here, at send time, from the keys as they are now. Any failure
        // fails the send: an encrypted message is never sent in the clear.
        const message = await require('./pgpService').protect(account, fresh.email, fresh.email.pgp);
        if (!service.sendRaw) throw new Error(`Encrypted sending is not supported for ${account.type} accounts`);
        receipt = await service.sendRaw(account, message, fresh.email);
      } else {
        receipt = await service.sendEmail(account, fresh.email);
      }
      providerAccepted = true;
      store.updateSendQueueItem(item.id, {
        status: receipt?.rejected?.length ? 'partial' : 'sent',
        delivery: { accepted: [...new Set([...(fresh.delivery?.accepted || []), ...(receipt?.accepted || []).map(v => typeof v === 'string' ? v : v.address)])],
          rejected: (receipt?.rejected || []).map(v => typeof v === 'string' ? v : v.address) },
        error: receipt?.rejected?.length ? 'Some recipients were rejected. Retry sends only to the rejected recipients.' : null,
        sentAt: fresh.sentAt || new Date().toISOString(),
      });
      if (receipt?.rejected?.length) {
        try { require('./notificationService').notifySendFailed({ subject: item.subject, error: 'Some recipients were rejected. Review partial delivery in Outbox.' }); } catch { /* best effort */ }
      }
    } catch (err) {
      const message = err?.code === 'PGP_LOCKED'
        ? `${err.message} Then retry this message from the Outbox.`
        : err instanceof Error ? err.message : 'Unknown send error';
      // A lost response after DATA / an HTTP send cannot prove non-delivery.
      const explicitRejection = Number(err.responseCode) >= 400 || (Number(err.status || err.response?.status) >= 400 && Number(err.status || err.response?.status) < 500)
        || /\b429\b/.test(message);
      const preConnect = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)$/.test(String(err.code || ''));
      const uncertain = providerAccepted || (isTransient(err) && !explicitRejection && !preConnect);
      const retryable = !uncertain && isTransient(err) && attempts < MAX_ATTEMPTS;
      store.updateSendQueueItem(item.id, {
        status: uncertain ? 'uncertain' : retryable ? 'retrying' : 'failed',
        failedAt: new Date().toISOString(),
        nextAttemptAt: retryable
          ? new Date(Date.now() + backoffMs(attempts)).toISOString()
          : undefined,
        error: uncertain ? 'Delivery is uncertain. Check Sent mail before retrying. ' + message : retryable
          ? `${message} — retrying (attempt ${attempts} of ${MAX_ATTEMPTS})`
          : message,
      });
      if (!retryable) {
        console.error(`[outbox] Giving up on ${item.id}: ${message}`);
        // A message that will never send on its own needs the user's attention.
        try {
          require('./notificationService').notifySendFailed({ subject: item.subject, error: message });
        } catch { /* notifications are best-effort */ }
      }
    }
  } finally {
    processingIds.delete(item.id);
  }
}

/** Everything the outbox UI needs, without the message bodies. */
function listOutbox() {
  return store.getSendQueue().map(({ email, ...rest }) => ({
    ...rest,
    to: rest.to || email?.to || '',
    subject: rest.subject || email?.subject || '(no subject)',
    hasAttachments: !!(email?.attachments && email.attachments.length),
  }));
}

function editQueuedSend(jobId, { to, subject, sendAt, text }) {
  const job = store.getSendQueueItem(jobId);
  if (!job || !job.email) throw new Error('Message is no longer editable');
  // Both kinds of message: a job that is sending, or may already have been
  // delivered ('uncertain'), must never quietly go back to 'pending' — that is
  // a second copy in someone's inbox. Retry, with its explicit confirmation,
  // is the only way to resend those.
  if (!['pending', 'retrying', 'failed', 'cancelled'].includes(job.status) || processingIds.has(jobId)) throw new Error('Message cannot be edited during or after delivery');
  if (job.email.prebuilt) {
    // Its content is sealed; only when it goes can change.
    if (to !== undefined && to !== job.to) throw new Error('This message was encrypted on your device; its recipients and content cannot be edited here');
    if (sendAt && !asDate(sendAt)) throw new Error('Invalid send time');
    const at = normalizeSendAt(sendAt);
    return store.updateSendQueueItem(jobId, { sendAt: at, nextAttemptAt: at, status: 'pending', attempts: 0, error: null });
  }
  if (typeof to !== 'string' || !to.trim()) throw new Error('At least one recipient is required');
  if (sendAt && !asDate(sendAt)) throw new Error('Invalid send time');
  const at = normalizeSendAt(sendAt);
  return store.updateSendQueueItem(jobId, {
    email: { ...job.email, to: to.trim(), subject: String(subject || ''), ...(typeof text === 'string' ? { text, html: '<p>' + text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>') + '</p>' } : {}) },
    to: to.trim(), subject: String(subject || ''), sendAt: at, nextAttemptAt: at,
    status: 'pending', attempts: 0, error: null,
  });
}

function startScheduler() {
  if (intervalHandle) return;
  // A crash can happen after provider acceptance. Never silently resend.
  for (const item of store.getSendQueue()) {
    if (item.status === 'sending') {
      store.updateSendQueueItem(item.id, { status: 'uncertain', error: 'Hermes stopped during delivery. Check Sent mail before retrying.' });
    }
  }
  intervalHandle = setInterval(() => {
    processDueSends().catch(() => {});
  }, 2000);
  intervalHandle.unref?.();
  processDueSends().catch(() => {});
  console.log('📤 Outbox scheduler started (retries transient failures with backoff)');
}

module.exports = {
  createQueuedSend,
  editQueuedSend,
  cancelQueuedSend,
  retryQueuedSend,
  listOutbox,
  processDueSends,
  startScheduler,
  // exported for tests
  _internals: { isTransient, backoffMs, normalizeSendAt },
};

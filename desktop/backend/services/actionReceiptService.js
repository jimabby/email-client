const crypto = require('crypto');
const storage = require('./workflowStore');
const WEEK = 7 * 86400000;
// This wraps the existing provider routes, retaining their cache invalidation.
// A checkpoint survives a crash between a provider mutation and its response.
async function middleware(req, res, next) {
  const id = req.get('X-Hermes-Action-Id');
  if (!id) return next();
  const created = Number(req.get('X-Hermes-Action-Created'));
  if (!/^[a-zA-Z0-9-]{16,80}$/.test(id) || !Number.isFinite(created) || created > Date.now() + 60000 || Date.now() - created > WEEK) {
    return res.status(409).json({ error: 'This queued action expired. Refresh the mailbox before applying it again.' });
  }
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([req.originalUrl, req.body, req.auth?.deviceId || 'master'])).digest('hex');
  const old = storage.read().actions?.[id];
  if (old) {
    if (old.fingerprint !== fingerprint) return res.status(409).json({ error: 'Action ID was already used for a different request.' });
    if (old.status === 'done') return res.json(old.result);
    return res.status(409).json({ error: 'This action may already have changed the mailbox. Refresh and check it before trying a new action.' });
  }
  try {
    storage.update(s => {
      s.actions ||= {};
      for (const [key, value] of Object.entries(s.actions)) if (Date.now() - value.created > WEEK + 86400000) delete s.actions[key];
      if (Object.keys(s.actions).length >= 20000) throw new Error('Action history is full. Try again later.');
      s.actions[id] = { created, fingerprint, status: 'applying' };
    });
  } catch (e) { return res.status(503).json({ error: e.message }); }
  try {
    const store = require('../store');
    const account = store.getAccount(req.params.accountId);
    if (!account) throw new Error('Account was removed.');
    const service = require('./' + (account.type === 'gmail' ? 'gmailService' : account.type === 'outlook' ? 'outlookService' : 'imapService'));
    const ids = require('./emailIds');
    const body = await service.fetchEmailBody(account, ids.providerId(account.type, req.params.emailId), ids.imapFolder(req.params.emailId, req.query.folder));
    if (!body || (req.body.expectedMessageId && body.messageId !== req.body.expectedMessageId)) throw new Error('Message changed or moved since this action was queued.');
  } catch (e) {
    return res.status(409).json({ error: 'Could not verify the original message. Refresh the mailbox before applying this action. ' + e.message });
  }
  const json = res.json.bind(res);
  res.json = value => {
    if (res.statusCode < 300) {
      try { storage.update(s => { s.actions[id] = { created, fingerprint, status: 'done', result: value }; }); }
      catch { res.status(409); return json({ error: 'The action may have completed, but its receipt could not be saved. Refresh the mailbox.' }); }
    }
    return json(value);
  };
  next();
}
module.exports = { middleware };

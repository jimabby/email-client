const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const storage = require('./workflowStore');
const context = new AsyncLocalStorage();
function list() { return storage.read().aiActivity || []; }
function clear() { storage.update(s => { s.aiActivity = []; }); }
async function record({ provider, model, characters }, work) {
  const meta = context.getStore() || {};
  const entry = { id: crypto.randomUUID(), at: new Date().toISOString(), feature: meta.feature || 'AI assistance',
    accountId: meta.accountId || null, provider, model: String(model).slice(0, 160), characters, status: 'started' };
  // Fail closed if the audit trail cannot be persisted. Never save prompts,
  // responses, exception messages, recipient addresses, or credentials.
  storage.update(s => { s.aiActivity = [entry, ...(s.aiActivity || [])].slice(0, 300); });
  let status = 'failed';
  try { const value = await work(); status = 'completed'; return value; }
  finally { storage.update(s => { s.aiActivity = (s.aiActivity || []).map(e => e.id === entry.id ? { ...e, status } : e); }); }
}
module.exports = { list, clear, record, context };

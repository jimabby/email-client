const express = require('express');
const router = express.Router();
router.get('/activity', (req, res) => res.json(require('../services/aiActivityService').list()));
router.delete('/activity', (req, res) => { require('../services/aiActivityService').clear(); res.json({ success: true }); });
router.use((req, res, next) => require('../services/aiActivityService').context.run({ feature: req.path.replace(/^\//, ''), accountId: typeof req.body?.accountId === 'string' ? req.body.accountId : null }, next));

const {
  streamSuggestion, suggestText, streamChat, listGeminiModels, rankEmailsWithAI, summarizeThreadWithAI,
  generateSmartReplies, extractActionsWithAI, summarizeAttachmentWithAI, translateWithAI, MODEL_CHOICES, DEFAULT_MODELS, modelFor,
} = require('../services/aiService');
const { canonicalPath } = require('../middleware/deviceScope');

// Model ids are passed straight to a provider API; keep them to the characters
// real ids use.
const MODEL_ID = /^[A-Za-z0-9._:\-/]{1,100}$/;
const store = require('../store');
const searchIndex = require('../services/searchIndexService');

const accountList = (value) => Array.isArray(value) && value.every(id => typeof id === 'string' && store.getAccount(id));

router.get('/privacy', (req, res) => res.json(store.getAiPrivacy()));
router.put('/privacy', (req, res) => {
  const { localOnly, automaticAccounts, automaticReaderAccounts } = req.body || {};
  if (typeof localOnly !== 'boolean' || !accountList(automaticAccounts)) return res.status(400).json({ error: 'Invalid AI privacy settings' });
  if (automaticReaderAccounts !== undefined && !accountList(automaticReaderAccounts)) return res.status(400).json({ error: 'Invalid AI privacy settings' });
  store.saveAiPrivacy({
    localOnly,
    automaticAccounts: [...new Set(automaticAccounts)],
    // An older client that does not know this setting sends none: keep it.
    automaticReaderAccounts: [...new Set(automaticReaderAccounts ?? store.getAiPrivacy().automaticReaderAccounts)],
  });
  res.json(store.getAiPrivacy());
});

// Everything that sends mail content to the AI provider.
const NETWORK_PATHS = new Set(['/suggest', '/suggest-text', '/chat', '/smart-replies', '/extract-actions', '/summarize-attachment', '/thread-summary', '/rank', '/priority', '/gemini-models', '/translate']);

router.use((req, res, next) => {
  // Express routes without regard to case or a trailing slash, so the list is
  // compared with the path as the router reads it — the same normalisation
  // middleware/deviceScope.js needed. Matching the raw path let "/Suggest"
  // past the automatic-request checks below.
  const path = canonicalPath(req.path);
  if (!NETWORK_PATHS.has(path)) return next();
  const privacy = store.getAiPrivacy();
  if (privacy.localOnly) return res.status(403).json({ error: 'Local-only mode blocks external AI requests.' });
  // A request the user did not ask for: a client sending text by itself.
  // Each kind has its own per-account opt-in, and encrypted mail never goes.
  if (req.body?.automatic === true) {
    if (req.body.encrypted === true || req.body.sensitive === true) return res.status(403).json({ error: 'Protected content requires explicit approval for AI.' });
    const accountId = req.body.accountId;
    if (path === '/suggest' || path === '/suggest-text') {
      if (req.body.mode !== 'complete' || !privacy.automaticAccounts.includes(accountId)) {
        return res.status(403).json({ error: 'Enable automatic completion for this account in AI privacy settings.' });
      }
    } else if (path === '/smart-replies') {
      if (req.body.encrypted === true) return res.status(403).json({ error: 'Encrypted messages are never sent to the AI provider automatically.' });
      if (!privacy.automaticReaderAccounts.includes(accountId)) {
        return res.status(403).json({ error: 'Enable automatic reply suggestions for this account in AI privacy settings.' });
      }
    } else {
      return res.status(403).json({ error: 'Only draft completion and reply suggestions can run automatically.' });
    }
  }
  next();
});

// An AI key is available if the user saved one, OR no explicit provider is set
// (or it's Claude) and the ANTHROPIC_API_KEY env fallback exists. The env key
// only works for Claude, so it must NOT satisfy an OpenAI/Gemini selection.
function hasAiKey() {
  const { provider, apiKey } = store.getAiSettings();
  if (apiKey) return true;
  if ((!provider || provider === 'claude') && process.env.ANTHROPIC_API_KEY) return true;
  return false;
}

// GET /api/ai/settings — return current provider (no API key exposed).
// Reports the ANTHROPIC_API_KEY env fallback as a configured Claude provider
// so the UI doesn't show "no key" while AI requests actually work.
router.get('/settings', (req, res) => {
  const { provider, apiKey } = store.getAiSettings();
  const envFallback = (!provider || provider === 'claude') && !!process.env.ANTHROPIC_API_KEY;
  const effective = provider || (envFallback ? 'claude' : null);
  res.json({
    provider: effective,
    configured: !!apiKey || envFallback,
    model: effective ? modelFor(effective) : null,
  });
});

// GET /api/ai/models — the picker's choices for every provider.
router.get('/models', (req, res) => {
  res.json({ choices: MODEL_CHOICES, defaults: DEFAULT_MODELS });
});

// PUT /api/ai/model  Body: { model } — null/empty returns to the default.
router.put('/model', (req, res) => {
  const model = req.body?.model ? String(req.body.model).trim() : null;
  if (model && !MODEL_ID.test(model)) return res.status(400).json({ error: 'That is not a valid model id' });
  store.saveAiModel(model);
  const { provider } = store.getAiSettings();
  res.json({ success: true, model: modelFor(provider || 'claude') });
});

// POST /api/ai/settings — save provider + API key
router.post('/settings', (req, res) => {
  const { provider, apiKey, model } = req.body;
  if (!provider || !['claude', 'openai', 'gemini'].includes(provider)) {
    return res.status(400).json({ error: 'provider must be "claude", "openai", or "gemini"' });
  }
  if (!apiKey || !apiKey.trim()) {
    return res.status(400).json({ error: 'apiKey is required' });
  }
  if (model && !MODEL_ID.test(String(model))) return res.status(400).json({ error: 'That is not a valid model id' });
  store.saveAiSettings({ provider, apiKey: apiKey.trim(), model: model ? String(model).trim() : null });
  res.json({ success: true, provider, model: modelFor(provider) });
});

// DELETE /api/ai/settings — clear AI config
router.delete('/settings', (req, res) => {
  store.saveAiSettings({ provider: null, apiKey: null });
  res.json({ success: true });
});

// GET /api/ai/gemini-models — list models available for the stored Gemini key
router.get('/gemini-models', async (req, res) => {
  const { provider, apiKey } = store.getAiSettings();
  if (provider !== 'gemini' || !apiKey) {
    return res.status(400).json({ error: 'Gemini not configured' });
  }
  const result = await listGeminiModels(apiKey);
  res.json({
    error: result.error || null,
    rawResponse: result.raw || null,
    models: (result.models || []).map(m => ({ name: m.name, methods: m.supportedGenerationMethods }))
  });
});

// POST /api/ai/suggest
router.post('/suggest', async (req, res) => {
  if (!hasAiKey()) {
    return res.status(400).json({
      error: 'No AI configured. Open Settings → AI and enter your API key.'
    });
  }

  const { subject, body, mode = 'improve', customPrompt, replyTo } = req.body;

  if (mode === 'custom' && !customPrompt) {
    return res.status(400).json({ error: 'customPrompt is required for custom mode' });
  }

  await streamSuggestion(res, { subject, body, mode, customPrompt, replyTo });
});

// POST /api/ai/suggest-text — the same as /suggest, answered in one response
// for clients that cannot read a stream (the mobile app).
router.post('/suggest-text', async (req, res) => {
  if (!hasAiKey()) {
    return res.status(400).json({ error: 'No AI configured. Open Settings → AI and enter your API key.' });
  }
  const { subject, body, mode = 'improve', customPrompt, replyTo } = req.body || {};
  if (mode === 'custom' && !customPrompt) {
    return res.status(400).json({ error: 'customPrompt is required for custom mode' });
  }
  try {
    res.json({ text: await suggestText({ subject, body, mode, customPrompt, replyTo }) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/ai/chat
router.post('/chat', async (req, res) => {
  if (!hasAiKey()) {
    return res.status(400).json({
      error: 'No AI configured. Open Settings → AI and enter your API key.'
    });
  }

  const { messages, emailContext = {} } = req.body;
  if (!messages?.length) {
    return res.status(400).json({ error: 'messages array is required' });
  }

  // Retrieval step. This used to fan out a provider search plus four full body
  // fetches per account on every turn — seconds of latency, and IMAP substring
  // search almost never matched a natural-language question. The local index
  // answers from memory and already holds the message bodies.
  const query = String(messages[messages.length - 1]?.content || '').slice(0, 500);
  const retrieved = searchIndex.search(query, { limit: 12 }).map(doc => ({
    from: doc.from,
    subject: doc.subject,
    date: doc.date,
    body: (doc.body || doc.snippet || '').slice(0, 4000),
  }));

  await streamChat(res, { messages, emailContext: { ...emailContext, retrieved } });
});

router.post('/smart-replies', async (req, res) => {
  if (!hasAiKey()) return res.status(400).json({ error: 'No AI configured' });
  try { res.json({ replies: await generateSmartReplies(req.body) }); } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/extract-actions', async (req, res) => {
  if (!hasAiKey()) return res.status(400).json({ error: 'No AI configured' });
  try { res.json({ actions: await extractActionsWithAI(req.body) }); } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/summarize-attachment', async (req, res) => {
  if (!hasAiKey()) return res.status(400).json({ error: 'No AI configured' });
  try {
    let text = req.body.text || '';
    if (!text && req.body.content) {
      const bytes = Buffer.from(req.body.content, 'base64');
      if (req.body.contentType === 'application/pdf' || /\.pdf$/i.test(req.body.filename || '')) {
        const pdf = require('pdf-parse');
        text = (await pdf(bytes)).text;
      } else if (/^text\//i.test(req.body.contentType || '')) text = bytes.toString('utf8');
    }
    if (!text) return res.status(400).json({ error: 'This attachment type cannot be converted to text' });
    res.json({ summary: await summarizeAttachmentWithAI({ ...req.body, text }) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/ai/translate  Body: { subject?, text, target: 'en' | 'zh' | … }
// Only ever on request: the reader's Translate action.
router.post('/translate', async (req, res) => {
  if (!hasAiKey()) return res.status(400).json({ error: 'No AI configured' });
  const text = String(req.body?.text || '');
  if (!text.trim()) return res.status(400).json({ error: 'There is no text to translate' });
  try {
    res.json(await translateWithAI({ subject: req.body?.subject, text, target: req.body?.target }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// POST /api/ai/priority
router.post('/priority', async (req, res) => {
  if (!hasAiKey()) {
    return res.status(400).json({
      error: 'No AI configured. Open Settings → AI and enter your API key.'
    });
  }

  const { emails } = req.body;
  if (!Array.isArray(emails) || emails.length === 0) {
    return res.status(400).json({ error: 'emails array is required' });
  }
  if (emails.length > 120) {
    return res.status(400).json({ error: 'too many emails; limit to 120' });
  }

  const result = await rankEmailsWithAI(emails);
  if (!result) return res.status(500).json({ error: 'AI ranking failed' });
  res.json({ scores: result });
});

// POST /api/ai/thread-summary
router.post('/thread-summary', async (req, res) => {
  if (!hasAiKey()) {
    return res.status(400).json({
      error: 'No AI configured. Open Settings → AI and enter your API key.'
    });
  }

  const { subject, messages } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array is required' });
  }

  const result = await summarizeThreadWithAI({ subject, messages });
  if (!result) return res.status(500).json({ error: 'AI summary failed' });
  res.json(result);
});

module.exports = router;

const store = require('../store');
const rulesService = require('./rulesService');
const screenerService = require('./screenerService');
const { VALID_CATEGORIES } = require('./categorizationService');
const { randomUUID: uuidv4 } = require('crypto');
function snapshot() {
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
  return {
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
  };
}

function validate(data) {
  if (!data || data.format !== 'hermes-settings' || data.version !== 1) throw new Error('Not a supported Hermes settings file');
  const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
  for (const key of ['rules', 'templates']) if (data[key] !== undefined && (!Array.isArray(data[key]) || data[key].some(value => !object(value)))) throw new Error('Invalid ' + key);
  for (const key of ['signatures', 'aliases', 'vacation', 'notifications', 'screener', 'categoryOverrides', 'digest']) if (data[key] !== undefined && !object(data[key])) throw new Error('Invalid ' + key);
  if (data.vacation?.accountEmails !== undefined && !Array.isArray(data.vacation.accountEmails)) throw new Error('Invalid vacation accounts');
  if (data.aliases && Object.values(data.aliases).some(list => !Array.isArray(list) || list.some(value => !object(value)))) throw new Error('Invalid aliases');
  if (data.rules) rulesService.sanitizeRules(data.rules);
  return data;
}
function restore(data) {
  validate(data);
  if (data.format !== 'hermes-settings' || data.version !== 1) throw new Error('Not a supported Hermes settings file');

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

  return { success: true, skipped };
}

module.exports = { snapshot, restore, validate };

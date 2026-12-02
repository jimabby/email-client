const { ConfidentialClientApplication } = require('@azure/msal-node');
const calendar = require('./calendarService');
const authResults = require('./authResultsService');
const { syncCursorExpired } = require('./syncCursor');

const SCOPES = ['https://graph.microsoft.com/Mail.ReadWrite', 'https://graph.microsoft.com/Mail.Send', 'https://graph.microsoft.com/User.Read'];
const REDIRECT_URI = process.env.OUTLOOK_REDIRECT_URI || 'http://localhost:3001/api/auth/outlook/callback';

function createMsalApp() {
  return new ConfidentialClientApplication({
    auth: {
      clientId: process.env.OUTLOOK_CLIENT_ID,
      authority: 'https://login.microsoftonline.com/common',
      clientSecret: process.env.OUTLOOK_CLIENT_SECRET
    }
  });
}

async function getAuthUrl(state) {
  const msalApp = createMsalApp();
  const authCodeUrlParams = {
    scopes: SCOPES,
    redirectUri: REDIRECT_URI,
    state
  };
  return await msalApp.getAuthCodeUrl(authCodeUrlParams);
}

async function handleCallback(code) {
  const msalApp = createMsalApp();
  const tokenRequest = {
    code,
    scopes: SCOPES,
    redirectUri: REDIRECT_URI
  };

  const response = await msalApp.acquireTokenByCode(tokenRequest);

  // Get user info
  const userRes = await graphRequest(response.accessToken, '/me?$select=mail,displayName,userPrincipalName');

  // Serialize the MSAL token cache so we can restore it later for silent token renewal
  const tokenCache = msalApp.getTokenCache().serialize();

  return {
    accessToken: response.accessToken,
    msalHomeAccountId: response.account?.homeAccountId || null,
    msalTokenCache: tokenCache,
    email: userRes.mail || userRes.userPrincipalName,
    name: userRes.displayName
  };
}

async function refreshAccessToken(account) {
  if (!account.msalTokenCache || !account.msalHomeAccountId) return account.accessToken;
  try {
    const msalApp = createMsalApp();
    msalApp.getTokenCache().deserialize(account.msalTokenCache);
    const accounts = await msalApp.getTokenCache().getAllAccounts();
    const msalAccount = accounts.find(a => a.homeAccountId === account.msalHomeAccountId);
    if (!msalAccount) return account.accessToken;
    const response = await msalApp.acquireTokenSilent({ scopes: SCOPES, account: msalAccount });
    if (response.accessToken && response.accessToken !== account.accessToken) {
      account.accessToken = response.accessToken;
      // Persist updated token cache and access token
      const store = require('../store');
      store.updateAccount(account.id, {
        accessToken: response.accessToken,
        msalTokenCache: msalApp.getTokenCache().serialize()
      });
    }
    return response.accessToken;
  } catch {
    return account.accessToken;
  }
}

const GRAPH_ROOT = 'https://graph.microsoft.com/v1.0';

// Graph hands back `@odata.nextLink` as an absolute URL. Prefixing it with the
// API root again produces a nonsense URL and breaks every "load more", so pass
// absolute values through untouched.
//
// An absolute URL is only ever passed through when it points at Graph itself.
// Page tokens come back from the client, and this request carries the user's
// Microsoft access token — a token of "https://attacker.example/" would
// otherwise hand it straight over.
function graphUrl(pathOrUrl) {
  if (!/^https?:\/\//i.test(pathOrUrl)) return `${GRAPH_ROOT}${pathOrUrl}`;
  let parsed;
  try { parsed = new URL(pathOrUrl); } catch { throw new Error('Invalid Graph URL'); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'graph.microsoft.com') {
    throw new Error('Refusing to send Graph credentials to a non-Graph URL');
  }
  return parsed.toString();
}

// Immutable ids survive a move between folders. Regular Graph ids do not: a
// message moved to Deleted Items or Junk got a new id, so "Undo" addressed a
// message that no longer existed. Graph still accepts the older regular ids
// as input, so ids cached before this change keep working.
const ID_PREFERENCE = 'IdType="ImmutableId"';

async function graphRequest(accessToken, path, method = 'GET', body = null) {
  // Node 18+ ships a global fetch — no node-fetch dependency required.
  const headers = {
    'Authorization': `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'Prefer': ID_PREFERENCE,
  };

  const options = { method, headers };
  if (body) options.body = JSON.stringify(body);

  const res = await fetch(graphUrl(path), options);
  if (!res.ok) {
    const error = await res.text();
    const err = new Error(`Graph API error: ${res.status} ${error}`);
    err.status = res.status;
    throw err;
  }

  // Some endpoints (e.g. message /send) return 202/204 with an empty body.
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const FOLDER_MAP = {
  'INBOX': 'inbox',
  'Sent': 'sentitems',
  'Drafts': 'drafts',
  'Trash': 'deleteditems',
  'Junk': 'junkemail',
  'Archive': 'archive'
};

// Turn "Name <a@b.com>, c@d.com" (string or array) into Graph recipient objects.
function toRecipients(value) {
  const parts = Array.isArray(value) ? value : String(value || '').split(',');
  return parts
    .map(p => {
      const s = String(p || '').trim();
      if (!s) return null;
      const m = s.match(/<([^>]+)>/);
      return { emailAddress: { address: (m ? m[1] : s).trim() } };
    })
    .filter(Boolean);
}

function _outlookMsgToSummary(account, msg, folder) {
  return {
    id: `${account.id}-${msg.id}`,
    outlookId: msg.id,
    from: formatSender(msg.from),
    to: (msg.toRecipients || []).map(r => r.emailAddress?.address),
    subject: msg.subject || '(no subject)',
    date: msg.receivedDateTime || new Date().toISOString(),
    read: msg.isRead,
    starred: msg.flag?.flagStatus === 'flagged',
    folder,
    accountId: account.id,
    snippet: msg.bodyPreview || '',
    threadId: msg.conversationId || null,
    messageId: msg.internetMessageId || '',
    hasAttachments: msg.hasAttachments === true,
    // Stamped by Exchange on delivery and kept through moves.
    receivedAt: msg.receivedDateTime || undefined,
  };
}

// "Name <address>", or the bare address when Graph has no display name —
// never "undefined <address>".
function formatSender(from) {
  const address = from?.emailAddress?.address;
  if (!address) return '';
  const name = from.emailAddress.name;
  return name && name !== address ? `${name} <${address}>` : address;
}

const SELECT_FIELDS = 'id,from,toRecipients,subject,receivedDateTime,isRead,flag,bodyPreview,conversationId,internetMessageId,hasAttachments';

async function graphRequestWithRefresh(account, path, method = 'GET', body = null) {
  try {
    return await graphRequest(account.accessToken, path, method, body);
  } catch (err) {
    // Match the status prefix this module emits, not any "401" appearing in an
    // error body (a message id can contain those digits).
    if (err.message && /^Graph API error: 401\b/.test(err.message)) {
      const freshToken = await refreshAccessToken(account);
      return await graphRequest(freshToken, path, method, body);
    }
    throw err;
  }
}

// Unread counts straight from the folder resource — one call, no message scan.
async function getUnreadCounts(account, folders = ['INBOX']) {
  const counts = {};
  await Promise.all(folders.map(async (folder) => {
    try {
      const folderPath = FOLDER_MAP[folder] || folder;
      const data = await graphRequestWithRefresh(
        account,
        `/me/mailFolders/${folderPath}?$select=unreadItemCount,totalItemCount`
      );
      counts[folder] = { unread: data?.unreadItemCount || 0, total: data?.totalItemCount || 0 };
    } catch {
      counts[folder] = { unread: 0, total: 0 };
    }
  }));
  return counts;
}

async function fetchEmails(account, folder = 'INBOX', limit = 50, pageToken = null) {
  const folderPath = FOLDER_MAP[folder] || folder;
  const url = pageToken || `/me/mailFolders/${folderPath}/messages?$top=${limit}&$select=${SELECT_FIELDS}&$orderby=receivedDateTime desc`;
  const data = await graphRequestWithRefresh(account, url);
  const emails = (data.value || []).map(msg => _outlookMsgToSummary(account, msg, folder));
  return { emails, nextToken: data['@odata.nextLink'] || null };
}

// ─── Incremental arrivals (see services/syncCursor.js) ───────────────────────

/** Outlook's position is the newest receive time already handled (the watermark). */
async function syncCursor() {
  return { type: 'outlook-received' };
}

const CHANGES_MAX_PAGES = 20;

/**
 * Inbox messages received at or after the watermark, oldest first.
 * receivedDateTime is stamped by Exchange on delivery and survives a move, so
 * a message moved back into the inbox is not returned as new. The boundary
 * second is asked for again and de-duplicated by mailWatchService.
 */
async function inboxChangesSince(account, cursor, { watermark, max = 2000 } = {}) {
  if (cursor?.type !== 'outlook-received' || !Number.isFinite(watermark)) throw syncCursorExpired();
  const since = new Date(watermark).toISOString();
  let url = `/me/mailFolders/inbox/messages?$filter=receivedDateTime ge ${since}&$orderby=receivedDateTime asc&$top=100&$select=${SELECT_FIELDS}`;
  const emails = [];
  let pages = 0;
  while (url) {
    const data = await graphRequestWithRefresh(account, url);
    for (const msg of data.value || []) emails.push(_outlookMsgToSummary(account, msg, 'INBOX'));
    if (emails.length > max || ++pages > CHANGES_MAX_PAGES) throw syncCursorExpired('Too many changes for an incremental pass');
    url = data['@odata.nextLink'] || null;
  }
  return { emails, cursor: { type: 'outlook-received' } };
}

async function searchEmails(account, query, limit = 50) {
  const data = await graphRequestWithRefresh(
    account,
    `/me/messages?$search="${encodeURIComponent(query)}"&$top=${limit}&$select=${SELECT_FIELDS}`
  ).catch(() => ({ value: [] }));
  return (data.value || []).map(msg => _outlookMsgToSummary(account, msg, 'search'));
}

async function searchAttachments(account, query, type, folder = 'INBOX', limit = 50) {
  const parts = ['hasattachments:true'];
  if (query && query.trim()) parts.push(`attachment:${query.trim()}`);
  if (type && type.trim()) parts.push(`attachment:${type.trim()}`);
  const search = encodeURIComponent(parts.join(' AND '));

  const folderPath = FOLDER_MAP[folder] || folder;
  const path = folder ? `/me/mailFolders/${folderPath}/messages` : '/me/messages';
  const data = await graphRequestWithRefresh(
    account,
    `${path}?$search="${search}"&$top=${limit}&$select=${SELECT_FIELDS}`
  ).catch(() => ({ value: [] }));
  return (data.value || []).map(msg => _outlookMsgToSummary(account, msg, folder || 'search'));
}

async function fetchEmailBody(account, outlookId) {
  // $select on the attachments collection keeps contentBytes out of the
  // response — the bytes are fetched on demand by getAttachment instead.
  const [msg, attData] = await Promise.all([
    // internetMessageHeaders carries Authentication-Results; Graph omits it
    // unless it is asked for by name.
    graphRequestWithRefresh(account, `/me/messages/${outlookId}?$select=id,from,toRecipients,ccRecipients,subject,receivedDateTime,body,hasAttachments,internetMessageId,internetMessageHeaders`),
    graphRequestWithRefresh(account, `/me/messages/${outlookId}/attachments?$select=id,name,contentType,size`).catch(() => ({ value: [] })),
  ]);

  const header = (name) => (msg.internetMessageHeaders || [])
    .find(h => String(h.name || '').toLowerCase() === name)?.value || '';

  // Graph will not hand back an .ics body through the metadata $select, so the
  // one calendar attachment (if any) is fetched in full.
  let calendarText = '';
  const icsMeta = (attData?.value || []).find(a => calendar.isCalendarPart({
    contentType: a.contentType, filename: a.name,
  }));
  if (icsMeta?.id) {
    try {
      const full = await graphRequestWithRefresh(account, `/me/messages/${outlookId}/attachments/${icsMeta.id}`);
      if (full?.contentBytes) calendarText = Buffer.from(full.contentBytes, 'base64').toString('utf8');
    } catch { /* an unreadable invite is still a readable message */ }
  }

  const attachments = (attData?.value || [])
    .filter(a => !a['@odata.type'] || a['@odata.type'] === '#microsoft.graph.fileAttachment')
    .map(a => ({
      filename: a.name,
      contentType: a.contentType,
      size: a.size,
      content: null,
      graphAttachmentId: a.id,
    }));

  return {
    outlookId,
    from: formatSender(msg.from),
    to: (msg.toRecipients || []).map(r => r.emailAddress?.address).join(', '),
    cc: (msg.ccRecipients || []).map(r => r.emailAddress?.address).join(', '),
    subject: msg.subject || '',
    date: msg.receivedDateTime || '',
    html: msg.body?.contentType === 'html' ? msg.body.content : '',
    text: msg.body?.contentType === 'text' ? msg.body.content
      : msg.body?.content ? msg.body.content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      : '',
    attachments,
    // RFC 822 Message-ID — used by other providers' reply headers. Outlook
    // replies themselves thread via the Graph createReply endpoint instead.
    messageId: msg.internetMessageId || '',
    authentication: authResults.summarizeTrusted(
      header('authentication-results'),
      msg.from?.emailAddress?.address,
      account.trustedAuthservIds || [],
    ),
    calendarInvite: calendarText ? calendar.parseInvite(calendarText) : null,
    listUnsubscribe: header('list-unsubscribe'),
    listUnsubscribePost: header('list-unsubscribe-post'),
    // The sender's advertised OpenPGP key; learned server-side, never sent on.
    autocrypt: header('autocrypt') || undefined,
  };
}

/** File attachments of a message, in the order fetchEmailBody lists them. */
async function listFileAttachments(account, outlookId) {
  const data = await graphRequestWithRefresh(account, `/me/messages/${outlookId}/attachments?$select=id,name,contentType,size`);
  return (data?.value || [])
    .filter(a => !a['@odata.type'] || a['@odata.type'] === '#microsoft.graph.fileAttachment')
    .map(a => ({ filename: a.name, contentType: a.contentType, graphAttachmentId: a.id }));
}

// Pull one attachment's bytes on demand, by position in the array returned
// from fetchEmailBody. Only the attachment list is re-read — not the whole
// message, its headers, and its calendar part, as this once did per download.
async function getAttachment(account, outlookId, index) {
  const att = (await listFileAttachments(account, outlookId))[index];
  if (!att?.graphAttachmentId) throw new Error('Attachment not found');

  const full = await graphRequestWithRefresh(
    account,
    `/me/messages/${outlookId}/attachments/${att.graphAttachmentId}`
  );
  if (!full?.contentBytes) throw new Error('Attachment has no downloadable content');
  return {
    filename: att.filename,
    contentType: att.contentType,
    content: Buffer.from(full.contentBytes, 'base64'),
  };
}

// Undo a delete. Graph keeps the message id stable across folders, so the
// message can simply be moved back out of Deleted Items.
async function untrashEmail(account, outlookId, toFolder = 'INBOX') {
  const destinationId = FOLDER_MAP[toFolder] || toFolder;
  await graphRequestWithRefresh(account, `/me/messages/${outlookId}/move`, 'POST', { destinationId });
}

// The complete RFC822 source, for mbox export. Graph exposes it at /$value,
// which returns raw bytes rather than JSON — so it bypasses graphRequest.
async function getRawMessage(account, outlookId) {
  const accessToken = await refreshAccessToken(account);
  const res = await fetch(`${GRAPH_ROOT}/me/messages/${outlookId}/$value`, {
    headers: { Authorization: `Bearer ${accessToken}`, Prefer: ID_PREFERENCE },
  });
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Send a prebuilt RFC 822 message (PGP/MIME). Graph accepts MIME on
 * /sendMail as base64 text, keeps it intact, and files it in Sent Items.
 */
async function sendRaw(account, { raw }) {
  const send = (token) => fetch(`${GRAPH_ROOT}/me/sendMail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
    body: Buffer.from(raw).toString('base64'),
  });
  let res = await send(account.accessToken);
  if (res.status === 401) res = await send(await refreshAccessToken(account));
  if (!res.ok) {
    const err = new Error(`Graph API error: ${res.status} ${await res.text()}`);
    err.status = res.status;
    throw err;
  }
}

/**
 * Save a prebuilt RFC 822 message as a draft (the encrypted-draft path).
 * Creating a message from MIME on /me/messages leaves it in Drafts.
 */
async function saveRawDraft(account, { raw }) {
  const create = (token) => fetch(`${GRAPH_ROOT}/me/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain', Prefer: ID_PREFERENCE },
    body: Buffer.from(raw).toString('base64'),
  });
  let res = await create(account.accessToken);
  if (res.status === 401) res = await create(await refreshAccessToken(account));
  if (!res.ok) {
    const err = new Error(`Graph API error: ${res.status} ${await res.text()}`);
    err.status = res.status;
    throw err;
  }
  const created = await res.json().catch(() => null);
  return { type: 'outlook', id: created?.id || null };
}

/** Message-ID and References, so a raw-MIME reply threads by its headers. */
async function getThreadingInfo(account, outlookId) {
  const data = await graphRequestWithRefresh(account, `/me/messages/${outlookId}?$select=internetMessageId,internetMessageHeaders`);
  const header = (name) => (data?.internetMessageHeaders || []).find(h => String(h.name).toLowerCase() === name)?.value || '';
  return { inReplyTo: data?.internetMessageId || '', references: header('references') };
}

/**
 * Delete = move to Deleted Items, explicitly, so the id to undo with comes
 * back in the response. A message already in Deleted Items is removed.
 */
async function deleteEmail(account, outlookId, folder) {
  if (folder && (FOLDER_MAP[folder] || folder) === 'deleteditems') {
    await graphRequestWithRefresh(account, `/me/messages/${outlookId}`, 'DELETE');
    return { permanent: true };
  }
  const moved = await graphRequestWithRefresh(account, `/me/messages/${outlookId}/move`, 'POST', { destinationId: 'deleteditems' });
  return { id: moved?.id || outlookId, permanent: false };
}

// Headers the vacation responder checks before answering.
async function getHeaders(account, outlookId) {
  const msg = await graphRequestWithRefresh(account, `/me/messages/${outlookId}?$select=internetMessageHeaders,toRecipients,ccRecipients`);
  const out = {};
  for (const h of msg?.internetMessageHeaders || []) {
    const key = String(h.name || '').toLowerCase();
    // Only the topmost copy is the receiving server's own.
    if (out[key] && (key === 'return-path' || key === 'authentication-results')) continue;
    out[key] = out[key] ? `${out[key]}, ${h.value}` : h.value;
  }
  // Graph normalises recipients; prefer them to the raw headers.
  out.to = (msg?.toRecipients || []).map(r => r.emailAddress?.address).filter(Boolean).join(', ') || out.to || '';
  out.cc = (msg?.ccRecipients || []).map(r => r.emailAddress?.address).filter(Boolean).join(', ') || out.cc || '';
  return out;
}

async function getFolders(account) {
  const data = await graphRequestWithRefresh(account, '/me/mailFolders');
  return (data.value || []).map(f => ({
    name: f.displayName,
    path: f.id
  }));
}

async function fetchThread(account, conversationId) {
  const escaped = String(conversationId).replace(/'/g, "''");
  const data = await graphRequestWithRefresh(account, `/me/messages?$filter=conversationId eq '${escaped}'&$top=50&$select=${SELECT_FIELDS}`);
  return Promise.all((data.value || []).map(async msg => ({ summary: _outlookMsgToSummary(account, msg, 'conversation'), body: await fetchEmailBody(account, msg.id) })));
}

async function registerPushWatch(account, notificationUrl, clientState) {
  const expirationDateTime = new Date(Date.now() + 2.5 * 24 * 60 * 60 * 1000).toISOString();
  return graphRequestWithRefresh(account, '/subscriptions', 'POST', {
    changeType: 'created', notificationUrl, resource: '/me/mailFolders/inbox/messages', expirationDateTime, clientState
  });
}

async function createFolder(account, name) {
  const folder = await graphRequestWithRefresh(account, '/me/mailFolders', 'POST', { displayName: name });
  return { name: folder.displayName, path: folder.id };
}

async function renameFolder(account, folderId, name) {
  const folder = await graphRequestWithRefresh(account, `/me/mailFolders/${folderId}`, 'PATCH', { displayName: name });
  return { name: folder.displayName, path: folder.id };
}

async function reportSpam(account, outlookId) {
  // Graph's move returns the message at its new location, with a NEW id — the
  // old one addresses nothing afterwards. Handing it back is what lets an undo
  // find the message again.
  const moved = await graphRequestWithRefresh(account, `/me/messages/${outlookId}/move`, 'POST', { destinationId: 'junkemail' });
  return { id: moved?.id || outlookId };
}

/** The inverse of reportSpam, so the action can carry an Undo. */
async function unreportSpam(account, outlookId, folder = 'INBOX') {
  const destinationId = FOLDER_MAP[folder] || folder || 'inbox';
  const moved = await graphRequestWithRefresh(account, `/me/messages/${outlookId}/move`, 'POST', { destinationId });
  return { id: moved?.id || outlookId };
}

// Send-as alias, if the account is configured for one. Graph only honours a
// custom `from` when the mailbox actually has SendAs rights; if it doesn't the
// request fails, so this is applied only for addresses the user registered.
function resolveFromRecipient(account, sendAs) {
  const wanted = String(sendAs?.email || '').trim().toLowerCase();
  if (!wanted || wanted === String(account.email).toLowerCase()) return null;
  const alias = (account.aliases || []).find(a => String(a.email).toLowerCase() === wanted);
  if (!alias) return null;
  return { emailAddress: { address: alias.email, name: alias.name || undefined } };
}

async function sendEmail(account, { to, cc, bcc, subject, text, html, attachments, replyToProviderId, sendAs }) {
  const message = {
    subject,
    body: {
      contentType: html ? 'HTML' : 'Text',
      content: html || text || ''
    },
    toRecipients: toRecipients(to),
    ccRecipients: toRecipients(cc),
    bccRecipients: toRecipients(bcc),
  };
  const fromRecipient = resolveFromRecipient(account, sendAs);
  if (fromRecipient) message.from = fromRecipient;
  const atts = (attachments || []).map(a => ({
    '@odata.type': '#microsoft.graph.fileAttachment',
    name: a.filename,
    contentBytes: a.content,
    contentType: a.contentType
  }));

  // Replies: sendMail can't set In-Reply-To (Graph only allows x- headers),
  // so create a reply draft — which Graph threads onto the conversation —
  // overwrite its content, and send it.
  //
  // Only failures while *preparing* the draft fall back to a plain send. Once
  // /send has been called the message may already be out even if the request
  // errored (a timeout on the response), and falling back then sent it twice.
  if (replyToProviderId) {
    let draftId = null;
    try {
      const draft = await graphRequestWithRefresh(account, `/me/messages/${replyToProviderId}/createReply`, 'POST', {});
      draftId = draft?.id || null;
      if (draftId) {
        await graphRequestWithRefresh(account, `/me/messages/${draftId}`, 'PATCH', message);
        for (const att of atts) {
          await graphRequestWithRefresh(account, `/me/messages/${draftId}/attachments`, 'POST', att);
        }
      }
    } catch {
      // The original may be gone. Don't leave a half-built reply in Drafts.
      if (draftId) {
        try { await graphRequestWithRefresh(account, `/me/messages/${draftId}`, 'DELETE'); } catch { /* best effort */ }
      }
      draftId = null;
    }
    if (draftId) {
      await graphRequestWithRefresh(account, `/me/messages/${draftId}/send`, 'POST', null);
      return;
    }
  }

  await graphRequestWithRefresh(account, '/me/sendMail', 'POST', {
    message: { ...message, attachments: atts },
    saveToSentItems: true
  });
}

// Creating a message (POST /me/messages) saves it as a draft in the Drafts folder.
async function saveDraft(account, { to, cc, bcc, subject, text, html, attachments, sendAs }) {
  const fromRecipient = resolveFromRecipient(account, sendAs);
  const created = await graphRequestWithRefresh(account, '/me/messages', 'POST', {
    ...(fromRecipient ? { from: fromRecipient } : {}),
    subject: subject || '',
    body: {
      contentType: html ? 'HTML' : 'Text',
      content: html || text || ''
    },
    toRecipients: toRecipients(to),
    ccRecipients: toRecipients(cc),
    bccRecipients: toRecipients(bcc),
    attachments: (attachments || []).map(a => ({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: a.filename,
      contentBytes: a.content,
      contentType: a.contentType
    }))
  });
  return { type: 'outlook', id: created?.id || null };
}

async function deleteDraft(account, ref) {
  if (!ref?.id) return;
  await graphRequestWithRefresh(account, `/me/messages/${ref.id}`, 'DELETE');
}

async function markAsRead(account, outlookId) {
  await graphRequestWithRefresh(account, `/me/messages/${outlookId}`, 'PATCH', { isRead: true });
}

async function markAsUnread(account, outlookId) {
  await graphRequestWithRefresh(account, `/me/messages/${outlookId}`, 'PATCH', { isRead: false });
}

async function toggleStar(account, outlookId, starred) {
  await graphRequestWithRefresh(account, `/me/messages/${outlookId}`, 'PATCH', {
    flag: { flagStatus: starred ? 'flagged' : 'notFlagged' }
  });
}

async function moveEmail(account, outlookId, toFolder) {
  const destinationId = FOLDER_MAP[toFolder] || toFolder;
  const moved = await graphRequestWithRefresh(account, `/me/messages/${outlookId}/move`, 'POST', { destinationId });
  // A moved message gets a new id under Graph; without it an undo would try to
  // move an id that no longer resolves.
  return { id: moved?.id || outlookId };
}

// Graph will take raw MIME, but a message created that way is a permanent
// draft. Creating it from JSON instead lets PR_MESSAGE_FLAGS (0x0E07) mark it
// as an ordinary received message, and the delivery/submit times (0x0E06,
// 0x0039) carry its original date.
const IMPORT_ATTACHMENT_BUDGET = 3 * 1024 * 1024; // Graph's inline request ceiling is 4 MB

function graphAddress(value) {
  const first = Array.isArray(value?.value) ? value.value[0] : null;
  return first?.address ? { emailAddress: { address: first.address, name: first.name || undefined } } : undefined;
}

function graphAddressList(value) {
  const list = Array.isArray(value) ? value.flatMap(v => v?.value || []) : (value?.value || []);
  return list.filter(a => a?.address).map(a => ({ emailAddress: { address: a.address, name: a.name || undefined } }));
}

async function importMessage(account, raw, folder = 'INBOX') {
  const { simpleParser } = require('mailparser');
  const parsed = await simpleParser(Buffer.from(raw));
  const when = (parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime()) ? parsed.date : new Date()).toISOString();

  let budget = IMPORT_ATTACHMENT_BUDGET;
  const attachments = [];
  for (const att of parsed.attachments || []) {
    if (!att.content || att.content.length > budget) continue;
    budget -= att.content.length;
    attachments.push({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: att.filename || 'attachment',
      contentType: att.contentType || 'application/octet-stream',
      contentBytes: att.content.toString('base64'),
      isInline: att.contentDisposition === 'inline',
      contentId: att.cid || undefined,
    });
  }

  const message = {
    subject: parsed.subject || '',
    body: parsed.html
      ? { contentType: 'html', content: parsed.html }
      : { contentType: 'text', content: parsed.text || '' },
    from: graphAddress(parsed.from),
    toRecipients: graphAddressList(parsed.to),
    ccRecipients: graphAddressList(parsed.cc),
    internetMessageId: parsed.messageId || undefined,
    isRead: true,
    attachments,
    singleValueExtendedProperties: [
      { id: 'Integer 0x0E07', value: '1' },
      { id: 'SystemTime 0x0E06', value: when },
      { id: 'SystemTime 0x0039', value: when },
    ],
  };

  const folderPath = FOLDER_MAP[folder] || folder;
  const created = await graphRequestWithRefresh(account, `/me/mailFolders/${encodeURIComponent(folderPath)}/messages`, 'POST', message);
  return { id: created?.id || null };
}

module.exports = {
  sendRaw,
  saveRawDraft,
  getThreadingInfo,
  syncCursor,
  inboxChangesSince,
  _internals: { graphUrl, formatSender, _outlookMsgToSummary },
  importMessage,
  getHeaders,
  getAuthUrl,
  handleCallback,
  fetchEmails,
  searchEmails,
  searchAttachments,
  fetchEmailBody,
  fetchThread,
  getFolders,
  getUnreadCounts,
  getAttachment,
  getRawMessage,
  createFolder,
  renameFolder,
  reportSpam,
  unreportSpam,
  registerPushWatch,
  sendEmail,
  saveDraft,
  deleteDraft,
  markAsRead,
  markAsUnread,
  toggleStar,
  moveEmail,
  deleteEmail,
  untrashEmail,
};

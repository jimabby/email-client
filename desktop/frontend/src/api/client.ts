import { projectMailboxActions } from '../../../../shared/mailboxQueue'
import { mailboxActions, queueBulk } from '../lib/mailboxActions'
import axios from 'axios'
import type {
  Account, EmailSummary, EmailBody, Folder, SnoozeItem, ServerDraftRef,
  MailRule, MailTemplate, Alias, OutboxItem, UnreadCounts,
  Contact, VacationSettings, SignatureMap, UnifiedPage,
  Followup, MutedThread, NotificationSettings, ImportResult, AiModelChoices,
  ScreenerState, DigestState, PgpKeyInfo,
} from '../types/email'

// When the backend runs with an API_TOKEN it injects the value into the served
// HTML. Reading it from the document keeps the token out of the JS bundle, and
// means enabling authentication doesn't break the desktop UI.
declare global {
  interface Window { __HERMES_TOKEN__?: string; __HERMES_STORAGE_SCOPE__?: string }
}

// The bootstrap only fires for a caller on the server's own machine, which is
// correct — handing the token to a remote visitor would defeat the point. But
// it left the deployed web UI with no way to authenticate at all: it served a
// complete app that 401'd on every request. A token entered by hand covers
// that case, and lives in sessionStorage so it is gone when the tab closes.
const SESSION_TOKEN_KEY = 'hermes-api-token'

function storedToken(): string | undefined {
  try {
    return sessionStorage.getItem(SESSION_TOKEN_KEY) || undefined
  } catch {
    return undefined
  }
}

export const apiToken = (): string | undefined => {
  if (typeof window === 'undefined') return undefined
  return window.__HERMES_TOKEN__ || storedToken()
}

export function setApiToken(token: string | null) {
  try {
    if (token) sessionStorage.setItem(SESSION_TOKEN_KEY, token)
    else sessionStorage.removeItem(SESSION_TOKEN_KEY)
  } catch { /* private mode — the token simply won't persist across reloads */ }
}

/** True when the backend requires a token that we do not have. */
export const needsToken = (): boolean => !apiToken()

type UnauthorizedHandler = () => void
let onUnauthorized: UnauthorizedHandler | null = null

/** Registered by AuthGate so a 401 anywhere re-prompts rather than failing mutely. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null) {
  onUnauthorized = handler
}

/** Verify a candidate token before storing it. */
export async function verifyToken(token: string): Promise<boolean> {
  const res = await fetch('/api/auth-check', {
    headers: { Authorization: `Bearer ${token}`, 'X-Hermes-Connection': window.__HERMES_STORAGE_SCOPE__ || 'local' },
  })
  return res.ok
}

export function authHeaders(): Record<string, string> {
  const token = apiToken()
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Hermes-Connection': window.__HERMES_STORAGE_SCOPE__ || 'local' }
}

/** EventSource cannot set headers, so SSE URLs carry the token as a parameter. */
export function withToken(url: string): string {
  const token = apiToken()
  if (!token) return url
  const separator = url.includes('?') ? '&' : '?'
  return `${url}${separator}access_token=${encodeURIComponent(token)}&connection=${encodeURIComponent(window.__HERMES_STORAGE_SCOPE__ || 'local')}`
}

// Without a timeout a provider that never answers left a spinner up forever.
// Ordinary calls get a minute; the ones that walk a mailbox or wait on an AI
// provider pass SLOW, and uploads of unknown size opt out entirely.
const api = axios.create({
  baseURL: '/api',
  withCredentials: true,
  timeout: 60_000,
})
const SLOW = { timeout: 180_000 }

api.interceptors.request.use(config => {
  config.headers['X-Hermes-Connection'] = window.__HERMES_STORAGE_SCOPE__ || 'local'
  const token = apiToken()
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

// Surface the backend's error message rather than axios's generic
// "Request failed with status code 500".
api.interceptors.response.use(
  response => response,
  error => {
    if (error?.response?.status === 401) {
      setApiToken(null)
      onUnauthorized?.()
    }
    const message = error?.response?.data?.error
    if (message) error.message = message
    return Promise.reject(error)
  },
)

// ─── Auth / Accounts ─────────────────────────────────────────────────────────

export const accountsApi = {
  list: () => api.get<Account[]>('/auth/accounts').then(r => r.data),

  addImap: (data: {
    email: string
    name?: string
    password: string
    imapHost: string
    imapPort?: number
    imapSecure?: boolean
    smtpHost: string
    smtpPort?: number
    smtpSecure?: boolean
    allowInsecureTLS?: boolean
  }) => api.post<{ account: Account }>('/auth/accounts/imap', data, SLOW).then(r => r.data),

  remove: (id: string) => api.delete(`/auth/accounts/${id}`).then(r => r.data),

  /** Update an IMAP password (the "Reconnect" path) — tested before saving. */
  updatePassword: (id: string, password: string) =>
    api.patch<{ account: Account }>(`/auth/accounts/${id}`, { password }).then(r => r.data),

  /** IMAP: save sent mail to the Sent folder (true/false), or null for the default. */
  setSaveSentCopy: (id: string, saveSentCopy: boolean | null) =>
    api.patch<{ account: Account }>(`/auth/accounts/${id}`, { saveSentCopy }).then(r => r.data),

  /** Saved files the backend found unreadable at startup and kept aside. */
  storageStatus: () =>
    api.get<{ setAside: { file: string; reason: string; at: string }[] }>('/auth/storage-status').then(r => r.data),

  getGmailAuthUrl: () => api.get<{ url: string }>('/auth/gmail').then(r => r.data),
  getOutlookAuthUrl: () => api.get<{ url: string }>('/auth/outlook').then(r => r.data),
}

// ─── Emails ───────────────────────────────────────────────────────────────────

export const emailsApi = {
  list: (accountId: string, folder = 'INBOX', limit = 50, pageToken?: string | null) =>
    api.get<{ emails: EmailSummary[]; nextToken: string | null; offline?: boolean; cachedAt?: string }>(`/emails/${accountId}`, {
      params: { folder, limit, ...(pageToken ? { pageToken } : {}) }
    }).then(async r => ({ ...r.data, emails: projectMailboxActions(r.data.emails, await mailboxActions.list()) })),

  /** Real per-folder unread totals from the provider. */
  unreadCounts: (folders: string[] = ['INBOX']) =>
    api.get<UnreadCounts>('/emails/unread-counts', { params: { folders: folders.join(',') } }).then(r => r.data),

  search: (accountId: string, query: string, folder?: string, limit = 50) =>
    api.get<EmailSummary[]>(`/emails/${accountId}/search`, { params: { q: query, folder, limit }, ...SLOW }).then(r => r.data),

  searchAll: (query: string, folder?: string, limit = 50) =>
    api.get<EmailSummary[]>(`/emails/search-all`, { params: { q: query, folder, limit } }).then(r => r.data),

  /** Instant local index search — no provider round-trip. */
  searchIndex: (query: string, opts: { accountId?: string | null; folder?: string | null; limit?: number } = {}) =>
    api.get<{ emails: EmailSummary[]; stats: { documents: number; tokens: number } }>('/emails/search-index', {
      params: { q: query, accountId: opts.accountId || undefined, folder: opts.folder || undefined, limit: opts.limit ?? 50 }
    }).then(r => r.data),

  searchAttachments: (accountId: string, query: string, type?: string, folder?: string, limit = 50) =>
    api.get<EmailSummary[]>(`/emails/${accountId}/search-attachments`, { params: { q: query, type, folder, limit } }).then(r => r.data),

  searchAttachmentsAll: (query: string, type?: string, folder?: string, limit = 50) =>
    api.get<EmailSummary[]>(`/emails/search-attachments-all`, { params: { q: query, type, folder, limit }, ...SLOW }).then(r => r.data),

  getBody: (accountId: string, emailId: string, folder?: string) =>
    api.get<EmailBody>(`/emails/${accountId}/message/${encodeURIComponent(emailId)}`, {
      params: folder ? { folder } : {}
    }).then(r => r.data),

  /**
   * Attachment bytes as a Blob, fetched with the Authorization header.
   *
   * An <img src> or <iframe src> cannot send that header, and the server takes
   * a token in the URL on the live-update stream only — so a plain attachment
   * URL is a 401 whenever the backend has a token, which the desktop app
   * always does. Previews use an object URL built from this instead.
   */
  attachmentBlob: async (accountId: string, emailId: string, index: number, opts: { folder?: string; type?: string; pgp?: boolean } = {}) => {
    const res = await api.get<ArrayBuffer>(`/emails/${accountId}/message/${encodeURIComponent(emailId)}/attachment/${index}`, {
      // pgp=1: the attachment list came from the decrypted message, so the
      // server must serve from that rather than the provider's parts.
      params: { ...(opts.folder ? { folder: opts.folder } : {}), inline: 'true', ...(opts.pgp ? { pgp: '1' } : {}) },
      responseType: 'arraybuffer',
      // Large attachments over a slow provider link.
      ...SLOW,
    })
    return new Blob([res.data], { type: opts.type || String(res.headers['content-type'] || 'application/octet-stream') })
  },

  /**
   * A single-use, two-minute URL for one attachment download. The file is
   * streamed by the browser's own download manager, never held in JS memory,
   * and the URL carries no reusable credential.
   */
  attachmentDownloadUrl: (accountId: string, emailId: string, index: number, folder?: string, pgp?: boolean) =>
    api.post<{ url: string }>(
      `/emails/${accountId}/message/${encodeURIComponent(emailId)}/attachment/${index}/ticket`, {},
      { params: { ...(folder ? { folder } : {}), inline: 'false', ...(pgp ? { pgp: '1' } : {}) } },
    ).then(r => r.data.url),

  /** Fetch attachment bytes (used when the content is needed in memory). */
  fetchAttachment: (accountId: string, emailId: string, index: number, folder?: string, pgp?: boolean) =>
    api.get<ArrayBuffer>(`/emails/${accountId}/message/${encodeURIComponent(emailId)}/attachment/${index}`, {
      params: { ...(folder ? { folder } : {}), ...(pgp ? { pgp: '1' } : {}) },
      responseType: 'arraybuffer',
      // Large attachments over a slow provider link.
      ...SLOW,
    }).then(r => r.data),

  /** One date-ordered list across every account. */
  unified: (folder = 'INBOX', limit = 50, pageTokens?: Record<string, string | null>) =>
    api.get<UnifiedPage>('/emails/unified', {
      params: {
        folder, limit,
        ...(pageTokens && Object.keys(pageTokens).length
          ? { pageTokens: JSON.stringify(pageTokens) }
          : {}),
      },
    }).then(async r => ({ ...r.data, emails: projectMailboxActions(r.data.emails, await mailboxActions.list()) })),

  /** Autocomplete over people the user actually corresponds with. */
  contacts: (q: string, opts: { limit?: number; accountId?: string | null } = {}) =>
    api.get<Contact[]>('/emails/contacts', {
      params: { q, limit: opts.limit ?? 10, accountId: opts.accountId || undefined },
    }).then(r => r.data),

  /** Respond to a meeting invitation. */
  /** Undo a delete. Unavailable on IMAP, where the message gets a new UID. */
  untrash: (accountId: string, emailId: string, folder = 'INBOX') =>
    api.post(`/emails/${accountId}/message/${encodeURIComponent(emailId)}/untrash`, { folder })
      .then(r => r.data),

  rsvp: (accountId: string, emailId: string, response: 'accepted' | 'declined' | 'tentative', folder?: string) =>
    api.post<{ success: boolean; jobId: string }>(
      `/emails/${accountId}/message/${encodeURIComponent(emailId)}/rsvp`,
      { response },
      { params: folder ? { folder } : {} },
    ).then(r => r.data),

  getVacation: () => api.get<VacationSettings>('/emails/vacation').then(r => r.data),
  saveVacation: (settings: Partial<VacationSettings>) =>
    api.put<VacationSettings>('/emails/vacation', settings).then(r => r.data),

  getSignatures: () => api.get<SignatureMap>('/emails/signatures').then(r => r.data),
  saveSignatures: (signatures: SignatureMap) =>
    api.put<SignatureMap>('/emails/signatures', { signatures }).then(r => r.data),

  /**
   * URL for an mbox export. The response is a large streamed download, so it
   * is handed to the browser rather than pulled through axios — via a
   * single-use ticket, since a download link cannot carry the auth header.
   */
  exportUrl: (accountId: string, folder: string, limit = 5000) =>
    api.post<{ url: string }>('/emails/export-ticket', { accountId, folder, limit }).then(r => r.data.url),

  /** Rules, templates, signatures, aliases, and the auto-responder as JSON. */
  exportSettings: () => api.get<Record<string, unknown>>('/emails/settings-export').then(r => r.data),
  importSettings: (data: unknown) =>
    api.post<{ success: boolean; skipped: string[] }>('/emails/settings-import', data).then(r => r.data),

  /**
   * Unsubscribe using what the message advertises: RFC 8058 one-click (done
   * server-side), a mailto request, or a URL for the caller to open.
   */
  unsubscribe: (accountId: string, emailId: string, folder?: string) =>
    api.post<{ success: boolean; method: 'one-click' | 'mailto' | 'browser' | 'none'; url?: string; to?: string }>(
      `/emails/${accountId}/message/${encodeURIComponent(emailId)}/unsubscribe`, {},
      { params: folder ? { folder } : {} },
    ).then(r => r.data),

  getFolders: (accountId: string) =>
    api.get<Folder[]>(`/emails/${accountId}/folders`).then(r => r.data),

  createFolder: (accountId: string, name: string) => api.post<Folder>(`/emails/${accountId}/folders`, { name }).then(r => r.data),
  renameFolder: (accountId: string, folderId: string, name: string) => api.patch<Folder>(`/emails/${accountId}/folders/${encodeURIComponent(folderId)}`, { name }).then(r => r.data),

  // ─── Send-as aliases ─────────────────────────────────────────────────────
  getAliases: (accountId: string) => api.get<Alias[]>(`/emails/${accountId}/aliases`).then(r => r.data),
  saveAliases: (accountId: string, aliases: Alias[]) =>
    api.put<Alias[]>(`/emails/${accountId}/aliases`, { aliases }).then(r => r.data),

  // ─── Rules ────────────────────────────────────────────────────────────────
  getRules: () => api.get<MailRule[]>('/emails/rules').then(r => r.data),
  saveRules: (rules: MailRule[]) => api.put<MailRule[]>('/emails/rules', { rules }).then(r => r.data),
  getRuleSchema: () => api.get<{ fields: string[]; operators: string[]; actions: string[] }>('/emails/rules/schema').then(r => r.data),
  previewRule: (rule: Partial<MailRule>, emails: EmailSummary[]) =>
    api.post<{ matched: string[]; messages: { id: string; subject: string; from: string; actions: { type: string; targetFolder?: string }[] }[] }>('/emails/rules/preview', { rule, emails }).then(r => r.data),
  runRules: (emails: EmailSummary[], force = false) =>
    api.post<{ applied: { emailId: string; ruleId: string; action: string }[]; processed: number }>('/emails/rules/run', { emails, force }, SLOW).then(r => r.data),

  getTemplates: () => api.get<MailTemplate[]>('/emails/templates').then(r => r.data),
  saveTemplates: (templates: MailTemplate[]) => api.put<MailTemplate[]>('/emails/templates', { templates }).then(r => r.data),

  // ─── Outbox ───────────────────────────────────────────────────────────────
  outboxDetail: (id: string) => api.get<{ email?: { text?: string; html?: string } }>(`/emails/outbox/${id}`).then(r => r.data),
  editOutbox: (id: string, data: { to: string; subject: string; sendAt?: string; text?: string }) => api.patch(`/emails/outbox/${id}`, data).then(r => r.data),
  getOutbox: () => api.get<OutboxItem[]>('/emails/outbox').then(r => r.data),
  retryOutbox: (jobId: string, acknowledgeUncertain = false) => api.post(`/emails/outbox/${jobId}/retry`, { acknowledgeUncertain }).then(r => r.data),
  cancelOutbox: (jobId: string) => api.post(`/emails/outbox/${jobId}/cancel`).then(r => r.data),
  discardOutbox: (jobId: string) => api.delete(`/emails/outbox/${jobId}`).then(r => r.data),

  send: (accountId: string, data: {
    requestId?: string
    to: string
    cc?: string
    bcc?: string
    subject: string
    text?: string
    html?: string
    attachments?: { filename: string; contentType: string; content: string }[]
    sendAt?: string
    undoWindowSec?: number
    sendAs?: { email: string; name?: string }
    // Reply threading (all optional)
    inReplyTo?: string
    references?: string
    threadId?: string
    replyToEmailId?: string
    replyToFolder?: string
    /** Remind me if nobody has replied after this many days. */
    followUpDays?: number
    /** OpenPGP: sent as PGP/MIME; the server refuses rather than send in the clear. */
    pgp?: { encrypt: boolean; sign: boolean }
  }) => api.post<{
    success: boolean
    queued?: boolean
    jobId?: string
    sendAt?: string
    canUndoUntil?: string | null
    followupId?: string | null
  }>(`/emails/${accountId}/send`, data, SLOW).then(r => r.data),

  // ─── Follow-up reminders ─────────────────────────────────────────────────
  getFollowups: () => api.get<Followup[]>('/emails/followups').then(r => r.data),
  createFollowup: (data: { accountId: string; to: string; cc?: string; subject: string; threadId?: string | null; sentAt?: string; days: number }) =>
    api.post<Followup>('/emails/followups', data).then(r => r.data),
  remindFollowupAgain: (id: string, days: number) =>
    api.post<Followup>(`/emails/followups/${id}/remind`, { days }).then(r => r.data),
  dismissFollowup: (id: string) => api.delete(`/emails/followups/${id}`).then(r => r.data),

  // ─── Muted conversations ─────────────────────────────────────────────────
  getScreener: () => api.get<ScreenerState>('/emails/screener', SLOW).then(r => r.data),
  configureScreener: (settings: { enabled?: boolean; folder?: string }) =>
    api.put<ScreenerState>('/emails/screener', settings).then(r => r.data),
  decideSender: (sender: string, decision: 'allow' | 'block') =>
    api.post<{ success: boolean; moved: number; failed: number }>('/emails/screener/decide', { sender, decision }, SLOW).then(r => r.data),
  forgetSender: (sender: string) =>
    api.delete<ScreenerState>('/emails/screener/senders', { data: { sender } }).then(r => r.data),

  getMuted: () => api.get<MutedThread[]>('/emails/muted').then(r => r.data),
  muteThread: (accountId: string, threadId: string, subject?: string) =>
    api.post(`/emails/${accountId}/thread/${encodeURIComponent(threadId)}/mute`, { subject }).then(r => r.data),
  unmuteThread: (accountId: string, threadId: string) =>
    api.delete(`/emails/${accountId}/thread/${encodeURIComponent(threadId)}/mute`).then(r => r.data),

  // ─── Notification preferences ────────────────────────────────────────────
  getNotificationSettings: () => api.get<NotificationSettings>('/emails/notification-settings').then(r => r.data),
  saveNotificationSettings: (settings: NotificationSettings) =>
    api.put<NotificationSettings>('/emails/notification-settings', settings).then(r => r.data),

  /** Upload an .mbox or .eml file into a folder. Large files take a while. */
  importMailbox: (accountId: string, file: Blob, folder = 'INBOX') =>
    api.post<ImportResult>(`/emails/${accountId}/import`, file, {
      params: { folder },
      headers: { 'Content-Type': 'application/octet-stream' },
      timeout: 0,
    }).then(r => r.data),

  cancelQueuedSend: (accountId: string, jobId: string) =>
    api.post(`/emails/${accountId}/send-queue/${jobId}/cancel`).then(r => r.data),

  /**
   * Move to Trash. `undoId` addresses the message where it now is (IMAP gives
   * it a new UID in Trash); null means the delete was permanent.
   */
  delete: (accountId: string, emailId: string, folder?: string) =>
    api.delete<{ success: boolean; permanent: boolean; undoId: string | null }>(`/emails/${accountId}/message/${encodeURIComponent(emailId)}`, {
      params: folder ? { folder } : {}
    }).then(r => r.data),

  markRead: (accountId: string, emailId: string, folder?: string) =>
    mailboxActions.enqueue({ accountId, emailId, kind: 'read', folder: folder || 'INBOX' }),

  markUnread: (accountId: string, emailId: string, folder?: string) =>
    mailboxActions.enqueue({ accountId, emailId, kind: 'unread', folder: folder || 'INBOX' }),

  getThread: (accountId: string, threadId: string, folder?: string) =>
    api.get<{ summary: EmailSummary; body: EmailBody }[]>(`/emails/${accountId}/thread/${encodeURIComponent(threadId)}`, {
      params: folder ? { folder } : {},
    }).then(r => r.data),

  // `undoId` is the id the message has *after* the move. Outlook mints a new
  // one and IMAP assigns a fresh UID, so undoing with the id the client already
  // holds would address nothing. A null means the provider could not say, and
  // the caller should not offer an undo.
  reportSpam: (accountId: string, emailId: string, folder?: string) =>
    api.post<{ success: boolean; undoId: string | null }>(
      `/emails/${accountId}/message/${encodeURIComponent(emailId)}/spam`, {}, { params: folder ? { folder } : {} },
    ).then(r => r.data),

  /** Move a message back out of Spam/Junk. */
  unreportSpam: (accountId: string, emailId: string, folder = 'INBOX') =>
    api.post(`/emails/${accountId}/message/${encodeURIComponent(emailId)}/unspam`, { folder }).then(r => r.data),
  blockSender: (accountId: string, emailId: string, sender: string, folder?: string) =>
    api.post(`/emails/${accountId}/message/${encodeURIComponent(emailId)}/block`, { sender }, { params: folder ? { folder } : {} }).then(r => r.data),

  star: (accountId: string, emailId: string, starred: boolean, folder?: string) =>
    mailboxActions.enqueue({ accountId, emailId, kind: 'star', folder: folder || 'INBOX', value: starred }),

  move: (accountId: string, emailId: string, targetFolder: string, sourceFolder?: string) =>
    mailboxActions.enqueue({ accountId, emailId, kind: 'move', folder: sourceFolder || 'INBOX', value: targetFolder }),

  bulkDelete: (accountId: string, emailIds: string[], folder?: string) =>
    api.post<{ succeeded: number; failed: number; errors: string[] }>(`/emails/${accountId}/bulk/delete`, { emailIds }, {
      ...SLOW,
      params: folder ? { folder } : {}
    }).then(r => r.data),

  bulkMarkRead: (accountId: string, emailIds: string[], folder?: string) =>
    queueBulk(accountId, emailIds, 'read', folder || 'INBOX'),

  bulkMarkUnread: (accountId: string, emailIds: string[], folder?: string) =>
    queueBulk(accountId, emailIds, 'unread', folder || 'INBOX'),

  bulkMove: (accountId: string, emailIds: string[], targetFolder: string, sourceFolder?: string) =>
    queueBulk(accountId, emailIds, 'move', sourceFolder || 'INBOX', targetFolder),

  categorize: (emails: { id: string; from: string; subject: string; snippet?: string }[]) =>
    api.post<{ categories: Record<string, string> }>('/emails/categorize', { emails }, SLOW).then(r => r.data),

  /** "Always put this sender (or their whole domain) in <category>." */
  setCategoryOverride: (from: string, scope: 'sender' | 'domain', category: string) =>
    api.put<{ key: string; scope: string; category: string }>('/emails/category-overrides', { from, scope, category }).then(r => r.data),

  getCategoryOverrides: () =>
    api.get<{ senders: Record<string, string>; domains: Record<string, string> }>('/emails/category-overrides').then(r => r.data),

  removeCategoryOverride: (key: string, scope: 'sender' | 'domain') =>
    api.delete('/emails/category-overrides', { data: { key, scope } }).then(r => r.data),

  getDailyReport: () =>
    api.get<{ subject: string; html: string; text: string; date: string } | null>('/emails/daily-report').then(r => r.data),

  /** The reader closed the report; it stays on the server until this. */
  dismissDailyReport: (date?: string) =>
    api.post('/emails/daily-report/dismiss', { date }).then(r => r.data),

  // ─── Snooze ──────────────────────────────────────────────────────────────
  snooze: (accountId: string, emailId: string, until: string, email: EmailSummary, folder?: string) =>
    api.post<{ success: boolean; snooze: SnoozeItem }>(
      `/emails/${accountId}/message/${encodeURIComponent(emailId)}/snooze`,
      { until, email },
      { params: folder ? { folder } : {} }
    ).then(r => r.data),

  unsnooze: (accountId: string, emailId: string) =>
    api.delete(`/emails/${accountId}/message/${encodeURIComponent(emailId)}/snooze`).then(r => r.data),

  listSnoozed: () =>
    api.get<SnoozeItem[]>('/emails/snoozed').then(r => r.data),

  // ─── Server-synced drafts ────────────────────────────────────────────────
  sharedDrafts: () => api.get<(import('../types/email').Draft & { html?: string })[]>('/emails/shared-drafts').then(r => r.data),
  saveServerDraft: (accountId: string, data: {
    /** Store the provider copy encrypted to your own key. */
    sensitive?: boolean; pgp?: { encrypt: boolean; sign?: boolean }
    to?: string
    cc?: string
    bcc?: string
    subject?: string
    text?: string
    html?: string
    attachments?: { filename: string; contentType: string; content: string }[]
    draftId?: string
    inReplyTo?: string; references?: string; replyToEmailId?: string; replyToFolder?: string
    replaceRef?: ServerDraftRef | null
  }) => api.post<{ success: boolean; ref: ServerDraftRef }>(`/emails/${accountId}/drafts`, data).then(r => r.data),

  deleteServerDraft: (accountId: string, ref: ServerDraftRef) =>
    api.delete(`/emails/${accountId}/drafts`, { data: { ref } }).then(r => r.data),
}

// ─── AI Settings ──────────────────────────────────────────────────────────────

export interface AiPrivacy {
  localOnly: boolean
  /** Accounts whose drafts may be completed after a typing pause. */
  automaticAccounts: string[]
  /** Accounts whose messages may get reply suggestions as they open. */
  automaticReaderAccounts: string[]
}

export interface Translation { subject: string; text: string; target: string; truncated: boolean }

export const aiApi = {
  privacy: () => api.get<AiPrivacy>('/ai/privacy').then(r => ({ ...r.data, automaticReaderAccounts: r.data.automaticReaderAccounts || [] })),
  savePrivacy: (value: AiPrivacy) => api.put<AiPrivacy>('/ai/privacy', value).then(r => r.data),
  getSettings: () =>
    api.get<{ provider: 'claude' | 'openai' | 'gemini' | null; configured: boolean; model: string | null }>('/ai/settings').then(r => r.data),

  /** The model picker's choices and each provider's default. */
  getModels: () => api.get<AiModelChoices>('/ai/models').then(r => r.data),
  /** Pick a model for the saved provider; null returns to the default. */
  setModel: (model: string | null) =>
    api.put<{ success: boolean; model: string }>('/ai/model', { model }).then(r => r.data),

  saveSettings: (provider: 'claude' | 'openai' | 'gemini', apiKey: string) =>
    api.post('/ai/settings', { provider, apiKey }).then(r => r.data),

  clearSettings: () =>
    api.delete('/ai/settings').then(r => r.data),

  rankPriority: (emails: { id: string; from: string; subject: string; snippet?: string; date?: string }[]) =>
    api.post<{ scores: Record<string, { score: number; label: string; reason: string }> }>('/ai/priority', { emails }, SLOW).then(r => r.data),

  summarizeThread: (params: { subject: string; messages: { from: string; date: string; body: string }[] }) =>
    api.post<{ summary: string; keyPoints: string[]; actionItems: string[] }>('/ai/thread-summary', params, SLOW).then(r => r.data),

  /**
   * `automatic` marks a request the user did not ask for (the reader opening
   * a message); the server allows it only for opted-in accounts and never for
   * encrypted mail.
   */
  smartReplies: (params: { from: string; subject: string; body: string; automatic?: boolean; accountId?: string; encrypted?: boolean }) =>
    api.post<{ replies: string[] }>('/ai/smart-replies', params, SLOW).then(r => r.data),
  translate: (params: { subject?: string; text: string; target: string }) =>
    api.post<Translation>('/ai/translate', params, SLOW).then(r => r.data),
  extractActions: (params: { subject: string; body: string }) =>
    api.post<{ actions: { title: string; kind: 'task' | 'calendar'; date?: string; details?: string }[] }>('/ai/extract-actions', params, SLOW).then(r => r.data),
  summarizeAttachment: (params: { filename: string; contentType: string; content?: string | null; text?: string }) =>
    api.post<{ summary: string }>('/ai/summarize-attachment', params, SLOW).then(r => r.data),
}

// ─── Streaming helpers ────────────────────────────────────────────────────────

/**
 * Consume a `data:`-framed SSE response body, invoking the callbacks as chunks
 * arrive.
 *
 * The controller is returned *synchronously* by the wrappers below rather than
 * after the stream drains — otherwise `abort()` only ever reaches an already
 * finished request, which is what made the Stop button and the smart-compose
 * debounce no-ops.
 */
async function pumpSseResponse(
  res: Response,
  onChunk: (text: string) => void,
  onDone: () => void,
  onError: (err: string) => void,
) {
  if (!res.ok) {
    let message = `Request failed (${res.status})`
    try {
      const data = await res.json()
      message = data.error || message
    } catch { /* non-JSON error body */ }
    onError(message)
    return
  }
  if (!res.body) {
    onError('Empty response body')
    return
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let didComplete = false

  const handleLine = (rawLine: string) => {
    const line = rawLine.trimEnd()
    if (!line.startsWith('data: ')) return
    try {
      const data = JSON.parse(line.slice(6))
      if (data.text) onChunk(data.text)
      if (data.error) onError(data.error)
      if (data.done && !didComplete) { didComplete = true; onDone() }
    } catch { /* skip malformed frame */ }
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) handleLine(line)
  }
  if (buffer) handleLine(buffer)
  if (!didComplete) onDone()
}

export interface StreamHandle {
  abort: () => void
  /** Resolves when the stream finishes (or aborts). */
  done: Promise<void>
}

function streamSse(
  url: string,
  body: unknown,
  onChunk: (text: string) => void,
  onDone: () => void,
  onError: (err: string) => void,
): StreamHandle {
  const controller = new AbortController()

  const done = (async () => {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      await pumpSseResponse(res, onChunk, onDone, onError)
    } catch (err: unknown) {
      // An abort is the caller's own doing, not a failure to report.
      if (err instanceof Error && err.name !== 'AbortError') onError(err.message)
    }
  })()

  return { abort: () => controller.abort(), done }
}

export function streamAiChat(
  params: {
    messages: { role: 'user' | 'assistant'; content: string }[]
    emailContext?: {
      emails: { from: string; subject: string; date: string; read: boolean; category?: string }[]
      currentEmail?: { from: string; subject: string; body: string } | null
    }
  },
  onChunk: (text: string) => void,
  onDone: () => void,
  onError: (err: string) => void,
): StreamHandle {
  return streamSse('/api/ai/chat', params, onChunk, onDone, onError)
}

export function streamAiSuggestion(
  params: {
    automatic?: boolean
    accountId?: string
    subject: string
    body: string
    mode: string
    customPrompt?: string
    replyTo?: { from: string; subject: string; body: string }
  },
  onChunk: (text: string) => void,
  onDone: () => void,
  onError: (err: string) => void,
): StreamHandle {
  return streamSse('/api/ai/suggest', params, onChunk, onDone, onError)
}

export interface SyncStatus { accountId: string; email: string; syncing?: boolean; scanned?: number; lastSuccessAt?: string; error?: string; incomplete?: boolean; indexedMessages: number; indexScope: string }
export type DeviceScope = 'full' | 'mail' | 'read'
export interface AccessDevice {
  id: string; name: string; createdAt: string; revokedAt?: string; scope?: DeviceScope
  /** When this token last reached the API, and from where. */
  lastUsedAt?: string; lastIp?: string | null; lastUserAgent?: string | null
  /** Unused for 90 days: probably a replaced or lost device. */
  stale?: boolean
}
export const recoveryApi = {
  coverage: () => api.get('/emails/search-coverage').then(r => r.data),
  backfill: (data: { accountId: string; folder: string; since?: string; until?: string }) => api.post('/emails/search-backfill', data),
  syncStatus: () => api.get<SyncStatus[]>('/emails/sync-status').then(r => r.data),
  sync: (id: string) => api.post(`/emails/sync/${id}`),
  devices: () => api.get<AccessDevice[]>('/auth/devices').then(r => r.data),
  addDevice: (name: string, scope: DeviceScope = 'mail') => api.post<AccessDevice & { token: string }>('/auth/devices', { name, scope }).then(r => r.data),
  revokeDevice: (id: string) => api.delete(`/auth/devices/${id}`),
}

// ─── Newsletter digest ──────────────────────────────────────────────────────
export const digestApi = {
  get: () => api.get<DigestState>('/emails/digest', SLOW).then(r => r.data),
  configure: (settings: Partial<DigestState['settings']>) => api.put<DigestState['settings']>('/emails/digest', settings).then(r => r.data),
  /** digest: always digest this sender. keep: never. remove: let auto-detect decide. */
  setSender: (sender: string, decision: 'digest' | 'keep' | 'remove') =>
    api.post<DigestState['settings']>('/emails/digest/senders', { sender, decision }).then(r => r.data),
  release: (sender: string) => api.post<{ sender: string; moved: number; failures: string[] }>('/emails/digest/release', { sender }, SLOW).then(r => r.data),
  readAll: () => api.post<{ marked: number }>('/emails/digest/read-all', {}, SLOW).then(r => r.data),
}

// ─── OpenPGP ────────────────────────────────────────────────────────────────
export const pgpApi = {
  keys: () => api.get<{ identities: PgpKeyInfo[]; contacts: PgpKeyInfo[] }>('/pgp/keys').then(r => r.data),
  generate: (email: string, name?: string) => api.post<PgpKeyInfo>('/pgp/identities', { email, name }).then(r => r.data),
  importIdentity: (email: string, armoredKey: string, passphrase?: string) =>
    api.post<PgpKeyInfo>('/pgp/identities', { email, armoredKey, passphrase }).then(r => r.data),
  exportIdentity: (email: string, passphrase: string, currentPassphrase?: string) =>
    api.post<{ armoredKey: string }>(`/pgp/identities/${encodeURIComponent(email)}/export`, { passphrase, currentPassphrase }).then(r => r.data.armoredKey),
  removeIdentity: (email: string) => api.delete(`/pgp/identities/${encodeURIComponent(email)}`),
  /** Ask recipients' domains for their keys (Web Key Directory). */
  lookupKeys: (emails: string[]) =>
    api.post<{ found: { email: string; fingerprint: string }[]; notFound: string[]; skipped: string[] }>('/pgp/contacts/lookup', { emails }, { timeout: 120_000 }).then(r => r.data),
  importContact: (armoredKey: string) => api.post<{ imported: { email: string; fingerprint: string }[] }>('/pgp/contacts', { armoredKey }).then(r => r.data.imported),
  importFromAttachment: (accountId: string, emailId: string, index: number, folder?: string, pgp?: boolean) =>
    api.post<{ imported: { email: string; fingerprint: string }[] }>('/pgp/contacts/from-attachment', { accountId, emailId, index, folder, pgp }).then(r => r.data.imported),
  removeContact: (email: string) => api.delete(`/pgp/contacts/${encodeURIComponent(email)}`),
  readiness: (draft: { from: string; to?: string; cc?: string; bcc?: string }) =>
    api.post<{ canSign: boolean; canEncrypt: boolean; missing: string[]; locked?: boolean }>('/pgp/readiness', draft).then(r => r.data),
  /** Start (enabled) or stop requiring a passphrase for this key. */
  setPassphraseRequired: (email: string, passphrase: string, enabled: boolean) =>
    api.post(`/pgp/identities/${encodeURIComponent(email)}/passphrase`, { passphrase, enabled }).then(r => r.data),
  unlock: (passphrase: string, email?: string, hours?: number) =>
    api.post<{ unlocked: { email: string; unlockedUntil: string }[] }>('/pgp/unlock', { passphrase, email, hours }).then(r => r.data),
  lock: (email?: string) => api.post('/pgp/lock', { email }).then(r => r.data),
}

export const workflowApi = {
  recoverySnapshot: () => api.get('/recovery/snapshot').then(r => r.data),
  recoveryPreview: (data: unknown) => api.post('/recovery/preview', data).then(r => r.data),
  recoveryRestore: (data: unknown, confirmation: string) => api.post('/recovery/restore', { data, confirmation }).then(r => r.data),
  connection: () => api.get('/connection').then(r => r.data),
  connect: (value: { url: string; code: string; token: string }) => api.put('/connection', value),
  disconnect: () => api.delete('/connection'),
  pair: (name: string, scope: string) => api.post<{ code: string; expiresAt: string }>('/auth/devices/pair', { name, scope }).then(r => r.data),
  aiActivity: () => api.get<any[]>('/ai/activity').then(r => r.data),
  clearAiActivity: () => api.delete('/ai/activity'),
};

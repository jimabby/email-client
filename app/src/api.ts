import { projectMailboxActions } from '../../shared/mailboxQueue';
import { mailboxActions } from './mailboxActions';
import { retainAccounts } from './privateIndex';
import { retainCachedAccounts } from './offline';
import { cachedRead } from './offline';
import axios from 'axios';
import { Linking } from 'react-native';
import { useAppStore } from './store';
import type {
  Account, EmailSummary, EmailBody, Folder, OutboxItem, UnreadCounts, UnifiedPage,
  ThreadSummary, MailRule, Followup, MutedThread, AiMode, ScreenerState, DigestState,
} from './types';

// The base URL and private token are configured on the Settings screen. In
// production this should be the HTTPS URL of the always-on cloud backend.
function client() {
  const { serverUrl: baseURL, apiToken } = useAppStore.getState();
  const instance = axios.create({
    baseURL: `${baseURL}/api`,
    timeout: 20000,
    headers: apiToken ? { Authorization: `Bearer ${apiToken}` } : undefined,
  });
  const originalGet = instance.get.bind(instance);
  instance.get = ((url: string, config?: any) => {
    const cacheable = url === '/auth/accounts' || url === '/emails/unified' || /^\/emails\/[^/]+(?:\/folders|\/message\/[^/]+)?$/.test(url);
    if (!cacheable || /outbox|sync-status|devices|shared-drafts|snoozed|followups|rules|screener|digest|pgp/.test(url)) return originalGet(url, config);
    return cachedRead(JSON.stringify([url, config?.params || {}]), () => originalGet(url, config).then(r => r.data))
      .then(async data => ({ data: data?.emails ? { ...data, emails: projectMailboxActions(data.emails, await mailboxActions.list()) } : data, status: 200, statusText: 'OK', headers: {}, config: config || {} }));
  }) as typeof instance.get;
  return instance;
}

export interface SyncStatus { accountId: string; email: string; syncing?: boolean; scanned?: number; lastSuccessAt?: string; error?: string; indexedMessages: number }
export interface AccessDevice {
  id: string; name: string; revokedAt?: string;
  /** When this token last reached the API, and from where. */
  lastUsedAt?: string; lastIp?: string | null;
  /** Unused for 90 days: probably a replaced or lost device. */
  stale?: boolean;
}
export interface AiPrivacy {
  localOnly: boolean;
  /** Accounts whose drafts the desktop may complete after a typing pause. */
  automaticAccounts: string[];
  /** Accounts whose messages the desktop may suggest replies for as they open. */
  automaticReaderAccounts: string[];
}

export const api = {
  recoverySnapshot: () => client().get('/recovery/snapshot').then(r => r.data),
  recoveryPreview: (data: unknown) => client().post('/recovery/preview', data).then(r => r.data),
  recoveryRestore: (data: unknown, confirmation: string) => client().post('/recovery/restore', { data, confirmation }).then(r => r.data),
  aiActivity: () => client().get<any[]>('/ai/activity').then(r => r.data),
  clearAiActivity: () => client().delete('/ai/activity'),
  contacts: () => client().get<{ email: string }[]>('/emails/contacts', { params: { limit: 100 } }).then(r => r.data),
  aiPrivacy: () => client().get<AiPrivacy>('/ai/privacy').then(r => ({ ...r.data, automaticReaderAccounts: r.data.automaticReaderAccounts || [] })),
  saveAiPrivacy: (value: AiPrivacy) => client().put('/ai/privacy', value),
  /** Only on request; the phone never translates by itself. */
  translate: (data: { subject?: string; text: string; target: string }) =>
    client().post<{ subject: string; text: string; target: string; truncated: boolean }>('/ai/translate', data, { timeout: 120000 }).then(r => r.data),
  coverage: () => client().get('/emails/search-coverage').then(r => r.data),
  backfill: (data: { accountId: string; folder: string; since?: string; until?: string }) => client().post('/emails/search-backfill', data),
  sharedDrafts: () => client().get<any[]>('/emails/shared-drafts').then(r => r.data),
  deleteDraft: (accountId: string, ref: any) => client().delete(`/emails/${accountId}/drafts`, { data: { ref } }),
  syncStatus: () => client().get<SyncStatus[]>('/emails/sync-status').then(r => r.data),
  sync: (id: string) => client().post(`/emails/sync/${id}`),
  devices: () => client().get<AccessDevice[]>('/auth/devices').then(r => r.data),
  // Mail-only by default, matching the desktop: a lost phone token should not
  // be able to change accounts or keys.
  addDevice: (name: string, scope: 'full' | 'mail' | 'read' = 'mail') => client().post<AccessDevice & { token: string }>('/auth/devices', { name, scope }).then(r => r.data),
  revokeDevice: (id: string) => client().delete(`/auth/devices/${id}`),
  /** `scope` is what this token may do: admin (the master token), full, mail, or read. */
  health: () => client().get<{ status: string; authenticated: boolean; scope?: 'admin' | 'full' | 'mail' | 'read' }>('/auth-check').then((r) => r.data),

  listAccounts: () =>
    client().get<Account[]>('/auth/accounts').then(async r => { await retainAccounts(r.data.map(a => a.id)); await retainCachedAccounts(r.data.map(a => a.id)); return r.data; }),

  // ─── Adding and reconnecting accounts ─────────────────────────────────────
  // The server tests the connection before saving anything, so a typo in a
  // host or password comes back as an error rather than a dead account.
  addImap: (data: {
    email: string; name?: string; password: string;
    imapHost: string; imapPort?: number; imapSecure?: boolean;
    smtpHost: string; smtpPort?: number; smtpSecure?: boolean;
  }) => client().post<{ account: Account }>('/auth/accounts/imap', data, { timeout: 60000 }).then((r) => r.data.account),

  /** Replace an IMAP password the server stopped accepting. */
  updatePassword: (accountId: string, password: string) =>
    client().patch<{ account: Account }>(`/auth/accounts/${accountId}`, { password }, { timeout: 60000 }).then((r) => r.data.account),

  /** The provider's sign-in page; opening it in a browser adds or reconnects the account. */
  oauthUrl: (provider: 'gmail' | 'outlook') =>
    client().get<{ url: string }>(`/auth/${provider}`).then((r) => r.data.url),

  listEmails: (accountId: string, folder = 'INBOX', limit = 50, pageToken?: string | null) =>
    client()
      .get<{ emails: EmailSummary[]; nextToken: string | null }>(`/emails/${accountId}`, {
        params: { folder, limit, ...(pageToken ? { pageToken } : {}) },
      })
      .then((r) => r.data),

  getFolders: (accountId: string) =>
    client().get<Folder[]>(`/emails/${accountId}/folders`).then((r) => r.data),

  getBody: (accountId: string, emailId: string, folder?: string) =>
    client()
      .get<EmailBody>(`/emails/${accountId}/message/${encodeURIComponent(emailId)}`, {
        params: folder ? { folder } : {},
      })
      .then((r) => r.data),

  search: (accountId: string, query: string, folder = 'INBOX', limit = 50) =>
    client()
      .get<EmailSummary[]>(`/emails/${accountId}/search`, {
        params: { q: query, folder, limit },
      })
      .then((r) => r.data),

  markRead: (accountId: string, emailId: string, folder?: string) =>
    mailboxActions.enqueue({ accountId, emailId, kind: 'read', folder: folder || 'INBOX' }),

  markUnread: (accountId: string, emailId: string, folder?: string) =>
    mailboxActions.enqueue({ accountId, emailId, kind: 'unread', folder: folder || 'INBOX' }),

  move: (accountId: string, emailId: string, targetFolder: string, sourceFolder?: string) =>
    mailboxActions.enqueue({ accountId, emailId, kind: 'move', folder: sourceFolder || 'INBOX', value: targetFolder }),

  snooze: (accountId: string, emailId: string, until: string, email: EmailSummary, folder?: string) =>
    client()
      .post(`/emails/${accountId}/message/${encodeURIComponent(emailId)}/snooze`, { until, email }, {
        params: folder ? { folder } : {},
      })
      .then((r) => r.data),

  listSnoozed: () =>
    client().get<{ emailId: string; accountId: string }[]>('/emails/snoozed').then((r) => r.data),

  star: (accountId: string, emailId: string, starred: boolean, folder?: string) =>
    mailboxActions.enqueue({ accountId, emailId, kind: 'star', folder: folder || 'INBOX', value: starred }),

  /** Moves to Trash; `undoId` addresses it there (null = deleted for good). */
  delete: (accountId: string, emailId: string, folder?: string) =>
    client()
      .delete<{ success: boolean; permanent: boolean; undoId: string | null }>(`/emails/${accountId}/message/${encodeURIComponent(emailId)}`, {
        params: folder ? { folder } : {},
      })
      .then((r) => r.data),

  /** Undo a delete, using the undoId the delete returned. */
  untrash: (accountId: string, undoId: string, folder = 'INBOX') =>
    client()
      .post(`/emails/${accountId}/message/${encodeURIComponent(undoId)}/untrash`, { folder })
      .then((r) => r.data),

  // ─── Bulk ─────────────────────────────────────────────────────────────────
  // One request per account+folder; the server bounds concurrency per provider.
  bulk: (
    action: 'delete' | 'read' | 'unread' | 'move',
    accountId: string,
    emailIds: string[],
    folder?: string,
    targetFolder?: string,
  ) =>
    client()
      .post<{ succeeded: number; failed: number; errors: string[] }>(
        `/emails/${accountId}/bulk/${action}`,
        { emailIds, ...(targetFolder ? { folder: targetFolder } : {}) },
        { params: folder ? { folder } : {} },
      )
      .then((r) => r.data),

  /** Every message in a conversation, oldest first, with bodies. */
  getThread: (accountId: string, threadId: string, folder?: string) =>
    client()
      .get<{ summary: EmailSummary; body: EmailBody }[]>(`/emails/${accountId}/thread/${encodeURIComponent(threadId)}`, {
        params: folder ? { folder } : {},
      })
      .then((r) => r.data),

  send: (
    accountId: string,
    data: {
      requestId?: string; attachments?: { filename: string; contentType: string; content: string }[];
      to: string; cc?: string; bcc?: string; subject: string; text?: string; html?: string;
      // Reply threading — the backend resolves In-Reply-To/References (or the
      // Outlook reply draft) from the original email's composite id.
      replyToEmailId?: string; replyToFolder?: string;
      /** ISO timestamp to hold the message until. */
      sendAt?: string;
      /** Seconds to wait before sending, during which it can be recalled. */
      undoWindowSec?: number;
      /** Remind me if nobody has replied after this many days. */
      followUpDays?: number;
      /** OpenPGP: sent as PGP/MIME; the server refuses rather than send in the clear. */
      pgp?: { encrypt: boolean; sign: boolean };
      /** A whole message already built and encrypted on this phone (base64). */
      prebuiltRaw?: string;
    }
  ) => (data.prebuiltRaw
    // Encrypted on the device: the backend only relays the finished bytes.
    // Routed here so the offline outbox replays it like any other send.
    ? client().post<{ jobId: string; sendAt: string; canUndoUntil: string | null }>(`/emails/${accountId}/send-prebuilt`, {
        raw: data.prebuiltRaw, requestId: data.requestId, sendAt: data.sendAt, undoWindowSec: data.undoWindowSec,
        replyToEmailId: data.replyToEmailId, replyToFolder: data.replyToFolder,
      })
    : client().post<{ jobId: string; sendAt: string; canUndoUntil: string | null }>(`/emails/${accountId}/send`, data)
  ).then((r) => r.data),

  // ─── Follow-ups ───────────────────────────────────────────────────────────
  followups: () => client().get<Followup[]>('/emails/followups').then((r) => r.data),
  remindAgain: (id: string, days: number) =>
    client().post<Followup>(`/emails/followups/${id}/remind`, { days }).then((r) => r.data),
  dismissFollowup: (id: string) => client().delete(`/emails/followups/${id}`).then((r) => r.data),

  // ─── Newsletter digest ────────────────────────────────────────────────────
  digest: () => client().get<DigestState>('/emails/digest', { timeout: 45000 }).then((r) => r.data),
  configureDigest: (settings: Partial<DigestState['settings']>) =>
    client().put<DigestState['settings']>('/emails/digest', settings).then((r) => r.data),
  releaseDigestSender: (sender: string) =>
    client().post<{ moved: number }>('/emails/digest/release', { sender }, { timeout: 60000 }).then((r) => r.data),
  readAllDigest: () => client().post<{ marked: number }>('/emails/digest/read-all', {}, { timeout: 60000 }).then((r) => r.data),

  // ─── OpenPGP ──────────────────────────────────────────────────────────────
  /** Ask recipients' domains for their keys (Web Key Directory). */
  lookupKeys: (emails: string[]) =>
    client().post<{ found: { email: string; fingerprint: string }[]; notFound: string[]; skipped: string[] }>('/pgp/contacts/lookup', { emails }, { timeout: 120000 }).then((r) => r.data),
  pgpReadiness: (draft: { from: string; to?: string; cc?: string; bcc?: string }) =>
    client().post<{ canSign: boolean; canEncrypt: boolean; missing: string[]; locked?: boolean }>('/pgp/readiness', draft).then((r) => r.data),
  /** The still-encrypted part of a message, for a key held on this phone. */
  pgpPayload: (accountId: string, emailId: string, folder?: string) =>
    client().get<{ kind: 'pgp-mime' | 'inline'; armored: string; from: string; text?: string }>(
      `/emails/${accountId}/message/${encodeURIComponent(emailId)}/pgp-payload`, { params: folder ? { folder } : {} },
    ).then((r) => r.data),
  /** The original's Message-ID and References, for a reply built on the phone. */
  threading: (accountId: string, emailId: string, folder?: string) =>
    client().get<{ inReplyTo: string | null; references: string | null }>(
      `/emails/${accountId}/message/${encodeURIComponent(emailId)}/threading`, { params: folder ? { folder } : {} },
    ).then((r) => r.data),
  /** Public keys the backend knows, for encrypting and verifying on the phone. */
  publicKeys: () => client().get<{ keys: { email: string; publicKey: string }[] }>('/pgp/public-keys').then((r) => r.data),
  /** Unlock a passphrase-protected key on the backend for a while. */
  pgpUnlock: (passphrase: string, email?: string) =>
    client().post<{ unlocked: { email: string; unlockedUntil: string }[] }>('/pgp/unlock', { passphrase, email }).then((r) => r.data),

  // ─── Sender screener ──────────────────────────────────────────────────────
  // Listing reads a folder per account, so it gets more time than the default.
  screener: () => client().get<ScreenerState>('/emails/screener', { timeout: 45000 }).then((r) => r.data),
  configureScreener: (settings: { enabled?: boolean; folder?: string }) =>
    client().put<ScreenerState>('/emails/screener', settings).then((r) => r.data),
  /** `sender` is an address or "@domain". */
  decideSender: (sender: string, decision: 'allow' | 'block') =>
    client().post<{ success: boolean; moved: number; failed: number }>('/emails/screener/decide', { sender, decision }, { timeout: 60000 }).then((r) => r.data),

  // ─── Muted conversations ──────────────────────────────────────────────────
  muted: () => client().get<MutedThread[]>('/emails/muted').then((r) => r.data),
  mute: (accountId: string, threadId: string, subject?: string) =>
    client().post(`/emails/${accountId}/thread/${encodeURIComponent(threadId)}/mute`, { subject }).then((r) => r.data),
  unmute: (accountId: string, threadId: string) =>
    client().delete(`/emails/${accountId}/thread/${encodeURIComponent(threadId)}/mute`).then((r) => r.data),

  // ─── Rules ────────────────────────────────────────────────────────────────
  // The whole list is saved at once; the server re-validates every rule.
  previewRule: (rule: MailRule, emails: EmailSummary[]) => client().post<{ matched: string[]; messages: { id: string; subject: string; from: string; actions: { type: string; targetFolder?: string }[] }[] }>('/emails/rules/preview', { rule, emails }).then(r => r.data),
  rules: () => client().get<MailRule[]>('/emails/rules').then((r) => r.data),
  saveRules: (rules: MailRule[]) => client().put<MailRule[]>('/emails/rules', { rules }).then((r) => r.data),

  /** Recall a queued message before its window closes. */
  cancelSend: (accountId: string, jobId: string) =>
    client().post(`/emails/${accountId}/send-queue/${jobId}/cancel`).then((r) => r.data),

  saveDraft: (
    accountId: string,
    data: { inReplyTo?: string; references?: string; replyToEmailId?: string; replyToFolder?: string; draftId?: string; replaceRef?: any; to?: string; cc?: string; bcc?: string; subject?: string; text?: string; html?: string; attachments?: { filename: string; contentType: string; content: string }[];
      /** Store the provider copy encrypted to your own key. */
      sensitive?: boolean; pgp?: { encrypt: boolean; sign?: boolean } }
  ) => client().post<{ ref: any }>(`/emails/${accountId}/drafts`, data).then((r) => r.data),

  // Real per-folder unread totals from the provider.
  unreadCounts: (folders: string[] = ['INBOX']) =>
    client()
      .get<UnreadCounts>('/emails/unread-counts', { params: { folders: folders.join(',') } })
      .then((r) => r.data),

  // ─── Outbox ───────────────────────────────────────────────────────────────
  // Sends are queued on the server and retried after a network failure, so the
  // phone can compose on a flaky connection without losing the message.
  outboxDetail: (id: string) => client().get<{ email?: { text?: string; html?: string } }>(`/emails/outbox/${id}`).then(r => r.data),
  editOutbox: (id: string, data: { to: string; subject: string; sendAt?: string; text?: string }) => client().patch(`/emails/outbox/${id}`, data).then(r => r.data),
  outbox: () => client().get<OutboxItem[]>('/emails/outbox').then((r) => r.data),
  retryOutbox: (jobId: string, acknowledgeUncertain = false) => client().post(`/emails/outbox/${jobId}/retry`, { acknowledgeUncertain }).then((r) => r.data),
  cancelOutbox: (jobId: string) => client().post(`/emails/outbox/${jobId}/cancel`).then((r) => r.data),
  discardOutbox: (jobId: string) => client().delete(`/emails/outbox/${jobId}`).then((r) => r.data),

  // Instant local search across every indexed message, no provider round-trip.
  searchIndex: (query: string, opts: { accountId?: string; folder?: string; limit?: number } = {}) =>
    client()
      .get<{ emails: EmailSummary[] }>('/emails/search-index', {
        params: { q: query, accountId: opts.accountId, folder: opts.folder, limit: opts.limit ?? 50 },
      })
      .then((r) => r.data.emails),

  // ─── Unified inbox ────────────────────────────────────────────────────────
  // One date-ordered list across every account, the same endpoint the desktop
  // "All inboxes" view uses. Continuation tokens are per-account: send back the
  // whole map, including the nulls, or an exhausted account is re-read from the
  // top and its first page arrives twice.
  unified: (folder = 'INBOX', limit = 50, pageTokens?: Record<string, string | null>) =>
    client()
      .get<UnifiedPage>('/emails/unified', {
        params: {
          folder,
          limit,
          ...(pageTokens && Object.keys(pageTokens).length
            ? { pageTokens: JSON.stringify(pageTokens) }
            : {}),
        },
      })
      .then((r) => r.data),

  // ─── AI ───────────────────────────────────────────────────────────────────
  // Both of these matter more on a phone than on a desktop: a small screen is
  // where you least want to read a forty-message thread to find the ask.

  aiSettings: () =>
    client().get<{ provider: string | null; configured: boolean }>('/ai/settings').then((r) => r.data),

  smartReplies: (data: { from?: string; subject?: string; body?: string }) =>
    // Never undefined: the viewer maps over this, and a response without the
    // array (an older backend, a captive-portal page) would crash it.
    client().post<{ replies: string[] }>('/ai/smart-replies', data)
      .then((r) => (Array.isArray(r.data?.replies) ? r.data.replies.filter((x): x is string => typeof x === 'string') : [])),

  threadSummary: (data: { subject?: string; messages: { from?: string; date?: string; body?: string }[] }) =>
    client().post<ThreadSummary>('/ai/thread-summary', data).then((r) => r.data),

  /**
   * Draft help in one response. The desktop streams this; React Native's fetch
   * cannot read a stream, so the phone uses the non-streaming twin.
   */
  suggest: (data: { mode: AiMode; subject?: string; body?: string; replyTo?: { from: string; subject: string; body: string } }) =>
    client().post<{ text: string }>('/ai/suggest-text', data, { timeout: 90000 }).then((r) => r.data.text),

  // ─── Push registration ────────────────────────────────────────────────────
  registerDevice: (token: string, platform: string, options: { privateContent?: boolean; language?: string } = {}) =>
    client().post('/emails/devices', { token, platform, ...options }).then((r) => r.data),

  unregisterDevice: (token: string) =>
    client().delete('/emails/devices', { data: { token } }).then((r) => r.data),
};

/**
 * Open one attachment in the OS viewer.
 *
 * The URL leaves the app the moment it is handed to `Linking`, so it must not
 * carry the API token: that token unlocks every mailbox, and the system browser
 * keeps a history that is frequently synced across a user's devices. Instead
 * the app asks the server, over an authenticated request, for a single-use
 * ticket that is bound to this one attachment and expires in two minutes. If
 * that URL is ever recovered from a history file it opens nothing.
 */
export async function openAttachment(
  accountId: string,
  emailId: string,
  index: number,
  filename?: string,
  folder?: string,
  pgp?: boolean
): Promise<void> {
  const { serverUrl } = useAppStore.getState();
  const { data } = await client().post<{ url: string; expiresIn: number }>(
    `/emails/${accountId}/message/${encodeURIComponent(emailId)}/attachment/${index}/ticket`,
    {},
    // pgp=1: the list came from the decrypted message; serve from that.
    { params: { ...(folder ? { folder } : {}), ...(pgp ? { pgp: '1' } : {}) } }
  );

  const url = `${serverUrl.replace(/\/$/, '')}${data.url}`;
  const supported = await Linking.canOpenURL(url);
  if (!supported) {
    throw new Error(`Nothing on this device can open ${filename || 'that file'}`);
  }
  await Linking.openURL(url);
}

// Pick the best archive destination from an account's real folder list
// (Gmail IMAP has no "Archive" folder — it uses "[Gmail]/All Mail").
export function resolveArchiveFolder(folders: Folder[]): string {
  const match =
    folders.find((f) => /^archive$/i.test(f.name) || /archive/i.test(f.path)) ||
    folders.find((f) => /all mail/i.test(f.name) || /all mail/i.test(f.path));
  return match?.path || 'Archive';
}

export function errorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    return (
      (err.response?.data as { error?: string })?.error ||
      err.message ||
      'Request failed'
    );
  }
  return err instanceof Error ? err.message : 'Unexpected error';
}

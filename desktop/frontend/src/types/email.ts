export type AccountType = 'gmail' | 'outlook' | 'imap';

export interface Alias {
  email: string;
  name?: string;
  isDefault?: boolean;
}

export interface Account {
  id: string;
  type: AccountType;
  email: string;
  name: string;
  createdAt: string;
  aliases?: Alias[];
  allowInsecureTLS?: boolean;
  /** Set when the provider stopped accepting this account's credentials. */
  authError?: { message: string; at: string } | null;
  /** IMAP: the user's override for saving sent mail to Sent (null = default). */
  saveSentCopy?: boolean | null;
  /** IMAP: whether a Sent copy is actually saved, after defaults are applied. */
  sentCopyEffective?: boolean;
}

export interface EmailSummary {
  id: string;
  gmailId?: string;
  outlookId?: string;
  uid?: number;
  from: string;
  to: string[];
  subject: string;
  date: string;
  read: boolean;
  starred?: boolean;
  folder: string;
  accountId: string;
  snippet?: string;
  /** Provider conversation id, or a References/Message-ID derived key for IMAP. */
  threadId?: string | null;
  messageId?: string;
  inReplyTo?: string;
  /** Set when the result came from the local search index rather than a provider. */
  fromIndex?: boolean;
  /** Undefined when the provider could not say. */
  hasAttachments?: boolean;
}

export interface Attachment {
  filename: string;
  contentType: string;
  size: number;
  /**
   * Always null from the API — bytes are fetched on demand from
   * `emailsApi.attachmentUrl(...)`. Kept optional so locally built drafts can
   * carry inline content.
   */
  content?: string | null;
}

export interface EmailBody {
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date: string;
  html?: string;
  text?: string;
  attachments?: Attachment[];
  // Threading info (set by the backend) so replies keep the conversation.
  messageId?: string;
  references?: string;
  threadId?: string | null;
  /** Raw List-Unsubscribe header, when the sender provides one. */
  listUnsubscribe?: string;
  /** RFC 8058 List-Unsubscribe-Post; "List-Unsubscribe=One-Click" enables one-click. */
  listUnsubscribePost?: string;
  /** Provider verdict on SPF/DKIM/DMARC — see SenderBadge. */
  authentication?: SenderAuthentication | null;
  /** Parsed meeting invitation, when the message carries one. */
  calendarInvite?: CalendarInvite | null;
  /** Set when served from the offline cache. */
  offline?: boolean;
  cachedAt?: string;
  /** Set when the message was opened with OpenPGP (see PgpBadge). */
  pgp?: PgpStatus | null;
  /**
   * With pgp.partial: the message's text outside its signed or encrypted
   * block. Shown apart from the protected content, which is all the badge
   * vouches for.
   */
  unprotectedText?: string;
  /** An encryption key learned from this message's Autocrypt header, or a
   *  different key it advertised for a sender whose key is already on file. */
  keyEvent?: { learned?: string; changed?: string } | null;
}

/** What OpenPGP made of a message. */
export interface PgpStatus {
  encrypted: boolean;
  /** For encrypted mail: whether one of our keys opened it. */
  decrypted?: boolean;
  signed?: boolean;
  /** verified: good signature by a key naming the sender. mismatch: good
   *  signature, but the key names someone else. unknown-key: we lack the
   *  signer's key. bad: the signature does not match the content. */
  status?: 'verified' | 'mismatch' | 'unknown-key' | 'bad';
  signer?: string | null;
  fingerprint?: string;
  keyId?: string;
  error?: string;
  /** Encrypted to a key that needs its passphrase first. */
  locked?: boolean;
  learned?: { learned?: string; changed?: string };
  /**
   * Only part of the message is inside the signed or encrypted block (inline
   * OpenPGP with other text around it, such as a mailing-list footer — or
   * someone wrapping a genuine signed paragraph in words of their own).
   */
  partial?: boolean;
}

export interface PgpKeyInfo {
  email: string;
  fingerprint: string;
  keyId: string;
  userIds: string[];
  algorithm: string | null;
  createdAt: string | null;
  addedAt?: string;
  source?: 'generated' | 'imported' | 'manual' | 'autocrypt' | 'attachment' | 'wkd';
  publicKey?: string;
  keyChanged?: { fingerprint: string; seenAt: string } | null;
  /** Stored passphrase-encrypted; usable only while unlocked. */
  locked?: boolean;
  unlockedUntil?: string | null;
}

export interface DigestGroup {
  sender: string;
  name: string;
  count: number;
  unread: number;
  latest: string | null;
  emails: (EmailSummary & { digestFolder: string; isNew: boolean })[];
}

export interface DigestState {
  settings: { enabled: boolean; folder: string; deliverAt: string; autoDetect: boolean; senders: string[]; excluded: string[] };
  state: { lastDeliveredAt: string | null; lastDeliveredDate: string | null; collected: Record<string, number>; lastCount: number };
  groups: DigestGroup[];
  errors: { accountId: string; email: string; error: string }[];
}

/** The receiving provider's sender-authentication result. */
export interface SenderAuthentication {
  status: 'pass' | 'partial' | 'fail' | 'unknown';
  /** Which explanation applies; absent on results cached by older versions. */
  kind?: 'none' | 'fail' | 'verified' | 'otherDomain' | 'partial' | 'inconclusive';
  fromDomain?: string | null;
  signerDomain?: string | null;
  softfail?: boolean;
  label: string;
  detail: string;
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  /** The domain the signature actually authenticated. */
  alignedDomain: string | null;
}

export interface InviteTime {
  /** ISO timestamp, or a bare YYYY-MM-DD for an all-day event. */
  iso: string;
  allDay: boolean;
  /** True when the time carries no zone and must not be converted. */
  floating: boolean;
  tzid: string | null;
}

export interface InviteAttendee {
  email: string;
  name: string;
  status: string;
  role: string;
  optional: boolean;
}

export interface CalendarInvite {
  method: string;
  uid: string;
  sequence: number;
  summary: string;
  description: string;
  location: string;
  url: string;
  status: string;
  organizer: { email: string; name: string } | null;
  attendees: InviteAttendee[];
  start: InviteTime | null;
  end: InviteTime | null;
  recurrence: { text: string; raw: string } | null;
}

/** One correspondent, derived from indexed mail rather than an address book. */
export interface Contact {
  name: string;
  email: string;
  count: number;
  lastSeen: string | null;
}

export interface VacationSettings {
  enabled: boolean;
  subject: string;
  message: string;
  startAt: string | null;
  endAt: string | null;
  accountIds: string[];
  knownContactsOnly: boolean;
  cooldownDays: number;
  /** Server-computed: enabled AND inside the scheduled window. */
  active?: boolean;
}

/**
 * Signatures keyed by account id, and by `${accountId}:${aliasEmail}` for an
 * alias, so sending from a second identity signs with that identity.
 */
export type SignatureMap = Record<string, string>;

export interface UnifiedPage {
  emails: EmailSummary[];
  /**
   * Per-account continuation tokens; send the whole map back to page on.
   * An account with no further pages is an explicit null, not a missing key —
   * that is what tells the server not to fetch its first page again.
   */
  nextTokens: Record<string, string | null>;
  errors: Array<{ accountId: string; email: string; error: string }>;
}

export interface Folder {
  name: string;
  path: string;
  delimiter?: string;
  userCreated?: boolean;
}

/** unreadCounts response: accountId -> folderPath -> counts */
export type UnreadCounts = Record<string, Record<string, { unread: number; total: number }>>;

// ─── Rules ───────────────────────────────────────────────────────────────────

export type RuleField = 'from' | 'fromAddress' | 'to' | 'subject' | 'snippet' | 'hasAttachment';
export type RuleOp = 'contains' | 'notContains' | 'equals' | 'startsWith' | 'endsWith' | 'matches' | 'isTrue';
export type RuleActionType = 'move' | 'archive' | 'markRead' | 'markUnread' | 'star' | 'spam' | 'delete';

export interface RuleCondition {
  field: RuleField;
  op: RuleOp;
  value: string;
  caseSensitive?: boolean;
}

export interface RuleAction {
  type: RuleActionType;
  targetFolder?: string;
}

export interface MailRule {
  id: string;
  name: string;
  enabled: boolean;
  accountId?: string;
  /** Whether every condition must match, or just one. */
  match: 'all' | 'any';
  conditions: RuleCondition[];
  actions: RuleAction[];
  /** Stop evaluating later rules once this one matches. */
  stopProcessing?: boolean;
}

export interface MailTemplate { id: string; name: string; subject: string; body: string }

// ─── Outbox ──────────────────────────────────────────────────────────────────

export type OutboxStatus = 'pending' | 'sending' | 'retrying' | 'sent' | 'failed' | 'cancelled' | 'uncertain' | 'partial';

export interface OutboxItem {
  delivery?: { accepted: string[]; rejected: string[] };
  history?: { at: string; status: string; detail?: string }[];
  id: string;
  accountId: string;
  to: string;
  subject: string;
  status: OutboxStatus;
  sendAt: string;
  nextAttemptAt?: string;
  canUndoUntil?: string | null;
  attempts?: number;
  error?: string | null;
  createdAt: string;
  sentAt?: string;
  failedAt?: string;
  cancelledAt?: string;
  hasAttachments?: boolean;
}

// ─── Follow-ups, muting, notification preferences ───────────────────────────

export type FollowupStatus = 'waiting' | 'due' | 'replied';

/** "Remind me if nobody replies" for one sent message. */
export interface Followup {
  id: string;
  accountId: string;
  jobId: string | null;
  to: string;
  recipients: string[];
  subject: string;
  threadId: string | null;
  sentAt: string;
  dueAt: string;
  status: FollowupStatus;
  createdAt: string;
  firedAt?: string | null;
  repliedAt?: string;
  replyId?: string;
}

export interface MutedThread {
  accountId: string;
  threadId: string;
  subject: string;
  mutedAt: string;
}

export interface NotificationSettings {
  /** Only senders on the VIP list raise a notification. */
  vipOnly: boolean;
  /** Full addresses, or "@domain" for a whole domain. */
  vips: string[];
  /** IANA zone the quiet window is read in. */
  timeZone: string | null;
  quietHours: { enabled: boolean; start: string; end: string; allowVips: boolean };
}

export interface ImportResult {
  success: boolean;
  folder: string;
  total: number;
  imported: number;
  failed: number;
  skipped: number;
  errors: string[];
}

export type AiProvider = 'claude' | 'openai' | 'gemini';

export interface AiModelChoices {
  choices: Record<AiProvider, { id: string; label: string }[]>;
  defaults: Record<AiProvider, string>;
}

export type AiMode ='improve' | 'concise' | 'complete' | 'grammar' | 'formal' | 'friendly' | 'subject' | 'reply' | 'custom';

export type EmailCategory = 'All' | 'Primary' | 'Social' | 'Jobs' | 'Promotions' | 'Receipts';
export const EMAIL_CATEGORIES: EmailCategory[] = ['All', 'Primary', 'Social', 'Jobs', 'Promotions', 'Receipts'];

/** An attachment carried by a draft or a forward, with its bytes inline. */
export interface DraftAttachment {
  filename: string;
  contentType: string;
  content: string; // base64
  size: number;
}

export interface ComposeData {
  pgp?: { encrypt: boolean; sign?: boolean };
  sensitive?: boolean;
  inReplyTo?: string; references?: string; replyToEmailId?: string; replyToFolder?: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  accountId: string;
  replyTo?: EmailBody & { id: string; folder?: string };
  draftId?: string;
  /** Attachments carried over from a forward or a restored draft. */
  attachments?: DraftAttachment[];
  sendAs?: string;
}

export interface SnoozeItem {
  emailId: string;
  accountId: string;
  folder: string;
  email: EmailSummary | null;
  until: string;
  createdAt: string;
}

// Opaque reference to a draft saved in the provider's Drafts folder, so a later
// save can replace it and sending can remove it.
export interface ServerDraftRef {
  sharedId?: string; revision?: number;
  type: 'gmail' | 'outlook' | 'imap';
  id?: string | null;
  uid?: number | null;
  mailbox?: string;
}

export interface Draft {
  pgp?: { encrypt: boolean; sign?: boolean };
  sensitive?: boolean;
  inReplyTo?: string; references?: string; replyToEmailId?: string; replyToFolder?: string;
  replyTo?: ComposeData['replyTo']; sendAs?: string;
  id: string;
  accountId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;   // HTML
  savedAt: string;
  serverRef?: ServerDraftRef | null;
  attachments?: DraftAttachment[];
}

/** Mail from one first-time sender, waiting in the screener. */
export interface ScreenerGroup {
  sender: string;
  name: string;
  count: number;
  latest: string | null;
  emails: EmailSummary[];
}

export interface ScreenerState {
  enabled: boolean;
  folder: string;
  allowed: string[];
  blocked: string[];
  enabledAt: string | null;
  pending: ScreenerGroup[];
  errors: { accountId: string; email: string; error: string }[];
}

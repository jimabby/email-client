import { useEffect, useMemo, useState } from 'react'
import { useEmailStore } from '../store/emailStore'
import { confirmDialog, choiceDialog } from './DialogHost'
import { aiApi, digestApi, emailsApi, type AiPrivacy, type Translation } from '../api/client'
import { PgpBadge } from './PgpBadge'
import { AttachmentList } from './viewer/AttachmentList'
import { PgpNotices, KeyEventNotice } from './viewer/PgpNotices'
import { rememberDecrypted, forgetIndexed } from '../lib/privateIndex'
import { MoreMenu } from './viewer/MoreMenu'
import { Avatar, bareAddress } from './Avatar'
import { sanitizeEmailHtml, findUnsubscribeUrl, escapeHtml, totalBlocked } from '../lib/emailHtml'
import { ReaderFrame } from './ReaderFrame'
import { InviteCard } from './InviteCard'
import { SenderBadge } from './SenderBadge'
import type { DraftAttachment, EmailCategory } from '../types/email'
import { EMAIL_CATEGORIES } from '../types/email'
import { useT, useLanguageStore } from '../lib/i18n'
import { formatFullDate, normalizeSubject, stripHtml, serverThreadId, readSmartReplies, writeSmartReplies, StarIcon } from './viewer/readerParts'

// What the reader's Translate action offers. Codes match the backend's list.
const TRANSLATE_LANGUAGES: { code: string; label: string }[] = [
  { code: 'en', label: 'English' }, { code: 'zh', label: '简体中文' }, { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' }, { code: 'es', label: 'Español' }, { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
]

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', openai: 'OpenAI', gemini: 'Gemini' }

export function EmailViewer() {
  const {
    selectedEmail, selectedEmailBody, isLoadingBody,
    openCompose, removeEmail, showNotification,
    toggleStarLocal, markEmailUnread, setSelectedEmail,
    folders, currentAccountId, currentFolder, emails, accounts,
    snoozeEmailLocal, unsnoozeLocal, getArchiveFolder,
    isThreadMuted, setMutedThreads, setFollowups, setEmailCategories,
  } = useEmailStore()
  const t = useT()

  const [showMoveMenu, setShowMoveMenu] = useState(false)
  const [showMoreMenu, setShowMoreMenu] = useState(false)
  const [showSnoozeMenu, setShowSnoozeMenu] = useState(false)
  const [threadSummary, setThreadSummary] = useState<{ summary: string; keyPoints: string[]; actionItems: string[] } | null>(null)
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [showRemoteImages, setShowRemoteImages] = useState(false)
  const [conversationBodies, setConversationBodies] = useState<Array<{ email: typeof selectedEmail; body: NonNullable<typeof selectedEmailBody> }>>([])
  const [smartReplies, setSmartReplies] = useState<string[]>([])
  const [repliesLoading, setRepliesLoading] = useState(false)
  const [actions, setActions] = useState<{ title: string; kind: 'task' | 'calendar'; date?: string; details?: string }[]>([])
  const [actionsLoading, setActionsLoading] = useState(false)
  const [translation, setTranslation] = useState<Translation | null>(null)
  const [translating, setTranslating] = useState(false)
  const [aiPrivacy, setAiPrivacy] = useState<AiPrivacy | null>(null)
  const aiConfigured = useEmailStore(s => s.aiConfigured)
  const aiProvider = useEmailStore(s => s.aiProvider)
  const uiLanguage = useLanguageStore(s => s.language)

  useEffect(() => {
    setShowMoreMenu(false)
    setShowMoveMenu(false)
    setShowSnoozeMenu(false)
    setThreadSummary(null)
    setSummaryError(null)
    setSummaryLoading(false)
    setShowRemoteImages(false)
    setActions([])
    setTranslation(null)
    setRepliesLoading(false)
  }, [selectedEmail?.id])

  // Which reader features may run without being asked, per account.
  useEffect(() => {
    let cancelled = false
    // An unchanged answer keeps the same object, so the reply-suggestion
    // effect below does not run (and send) a second time.
    aiApi.privacy()
      .then(p => { if (!cancelled) setAiPrivacy(prev => (JSON.stringify(prev) === JSON.stringify(p) ? prev : p)) })
      .catch(() => { if (!cancelled) setAiPrivacy(null) })
    return () => { cancelled = true }
  }, [selectedEmail?.accountId])

  // Keyed on the message id only. Depending on `emails` re-ran this on every
  // background inbox refresh, re-fetching the whole conversation and firing a
  // fresh smart-replies request each time.
  const conversationCandidates = useMemo<string>(() => {
    if (!selectedEmail) return ''
    const providerThread = serverThreadId(selectedEmail)
    return emails
      .filter(e => e.id !== selectedEmail.id && e.accountId === selectedEmail.accountId &&
        (providerThread ? e.threadId === providerThread : normalizeSubject(e.subject) === normalizeSubject(selectedEmail.subject)))
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
      .slice(-9)
      .map(e => e.id)
      .join(',')
  }, [emails, selectedEmail?.id])

  useEffect(() => {
    if (!selectedEmail || !selectedEmailBody) { setConversationBodies([]); return }
    let cancelled = false

    const providerThread = serverThreadId(selectedEmail)
    const candidateIds = conversationCandidates ? conversationCandidates.split(',') : []
    const candidates = candidateIds
      .map(id => emails.find(e => e.id === id))
      .filter((e): e is NonNullable<typeof e> => !!e)

    const conversationRequest = providerThread
      ? emailsApi.getThread(selectedEmail.accountId, providerThread, selectedEmail.folder)
          .then(items => items.filter(x => x.summary.id !== selectedEmail.id).map(x => ({ email: x.summary, body: x.body })))
      : Promise.all(candidates.map(async email => ({
          email,
          body: await emailsApi.getBody(email.accountId, email.id, email.folder),
        })))

    conversationRequest
      .then(items => { if (!cancelled) setConversationBodies(items) })
      .catch(() => { if (!cancelled) setConversationBodies([]) })

    return () => { cancelled = true }
  }, [selectedEmail?.id, selectedEmailBody, conversationCandidates])

  // A message the backend decrypted goes into this computer's private index,
  // so a later search finds what the server's index (ciphertext) cannot.
  useEffect(() => {
    if (!selectedEmail || !selectedEmailBody?.pgp?.encrypted || !selectedEmailBody.pgp.decrypted) return
    rememberDecrypted(selectedEmail, selectedEmailBody).catch(() => {})
  }, [selectedEmail?.id, selectedEmailBody])

  // Reply suggestions. Opening a message used to send its body to the AI
  // provider every time, decrypted OpenPGP mail included. Now they appear on
  // their own only for accounts opted in under AI privacy, never for
  // encrypted mail; otherwise the reader asks with a button.
  useEffect(() => {
    if (!selectedEmail || !selectedEmailBody) { setSmartReplies([]); return }
    let cancelled = false
    const cached = readSmartReplies(selectedEmail.id)
    if (cached) { setSmartReplies(cached); return }
    setSmartReplies([])
    const encrypted = !!selectedEmailBody.pgp?.encrypted
    const optedIn = !!aiPrivacy && !aiPrivacy.localOnly && aiPrivacy.automaticReaderAccounts.includes(selectedEmail.accountId)
    if (!aiConfigured || !optedIn || encrypted) return
    aiApi.smartReplies({
      from: selectedEmail.from,
      subject: selectedEmail.subject,
      body: selectedEmailBody.text || stripHtml(selectedEmailBody.html || ''),
      automatic: true,
      accountId: selectedEmail.accountId,
      encrypted: false,
    })
      .then((result) => {
        if (cancelled) return
        // A response without a `replies` array (an older or misbehaving
        // backend, a proxy page) used to set undefined here and crash the
        // whole reader on `.length`.
        const replies = Array.isArray(result?.replies) ? result.replies.filter((r): r is string => typeof r === 'string') : []
        setSmartReplies(replies)
        if (replies.length) writeSmartReplies(selectedEmail.id, replies)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [selectedEmail?.id, selectedEmailBody, aiPrivacy, aiConfigured])

  // An encrypted message's real subject travels inside the encrypted part
  // (RFC 9788); the provider, and so the list, only ever saw "[...]". Once the
  // body is open, put the real one on the summary so the heading, Reply,
  // Forward, print, and the list row all use it.
  useEffect(() => {
    const protectedSubject = selectedEmailBody?.pgp?.encrypted ? selectedEmailBody.subject : undefined
    if (!selectedEmail || typeof protectedSubject !== 'string' || protectedSubject === selectedEmail.subject) return
    const id = selectedEmail.id
    useEmailStore.setState(s => ({
      selectedEmail: s.selectedEmail?.id === id ? { ...s.selectedEmail, subject: protectedSubject } : s.selectedEmail,
      emails: s.emails.map(e => (e.id === id ? { ...e, subject: protectedSubject } : e)),
    }))
  }, [selectedEmail?.id, selectedEmailBody])

  if (!selectedEmail) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-center p-8 select-none">
        <div className="w-24 h-24 rounded-[26px] bg-accent/12 border border-accent/20 flex items-center justify-center mb-6 shadow-[0_8px_32px_-12px_rgb(var(--accent)/0.5)]">
          <svg width="46" height="31" viewBox="0 0 60 40" fill="none">
            <path d="M16,13 C11,8 4,9 2,15" stroke="currentColor" className="text-accent" strokeWidth="2.5" strokeLinecap="round"/>
            <path d="M16,19 C11,14 4,15 2,20" stroke="currentColor" className="text-accent" strokeWidth="1.8" strokeLinecap="round" strokeOpacity="0.6"/>
            <path d="M44,13 C49,8 56,9 58,15" stroke="currentColor" className="text-accent" strokeWidth="2.5" strokeLinecap="round"/>
            <path d="M44,19 C49,14 56,15 58,20" stroke="currentColor" className="text-accent" strokeWidth="1.8" strokeLinecap="round" strokeOpacity="0.6"/>
            <rect x="15" y="8" width="30" height="24" rx="4" fill="url(#emptyGold)"/>
            <path d="M15,8 L30,22 L45,8" fill="none" stroke="#7c4a06" strokeWidth="1.3" strokeLinejoin="round" strokeOpacity="0.5"/>
            <defs>
              <linearGradient id="emptyGold" x1="15" y1="8" x2="45" y2="32" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#fbbf24"/>
                <stop offset="100%" stopColor="#d97706"/>
              </linearGradient>
            </defs>
          </svg>
        </div>
        <h3 className="text-[17px] font-semibold text-ink mb-2 tracking-[-0.015em]">{t('No message selected')}</h3>
        <p className="text-ink-3 text-[13px] leading-relaxed max-w-[240px]">{t('Pick an email from the list (j / k to move), or press Ctrl N to write one')}</p>
      </div>
    )
  }

  if (isLoadingBody) {
    return (
      <div className="flex flex-col h-full">
        <div className="px-7 py-6 border-b border-line/40">
          <div className="skeleton h-5 w-3/4 mb-5" />
          <div className="flex items-center gap-3">
            <div className="skeleton w-9 h-9 !rounded-full flex-shrink-0" />
            <div className="flex-1 space-y-2">
              <div className="skeleton h-3 w-1/2" />
              <div className="skeleton h-3 w-1/3" />
            </div>
          </div>
        </div>
        <div className="px-7 py-6 space-y-3">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="skeleton h-3" style={{ width: `${92 - (i % 3) * 14}%`, opacity: 1 - i * 0.1 }} />
          ))}
        </div>
      </div>
    )
  }

  const body = selectedEmailBody

  // Gmail-style quoted original for reply bodies (plain-text lines inside a
  // blockquote — the TipTap editor handles that reliably, unlike raw email HTML).
  const buildQuoteHtml = () => {
    if (!body) return ''
    const quoted = (body.text || (body.html ? stripHtml(body.html) : '')).slice(0, 8000)
    if (!quoted.trim()) return ''
    const lines = quoted.split('\n').map(l => `<p>${escapeHtml(l)}</p>`).join('')
    const when = body.date ? formatFullDate(body.date) : ''
    return `<p></p><p>On ${escapeHtml(when)}, ${escapeHtml(body.from)} wrote:</p><blockquote>${lines}</blockquote>`
  }

  const replyToPayload = () => body
    ? {
        id: selectedEmail!.id, folder: selectedEmail!.folder,
        from: body.from, to: body.to, subject: body.subject, date: body.date, html: body.html, text: body.text,
        messageId: body.messageId, references: body.references, threadId: body.threadId, pgp: body.pgp,
      }
    : undefined

  const handleReply = () => openCompose({
    accountId: selectedEmail.accountId,
    to: selectedEmail.from,
    subject: `Re: ${selectedEmail.subject.replace(/^Re:\s*/i, '')}`,
    body: buildQuoteHtml(),
    replyTo: replyToPayload()
  })

  const handleSmartReply = (reply: string) => openCompose({
    accountId: selectedEmail.accountId,
    to: selectedEmail.from,
    subject: `Re: ${selectedEmail.subject.replace(/^Re:\s*/i, '')}`,
    body: `<p>${escapeHtml(reply)}</p>${buildQuoteHtml()}`,
    replyTo: replyToPayload()
  })

  // Reply All: original sender + all To recipients (minus this account) in To,
  // original Cc preserved.
  const handleReplyAll = () => {
    const self = (accounts.find(a => a.id === selectedEmail.accountId)?.email || '').toLowerCase()
    const split = (s?: string) => (s || '').split(',').map(x => x.trim()).filter(Boolean)
    const seen = new Set<string>()
    const keep = (list: string[]) => list.filter(a => {
      const addr = bareAddress(a)
      if (!addr || addr === self || seen.has(addr)) return false
      seen.add(addr)
      return true
    })
    const toList = keep([selectedEmail.from, ...split(body?.to), ...(selectedEmail.to || []).filter(Boolean)])
    const ccList = keep(split(body?.cc))
    openCompose({
      accountId: selectedEmail.accountId,
      to: (toList.length ? toList : [selectedEmail.from]).join(', '),
      cc: ccList.join(', '),
      subject: `Re: ${selectedEmail.subject.replace(/^Re:\s*/i, '')}`,
      body: buildQuoteHtml(),
      replyTo: replyToPayload()
    })
  }

  // Every provider now moves a deleted message to Trash and reports the id it
  // has there, so Undo works everywhere — including IMAP, where the message
  // gets a new UID. Only a delete from Trash itself is permanent, and that is
  // the one worth a confirmation.
  const isTrashFolder = (folder?: string) => /^(trash|deleteditems|deleted items|bin)$/i.test(folder || '')
    || /trash|deleted/i.test(folder || '')

  const handleDelete = async () => {
    if (!selectedEmail) return
    if (isTrashFolder(selectedEmail.folder)) {
      const ok = await confirmDialog({
        title: t('Delete this email forever?'),
        body: t('It is already in Trash, so it will be permanently removed.'),
        confirmLabel: t('Delete forever'),
        danger: true,
      })
      if (!ok) return
    }

    const { id, accountId, folder } = selectedEmail
    try {
      const { undoId } = await emailsApi.delete(accountId, id, folder)
      removeEmail(id)
      // A deleted message's decrypted copy leaves this computer's index too.
      // An Undo re-indexes it the next time it is opened.
      forgetIndexed(accountId, id).catch(() => {})
      if (!undoId) {
        showNotification('success', t('Email deleted'))
        return
      }
      showNotification('success', t('Moved to Trash'), {
        action: {
          label: t('Undo'),
          onClick: async () => {
            try {
              await emailsApi.untrash(accountId, undoId, folder || 'INBOX')
              showNotification('success', t('Delete undone'))
              window.dispatchEvent(new CustomEvent('hermes:refresh-list'))
            } catch {
              showNotification('error', t('Could not restore the message'))
            }
          },
        },
        timeoutMs: 8000,
      })
    } catch {
      showNotification('error', t('Failed to delete email'))
    }
  }

  const handleSpam = async () => {
    if (!selectedEmail) return
    const { id, accountId, folder } = selectedEmail
    const origin = folder || 'INBOX'
    try {
      const { undoId } = await emailsApi.reportSpam(accountId, id, origin)
      removeEmail(id)
      // Reporting spam is a judgement call made in one click, and it trains the
      // provider's filter — exactly the kind of action that needs a way back.
      if (!undoId) {
        showNotification('success', t('Reported as spam'))
        return
      }
      showNotification('success', t('Reported as spam'), {
        action: {
          label: t('Undo'),
          onClick: async () => {
            try {
              await emailsApi.unreportSpam(accountId, undoId, origin)
              showNotification('success', t('Moved back to {folder}', { folder: origin }))
              window.dispatchEvent(new CustomEvent('hermes:refresh-list'))
            } catch {
              showNotification('error', t('Could not restore the message'))
            }
          },
        },
        timeoutMs: 8000,
      })
    } catch { showNotification('error', t('Failed to report spam')) }
  }
  /**
   * Unsubscribe the way the sender asked to be told. With a List-Unsubscribe
   * header the server handles it (an RFC 8058 one-click POST, or an email to
   * the list's mailto address) and nothing opens. Only a link found in the
   * body, or a sender without one-click support, sends the user to a page.
   */
  const handleUnsubscribe = async (fallbackLink: string) => {
    const openPage = (url: string) => window.open(url, '_blank', 'noopener,noreferrer')
    if (!body?.listUnsubscribe) { openPage(fallbackLink); return }
    try {
      const result = await emailsApi.unsubscribe(selectedEmail.accountId, selectedEmail.id, selectedEmail.folder)
      if (result.method === 'one-click') showNotification('success', t('Unsubscribed'))
      else if (result.method === 'mailto') showNotification('success', t('Unsubscribe request sent to {to}', { to: result.to || '' }))
      else if (result.method === 'browser' && result.url) openPage(result.url)
      else openPage(fallbackLink)
    } catch (err) {
      showNotification('error', err instanceof Error ? err.message : t('Could not unsubscribe'))
    }
  }

  // "Always digest this sender": future mail from them goes to the digest.
  const handleDigestSender = async () => {
    const sender = bareAddress(selectedEmail.from)
    try {
      await digestApi.setSender(sender, 'digest')
      showNotification('success', t('Future mail from {sender} goes to your digest', { sender }))
      window.dispatchEvent(new CustomEvent('hermes:digest-changed'))
    } catch {
      showNotification('error', t('Could not save that sender'))
    }
  }

  const handleSortSender = async () => {
    const current = useEmailStore.getState().emailCategories[selectedEmail.id]
    const choice = await choiceDialog({
      title: t('Always sort this sender into…'),
      body: t('Future and loaded mail from {sender} goes to this tab.', { sender: selectedEmail.from }),
      choices: EMAIL_CATEGORIES.filter(c => c !== 'All').map(c => ({ value: c, label: t(c) })),
      defaultValue: current && current !== 'All' ? current : 'Primary',
      toggle: { label: t('Apply to everyone at this domain') },
    })
    if (!choice) return
    const scope = choice.toggle ? 'domain' : 'sender'
    try {
      const { key } = await emailsApi.setCategoryOverride(selectedEmail.from, scope, choice.value)
      const matches = (from: string) => {
        const address = bareAddress(from)
        if (scope === 'sender') return address === key
        const domain = address.split('@')[1] || ''
        return domain === key || domain.endsWith(`.${key}`)
      }
      const updates: Record<string, EmailCategory> = {}
      for (const email of useEmailStore.getState().emails) if (matches(email.from)) updates[email.id] = choice.value as EmailCategory
      setEmailCategories(updates)
      showNotification('success', t('Mail from {sender} will go to {category}', { sender: key, category: t(choice.value) }))
    } catch {
      showNotification('error', t('Could not save that category'))
    }
  }

  const handleBlock = async () => {
    const ok = await confirmDialog({
      title: t('Block this sender?'),
      body: t('{sender} will be reported as spam, and a rule will send future messages there automatically.', { sender: selectedEmail.from }),
      confirmLabel: t('Block'),
      danger: true,
    })
    if (!ok) return
    try { await emailsApi.blockSender(selectedEmail.accountId, selectedEmail.id, selectedEmail.from, selectedEmail.folder); removeEmail(selectedEmail.id); showNotification('success', t('Sender blocked')) }
    catch { showNotification('error', t('Failed to block sender')) }
  }

  /**
   * Report a completed move with an Undo, when one is actually possible.
   *
   * The undo has to address the message by the id it has *after* the move —
   * Outlook mints a new one, IMAP assigns a fresh UID in the destination — so
   * the server returns it. This used to reverse with the pre-move id and a
   * comment claiming moves "reverse cleanly on every provider"; on Outlook and
   * on IMAP the undo simply failed. When the provider cannot report the new id
   * (an IMAP server without UIDPLUS) the toast is shown without an Undo rather
   * than with one that would not work.
   */
  const notifyMoved = (
    message: string,
    undo: { accountId: string; undoId: string | null; from: string; to: string } | null,
  ) => {
    if (!undo?.undoId) {
      showNotification('success', message)
      return
    }
    const { accountId, undoId, from, to } = undo
    showNotification('success', message, {
      action: {
        label: t('Undo'),
        onClick: async () => {
          try {
            await emailsApi.move(accountId, undoId, from, to)
            showNotification('success', t('Moved back to {folder}', { folder: from }))
            window.dispatchEvent(new CustomEvent('hermes:refresh-list'))
          } catch {
            showNotification('error', t('Could not move the message back'))
          }
        },
      },
      timeoutMs: 8000,
    })
  }

  const handleArchive = async () => {
    if (!selectedEmail) return
    const { id, accountId, folder } = selectedEmail
    const archive = getArchiveFolder(accountId)
    const origin = folder || 'INBOX'

    try {
      const { undoId } = await emailsApi.move(accountId, id, archive, origin)
      removeEmail(id)
      notifyMoved(t('Archived'), { accountId, undoId, from: origin, to: archive })
    } catch {
      showNotification('error', t('Failed to archive email'))
    }
  }

  // Forward: build real HTML (the editor collapses "\n", so the old plain-text
  // version arrived as one unreadable paragraph) and bring the attachments.
  const handleForward = async () => {
    const attachmentCount = body?.attachments?.length || 0
    if (attachmentCount) showNotification('success', t(attachmentCount === 1 ? 'Preparing {count} attachment…' : 'Preparing {count} attachments…', { count: attachmentCount }))

    const header = body
      ? [
          `<p></p><p>-------- Forwarded Message --------</p>`,
          `<p>From: ${escapeHtml(body.from)}<br>`,
          `Date: ${escapeHtml(body.date ? formatFullDate(body.date) : '')}<br>`,
          `Subject: ${escapeHtml(body.subject || '')}<br>`,
          `To: ${escapeHtml(body.to || '')}</p>`,
        ].join('')
      : ''
    const quoted = body
      ? (body.text || stripHtml(body.html || ''))
          .split('\n')
          .map(line => `<p>${escapeHtml(line)}</p>`)
          .join('')
      : ''

    const forwardedAttachments = attachmentCount ? await collectAttachmentsForForward() : []

    openCompose({
      accountId: selectedEmail.accountId,
      subject: `Fwd: ${selectedEmail.subject.replace(/^Fwd:\s*/i, '')}`,
      body: `${header}<blockquote>${quoted}</blockquote>`,
      attachments: forwardedAttachments, sensitive: !!body?.pgp?.encrypted, pgp: body?.pgp?.encrypted ? { encrypt: true, sign: true } : undefined,
    })
  }

  const handleStar = async () => {
    const newStarred = !selectedEmail.starred
    toggleStarLocal(selectedEmail.id)
    try {
      await emailsApi.star(selectedEmail.accountId, selectedEmail.id, newStarred, selectedEmail.folder)
    } catch {
      toggleStarLocal(selectedEmail.id) // revert
      showNotification('error', t('Failed to update star'))
    }
  }

  // Muting is per conversation: later replies are archived and marked read on
  // arrival, so they never notify. Muting also archives this message, which is
  // what "get this thread out of my inbox" means.
  const handleToggleMute = async () => {
    const threadId = selectedEmail.threadId
    if (!threadId) { showNotification('error', t('This message is not part of a conversation that can be muted')); return }
    const { id, accountId, folder, subject } = selectedEmail
    try {
      if (isThreadMuted(accountId, threadId)) {
        await emailsApi.unmuteThread(accountId, threadId)
        setMutedThreads(await emailsApi.getMuted())
        showNotification('success', t('Conversation unmuted'))
        return
      }
      await emailsApi.muteThread(accountId, threadId, subject)
      setMutedThreads(await emailsApi.getMuted())
      const origin = folder || 'INBOX'
      if (origin === 'INBOX') {
        await emailsApi.move(accountId, id, getArchiveFolder(accountId), origin).catch(() => {})
        removeEmail(id)
      }
      showNotification('success', t('Conversation muted — new replies skip the inbox'), {
        action: {
          label: t('Undo'),
          onClick: async () => {
            await emailsApi.unmuteThread(accountId, threadId).catch(() => {})
            emailsApi.getMuted().then(setMutedThreads).catch(() => {})
          },
        },
      })
    } catch (err) {
      showNotification('error', err instanceof Error ? err.message : t('Could not change mute'))
    }
  }

  // A message already sent can still be watched for a reply.
  const handleFollowUpLater = async (days: number) => {
    const to = Array.isArray(selectedEmail.to) ? selectedEmail.to.join(', ') : String(selectedEmail.to || '')
    if (!to) { showNotification('error', t('This message has no recipient to wait for')); return }
    try {
      await emailsApi.createFollowup({
        accountId: selectedEmail.accountId,
        to,
        subject: selectedEmail.subject,
        threadId: selectedEmail.threadId || null,
        sentAt: selectedEmail.date,
        days,
      })
      setFollowups(await emailsApi.getFollowups())
      showNotification('success', t(days === 1 ? "You'll be reminded if nobody replies within a day" : "You'll be reminded if nobody replies within {days} days", { days }), {
        action: { label: t('Follow-ups'), onClick: () => useEmailStore.getState().setShowFollowupsModal(true) },
      })
    } catch (err) {
      showNotification('error', err instanceof Error ? err.message : t('Could not set a follow-up'))
    }
  }

  const handleMarkUnread = async () => {
    try {
      await emailsApi.markUnread(selectedEmail.accountId, selectedEmail.id, selectedEmail.folder)
      markEmailUnread(selectedEmail.id)
      setSelectedEmail(null)
      showNotification('success', t('Marked as unread'))
    } catch {
      showNotification('error', t('Failed to mark as unread'))
    }
  }

  const snoozeOptions = (): { label: string; until: Date }[] => {
    const now = new Date()
    const at = (base: Date, h: number, m = 0) => { const d = new Date(base); d.setHours(h, m, 0, 0); return d }
    const laterToday = new Date(now.getTime() + 3 * 60 * 60 * 1000)
    let thisEvening = at(now, 18)
    if (thisEvening.getTime() <= now.getTime() + 30 * 60 * 1000) thisEvening = at(new Date(now.getTime() + 86400000), 18)
    const tomorrow = at(new Date(now.getTime() + 86400000), 8)
    const weekend = (() => { const d = at(now, 8); const day = d.getDay(); const add = ((6 - day) + 7) % 7 || 7; d.setDate(d.getDate() + add); return d })()
    const nextWeek = (() => { const d = at(now, 8); const day = d.getDay(); const add = ((1 - day) + 7) % 7 || 7; d.setDate(d.getDate() + add); return d })()
    return [
      { label: t('Later today'), until: laterToday },
      { label: t('This evening'), until: thisEvening },
      { label: t('Tomorrow'), until: tomorrow },
      { label: t('This weekend'), until: weekend },
      { label: t('Next week'), until: nextWeek },
    ]
  }

  const handleSnooze = async (until: Date) => {
    if (!selectedEmail) return
    setShowSnoozeMenu(false)
    const email = selectedEmail
    try {
      await emailsApi.snooze(email.accountId, email.id, until.toISOString(), email, email.folder)
      snoozeEmailLocal(email, until.toISOString())
      showNotification('success', t('Snoozed until {when}', { when: until.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) }))
    } catch {
      showNotification('error', t('Failed to snooze email'))
    }
  }

  // "Create reminder" resurfaces the email later via the same server-backed
  // snooze scheduler (a standalone reminder store had no surface that read it).
  const handleReminder = (dateHint?: string) => {
    const parsed = dateHint ? new Date(dateHint) : null
    let when = parsed && !isNaN(parsed.getTime()) && parsed.getTime() > Date.now() ? parsed : null
    if (!when) { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); when = d }
    handleSnooze(when)
  }

  const handleUnsnooze = async () => {
    if (!selectedEmail) return
    const email = selectedEmail
    try {
      await emailsApi.unsnooze(email.accountId, email.id)
      unsnoozeLocal(email.id)
      setSelectedEmail(null)
      showNotification('success', t('Email un-snoozed'))
    } catch {
      showNotification('error', t('Failed to un-snooze email'))
    }
  }

  const handleMove = async (targetFolder: string) => {
    setShowMoveMenu(false)
    if (!selectedEmail) return
    const { id, accountId, folder } = selectedEmail
    const origin = folder || 'INBOX'
    try {
      const { undoId } = await emailsApi.move(accountId, id, targetFolder, origin)
      removeEmail(id)
      notifyMoved(t('Moved to {folder}', { folder: targetFolder }), { accountId, undoId, from: origin, to: targetFolder })
    } catch {
      showNotification('error', t('Failed to move email'))
    }
  }

  /**
   * Print the message, or save it as PDF from the print dialog.
   *
   * The reader frame cannot print itself — it is sandboxed without
   * allow-modals, and printing the app window would print the whole UI. So the
   * already-sanitised content is laid out again in a throwaway frame that may
   * open the print dialog but still may not run script, with a policy of its
   * own that loads remote images only if the reader chose to show them.
   */
  const handlePrint = () => {
    if (!selectedEmail) return
    const meta = [
      [t('From'), body?.from || selectedEmail.from],
      [t('To'), body?.to || (selectedEmail.to || []).join(', ')],
      [t('Cc'), body?.cc || ''],
      [t('Date'), formatFullDate(body?.date || selectedEmail.date)],
    ].filter(([, value]) => value)
      .map(([label, value]) => `<div><b>${escapeHtml(label)}:</b> ${escapeHtml(value)}</div>`)
      .join('')
    const content = sanitizedHtml
      || `<pre style="white-space:pre-wrap;font:inherit">${escapeHtml(body?.text || '')}</pre>`
    const attachmentList = body?.attachments?.length
      ? `<div class="att"><b>${escapeHtml(t('Attachments ({count})', { count: body.attachments.length }))}:</b> ${body.attachments.map(a => escapeHtml(a.filename || '')).join(', ')}</div>`
      : ''
    const policy = `default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:${showRemoteImages ? ' https:' : ''}; font-src data:`
    const doc = `<!doctype html><html><head><meta charset="utf-8">`
      + `<meta http-equiv="Content-Security-Policy" content="${policy}">`
      + `<title>${escapeHtml(selectedEmail.subject || t('(no subject)'))}</title>`
      + `<style>body{font:14px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#111;background:#fff;margin:28px}`
      + `h1{font-size:20px;margin:0 0 12px}.meta{font-size:12px;color:#444;border-bottom:1px solid #ccc;padding-bottom:10px;margin-bottom:18px}`
      + `.att{margin-top:22px;padding-top:10px;border-top:1px solid #ccc;font-size:12px;color:#444}img{max-width:100%;height:auto}</style>`
      + `</head><body><h1>${escapeHtml(selectedEmail.subject || t('(no subject)'))}</h1><div class="meta">${meta}</div>${content}${attachmentList}</body></html>`

    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
    frame.setAttribute('aria-hidden', 'true')
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden'
    frame.onload = () => {
      try {
        frame.contentWindow?.focus()
        frame.contentWindow?.print()
      } catch {
        showNotification('error', t('Could not open the print dialog'))
      } finally {
        // print() blocks until the dialog closes; give it a moment regardless.
        window.setTimeout(() => frame.remove(), 1000)
      }
    }
    frame.srcdoc = doc
    document.body.appendChild(frame)
  }

  const handleSummarizeThread = async () => {
    if (!selectedEmail) return
    setSummaryLoading(true)
    setSummaryError(null)
    setThreadSummary(null)
    try {
      const key = normalizeSubject(selectedEmail.subject)
      const threadEmails = emails
        .filter(e => e.accountId === selectedEmail.accountId && normalizeSubject(e.subject) === key)
        .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
        .slice(0, 8)

      const fetched = await Promise.all(threadEmails.map(async (e) => {
        try {
          const b = await emailsApi.getBody(e.accountId, e.id, e.folder)
          const bodyText = b.text || (b.html ? stripHtml(b.html) : '') || e.subject || ''
          return { from: b.from || e.from, date: b.date || e.date, body: bodyText, encrypted: !!b.pgp?.encrypted }
        } catch {
          return { from: e.from, date: e.date, body: e.subject || '', encrypted: false }
        }
      }))
      // Decrypted mail leaves the encryption the moment it reaches a provider.
      if (fetched.some(m => m.encrypted) && !(await confirmEncryptedAi(t('Summarising this conversation'), true))) return
      const messages = fetched.map(({ encrypted: _encrypted, ...message }) => message)

      const result = await aiApi.summarizeThread({ subject: selectedEmail.subject, messages })
      setThreadSummary(result)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to summarize thread'
      setSummaryError(msg)
      showNotification('error', msg)
    } finally {
      setSummaryLoading(false)
    }
  }

  const handleExtractActions = async () => {
    if (!body) return
    if (!(await confirmEncryptedAi(t('Finding tasks and dates')))) return
    setActionsLoading(true)
    try { setActions((await aiApi.extractActions({ subject: body.subject, body: body.text || stripHtml(body.html || '') })).actions) }
    catch { showNotification('error', t('Failed to extract actions')) }
    finally { setActionsLoading(false) }
  }

  /**
   * Ask before decrypted text leaves for the AI provider. Encrypted mail was
   * sent so that only the people on it could read it; a reader tool would
   * hand it to a third party in plaintext. `force` asks even when this message
   * is not encrypted (a conversation where an earlier one was).
   */
  const confirmEncryptedAi = async (action: string, force = false): Promise<boolean> => {
    if (!force && !body?.pgp?.encrypted) return true
    return confirmDialog({
      title: t('Send decrypted mail to the AI provider?'),
      body: t('This conversation includes a message that was sent to you encrypted. {action} sends its decrypted text to {provider}, outside the encryption.', {
        action,
        provider: (aiProvider && PROVIDER_NAMES[aiProvider]) || t('your AI provider'),
      }),
      confirmLabel: t('Send to AI'),
      danger: true,
    })
  }

  const handleSuggestReplies = async () => {
    if (!body || !selectedEmail) return
    const encrypted = !!body.pgp?.encrypted
    if (!(await confirmEncryptedAi(t('Suggesting replies')))) return
    const forId = selectedEmail.id
    setRepliesLoading(true)
    try {
      const result = await aiApi.smartReplies({
        from: selectedEmail.from,
        subject: selectedEmail.subject,
        body: body.text || stripHtml(body.html || ''),
        accountId: selectedEmail.accountId,
        encrypted,
      })
      if (useEmailStore.getState().selectedEmail?.id !== forId) return
      const replies = Array.isArray(result?.replies) ? result.replies.filter((r): r is string => typeof r === 'string') : []
      setSmartReplies(replies)
      // Suggestions for an encrypted message are never written to disk.
      if (replies.length && !encrypted) writeSmartReplies(forId, replies)
      if (!replies.length) showNotification('error', t('No reply suggestions came back. Try again in a moment.'))
    } catch (err) {
      showNotification('error', err instanceof Error ? err.message : t('Could not suggest replies'))
    } finally {
      setRepliesLoading(false)
    }
  }

  /** Translate the open message; `consented` skips asking again for the same one. */
  const handleTranslate = async (target: string = uiLanguage, consented = false) => {
    if (!body || !selectedEmail) return
    const text = body.text || stripHtml(body.html || '')
    if (!text.trim()) { showNotification('error', t('There is no text to translate')); return }
    if (!consented && !(await confirmEncryptedAi(t('Translating')))) return
    const forId = selectedEmail.id
    setTranslating(true)
    try {
      const result = await aiApi.translate({ subject: selectedEmail.subject, text, target })
      if (useEmailStore.getState().selectedEmail?.id === forId) setTranslation(result)
    } catch (err) {
      showNotification('error', err instanceof Error ? err.message : t('Could not translate this message'))
    } finally {
      setTranslating(false)
    }
  }

  const canUseAi = aiConfigured && !!aiPrivacy && !aiPrivacy.localOnly

  const sanitized = body?.html ? sanitizeEmailHtml(body.html, showRemoteImages) : null
  const sanitizedHtml = sanitized?.html || null

  const toolBtn = 'btn-ghost flex items-center gap-1.5 px-2.5 h-8 text-[12.5px] font-medium disabled:opacity-50'
  const iconBtn = 'btn-ghost w-8 h-8 flex items-center justify-center !text-ink-3 hover:!text-ink'
  const divider = <div className="w-px h-4 bg-line/70 mx-1 flex-shrink-0" />

  const accountFolders = (currentAccountId ? folders[currentAccountId] : null) || []
  const movableFolders = accountFolders.filter(f => f.path !== currentFolder && f.path !== '__starred__')
  const unsubscribeLink = findUnsubscribeUrl(body?.html, body?.text, body?.listUnsubscribe)

  // The reader frame is a separate document, so it cannot inherit the app's
  // CSS variables — it has to be told which palette to paint.
  const readerTheme: 'light' | 'dark' =
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light'
      ? 'light'
      : 'dark'

  // Tracking pixels are gone for good; remote images are merely held back. The
  // notice has to say which, because only one of them "Show images" restores.
  const blockedSummary = (() => {
    if (!sanitized) return ''
    const { images, pixels } = sanitized.blocked
    const parts: string[] = []
    if (pixels) parts.push(t(pixels === 1 ? '{count} tracking pixel removed' : '{count} tracking pixels removed', { count: pixels }))
    if (images) parts.push(t(images === 1 ? '{count} remote image blocked' : '{count} remote images blocked', { count: images }))
    if (!parts.length) return t('Some remote content was blocked for privacy.')
    return t('{details} for privacy.', { details: parts.join(' · ') })
  })()

  // Forwarding has to carry the files with it, so they are pulled down once and
  // handed to the compose window as inline data.
  const collectAttachmentsForForward = async (): Promise<DraftAttachment[]> => {
    const list = body?.attachments || []
    const out: DraftAttachment[] = []
    for (const [index, att] of list.entries()) {
      try {
        const buffer = await emailsApi.fetchAttachment(selectedEmail.accountId, selectedEmail.id, index, selectedEmail.folder, !!body?.pgp)
        const bytes = new Uint8Array(buffer)
        let binary = ''
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        }
        out.push({
          filename: att.filename,
          contentType: att.contentType || 'application/octet-stream',
          content: btoa(binary),
          size: bytes.length,
        })
      } catch {
        // Skip a file we can't retrieve rather than blocking the forward.
      }
    }
    return out
  }

  return (
    <div className="flex flex-col h-full" data-region="reader">
      {/* Toolbar
          Reply / Reply All / Forward earn their labels — they are what this
          pane is for. Everything rare or destructive lives behind "More", so a
          narrow window never has to wrap thirteen controls onto two rows. */}
      <div className="flex items-center gap-0.5 px-2.5 min-h-[52px] py-2 border-b border-line/40">
        <button onClick={handleReply} className={toolBtn} data-action="reply" aria-label={t('Reply')} title={t('Reply (r)')}>
          <svg width="14" height="14" viewBox="0 0 13 13" fill="none"><path d="M5 3L1 6.5M1 6.5L5 10M1 6.5h8a3 3 0 010 6h-1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg>
          {t('Reply')}
        </button>
        <button onClick={handleReplyAll} className={toolBtn} data-action="reply-all" aria-label={t('Reply All')} title={t('Reply all (a)')}>
          <svg width="14" height="14" viewBox="0 0 13 13" fill="none"><path d="M4 3L0 6.5M0 6.5L4 10M0 6.5h7M8 3L12 6.5M12 6.5L8 10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg>
          {t('Reply All')}
        </button>
        <button onClick={handleForward} className={toolBtn} data-action="forward" aria-label={t('Forward')} title={t('Forward (f)')}>
          <svg width="14" height="14" viewBox="0 0 13 13" fill="none"><path d="M8 3l4 3.5M12 6.5L8 10M12 6.5H4a3 3 0 000 6h1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg>
          {t('Forward')}
        </button>

        {divider}

        <button
          onClick={handleStar}
          title={selectedEmail.starred ? t('Unstar') : t('Star (s)')}
          aria-label={selectedEmail.starred ? t('Unstar') : t('Star')}
          className={`${iconBtn} ${selectedEmail.starred ? '!text-accent' : ''}`}
        >
          <StarIcon filled={selectedEmail.starred} />
        </button>

        {currentFolder === '__snoozed__' ? (
          <button onClick={handleUnsnooze} title={t('Un-snooze')} aria-label={t('Un-snooze')} className={iconBtn}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.3"/><path d="M6 7h4l-4 3.5h4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/></svg>
          </button>
        ) : (
          <div className="relative">
            <button onClick={() => { setShowSnoozeMenu(v => !v); setShowMoveMenu(false); setShowMoreMenu(false) }} title={t('Snooze')} aria-label={t('Snooze')} className={iconBtn}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.3"/><path d="M6 7h4l-4 3.5h4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/><path d="M5 1.5L2.5 3.5M11 1.5l2.5 2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg>
            </button>
            {showSnoozeMenu && (
              <div className="absolute right-0 top-full mt-1.5 w-48 glass-elevated rounded-xl z-20 py-1.5 overflow-hidden animate-pop">
                <div className="px-3 py-1 text-[10px] font-semibold text-ink-3 uppercase tracking-[0.08em]">{t('Snooze until')}</div>
                {snoozeOptions().map(opt => (
                  <button
                    key={opt.label}
                    onClick={() => handleSnooze(opt.until)}
                    className="w-full text-left px-3 py-2 text-[13px] text-ink hover:bg-ink/6 transition-colors flex items-center justify-between gap-2"
                  >
                    <span>{opt.label}</span>
                    <span className="text-[11px] text-ink-3 tabular-nums">{opt.until.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {movableFolders.length > 0 && (
          <div className="relative">
            <button onClick={() => { setShowMoveMenu(v => !v); setShowSnoozeMenu(false); setShowMoreMenu(false) }} title={t('Move to folder')} aria-label={t('Move to folder')} className={iconBtn}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path d="M1 4a1 1 0 011-1h4l1.5 2H14a1 1 0 011 1v6a1 1 0 01-1 1H2a1 1 0 01-1-1V4z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/>
                <path d="M8 8v4M6 10l2 2 2-2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
            {showMoveMenu && (
              <div className="absolute right-0 top-full mt-1.5 w-48 glass-elevated rounded-xl z-20 py-1.5 overflow-hidden animate-pop max-h-72 overflow-y-auto">
                <div className="px-3 py-1 text-[10px] font-semibold text-ink-3 uppercase tracking-[0.08em]">{t('Move to')}</div>
                {movableFolders.map(f => (
                  <button
                    key={f.path}
                    onClick={() => handleMove(f.path)}
                    className="w-full text-left px-3 py-2 text-[13px] text-ink hover:bg-ink/6 transition-colors"
                  >
                    {f.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {divider}

        <button onClick={handleArchive} className={toolBtn} data-action="archive" title={t('Archive (e)')} aria-label={t('Archive')}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path d="M2 4h12v1H2zM3 5v7a1 1 0 001 1h8a1 1 0 001-1V5" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/>
            <path d="M6 8h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
          </svg>
          {t('Archive')}
        </button>

        <button
          onClick={handleDelete}
          className={`${iconBtn} hover:!text-danger hover:!bg-danger/10`}
          data-action="delete"
          title={t('Delete (d)')}
          aria-label={t('Delete')}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 8.5h6.6L12 4.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>

        <div className="flex-1" />

        {/* Overflow */}
        <div className="relative">
          <button
            onClick={() => { setShowMoreMenu(v => !v); setShowMoveMenu(false); setShowSnoozeMenu(false) }}
            title={t('More actions')}
            aria-label={t('More actions')}
            aria-haspopup="menu"
            aria-expanded={showMoreMenu}
            className={`${iconBtn} ${showMoreMenu ? '!bg-ink/10 !text-ink' : ''}`}
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <circle cx="3" cy="8" r="1.35" fill="currentColor"/>
              <circle cx="8" cy="8" r="1.35" fill="currentColor"/>
              <circle cx="13" cy="8" r="1.35" fill="currentColor"/>
            </svg>
          </button>
          {showMoreMenu && (
            <MoreMenu
              email={selectedEmail}
              muted={!!selectedEmail.threadId && isThreadMuted(selectedEmail.accountId, selectedEmail.threadId)}
              unsubscribeLink={unsubscribeLink}
              summaryLoading={summaryLoading}
              actionsLoading={actionsLoading}
              translating={translating}
              onClose={() => setShowMoreMenu(false)}
              handlers={{ handleBlock, handleDigestSender, handleExtractActions, handleFollowUpLater, handleMarkUnread, handlePrint, handleSortSender, handleSpam, handleSummarizeThread, handleToggleMute, handleUnsubscribe, handleTranslate: () => handleTranslate() }}
            />
          )}
        </div>
      </div>
      {/* Header */}
      <div className="px-7 pt-6 pb-5 border-b border-line/40">
        <h1 className="text-[21px] font-semibold text-ink mb-5 leading-[1.25] tracking-[-0.02em]">
          {selectedEmail.subject || t('(no subject)')}
        </h1>
        <div className="flex items-start gap-3">
          <Avatar from={selectedEmail.from} size={36} />
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-semibold text-ink text-[14px] truncate tracking-[-0.01em]">{selectedEmail.from}</span>
                <SenderBadge authentication={body?.authentication} />
                <PgpBadge pgp={body?.pgp} />
              </div>
              <span className="text-[12px] text-ink-3 flex-shrink-0 tabular-nums">
                {body?.date ? formatFullDate(body.date) : formatFullDate(selectedEmail.date)}
              </span>
            </div>
            {body?.to && <div className="text-xs text-ink-2 mt-0.5"><span className="text-ink-3 ">{t('To')}: </span>{body.to}</div>}
            {body?.cc && <div className="text-xs text-ink-2 "><span className="text-ink-3 ">{t('Cc')}: </span>{body.cc}</div>}
          </div>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-7 py-6" onClick={() => { setShowMoveMenu(false); setShowSnoozeMenu(false); setShowMoreMenu(false) }}>
        {body?.pgp && <PgpNotices email={selectedEmail} pgp={body.pgp} />}
        {body?.keyEvent && <KeyEventNotice event={body.keyEvent} />}
        {sanitized && totalBlocked(sanitized.blocked) ? (
          <div className="mb-5 flex items-center justify-between gap-3 rounded-xl bg-accent/12 px-3.5 py-2.5 text-[12.5px] text-ink-2">
            <span>{blockedSummary}</span>
            {sanitized && sanitized.blocked.images > 0 && (
              <button onClick={() => setShowRemoteImages(true)} className="font-semibold text-info hover:underline flex-shrink-0">{t('Show images')}</button>
            )}
          </div>
        ) : null}
        {conversationBodies.length > 0 && (
          <div className="mb-5 space-y-2">
            <div className="text-[11px] font-semibold uppercase tracking-[0.07em] text-ink-3">{t('Earlier in this conversation')}</div>
            {conversationBodies.map(({ email, body: prior }) => (
              <details key={email!.id} className="rounded-xl border border-line/50 bg-ink/4 overflow-hidden">
                <summary className="cursor-pointer px-3.5 py-2.5 text-[12.5px] hover:bg-ink/4 transition-colors"><strong>{prior.from}</strong><span className="float-right text-ink-3">{formatFullDate(prior.date)}</span></summary>
                <div className="border-t border-line/50 px-3.5 py-3 text-[12.5px] whitespace-pre-wrap leading-relaxed text-ink-2">{prior.text || stripHtml(prior.html || '')}</div>
              </details>
            ))}
          </div>
        )}
        {actions.length > 0 && (
          <div className="mb-5 rounded-xl border border-line/50 bg-ink/4 p-3.5">
            <div className="text-[12.5px] font-semibold mb-2">{t('Suggested actions')}</div>
            {actions.map((a, i) => <div key={i} className="flex items-center gap-2 text-xs py-1"><span className="flex-1">{a.kind === 'calendar' ? '📅' : '✓'} {a.title}{a.date ? ` — ${a.date}` : ''}</span><button onClick={() => {
              if (a.kind === 'calendar') {
                const start = new Date(a.date || Date.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
                const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nDTSTART:${start}\r\nSUMMARY:${a.title.replace(/\n/g, ' ')}\r\nDESCRIPTION:${(a.details || '').replace(/\n/g, ' ')}\r\nEND:VEVENT\r\nEND:VCALENDAR`
                const url = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' })); const link = document.createElement('a'); link.href = url; link.download = 'hermes-event.ics'; link.click(); URL.revokeObjectURL(url)
              } else {
                handleReminder(a.date)
              }
            }} className="text-info">{a.kind === 'calendar' ? t('Add to calendar') : t('Create reminder')}</button></div>)}
          </div>
        )}
        {threadSummary && (
          <div className="mb-5 rounded-xl border border-ai/25 bg-ai/8 p-4">
            <div className="text-[11px] font-semibold text-ai uppercase tracking-[0.07em] mb-2">{t('AI thread summary')}</div>
            <div className="text-sm text-ink mb-3 leading-relaxed">{threadSummary.summary}</div>
            {threadSummary.keyPoints?.length > 0 && (
              <div className="mb-2">
                <div className="text-[11px] font-semibold text-ink-2 mb-1">{t('Key points')}</div>
                <ul className="list-disc pl-4 text-[11.5px] text-ink ">
                  {threadSummary.keyPoints.map((p, i) => <li key={i}>{p}</li>)}
                </ul>
              </div>
            )}
            {threadSummary.actionItems?.length > 0 && (
              <div>
                <div className="text-[11px] font-semibold text-ink-2 mb-1">{t('Action items')}</div>
                <ul className="list-disc pl-4 text-[11.5px] text-ink ">
                  {threadSummary.actionItems.map((p, i) => <li key={i}>{p}</li>)}
                </ul>
              </div>
            )}
          </div>
        )}
        {summaryError && (
          <div className="mb-5 text-xs text-danger ">{summaryError}</div>
        )}

        {translation && (
          <div className="mb-5 rounded-xl border border-ai/25 bg-ai/8 p-4" data-testid="translation">
            <div className="flex items-center justify-between gap-3 mb-2">
              <div className="text-[11px] font-semibold text-ai uppercase tracking-[0.07em]">{t('Translated by AI')}</div>
              <div className="flex items-center gap-2">
                <select
                  aria-label={t('Translate to')}
                  className="field text-[12px] py-1"
                  value={translation.target}
                  disabled={translating}
                  onChange={e => handleTranslate(e.target.value, true)}
                >
                  {TRANSLATE_LANGUAGES.map(language => <option key={language.code} value={language.code}>{language.label}</option>)}
                </select>
                <button className="text-[12px] text-info hover:underline" onClick={() => setTranslation(null)}>{t('Hide translation')}</button>
              </div>
            </div>
            {translation.subject && <div className="text-[14px] font-semibold text-ink mb-2">{translation.subject}</div>}
            <div className="text-[13.5px] text-ink whitespace-pre-wrap leading-relaxed">{translation.text}</div>
            {translation.truncated && <div className="mt-2 text-[11.5px] text-ink-3">{t('Only the first part of this long message was translated.')}</div>}
          </div>
        )}

        {body?.calendarInvite && (
          <div className="mb-5">
            <InviteCard invite={body.calendarInvite} email={selectedEmail} />
          </div>
        )}

        {sanitizedHtml ? (
          <ReaderFrame html={sanitizedHtml} theme={readerTheme} allowRemote={showRemoteImages} />
        ) : body?.text ? (
          <pre className="whitespace-pre-wrap font-sans text-[14px] text-ink leading-[1.65]">{body.text}</pre>
        ) : (
          <p className="text-ink-3 italic text-sm">{t('No content')}</p>
        )}

        {/* Partly protected inline OpenPGP: whatever sat outside the signed
            or encrypted block, kept apart so the badge above cannot appear to
            vouch for it. */}
        {body?.pgp?.partial && body.unprotectedText && (
          <details className="mt-5 rounded-xl border border-danger/30 bg-danger/6 overflow-hidden" data-testid="unprotected-text">
            <summary className="cursor-pointer px-3.5 py-2.5 text-[12.5px] text-danger font-medium">
              {body.pgp.encrypted ? t('Text that was not encrypted') : t('Text that is not covered by the signature')}
            </summary>
            <pre className="border-t border-danger/20 px-3.5 py-3 whitespace-pre-wrap font-sans text-[13px] text-ink-2 leading-relaxed">{body.unprotectedText}</pre>
          </details>
        )}

        {body?.attachments && body.attachments.length > 0 && (
          <AttachmentList key={selectedEmail.id} email={selectedEmail} body={body} />
        )}
        {(smartReplies.length > 0 || (canUseAi && body)) && (
          <div className="mt-6 border-t border-line pt-4">
            <div className="text-[11px] font-semibold uppercase tracking-[0.07em] text-ink-3 mb-2.5">{t('Smart reply')}</div>
            {smartReplies.length > 0 ? (
              <div className="flex flex-wrap gap-2">{smartReplies.map(reply => <button key={reply} onClick={() => handleSmartReply(reply)} className="rounded-full border border-ai/40 px-3.5 py-1.5 text-[12.5px] text-ai hover:bg-ai/12 transition-colors active:scale-95">{reply}</button>)}</div>
            ) : (
              <button
                data-action="suggest-replies"
                onClick={handleSuggestReplies}
                disabled={repliesLoading}
                className="rounded-full border border-ai/40 px-3.5 py-1.5 text-[12.5px] text-ai hover:bg-ai/12 transition-colors disabled:opacity-50"
              >
                {repliesLoading ? t('Suggesting…') : t('Suggest replies')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

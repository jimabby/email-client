import { useEffect, useRef, useState } from 'react'
import { useEmailStore } from '../store/emailStore'
import { accountsApi, digestApi, emailsApi } from '../api/client'
import { promptDialog, confirmDialog } from './DialogHost'
import * as localOutbox from '../lib/localOutbox'
import { useT, t as translate } from '../lib/i18n'

const InboxIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M1 10h3l1.5 2h5L12 10h3V13a1 1 0 01-1 1H2a1 1 0 01-1-1v-3z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/><path d="M1 10V4a1 1 0 011-1h12a1 1 0 011 1v6" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/></svg>
const SentIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M13.5 2.5L7 9M13.5 2.5L9 14l-2-5-5-2 11.5-4.5z" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg>
const DraftsIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M10 2H4a1 1 0 00-1 1v10a1 1 0 001 1h8a1 1 0 001-1V6l-3-4z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/><path d="M10 2v4h4M6 9h4M6 11.5h2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg>
const TrashIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 8.5h6.6L12 4.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg>
const SpamIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.3"/><path d="M8 5v4M8 11v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
const SnoozeIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.3"/><path d="M6 7h4l-4 3.5h4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/><path d="M5 1.5L2.5 3.5M11 1.5l2.5 2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg>
const FolderIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M1 4a1 1 0 011-1h4l1.5 2H14a1 1 0 011 1v6a1 1 0 01-1 1H2a1 1 0 01-1-1V4z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/></svg>
const OutboxIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M1 10h3l1.5 2h5L12 10h3v3a1 1 0 01-1 1H2a1 1 0 01-1-1v-3z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/><path d="M8 8V1M5.5 3.5L8 1l2.5 2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg>
const RulesIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2 4h12M2 8h8M2 12h5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/><circle cx="13" cy="11" r="2" stroke="currentColor" strokeWidth="1.2"/></svg>
const DigestIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3"/><path d="M4.5 5.5h7M4.5 8h7M4.5 10.5h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg>
const ScreenerIcon = () => <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="6.5" cy="5" r="2.5" stroke="currentColor" strokeWidth="1.3"/><path d="M1.5 13.5c.4-2.6 2.4-4.2 5-4.2 1 0 1.9.2 2.6.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/><path d="M11 10.5l1.5 1.5 2.5-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg>
const StarIcon = ({ filled }: { filled?: boolean }) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill={filled ? 'currentColor' : 'none'} className="text-accent">
    <path d="M8 1l1.9 3.8 4.2.6-3 3 .7 4.2L8 10.5l-3.8 2.1.7-4.2-3-3 4.2-.6L8 1z"
      stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/>
  </svg>
)

const FOLDER_ICON_MAP: Record<string, React.FC> = {
  INBOX: InboxIcon, Inbox: InboxIcon, inbox: InboxIcon,
  Sent: SentIcon, SENT: SentIcon, sentitems: SentIcon,
  Drafts: DraftsIcon, drafts: DraftsIcon, DRAFT: DraftsIcon,
  Trash: TrashIcon, deleteditems: TrashIcon,
  Junk: SpamIcon, junkemail: SpamIcon, Spam: SpamIcon,
}

const ACCOUNT_COLOR: Record<string, string> = {
  gmail: 'bg-red-500', outlook: 'bg-blue-500', imap: 'bg-amber-500',
}

/**
 * One row in the folder list. Starred, Snoozed, Drafts, and every real folder
 * were four hand-maintained copies of the same markup; they are one component
 * now so the selected state can only ever look one way.
 */
function NavItem({ icon, label, active, badge = 0, badgeTone = 'accent', onClick, onRename }: {
  icon: React.ReactNode
  label: string
  active?: boolean
  badge?: number
  badgeTone?: 'accent' | 'neutral'
  onClick: () => void
  /** Present only on renameable (real) folders. */
  onRename?: () => void
}) {
  return (
    // Rename used to be a double-click on the row with the only hint parked in
    // the "New folder" button's title attribute, which nobody finds. It is a
    // pencil on hover now, and the row stays a button.
    <div className="group/nav relative">
      <button
        onClick={onClick}
        aria-current={active ? 'page' : undefined}
        className={`w-full flex items-center gap-2.5 px-2.5 py-[7px] text-left text-[12.5px] rounded-lg
                    transition-colors duration-150
          ${active
            ? 'bg-accent/14 text-accent-ink font-semibold'
            : 'text-ink-2 hover:bg-ink/5 hover:text-ink'
          }`}
      >
        <span className={`flex-shrink-0 ${active ? 'text-accent-ink' : 'text-ink-3'}`}>{icon}</span>
        <span className="flex-1 truncate">{label}</span>
        {badge > 0 && (
          <span
            className={`text-[10px] font-semibold rounded-full px-1.5 py-px leading-[1.4] tabular-nums flex-shrink-0
              ${onRename ? 'group-hover/nav:opacity-0 transition-opacity' : ''}
              ${badgeTone === 'accent' ? 'bg-accent text-[#201500]' : 'bg-ink/12 text-ink-2'}`}
          >
            {badge > 99 ? '99+' : badge}
          </span>
        )}
      </button>

      {onRename && (
        <button
          onClick={(e) => { e.stopPropagation(); onRename() }}
          title={translate('Rename {name}', { name: label })}
          aria-label={translate('Rename {name}', { name: label })}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-ink-3
                     opacity-0 group-hover/nav:opacity-100 focus-visible:opacity-100
                     hover:text-ink hover:bg-ink/8 transition-all"
        >
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
            <path d="M8.2 1.3l2.5 2.5M1.5 8l6.2-6.2 2.5 2.5L4 10.5l-3 .5.5-3z"
              stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
        </button>
      )}
    </div>
  )
}

const DEFAULT_FOLDERS = [
  { name: 'Inbox', path: 'INBOX' },
  { name: 'Sent', path: 'Sent' },
  { name: 'Drafts', path: 'Drafts' },
  { name: 'Trash', path: 'Trash' },
]

export function Sidebar() {
  const {
    accounts, setAccounts, removeAccount,
    currentAccountId, currentFolder,
    setCurrentAccount, setCurrentFolder,
    folders, setFolders,
    emails, setEmails, setLoadingEmails, setNextToken,
    openCompose, setShowAccountModal,
    snoozes, drafts, setShowDraftsModal,
    setUnreadCounts, getUnreadCount, outbox, setOutbox, setShowOutboxModal, setShowRulesModal,
    unifiedView, setUnifiedView, showNotification,
    followups, setShowFollowupsModal,
    screenerPending, setScreenerPending, setShowScreenerModal,
    digestUnread, setDigestUnread, setShowDigestModal,
  } = useEmailStore()
  const t = useT()
  const [screenerOn, setScreenerOn] = useState(false)
  const [digestOn, setDigestOn] = useState(false)
  const dueFollowups = followups.filter(f => f.status === 'due').length
  const waitingFollowups = followups.filter(f => f.status === 'waiting').length

  useEffect(() => {
    accountsApi.list()
      .then(list => {
        setAccounts(list)
        // Select the first account automatically so the app isn't empty on launch.
        if (list.length && !useEmailStore.getState().currentAccountId) {
          handleFolderClick(list[0].id, 'INBOX')
        }
      })
      .catch(console.error)
  }, [])

  // Re-read the account list now and then: the backend flags an account whose
  // credentials stopped working (a revoked Google grant, a changed password),
  // and that is only useful if the prompt to reconnect actually appears. The
  // store is only touched when that flag changes, so nothing re-renders idly.
  useEffect(() => {
    const timer = setInterval(() => {
      accountsApi.list().then(list => {
        const current = useEmailStore.getState().accounts
        const flags = (items: typeof list) => items.map(a => `${a.id}:${a.authError ? 1 : 0}`).join(',')
        if (flags(list) !== flags(current)) setAccounts(list)
      }).catch(() => {})
    }, 60_000)
    return () => clearInterval(timer)
  }, [])

  const handleReconnect = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation()
    const account = accounts.find(a => a.id === id)
    if (!account) return
    try {
      if (account.type === 'gmail' || account.type === 'outlook') {
        // Signing in again replaces the revoked grant; the callback clears the flag.
        const { url } = account.type === 'gmail'
          ? await accountsApi.getGmailAuthUrl()
          : await accountsApi.getOutlookAuthUrl()
        window.open(url, '_blank', 'width=500,height=600')
        return
      }
      const password = await promptDialog({
        title: t('Reconnect {email}', { email: account.email }),
        label: t('The server no longer accepts the saved password. Enter the current one (or a new app password).'),
        confirmLabel: t('Reconnect'),
        secret: true,
      })
      if (!password) return
      const { account: updated } = await accountsApi.updatePassword(id, password)
      setAccounts(accounts.map(a => a.id === id ? { ...a, ...updated, authError: null } : a))
      showNotification('success', t('{email} reconnected', { email: account.email }))
    } catch (err) {
      showNotification('error', err instanceof Error ? err.message : t('Could not reconnect'))
    }
  }

  // Real unread totals from the provider. Counting the loaded page could only
  // ever describe the folder the user happened to be looking at.
  useEffect(() => {
    if (!accounts.length) return
    const folderPaths = Array.from(new Set(
      accounts.flatMap(a => (folders[a.id] || DEFAULT_FOLDERS).map(f => f.path)).concat('INBOX')
    )).filter(p => !p.startsWith('__')).slice(0, 12)

    const refresh = () => {
      emailsApi.unreadCounts(folderPaths).then(setUnreadCounts).catch(() => {})
    }
    refresh()
    const timer = setInterval(refresh, 60_000)
    return () => clearInterval(timer)
  }, [accounts, folders])

  // Senders waiting in the screener. Each check lists a provider folder per
  // account, so it runs on a slow poll and only while the screener is on.
  useEffect(() => {
    if (!accounts.length) return
    const refresh = () => emailsApi.getScreener()
      .then(state => { setScreenerOn(state.enabled); setScreenerPending(state.pending.length) })
      .catch(() => {})
    refresh()
    const timer = setInterval(refresh, 120_000)
    window.addEventListener('hermes:screener-changed', refresh)
    return () => { clearInterval(timer); window.removeEventListener('hermes:screener-changed', refresh) }
  }, [accounts.length])

  // Unread newsletters waiting in the digest. Like the screener, each check
  // lists a provider folder per account, so it is a slow poll.
  useEffect(() => {
    if (!accounts.length) return
    const refresh = () => digestApi.get()
      .then(state => { setDigestOn(state.settings.enabled); setDigestUnread(state.groups.reduce((sum, g) => sum + g.unread, 0)) })
      .catch(() => {})
    refresh()
    const timer = setInterval(refresh, 300_000)
    window.addEventListener('hermes:digest-changed', refresh)
    return () => { clearInterval(timer); window.removeEventListener('hermes:digest-changed', refresh) }
  }, [accounts.length])

  const [parkedCount, setParkedCount] = useState(0)
  useEffect(() => localOutbox.subscribe(items => setParkedCount(items.length)), [])

  // Keep the outbox badge current so a stuck message is visible.
  useEffect(() => {
    const refresh = () => emailsApi.getOutbox().then(setOutbox).catch(() => {})
    refresh()
    const timer = setInterval(refresh, 20_000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!currentAccountId) return
    const account = accounts.find(a => a.id === currentAccountId)
    if (!account || folders[currentAccountId]) return
    emailsApi.getFolders(currentAccountId)
      .then(f => setFolders(currentAccountId, f))
      .catch(() => setFolders(currentAccountId, DEFAULT_FOLDERS))
  }, [currentAccountId, accounts])

  const handleFolderClick = async (accountId: string, folderPath: string) => {
    const alreadyHere = !unifiedView && currentAccountId === accountId && currentFolder === folderPath
    if (alreadyHere && emails.length > 0) return
    if (!alreadyHere) {
      // setCurrentAccount clears unifiedView, so this is also how the user
      // leaves the merged list.
      setCurrentAccount(accountId)
      setCurrentFolder(folderPath)
    }
    if (folderPath === '__starred__') return // starred is a local filter — no fetch needed
    setLoadingEmails(true)
    try {
      const { emails: fetched, nextToken } = await emailsApi.list(accountId, folderPath)
      setEmails(fetched)
      setNextToken(nextToken)
    } catch (err) { console.error(err) }
    finally { setLoadingEmails(false) }
  }

  // The command palette navigates through the same path a click takes.
  const folderClickRef = useRef(handleFolderClick)
  folderClickRef.current = handleFolderClick
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ accountId?: string; folder?: string }>).detail
      if (detail?.accountId) folderClickRef.current(detail.accountId, detail.folder || 'INBOX')
    }
    window.addEventListener('hermes:open-folder', onOpen)
    return () => window.removeEventListener('hermes:open-folder', onOpen)
  }, [])

  const handleDeleteAccount = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation()
    const account = accounts.find(a => a.id === id)
    const ok = await confirmDialog({
      title: t('Remove this account?'),
      body: t('{account} will be disconnected from Hermes. Cached search content will be removed. Unsent drafts remain available for recovery. The mailbox itself is untouched.', { account: account?.email || t('This account') }),
      confirmLabel: t('Remove'),
      danger: true,
    })
    if (!ok) return
    try {
      await accountsApi.remove(id)
      removeAccount(id)
      if (currentAccountId === id) { setCurrentAccount(null); setEmails([]) }
    } catch (err) { console.error(err) }
  }

  // Provider-reported totals, with the loaded page as a fallback for folders
  // the counts request hasn't covered yet.
  const unreadCount = (accountId: string, folderPath: string) => {
    const fromServer = getUnreadCount(accountId, folderPath)
    if (fromServer) return fromServer
    return emails.filter(e => e.accountId === accountId && e.folder === folderPath && !e.read).length
  }

  const allInboxUnread = accounts.reduce(
    (total, account) => total + unreadCount(account.id, 'INBOX'), 0,
  )

  const starredCount = (accountId: string) =>
    emails.filter(e => e.accountId === accountId && e.starred).length

  // Messages held in the renderer because the backend was unreachable count
  // toward the badge too — from the user's side they are equally unsent.
  const pendingOutbox = outbox.filter(i =>
    i.status === 'pending' || i.status === 'retrying' || i.status === 'failed' || i.status === 'partial' || i.status === 'uncertain' || i.status === 'sending'
  ).length + parkedCount
  const failedOutbox = outbox.filter(i => ['failed', 'partial', 'uncertain'].includes(i.status)).length + parkedCount

  const snoozedCount = (accountId: string) =>
    snoozes.filter(s => s.accountId === accountId).length

  const draftsCount = (accountId: string) =>
    drafts.filter(d => d.accountId === accountId).length

  return (
    <aside
      className="flex flex-col h-full glass rounded-2xl shadow-pane rim-top w-[var(--sidebar-width)] flex-shrink-0 overflow-hidden"
      role="navigation"
      aria-label={t('Email accounts and folders')}
    >
      {/* Compose */}
      <div className="p-2.5">
        <button
          onClick={() => openCompose()}
          aria-label={t('New message')}
          className="btn-accent w-full flex items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-[13px] font-semibold tracking-[-0.005em]"
        >
          <svg width="13" height="13" viewBox="0 0 12 12" fill="none">
            <path d="M6 1v10M1 6h10" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
          </svg>
          {t('New message')}
        </button>
      </div>

      {/* All inboxes — only meaningful once there is more than one account */}
      {accounts.length > 1 && (
        <div className="px-2 pb-1.5">
          <button
            onClick={() => { setUnifiedView(true); setCurrentFolder('INBOX') }}
            aria-current={unifiedView ? 'page' : undefined}
            className={`w-full flex items-center gap-2.5 px-2 py-2 rounded-xl text-[13px] transition-colors duration-150
              ${unifiedView ? 'bg-ink/8 text-ink font-semibold' : 'text-ink-2 hover:bg-ink/4'}`}
          >
            <span className="w-6 h-6 rounded-lg bg-ink/8 flex items-center justify-center text-ink-3">
              <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                <path d="M1.5 4.5h11M1.5 7h11M1.5 9.5h11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </span>
            <span className="flex-1 text-left">{t('All inboxes')}</span>
            {allInboxUnread > 0 && (
              <span className="text-[11px] tabular-nums text-ink-3">{allInboxUnread}</span>
            )}
          </button>
        </div>
      )}

      {/* Account list */}
      <div className="flex-1 overflow-y-auto px-2 pb-2">
        {accounts.length === 0 ? (
          <div className="px-3 py-10 text-center">
            <div className="w-11 h-11 rounded-2xl bg-ink/6 flex items-center justify-center mx-auto mb-3 text-ink-3">
              <InboxIcon />
            </div>
            <p className="text-ink-2 text-[12.5px] mb-2">{t('No accounts yet')}</p>
            <button onClick={() => setShowAccountModal(true)} className="text-accent-ink text-[12.5px] font-medium hover:underline">
              {t('Add an account')}
            </button>
          </div>
        ) : (
          accounts.map(account => {
            const accountFolders = folders[account.id] || DEFAULT_FOLDERS
            const isActive = !unifiedView && currentAccountId === account.id
            const initials = (account.name || account.email).slice(0, 2).toUpperCase()
            const dotColor = ACCOUNT_COLOR[account.type] || 'bg-gray-500'
            const starred = starredCount(account.id)

            return (
              <div key={account.id} className="mb-1.5">
                <div
                  className={`flex items-center gap-2.5 px-2 py-2 rounded-xl cursor-pointer group transition-colors duration-150
                    ${isActive ? 'bg-ink/6' : 'hover:bg-ink/4'}`}
                  onClick={() => handleFolderClick(account.id, 'INBOX')}
                >
                  <div className={`w-7 h-7 rounded-full ${dotColor} flex items-center justify-center text-[10px] font-semibold text-white flex-shrink-0 shadow-sm`}>
                    {initials}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[12.5px] font-semibold text-ink truncate leading-tight">{account.name || account.email}</div>
                    <div className="text-[11px] text-ink-3 truncate leading-tight">{account.email}</div>
                  </div>
                  <button
                    onClick={(e) => handleDeleteAccount(account.id, e)}
                    className="opacity-0 group-hover:opacity-100 text-ink-3 hover:text-danger p-1 rounded-md transition-all"
                    title={t('Remove account')}
                  >
                    <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
                      <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
                    </svg>
                  </button>
                </div>

                {account.authError && (
                  <div role="alert" className="mx-1 mt-1 flex items-center gap-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11.5px] text-danger">
                    <span className="flex-1 leading-snug" title={account.authError.message}>
                      {account.type === 'imap' ? t('Password no longer accepted') : t('Sign-in expired')} — {t('mail is not updating')}
                    </span>
                    <button
                      onClick={(e) => handleReconnect(account.id, e)}
                      className="shrink-0 font-semibold hover:underline"
                    >
                      {t('Reconnect')}
                    </button>
                  </div>
                )}

                {isActive && (
                  <div className="mt-1 space-y-px animate-fade">
                    <NavItem
                      icon={<StarIcon filled={currentFolder === '__starred__'} />}
                      label={t('Starred')}
                      active={currentFolder === '__starred__'}
                      badge={starred}
                      onClick={() => { setCurrentAccount(account.id); setCurrentFolder('__starred__') }}
                    />

                    <NavItem
                      icon={<SnoozeIcon />}
                      label={t('Snoozed')}
                      active={currentFolder === '__snoozed__'}
                      badge={snoozedCount(account.id)}
                      badgeTone="neutral"
                      onClick={() => { setCurrentAccount(account.id); setCurrentFolder('__snoozed__') }}
                    />

                    {/* Distinct from the provider's own Drafts folder further
                        down the list: these are unsent drafts held on this
                        machine, which is why the label has to differ. */}
                    <NavItem
                      icon={<DraftsIcon />}
                      label={t('Local drafts')}
                      badge={draftsCount(account.id)}
                      badgeTone="neutral"
                      onClick={() => { setCurrentAccount(account.id); setShowDraftsModal(true) }}
                    />

                    {accountFolders.map(folder => {
                      const isActiveFolder = currentFolder === folder.path
                      const Icon = FOLDER_ICON_MAP[folder.name] || FOLDER_ICON_MAP[folder.path] || FolderIcon

                      return (
                        <NavItem
                          key={folder.path}
                          icon={<Icon />}
                          label={t(folder.name)}
                          active={isActiveFolder}
                          badge={isActiveFolder ? 0 : unreadCount(account.id, folder.path)}
                          onClick={() => handleFolderClick(account.id, folder.path)}
                          onRename={async () => {
                            const name = await promptDialog({
                              title: t('Rename folder'),
                              label: t('Folder name'),
                              defaultValue: folder.name,
                              confirmLabel: t('Rename'),
                            })
                            if (!name || name === folder.name) return
                            try {
                              const updated = await emailsApi.renameFolder(account.id, folder.path, name)
                              setFolders(account.id, accountFolders.map(f => f.path === folder.path ? updated : f))
                            } catch (err) {
                              console.error(err)
                              showNotification('error', t('Could not rename that folder'))
                            }
                          }}
                        />
                      )
                    })}

                    <button
                      onClick={async () => {
                        const name = await promptDialog({
                          title: t('New folder'),
                          label: t('Folder name'),
                          placeholder: t('e.g. Receipts'),
                          confirmLabel: t('Create'),
                        })
                        if (!name) return
                        try {
                          const created = await emailsApi.createFolder(account.id, name)
                          setFolders(account.id, [...accountFolders, created])
                        } catch (err) {
                          console.error(err)
                          showNotification('error', t('Could not create that folder'))
                        }
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink-3 hover:text-accent-ink rounded-lg hover:bg-ink/4 transition-colors"
                    >
                      <span className="w-[14px] flex justify-center text-base leading-none">+</span>
                      {t('New folder')}
                    </button>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* Outbox, rules, add account */}
      <div className="p-2 border-t border-line/40 space-y-px">
        <button
          onClick={() => setShowOutboxModal(true)}
          className={`w-full flex items-center gap-2.5 px-2.5 py-[7px] text-[12.5px] rounded-lg transition-colors duration-150
            ${failedOutbox ? 'text-danger hover:bg-danger/10' : 'text-ink-2 hover:bg-ink/5 hover:text-ink'}`}
        >
          <span className={failedOutbox ? '' : 'text-ink-3'}><OutboxIcon /></span>
          <span className="flex-1 text-left">{t('Outbox')}</span>
          {pendingOutbox > 0 && (
            <span className={`text-[10px] font-semibold rounded-full px-1.5 py-px leading-[1.4] tabular-nums ${
              failedOutbox ? 'bg-danger text-white' : 'bg-accent text-[#201500]'
            }`}>
              {pendingOutbox}
            </span>
          )}
        </button>

        <button
          onClick={() => setShowFollowupsModal(true)}
          className={`w-full flex items-center gap-2.5 px-2.5 py-[7px] text-[12.5px] rounded-lg transition-colors duration-150
            ${dueFollowups ? 'text-ink hover:bg-ink/5' : 'text-ink-2 hover:bg-ink/5 hover:text-ink'}`}
        >
          <span className="text-ink-3">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.3"/>
              <path d="M8 5.5v3l2 1.5M3 2.5l-1.5 1.5M13 2.5l1.5 1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </span>
          <span className="flex-1 text-left">{t('Follow-ups')}</span>
          {(dueFollowups || waitingFollowups) > 0 && (
            <span className={`text-[10px] font-semibold rounded-full px-1.5 py-px leading-[1.4] tabular-nums ${
              dueFollowups ? 'bg-accent text-[#201500]' : 'bg-ink/8 text-ink-2'
            }`}>
              {dueFollowups || waitingFollowups}
            </span>
          )}
        </button>

        <button
          onClick={() => setShowScreenerModal(true)}
          title={screenerOn ? t('Review mail from first-time senders') : t('Screener is off — open to turn it on')}
          className="w-full flex items-center gap-2.5 px-2.5 py-[7px] text-[12.5px] text-ink-2 hover:text-ink hover:bg-ink/5 rounded-lg transition-colors duration-150"
        >
          <span className="text-ink-3"><ScreenerIcon /></span>
          <span className="flex-1 text-left">{t('Screener')}</span>
          {screenerOn && screenerPending > 0 && (
            <span className="text-[10px] font-semibold rounded-full px-1.5 py-px leading-[1.4] tabular-nums bg-accent text-[#201500]">
              {screenerPending}
            </span>
          )}
        </button>

        <button
          onClick={() => setShowDigestModal(true)}
          title={digestOn ? t('Newsletters collected for your daily digest') : t('Digest is off — open to turn it on')}
          className="w-full flex items-center gap-2.5 px-2.5 py-[7px] text-[12.5px] text-ink-2 hover:text-ink hover:bg-ink/5 rounded-lg transition-colors duration-150"
        >
          <span className="text-ink-3"><DigestIcon /></span>
          <span className="flex-1 text-left">{t('Digest')}</span>
          {digestOn && digestUnread > 0 && (
            <span className="text-[10px] font-semibold rounded-full px-1.5 py-px leading-[1.4] tabular-nums bg-ink/8 text-ink-2">
              {digestUnread}
            </span>
          )}
        </button>

        <button
          onClick={() => setShowRulesModal(true)}
          className="w-full flex items-center gap-2.5 px-2.5 py-[7px] text-[12.5px] text-ink-2 hover:text-ink hover:bg-ink/5 rounded-lg transition-colors duration-150"
        >
          <span className="text-ink-3"><RulesIcon /></span>
          <span className="flex-1 text-left">{t('Rules')}</span>
        </button>

        <button
          onClick={() => setShowAccountModal(true)}
          className="w-full flex items-center gap-2.5 px-2.5 py-[7px] text-[12.5px] text-ink-2 hover:text-ink hover:bg-ink/5 rounded-lg transition-colors duration-150"
        >
          <span className="text-ink-3">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <circle cx="7" cy="7" r="6" stroke="currentColor" strokeWidth="1.3"/>
              <path d="M7 4v6M4 7h6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
            </svg>
          </span>
          <span className="flex-1 text-left">{t('Add account')}</span>
        </button>
      </div>
    </aside>
  )
}

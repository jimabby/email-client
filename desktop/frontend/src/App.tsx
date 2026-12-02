import { MailboxActivity } from './components/MailboxActivity'
import { mailboxActions } from './lib/mailboxActions'
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties, Component, type ReactNode } from 'react'
import { Sidebar } from './components/Sidebar'
import { EmailList } from './components/EmailList'
import { EmailViewer } from './components/EmailViewer'
import { AiChatPanel } from './components/AiChatPanel'
import { HermesLogo } from './components/HermesLogo'
import { UndoSendBar } from './components/UndoSendBar'
import { DialogHost } from './components/DialogHost'
import { useEmailStore, systemTheme } from './store/emailStore'
import { readJson, writeJson } from './lib/storage'
import { drawUnreadBadge } from './lib/taskbarBadge'
import { startFlushLoop } from './lib/localOutbox'
import { accountsApi, aiApi, emailsApi } from './api/client'
import { useT, t } from './lib/i18n'

const ComposeModal = lazy(() => import('./components/ComposeModal').then(m => ({ default: m.ComposeModal })))
const AccountModal = lazy(() => import('./components/AccountModal').then(m => ({ default: m.AccountModal })))
const DailyReportModal = lazy(() => import('./components/DailyReportModal').then(m => ({ default: m.DailyReportModal })))
const DraftsModal = lazy(() => import('./components/DraftsModal').then(m => ({ default: m.DraftsModal })))
const OutboxModal = lazy(() => import('./components/OutboxModal').then(m => ({ default: m.OutboxModal })))
const RulesModal = lazy(() => import('./components/RulesModal').then(m => ({ default: m.RulesModal })))
const FollowupsModal = lazy(() => import('./components/FollowupsModal').then(m => ({ default: m.FollowupsModal })))
const CommandPalette = lazy(() => import('./components/CommandPalette').then(m => ({ default: m.CommandPalette })))
const ScreenerModal = lazy(() => import('./components/ScreenerModal').then(m => ({ default: m.ScreenerModal })))
const DigestModal = lazy(() => import('./components/DigestModal').then(m => ({ default: m.DigestModal })))

// Bridge exposed by the Electron preload script. Absent when running in a
// plain browser, so every use is optional.
declare global {
  interface Window {
    hermes?: {
      isDesktop: boolean
      privateKey?: () => Promise<string>
      on: (channel: string, handler: (payload: unknown) => void) => () => void
      setChrome: (state: { theme?: 'light' | 'dark'; badgeDataUrl?: string }) => void
    }
  }
}

function Notification() {
  const { notification, clearNotification } = useEmailStore()
  const t = useT()
  if (!notification) return null

  const success = notification.type === 'success'

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed top-4 left-1/2 -translate-x-1/2 z-[100] flex items-center gap-3 pl-3 pr-2.5 py-2.5
                 rounded-2xl glass-elevated shadow-pop text-[13px] font-medium notification-slide-in max-w-[min(90vw,26rem)]"
    >
      <div
        className={`w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 text-[11px] font-bold text-white
          ${success ? 'bg-success' : 'bg-danger'}`}
      >
        {success ? '✓' : '✕'}
      </div>
      <span className="text-ink flex-1 min-w-0 truncate">{notification.message}</span>
      {notification.action && (
        <button
          onClick={() => {
            notification.action?.onClick()
            clearNotification()
          }}
          className="btn-accent px-2.5 py-1 rounded-lg text-xs font-semibold flex-shrink-0"
        >
          {notification.action.label}
        </button>
      )}
      <button
        onClick={clearNotification}
        aria-label={t('Dismiss notification')}
        className="btn-ghost p-1.5 flex-shrink-0"
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>
      </button>
    </div>
  )
}

function SunIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.5"/>
      <path d="M8 1v2M8 13v2M1 8h2M13 8h2M3.05 3.05l1.41 1.41M11.54 11.54l1.41 1.41M3.05 12.95l1.41-1.41M11.54 4.46l1.41-1.41"
        stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
    </svg>
  )
}

function MoonIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <path d="M13.5 10.5A6 6 0 016 2.5a6 6 0 100 11 6 6 0 007.5-3z"
        stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  )
}

function SystemThemeIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <rect x="1.5" y="2.5" width="13" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.4"/>
      <path d="M5.5 14h5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
      {/* The half-fill is what says "whatever the system is doing". */}
      <path d="M8 3.9v6.7a3.35 3.35 0 000-6.7z" fill="currentColor"/>
    </svg>
  )
}

function SettingsIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
      <path d="M10 12.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
      <path d="M17.66 10a7.95 7.95 0 01-.09 1.09l2.12 1.65a.5.5 0 01.12.64l-2 3.46a.5.5 0 01-.61.22l-2.49-1a8.2 8.2 0 01-1.88 1.09l-.38 2.65a.49.49 0 01-.49.42h-4a.49.49 0 01-.49-.42l-.38-2.65a8.2 8.2 0 01-1.88-1.09l-2.49 1a.5.5 0 01-.61-.22l-2-3.46a.49.49 0 01.12-.64l2.12-1.65a8.06 8.06 0 010-2.18L.43 6.17a.5.5 0 01-.12-.64l2-3.46a.5.5 0 01.61-.22l2.49 1a8.2 8.2 0 011.88-1.09L7.67.59A.49.49 0 018.16.17h4a.49.49 0 01.49.42l.38 2.65a8.2 8.2 0 011.88 1.09l2.49-1a.5.5 0 01.61.22l2 3.46a.49.49 0 01-.12.64l-2.12 1.65c.06.36.09.73.09 1.1z" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  )
}

const THEME_LABEL: Record<'system' | 'light' | 'dark', string> = {
  system: 'Theme: match system',
  light: 'Theme: light',
  dark: 'Theme: dark',
}


function TopBar() {
  const { themePreference, toggleTheme, setShowAccountModal, isChatOpen, toggleChat, aiConfigured } = useEmailStore()
  const t = useT()

  const chip = 'w-8 h-8 rounded-[10px] flex items-center justify-center btn-ghost'

  return (
    <header className="h-12 glass-chrome flex items-center px-3 gap-1.5 flex-shrink-0 relative z-20 border-b border-line/40">
      <div className="flex items-center gap-2 pl-1 pr-2">
        <HermesLogo size={26} />
        <span className="text-ink font-semibold text-[14.5px] tracking-[-0.01em]">Hermes</span>
      </div>

      <div className="flex-1" />

      <button
        onClick={() => useEmailStore.getState().setShowCommandPalette(true)}
        title={t('Command palette (Ctrl+K)')}
        aria-label={t('Command palette (Ctrl+K)')}
        className="h-8 px-2.5 rounded-[10px] flex items-center gap-2 btn-ghost text-[12px] text-ink-3"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
          <circle cx="7" cy="7" r="5" stroke="currentColor" strokeWidth="1.5"/>
          <path d="M11 11l3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
        </svg>
        <kbd className="text-[10px] font-medium">Ctrl K</kbd>
      </button>

      <button
        onClick={toggleChat}
        title={t('AI Assistant')}
        aria-label={isChatOpen ? t('Close AI Assistant') : t('Open AI Assistant')}
        className={`${chip} ${isChatOpen ? '!text-ai !bg-ai/12' : ''} ${!aiConfigured ? 'opacity-50' : ''}`}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M8 1a7 7 0 100 14A7 7 0 008 1z" stroke="currentColor" strokeWidth="1.4"/>
          <path d="M5.5 6.5C5.5 5.12 6.62 4 8 4s2.5 1.12 2.5 2.5c0 1.5-1.5 2-2 2.5v.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
          <circle cx="8" cy="11.5" r=".75" fill="currentColor"/>
        </svg>
      </button>

      {/* Cycles system -> light -> dark so "follow the OS" is reachable
          without opening settings. The icon shows the current preference, not
          the resolved theme, or system mode would be invisible. */}
      <button
        onClick={toggleTheme}
        title={t('{theme} (click to change)', { theme: t(THEME_LABEL[themePreference]) })}
        aria-label={t(THEME_LABEL[themePreference])}
        className={chip}
      >
        {themePreference === 'system' ? <SystemThemeIcon /> : themePreference === 'dark' ? <MoonIcon /> : <SunIcon />}
      </button>

      <button
        onClick={() => setShowAccountModal(true)}
        title={t('Settings')}
        aria-label={t('Settings')}
        className={chip}
      >
        <SettingsIcon />
      </button>

      <button
        onClick={() => window.dispatchEvent(new CustomEvent('hermes:toggle-shortcuts'))}
        title={t('Keyboard shortcuts (?)')}
        aria-label={t('Keyboard shortcuts (?)')}
        className={chip}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <rect x="1" y="4" width="14" height="9" rx="2" stroke="currentColor" strokeWidth="1.3"/>
          <path d="M4 7h1M7 7h2M11 7h1M4 10h8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
        </svg>
      </button>
    </header>
  )
}

// A wide, invisible grab strip with a thin visible pill. The hit area has to
// be larger than the line you can see, or the drag is fiddly.
function Handle({ onMouseDown, title }: { onMouseDown: (e: React.MouseEvent) => void; title: string }) {
  return (
    <div
      onMouseDown={onMouseDown}
      title={title}
      role="separator"
      aria-orientation="vertical"
      className="group relative w-1.5 flex-shrink-0 cursor-col-resize flex items-center justify-center"
    >
      <div className="w-[3px] h-10 rounded-full bg-ink-3/0 group-hover:bg-ink-3/40 transition-colors duration-200" />
    </div>
  )
}

// ─── Error Boundary ──────────────────────────────────────────────────────────
class ErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean; error: Error | null }> {
  constructor(props: { children: ReactNode }) {
    super(props)
    this.state = { hasError: false, error: null }
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error }
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center h-screen bg-bg text-center p-8">
          <div className="w-16 h-16 rounded-2xl bg-danger/10 flex items-center justify-center mb-5 text-danger">
            <svg width="30" height="30" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5"/>
              <path d="M8 5v4M8 11v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
            </svg>
          </div>
          <h2 className="text-[17px] font-semibold text-ink mb-2 tracking-[-0.01em]">{t('Something went wrong')}</h2>
          <p className="text-[13px] text-ink-2 mb-6 max-w-md leading-relaxed">{this.state.error?.message}</p>
          <button
            onClick={() => { this.setState({ hasError: false, error: null }); window.location.reload() }}
            className="btn-accent px-5 py-2.5 text-[13px] font-semibold rounded-xl"
          >
            {t('Reload Hermes')}
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

const LIST_PANE_KEY = 'hermes-pane-list'
const CHAT_PANE_KEY = 'hermes-pane-chat'

// ─── Keyboard Shortcuts Help ─────────────────────────────────────────────────
function KeyboardShortcutsModal({ onClose }: { onClose: () => void }) {
  const t = useT()
  const shortcuts = [
    { key: 'Ctrl+K', desc: t('Command palette') },
    { key: 'Ctrl+N', desc: t('New message') },
    { key: '/', desc: t('Search') },
    { key: 'j / k', desc: t('Next / previous message') },
    { key: '↓ / ↑', desc: t('Next / previous message (list focused)') },
    { key: 'x', desc: t('Select / deselect message') },
    { key: 'r', desc: t('Reply') },
    { key: 'a', desc: t('Reply all') },
    { key: 'f', desc: t('Forward') },
    { key: 's', desc: t('Star / unstar') },
    { key: 'e', desc: t('Archive') },
    { key: 'u', desc: t('Mark unread') },
    { key: 'd', desc: t('Delete') },
    { key: 'Esc', desc: t('Deselect / close') },
    { key: '?', desc: t('Show shortcuts') },
  ]
  return (
    <div data-hermes-shortcuts className="fixed inset-0 bg-black/30 backdrop-blur-sm z-[100] flex items-center justify-center animate-fade" onClick={onClose}>
      <div
        onClick={e => e.stopPropagation()}
        className="glass-elevated rounded-3xl w-[380px] max-h-[85vh] overflow-y-auto animate-rise"
      >
        <div className="flex items-center justify-between px-5 pt-4 pb-3">
          <h2 className="font-semibold text-[15px] text-ink tracking-[-0.01em]">{t('Keyboard shortcuts')}</h2>
          <button onClick={onClose} aria-label={t('Close')} className="btn-ghost p-1.5">
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>
          </button>
        </div>
        <div className="px-3 pb-3">
          {shortcuts.map(s => (
            <div key={s.key} className="flex items-center justify-between py-2 px-2 rounded-lg hover:bg-ink/5 transition-colors">
              <span className="text-[13px] text-ink-2">{s.desc}</span>
              <kbd className="px-2 py-0.5 text-[11px] font-medium bg-ink/6 border border-line/50 rounded-md text-ink tabular-nums">{s.key}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// ─── Keyboard Shortcuts ──────────────────────────────────────────────────────

/**
 * The key a shortcut should act on.
 *
 * With a Chinese (or Japanese, Korean…) input method switched on, the browser
 * reports letter keys as `key: "Process"` (keyCode 229) because the IME owns
 * them — so every single-letter shortcut silently did nothing for anyone with
 * Pinyin active. The physical key is still in `code`, so fall back to that.
 */
export function shortcutKey(e: KeyboardEvent): string {
  if (e.key !== 'Process' && e.keyCode !== 229) return e.key
  const letter = /^Key([A-Z])$/.exec(e.code)
  if (letter) return e.shiftKey ? letter[1] : letter[1].toLowerCase()
  if (e.code === 'Slash') return e.shiftKey ? '?' : '/'
  if (e.code === 'Escape') return 'Escape'
  if (e.code === 'Delete') return 'Delete'
  return e.key
}

/**
 * Is a dialog, modal, or the composer in front of the mail? Single-key
 * shortcuts act on the selected message, which is behind all of these.
 *
 * The composer floats beside a live list and reader, so it only blocks
 * shortcuts while focus is outside them: someone who deliberately clicks back
 * into the list can still move through it with j/k while a draft is open.
 */
export function overlayBlocksShortcuts(target: Element | null): boolean {
  const s = useEmailStore.getState()
  if (s.showAccountModal || s.showDraftsModal || s.showOutboxModal || s.showRulesModal
    || s.showFollowupsModal || s.showScreenerModal || s.showDigestModal || s.showCommandPalette
    || s.pendingReport) return true
  if (document.querySelector('[role="dialog"], [aria-modal="true"], [data-hermes-shortcuts]')) return true
  if (s.isComposeOpen) {
    const inMail = !!(target && typeof target.closest === 'function' && target.closest('[data-region="list"], [data-region="reader"]'))
    return !inMail
  }
  return false
}

function useKeyboardShortcuts() {
  const { openCompose, selectedEmail, isComposeOpen, showAccountModal, isChatOpen } = useEmailStore()

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const key = shortcutKey(e)
      const target = e.target as HTMLElement
      const isInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable

      // Global shortcuts (work even in inputs)
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && key.toLowerCase() === 'k') {
        e.preventDefault()
        const state = useEmailStore.getState()
        state.setShowCommandPalette(!state.showCommandPalette)
        return
      }

      if (key === 'Escape') {
        // The palette closes itself; it owns Escape while it is open.
        if (useEmailStore.getState().showCommandPalette) return
        // The shortcuts sheet is the topmost surface when it is open, so it
        // takes Escape before anything below it does.
        if (document.querySelector('[data-hermes-shortcuts]')) {
          window.dispatchEvent(new CustomEvent('hermes:toggle-shortcuts'))
          return
        }
        if (isComposeOpen || showAccountModal || isChatOpen) return // handled by their own close logic
        useEmailStore.getState().setSelectedEmail(null)
        useEmailStore.getState().setSelectedEmailBody(null)
        useEmailStore.getState().clearEmailSelection()
        return
      }

      // Skip shortcuts when typing in inputs
      if (isInput) return

      // Nor while something sits on top of the mail. The reader stays mounted
      // behind every dialog and beside the floating composer, so a stray "d"
      // after clicking a composer's header (focus falls to <body>) deleted the
      // message being replied to, "e" archived it, and "r" replaced the draft.
      // "?" still closes the shortcuts sheet it opened.
      if (key === '?' && document.querySelector('[data-hermes-shortcuts]')) {
        e.preventDefault()
        window.dispatchEvent(new CustomEvent('hermes:toggle-shortcuts'))
        return
      }
      if (overlayBlocksShortcuts(target)) return

      // Ctrl/Cmd+N — Compose
      if ((e.ctrlKey || e.metaKey) && key === 'n') {
        e.preventDefault()
        openCompose()
        return
      }

      // Buttons are found by data-action, never by their (translated) labels.
      const clickAction = (action: string) =>
        (document.querySelector(`[data-action="${action}"]`) as HTMLButtonElement | null)?.click()
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey

      // / — Focus search
      if (key === '/') {
        e.preventDefault()
        clickAction('search')
        return
      }

      // j / k — next / previous message, in the order the list shows them.
      if ((key === 'j' || key === 'k') && plain) {
        e.preventDefault()
        window.dispatchEvent(new CustomEvent('hermes:navigate', { detail: { delta: key === 'j' ? 1 : -1 } }))
        return
      }

      // x — tick the current message for a bulk action
      if (key === 'x' && selectedEmail && plain) {
        e.preventDefault()
        useEmailStore.getState().toggleEmailSelection(selectedEmail.id)
        return
      }

      // r — Reply (when email selected)
      if (key === 'r' && selectedEmail && plain) {
        e.preventDefault()
        clickAction('reply')
        return
      }

      // a — Reply all
      if (key === 'a' && selectedEmail && plain) {
        e.preventDefault()
        clickAction('reply-all')
        return
      }

      // f — Forward
      if (key === 'f' && selectedEmail && plain) {
        e.preventDefault()
        clickAction('forward')
        return
      }

      // d or Delete — Delete
      if ((key === 'd' || key === 'Delete') && selectedEmail && plain) {
        e.preventDefault()
        clickAction('delete')
        return
      }

      // u — Mark unread
      if (key === 'u' && selectedEmail && plain) {
        e.preventDefault()
        const { accountId, id, folder } = selectedEmail
        emailsApi.markUnread(accountId, id, folder).then(() => {
          useEmailStore.getState().markEmailUnread(id)
          useEmailStore.getState().setSelectedEmail(null)
          useEmailStore.getState().showNotification('success', t('Marked as unread'))
        }).catch(() => useEmailStore.getState().showNotification('error', t('Failed to mark as unread')))
        return
      }

      // s — Star/unstar
      if (key === 's' && selectedEmail && plain) {
        e.preventDefault()
        useEmailStore.getState().toggleStarLocal(selectedEmail.id)
        emailsApi.star(selectedEmail.accountId, selectedEmail.id, !selectedEmail.starred, selectedEmail.folder).catch(() => {
          useEmailStore.getState().toggleStarLocal(selectedEmail.id)
        })
        return
      }

      // e — Archive (move to the account's resolved archive folder)
      if (key === 'e' && selectedEmail && plain) {
        e.preventDefault()
        // The reader's own Archive button carries the Undo.
        clickAction('archive')
        return
      }

      // ? — Show keyboard shortcuts
      if (key === '?') {
        e.preventDefault()
        window.dispatchEvent(new CustomEvent('hermes:toggle-shortcuts'))
        return
      }
    }

    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [openCompose, selectedEmail, isComposeOpen, showAccountModal, isChatOpen])
}

export default function App() {
  const {
    isComposeOpen, composeNonce, showAccountModal, showDraftsModal, showOutboxModal, showRulesModal,
    setAccounts, setCurrentAccount, showNotification, theme, setAiConfig, setPendingReport,
    setSnoozes, isChatOpen, showFollowupsModal, showCommandPalette, setFollowups, setMutedThreads,
    showScreenerModal, showDigestModal,
  } = useEmailStore()
  useKeyboardShortcuts()
  const [showShortcuts, setShowShortcuts] = useState(false)
  const appLayoutVars = { '--sidebar-width': '14rem' } as CSSProperties

  // The theme lives on <html>, not on a wrapper div: `body`, the page's own
  // scrollbars, and native form controls (via color-scheme) all sit outside
  // any element the React tree can put a class on.
  //
  // The Electron shell is told as well, so the *next* launch can paint the
  // right window background before the first frame — the preference lives in
  // localStorage, which the main process cannot read.
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    window.hermes?.setChrome({ theme })
  }, [theme])

  // Under the 'system' preference the OS can change the theme with no
  // interaction at all, so the media query has to be watched, not just read.
  useEffect(() => {
    let query: MediaQueryList
    try { query = window.matchMedia('(prefers-color-scheme: light)') } catch { return }
    const apply = () => useEmailStore.getState().syncSystemTheme(systemTheme())
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [])

  useEffect(() => {
    const handler = () => setShowShortcuts(v => !v)
    window.addEventListener('hermes:toggle-shortcuts', handler)
    return () => window.removeEventListener('hermes:toggle-shortcuts', handler)
  }, [])
  const splitRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ type: 'list' | 'chat'; startX: number; startWidth: number } | null>(null)
  // Pane widths are a per-machine layout preference, not app state, so they
  // live in localStorage rather than the store. Resetting them on every launch
  // meant a deliberate layout lasted exactly one session.
  const [listPaneWidth, setListPaneWidth] = useState(() => readJson<number>(LIST_PANE_KEY, 380))
  const [chatPaneWidth, setChatPaneWidth] = useState(() => readJson<number>(CHAT_PANE_KEY, 288))

  // onDragEnd is intentionally stable (it is removed by identity), so it reads
  // the current widths through a ref rather than closing over stale state.
  const latestWidths = useRef({ listPaneWidth, chatPaneWidth })
  latestWidths.current = { listPaneWidth, chatPaneWidth }

  const onDragMove = useCallback((e: MouseEvent) => {
    if (!dragRef.current) return

    if (dragRef.current.type === 'list') {
      const total = splitRef.current?.clientWidth || 0
      const minList = 280
      const minViewer = 360
      const maxList = Math.max(minList, total - minViewer)
      const next = Math.max(minList, Math.min(maxList, dragRef.current.startWidth + (e.clientX - dragRef.current.startX)))
      setListPaneWidth(next)
      return
    }

    const minChat = 220
    const maxChat = 520
    const next = Math.max(minChat, Math.min(maxChat, dragRef.current.startWidth + (dragRef.current.startX - e.clientX)))
    setChatPaneWidth(next)
  }, [])

  const onDragEnd = useCallback(() => {
    const dragged = dragRef.current
    dragRef.current = null
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    window.removeEventListener('mousemove', onDragMove)
    window.removeEventListener('mouseup', onDragEnd)
    // Persist once the drag settles rather than on every mousemove.
    if (dragged) {
      const { listPaneWidth: list, chatPaneWidth: chat } = latestWidths.current
      writeJson(dragged.type === 'list' ? LIST_PANE_KEY : CHAT_PANE_KEY,
        dragged.type === 'list' ? list : chat)
    }
  }, [onDragMove])

  const startDrag = (type: 'list' | 'chat', startWidth: number) => (e: React.MouseEvent) => {
    e.preventDefault()
    dragRef.current = { type, startX: e.clientX, startWidth }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onDragMove)
    window.addEventListener('mouseup', onDragEnd)
  }

  useEffect(() => {
    return () => {
      window.removeEventListener('mousemove', onDragMove)
      window.removeEventListener('mouseup', onDragEnd)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [onDragEnd, onDragMove])

  useEffect(() => {
    aiApi.getSettings().then(({ provider, configured }) => {
      if (provider) setAiConfig(provider, configured)
    }).catch(() => {})

    // Poll until a report arrives (backend generates it async on startup)
    const checkReport = () => {
      emailsApi.getDailyReport().then(report => {
        // The server keeps the report until it is dismissed, so one already
        // closed here (or already on screen) must not be shown again.
        const state = useEmailStore.getState()
        if (report && !state.pendingReport && report.date !== state.dismissedReportDate) setPendingReport(report)
      }).catch(() => {})
    }
    checkReport()
    const reportPoll = setInterval(checkReport, 30_000)

    // Keep the snoozed set in sync (the backend wakes due snoozes on a timer)
    const refreshSnoozes = () => {
      emailsApi.listSnoozed().then(setSnoozes).catch(() => {})
    }
    refreshSnoozes()
    const snoozePoll = setInterval(refreshSnoozes, 30_000)

    // Follow-ups come due on the server; the sidebar badge reads this list.
    const refreshFollowups = () => {
      emailsApi.getFollowups().then(setFollowups).catch(() => {})
    }
    refreshFollowups()
    const followupPoll = setInterval(refreshFollowups, 60_000)

    emailsApi.getMuted().then(setMutedThreads).catch(() => {})

    // Saved data the backend could not read was moved aside, not deleted. Say
    // so — an empty account list with no explanation looks like it was all lost.
    accountsApi.storageStatus().then(({ setAside }) => {
      if (setAside?.length) {
        showNotification('error', t('Hermes could not read some saved data and kept it aside, untouched: {files}. Your accounts may need to be restored from it.', {
          files: setAside.map(entry => entry.file).join(', '),
        }), { timeoutMs: 0 })
      }
    }).catch(() => {})

    // Messages composed while the backend was unreachable are held in the
    // renderer and handed over as soon as it answers again.
    const actionsTimer = setInterval(() => { mailboxActions.flush().catch(() => {}) }, 2000)
    const stopFlush = startFlushLoop((sent) => {
      showNotification('success', t(sent === 1 ? 'Sent {count} message that was waiting to go out' : 'Sent {count} messages that were waiting to go out', { count: sent }))
    })

    return () => { clearInterval(actionsTimer); clearInterval(reportPoll); clearInterval(snoozePoll); clearInterval(followupPoll); stopFlush() }
  }, [])

  // Desktop shell events: a clicked notification should open that exact
  // message, and the tray's Compose entry should open the composer.
  useEffect(() => {
    const bridge = window.hermes
    if (!bridge) return

    const unsubscribeOpen = bridge.on('hermes:open', async (payload) => {
      const target = payload as { accountId?: string; emailId?: string; folder?: string; view?: string } | undefined
      if (!target) return
      if (target.view === 'outbox') { useEmailStore.getState().setShowOutboxModal(true); return }
      if (target.view === 'followups') { useEmailStore.getState().setShowFollowupsModal(true); return }
      if (target.view === 'screener') { useEmailStore.getState().setShowScreenerModal(true); return }
      if (target.view === 'digest') { useEmailStore.getState().setShowDigestModal(true); return }
      if (!target.accountId) return

      const store = useEmailStore.getState()
      store.setCurrentAccount(target.accountId)
      store.setCurrentFolder(target.folder || 'INBOX')

      try {
        const { emails } = await emailsApi.list(target.accountId, target.folder || 'INBOX')
        store.setEmails(emails)
        const match = target.emailId ? emails.find(e => e.id === target.emailId) : undefined
        if (match) {
          store.setSelectedEmail(match)
          store.setLoadingBody(true)
          try {
            store.setSelectedEmailBody(await emailsApi.getBody(match.accountId, match.id, match.folder))
          } finally {
            store.setLoadingBody(false)
          }
        }
      } catch {
        showNotification('error', t('Could not open that message'))
      }
    })

    const unsubscribeCompose = bridge.on('hermes:compose', () => useEmailStore.getState().openCompose())
    const unsubscribeDown = bridge.on('hermes:backend-down', () =>
      showNotification('error', t('The Hermes background service stopped. Restart the app to reconnect.'), { timeoutMs: 0 })
    )

    // Windows needs an image for the taskbar overlay and the main process has
    // no way to draw one, so it asks here.
    const unsubscribeBadge = bridge.on('hermes:badge', (payload) => {
      const count = (payload as { count?: number } | undefined)?.count ?? 0
      const badgeDataUrl = drawUnreadBadge(count)
      if (badgeDataUrl) bridge.setChrome({ badgeDataUrl })
    })

    return () => { unsubscribeOpen(); unsubscribeCompose(); unsubscribeDown(); unsubscribeBadge() }
  }, [])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const authType = params.get('auth')
    const success = params.get('success')
    const error = params.get('error')

    if (success && authType) {
      showNotification('success', t('{provider} account connected!', { provider: authType === 'gmail' ? 'Gmail' : 'Outlook' }))
      window.history.replaceState({}, '', '/')
      accountsApi.list().then(accounts => {
        setAccounts(accounts)
        if (accounts.length > 0) setCurrentAccount(accounts[0].id)
      })
    } else if (error) {
      showNotification('error', decodeURIComponent(error))
      window.history.replaceState({}, '', '/')
    }
  }, [])

  return (
    <ErrorBoundary>
      <div
        style={appLayoutVars}
        className="flex flex-col h-screen overflow-hidden relative z-10"
      >
        <TopBar />

        {/* The three panes float on the ambient wash as separate glass slabs,
            separated by gaps rather than borders. */}
        <div className="flex flex-1 min-h-0 gap-1.5 p-1.5 pt-0">
          <Sidebar />

          <div ref={splitRef} className="flex flex-1 min-w-0 gap-1.5">
            <div
              style={{ width: `${listPaneWidth}px` }}
              className="min-w-0 flex flex-col overflow-hidden flex-shrink-0 glass rounded-2xl shadow-pane rim-top"
            >
              <EmailList />
            </div>

            <Handle onMouseDown={startDrag('list', listPaneWidth)} title={t('Resize inbox and email content')} />

            <div id="email-content-host" className="relative flex-1 min-w-0 overflow-hidden glass rounded-2xl shadow-pane rim-top">
              <EmailViewer />
            </div>
          </div>

          {isChatOpen && (
            <>
              <Handle onMouseDown={startDrag('chat', chatPaneWidth)} title={t('Resize AI assistant')} />
              <div
                style={{ width: `${chatPaneWidth}px` }}
                className="flex-shrink-0 overflow-hidden glass rounded-2xl shadow-pane rim-top animate-rise"
              >
                <AiChatPanel />
              </div>
            </>
          )}
        </div>

        <Suspense fallback={null}>
          {isComposeOpen && <ComposeModal key={composeNonce} />}
          {showAccountModal && <AccountModal />}
          {showDraftsModal && <DraftsModal />}
          {showOutboxModal && <OutboxModal />}
          {showRulesModal && <RulesModal />}
          {showFollowupsModal && <FollowupsModal />}
          {showCommandPalette && <CommandPalette />}
          {showScreenerModal && <ScreenerModal />}
          {showDigestModal && <DigestModal />}
          <DailyReportModal />
        </Suspense>
        <Notification />
        <MailboxActivity compact /><UndoSendBar />
        <DialogHost />
        {showShortcuts && <KeyboardShortcutsModal onClose={() => setShowShortcuts(false)} />}
      </div>
    </ErrorBoundary>
  )
}


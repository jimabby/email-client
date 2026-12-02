import { readPrivate, updatePrivate } from './privateStorage'
import { htmlToText } from './emailHtml'
import type { EmailBody, EmailSummary } from '../types/email'

/**
 * Search for encrypted mail on this computer.
 *
 * The backend's search index holds each message as the provider stores it,
 * which for OpenPGP mail is ciphertext (and the subject "[...]"), so encrypted
 * mail could not be found at all. Every message the reader opens decrypted is
 * added here instead: its real subject, sender, recipients, and text, kept in
 * the same encrypted storage as drafts. Searches merge these hits into the
 * server's results. It covers only what has been opened on this computer.
 * The phone keeps an index of its own (app/src/privateIndex.ts).
 */

export interface IndexedMessage {
  accountId: string
  id: string
  folder: string
  from: string
  to: string[]
  subject: string
  date: string
  text: string
  indexedAt: string
}
interface IndexState { version: 1; enabled: boolean; messages: IndexedMessage[] }

const STORE = 'hermes-private-index'
/** Enough to find a message by what it says without holding every word of a long one. */
const MAX_TEXT = 8000
const MAX_MESSAGES = 1000
const empty = (): IndexState => ({ version: 1, enabled: true, messages: [] })
const fold = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()

function state(): IndexState {
  const value = readPrivate<IndexState | null>(STORE, null)
  return value && Array.isArray(value.messages) ? value : empty()
}

let activeAccounts: Set<string> | null = null
export async function retainAccounts(ids: string[]) {
  activeAccounts = new Set(ids)
  await updatePrivate<IndexState>(STORE, s => ({ ...empty(), ...s, messages: (s?.messages || []).filter(m => activeAccounts!.has(m.accountId)) }))
}
export function isIndexEnabled(): boolean { return state().enabled !== false }
export function indexedCount(): number { return state().messages.length }

/** Turning it off also forgets everything indexed so far. */
export async function setIndexEnabled(enabled: boolean): Promise<void> {
  await updatePrivate<IndexState>(STORE, s => ({ ...empty(), ...s, enabled, messages: enabled ? (s?.messages || []) : [] }))
}

export async function clearIndex(): Promise<void> {
  await updatePrivate<IndexState>(STORE, s => ({ ...empty(), ...s, messages: [] }))
}

/** Remember a message opened decrypted, so a later search can find it. */
export async function rememberDecrypted(email: Pick<EmailSummary, 'accountId' | 'id' | 'folder' | 'date'>, body: EmailBody): Promise<void> {
  if (!isIndexEnabled() || (activeAccounts && !activeAccounts.has(email.accountId))) return
  const text = (body.text || (body.html ? htmlToText(body.html) : '')).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
  const entry: IndexedMessage = {
    accountId: email.accountId, id: email.id, folder: email.folder,
    from: body.from || '', to: String(body.to || '').split(',').map(s => s.trim()).filter(Boolean),
    subject: body.subject || '', date: body.date || email.date, text,
    indexedAt: new Date().toISOString(),
  }
  await updatePrivate<IndexState>(STORE, current => {
    const s = current && Array.isArray(current.messages) ? current : empty()
    if (s.enabled === false || (activeAccounts && !activeAccounts.has(entry.accountId))) return s
    const messages = s.messages.filter(m => !(m.accountId === entry.accountId && m.id === entry.id))
    messages.push(entry)
    // Oldest-indexed first out.
    if (messages.length > MAX_MESSAGES) messages.splice(0, messages.length - MAX_MESSAGES)
    return { ...s, messages }
  })
}

/** Drop one message, e.g. after it was deleted. */
export async function forgetIndexed(accountId: string, id: string): Promise<void> {
  if (!state().messages.some(m => m.accountId === accountId && m.id === id)) return
  await updatePrivate<IndexState>(STORE, s => ({ ...s, messages: (s?.messages || []).filter(m => !(m.accountId === accountId && m.id === id)) })).catch(() => {})
}

function snippetAround(text: string, terms: string[]): string {
  const folded = fold(text)
  const at = Math.min(...terms.map(t => folded.indexOf(t)).filter(i => i >= 0), Number.MAX_SAFE_INTEGER)
  if (at === Number.MAX_SAFE_INTEGER) return text.slice(0, 140)
  const start = Math.max(0, at - 40)
  return (start > 0 ? '…' : '') + text.slice(start, start + 140)
}

/**
 * Every indexed message containing all the query's words (in its subject,
 * sender, recipients, or text), newest first. Search operators other than
 * from:/to:/subject: prefixes are ignored: this index only holds words.
 */
export function searchIndexed(query: string, opts: { accountId?: string | null; folder?: string | null; limit?: number } = {}): EmailSummary[] {
  const terms = fold(query)
    .split(/\s+/)
    .filter(t => !/^(is|has|in|label|before|after|older|newer):/.test(t))
    .map(t => t.replace(/^(from|to|subject):/, '').replace(/^"|"$/g, ''))
    .filter(Boolean)
  if (!terms.length) return []
  return state().messages
    .filter(m => (!activeAccounts || activeAccounts.has(m.accountId)))
    .filter(m => (!opts.accountId || m.accountId === opts.accountId) && (!opts.folder || m.folder === opts.folder))
    .filter(m => {
      const hay = fold([m.subject, m.from, m.to.join(' '), m.text].join('\n'))
      return terms.every(t => hay.includes(t))
    })
    .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0))
    .slice(0, opts.limit ?? 50)
    .map((m): EmailSummary => ({
      id: m.id, accountId: m.accountId, folder: m.folder, from: m.from, to: m.to,
      subject: m.subject, date: m.date, read: true, snippet: snippetAround(m.text, terms),
      fromIndex: true,
    }))
}

/**
 * Server results with this computer's hits folded in: a message both found
 * shows the local copy (the server only has "[...]"), the rest are added, and
 * the whole list stays newest first.
 */
export function mergeResults(server: EmailSummary[], local: EmailSummary[]): EmailSummary[] {
  if (!local.length) return server
  const key = (e: EmailSummary) => `${e.accountId}\n${e.id}`
  const mine = new Map(local.map(e => [key(e), e]))
  const merged = server.map(e => {
    const hit = mine.get(key(e))
    if (!hit) return e
    mine.delete(key(e))
    return { ...e, subject: hit.subject, snippet: hit.snippet }
  })
  return [...merged, ...mine.values()].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0))
}

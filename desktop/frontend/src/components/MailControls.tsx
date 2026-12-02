import { useEffect, useState } from 'react'
import { aiApi, emailsApi, recoveryApi, type AiPrivacy } from '../api/client'
import { useEmailStore } from '../store/emailStore'
import { useT } from '../lib/i18n'
import type { Folder } from '../types/email'

export function MailControls({ section = 'all' }: { section?: 'all' | 'privacy' | 'search' }) {
  const t = useT()
  const accounts = useEmailStore(s => s.accounts)
  const [accountId, setAccountId] = useState(accounts[0]?.id || '')
  const [folders, setFolders] = useState<Folder[]>([])
  const [folder, setFolder] = useState('INBOX')
  const [since, setSince] = useState('')
  const [until, setUntil] = useState('')
  const [coverage, setCoverage] = useState<any>(null)
  const [privacy, setPrivacy] = useState<AiPrivacy | null>(null)
  const [error, setError] = useState('')
  useEffect(() => { aiApi.privacy().then(setPrivacy).catch(e => setError(String(e))) }, [])
  useEffect(() => { if (accountId) emailsApi.getFolders(accountId).then(setFolders).catch(e => setError(String(e))) }, [accountId])
  useEffect(() => {
    const refresh = () => recoveryApi.coverage().then(setCoverage).catch(e => setError(String(e)))
    refresh(); const timer = setInterval(refresh, 5000); return () => clearInterval(timer)
  }, [])
  const savePrivacy = async (next: NonNullable<typeof privacy>) => {
    try { await aiApi.savePrivacy(next); setPrivacy(next); setError('') } catch (e) { setError(String(e)) }
  }
  return <section className="space-y-3 border-t border-line pt-4">
    {section !== 'search' && <>
    <h3>{t('AI privacy')}</h3>
    <p className="text-sm text-ink-2">{t('Local-only mode blocks external AI requests for this backend. Manual draft assistance previews the text before sending. Automatic completion sends the current subject and draft after a typing pause only for opted-in accounts.')}</p>
    <p className="text-sm text-ink-2">{t('Reply suggestions and other reader tools run only when you ask, unless you turn on automatic suggestions for an account below. Encrypted messages are never sent automatically, and Hermes asks before sending one.')}</p>
    {privacy && <>
      <label className="block"><input type="checkbox" checked={privacy.localOnly} onChange={e => savePrivacy({ ...privacy, localOnly: e.target.checked })} /> {t('Local-only mode')}</label>
      {accounts.map(account => <div key={account.id} className="space-y-1">
        <label className="block"><input type="checkbox" disabled={privacy.localOnly} checked={privacy.automaticAccounts.includes(account.id)} onChange={e => savePrivacy({ ...privacy, automaticAccounts: e.target.checked ? [...privacy.automaticAccounts, account.id] : privacy.automaticAccounts.filter(id => id !== account.id) })} /> {t('Automatic completion for {email}', { email: account.email })}</label>
        <label className="block"><input type="checkbox" data-testid={`auto-replies-${account.id}`} disabled={privacy.localOnly} checked={privacy.automaticReaderAccounts.includes(account.id)} onChange={e => savePrivacy({ ...privacy, automaticReaderAccounts: e.target.checked ? [...privacy.automaticReaderAccounts, account.id] : privacy.automaticReaderAccounts.filter(id => id !== account.id) })} /> {t('Suggest replies as messages open for {email} (sends each opened message to the AI provider)', { email: account.email })}</label>
      </div>)}
    </>}
    </>}
    {section !== 'privacy' && <>
    <h3>Search coverage</h3>
    <p className="text-sm text-ink-2">Coverage describes locally retained messages, not every message on the provider. Backfill fetches message bodies in the selected range. The index retains up to {coverage?.limit || 50000} messages; older entries may be evicted.</p>
    {coverage?.folders?.map((item: any) => <p key={item.accountId + item.folder} className="text-sm text-ink-2">{accounts.find(a => a.id === item.accountId)?.email} / {item.folder}: {item.messages} summaries, {item.bodies} bodies; {item.oldest?.slice(0, 10)} — {item.newest?.slice(0, 10)}</p>)}
    <select aria-label="Backfill account" className="field" value={accountId} onChange={e => { setAccountId(e.target.value); setFolder('INBOX') }}>{accounts.map(a => <option key={a.id} value={a.id}>{a.email}</option>)}</select>
    <select aria-label="Backfill folder" className="field" value={folder} onChange={e => setFolder(e.target.value)}><option value="INBOX">INBOX</option>{folders.filter(f => f.path !== 'INBOX').map(f => <option key={f.path} value={f.path}>{f.name}</option>)}</select>
    <label className="block">From <input aria-label="Backfill from" type="date" className="field" value={since} onChange={e => setSince(e.target.value)} /></label>
    <label className="block">Through <input aria-label="Backfill through" type="date" className="field" value={until} onChange={e => setUntil(e.target.value)} /></label>
    <button disabled={!accountId || coverage?.jobs?.some((j: any) => j.accountId === accountId && j.running)} onClick={async () => { try { await recoveryApi.backfill({ accountId, folder, since, until }); setCoverage(await recoveryApi.coverage()); setError('') } catch (e) { setError(String(e)) } }} className="text-info">Backfill selected range</button>
    {coverage?.jobs?.map((job: any) => <p key={job.accountId} role="status">{job.folder}: {job.running ? (job.resumedAt ? 'Running (resumed after a restart)' : 'Running') : job.interrupted ? 'Interrupted — resumes when the backend starts' : job.error ? 'Stopped' : 'Finished'} — {job.indexed} bodies indexed / {job.scanned} checked. {job.error}</p>)}
    {error && <p role="alert" className="text-danger">{error}</p>}
    </>}
  </section>
}

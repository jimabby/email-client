import { useEffect, useState } from 'react'
import { useEmailStore } from '../store/emailStore'
import { mailboxActions } from '../lib/mailboxActions'
import type { MailboxAction } from '../../../../shared/mailboxQueue'
export function MailboxActivity({ compact = false }: { compact?: boolean }) {
  const [items, setItems] = useState<MailboxAction[]>([])
  const [error, setError] = useState('')
  useEffect(() => { const refresh = () => { mailboxActions.list().then(setItems).catch(e => setError(String(e))) }; refresh(); return mailboxActions.subscribe(refresh) }, [])
  const pending = items.filter(i => i.status !== 'done')
  if (!pending.length && !error) return null
  if (compact) return <div role="status" className="px-4 py-2 text-sm bg-accent/10 border-b border-line">{pending.length} mailbox {pending.length === 1 ? 'action' : 'actions'} waiting · Undo or review in Outbox</div>
  return <section className="activity-panel space-y-3 mb-5" aria-label="Mailbox activity">
    <h3 className="font-semibold">Mailbox activity</h3>
    <p className="text-sm text-ink-2">Actions sync after ten seconds. Undo before synchronization; conflicts need a mailbox refresh.</p>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {pending.map(i => <div key={i.id} className="flex gap-4 items-start rounded-xl border border-line p-3">
      <div className="flex-1 min-w-0"><strong className="capitalize">{i.kind === 'move' ? `Move to ${i.value}` : i.kind}</strong><p className="text-sm text-ink-2 break-words">{i.folder} · {i.status === 'conflict' ? 'Needs review' : i.status === 'sending' ? 'Reconciling' : 'Waiting to sync'}</p>{i.error && <p className="text-sm text-danger">{i.error}</p>}</div>
      {i.status !== 'sending' && <button className="text-info text-sm" onClick={() => mailboxActions.dismiss(i.id).catch(e => setError(String(e)))}>{i.status === 'pending' ? 'Undo' : 'Dismiss'}</button>}
    </div>)}
  </section>
}

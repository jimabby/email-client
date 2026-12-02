import { useRef, useState } from 'react'
import { workflowApi } from '../api/client'
import { useEmailStore } from '../store/emailStore'
import { readPrivate } from '../lib/privateStorage'
import { htmlToText } from '../lib/emailHtml'
import { recoveryCrypto } from '../lib/recoveryCrypto'
import { openRecovery, sealRecovery, type RecoveryData } from '../../../../shared/recoveryBundle'
import type { Draft } from '../types/email'
export function RecoveryBundle() {
  const accounts = useEmailStore(s => s.accounts)
  const [password, setPassword] = useState(''); const [includeServer, setIncludeServer] = useState(true)
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState(''); const [preview, setPreview] = useState<{ data: RecoveryData; server: any } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const work = async (fn: () => Promise<void>) => { setBusy(true); setMessage(''); try { await fn() } catch (e) { setMessage(String(e)) } finally { setBusy(false) } }
  const exportBundle = () => work(async () => {
    const backend = includeServer ? await workflowApi.recoverySnapshot() : null
    const drafts = readPrivate<Draft[]>('hermes-drafts', []).map(d => ({ ...d, html: d.body, text: htmlToText(d.body), accountEmail: accounts.find(a => a.id === d.accountId)?.email || 'removed-account@local.invalid' }))
    const text = await sealRecovery({ version: 1, id: crypto.randomUUID(), createdAt: new Date().toISOString(), backend, drafts: [...drafts, ...(backend?.drafts || [])], deviceKeys: [] }, password, recoveryCrypto)
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' })); const a = document.createElement('a'); a.href = url; a.download = `hermes-recovery-${new Date().toISOString().slice(0, 10)}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000)
    setMessage('Encrypted recovery file created. Keep its passphrase separately.'); setPassword('')
  })
  const inspect = (file: File) => work(async () => {
    setPreview(null)
    if (file.size > 61 * 1024 * 1024) throw new Error('Recovery file is too large.')
    const data = await openRecovery(await file.text(), password, recoveryCrypto)
    const server = data.backend ? await workflowApi.recoveryPreview(data.backend) : null
    setPreview({ data, server }); setPassword('')
  })
  const matching = preview?.data.drafts.filter(d => accounts.some(a => a.email.toLowerCase() === d.accountEmail.toLowerCase())) || []
  const restore = () => work(async () => {
    if (!preview) return
    const result = preview.data.backend ? await workflowApi.recoveryRestore(preview.data.backend, preview.server.digest) : { skipped: [] }
    for (const [i, d] of preview.data.drafts.entries()) {
      const account = accounts.find(a => a.email.toLowerCase() === d.accountEmail.toLowerCase()); if (!account) continue
      const id = `recovery-${preview.data.id}-${i}`
      if (useEmailStore.getState().drafts.some(d => d.id === id)) continue
      await useEmailStore.getState().saveDraft({ id, accountId: account.id, to: d.to || '', cc: d.cc || '', bcc: d.bcc || '', subject: d.subject || '', body: d.html || `<p>${String(d.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`, inReplyTo: d.inReplyTo || d.replyTo?.messageId, references: d.references || d.replyTo?.references, attachments: d.attachments || [], pgp: d.pgp, sensitive: d.sensitive, savedAt: new Date().toISOString() })
    }
    setMessage(`Restored ${matching.length} drafts. ${result.skipped?.length || 0} settings skipped. Existing keys were preserved. Review settings before enabling automation.`); setPreview(null)
  })
  return <section className="settings-card space-y-3">
    <h3 className="font-semibold">Encrypted recovery bundle</h3>
    <p className="text-sm text-ink-2">Back up drafts, settings, and encryption keys in one passphrase-protected file. Account passwords, access tokens, AI keys, and queued sends are excluded. Reconnect matching email accounts before restoring.</p>
    <label className="flex gap-2 text-sm"><input type="checkbox" checked={includeServer} onChange={e => setIncludeServer(e.target.checked)} />Include server settings, shared drafts, and keys (full access required)</label>
    <label className="block text-sm">Recovery passphrase<input type="password" autoComplete="new-password" className="field w-full mt-1" value={password} onChange={e => setPassword(e.target.value)} placeholder="At least 12 characters" /></label>
    <div className="flex flex-wrap gap-3"><button className="btn-primary px-4 py-2" disabled={busy || password.length < 12} onClick={exportBundle}>Create recovery file</button><button className="text-info" disabled={busy || !password} onClick={() => input.current?.click()}>Open recovery file</button></div>
    <input ref={input} type="file" accept=".json,application/json" className="hidden" onChange={e => { const file = e.target.files?.[0]; if (file) inspect(file); e.target.value = '' }} />
    {busy && <p role="status">Protecting and checking recovery data…</p>}
    {message && <p role="status" className="text-sm break-words">{message}</p>}
    {preview && <div className="rounded-xl border border-line p-4 space-y-3"><h4 className="font-semibold">Review before restoring</h4><p className="text-sm">Created {new Date(preview.data.createdAt).toLocaleString()}. {matching.length} matching drafts; {preview.data.drafts.length - matching.length} drafts need their account reconnected.</p>{preview.server && <p className="text-sm">{preview.server.identities} identity keys, {preview.server.contacts} contact keys. Rules and templates will be replaced; existing keys will be kept. Restored rules and automatic AI will be disabled.</p>}{!!preview.data.deviceKeys.length && <p className="text-sm">This file also contains {preview.data.deviceKeys.length} phone keys. Restore those on a phone; they will not be uploaded to the server.</p>}<button className="btn-primary px-4 py-2" disabled={busy} onClick={restore}>Restore reviewed data</button><button className="ml-3" onClick={() => setPreview(null)}>Cancel</button></div>}
  </section>
}

import { useEffect, useState } from 'react'
import { workflowApi } from '../api/client'
export function AiActivity() {
  const [items, setItems] = useState<any[]>([]); const [error, setError] = useState('')
  const refresh = () => workflowApi.aiActivity().then(setItems).catch(e => setError(String(e)))
  useEffect(() => { refresh() }, [])
  return <section className="settings-card space-y-3">
    <div className="flex justify-between gap-3"><h3 className="font-semibold">AI activity</h3><button className="text-info" onClick={refresh}>Refresh</button></div>
    <p className="text-sm text-ink-2">The last 300 provider requests. Email content, prompts, replies, and API keys are never stored in this history.</p>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {!items.length && <p className="text-sm text-ink-2">No AI requests recorded.</p>}
    <div className="max-h-72 overflow-auto space-y-2">{items.map(i => <div key={i.id} className="rounded-xl border border-line p-3 text-sm"><strong>{i.feature}</strong><p>{i.provider} · {i.model} · {i.status}</p><p className="text-ink-2">{new Date(i.at).toLocaleString()} · {i.characters.toLocaleString()} characters sent</p></div>)}</div>
    {!!items.length && <button className="text-danger" onClick={() => workflowApi.clearAiActivity().then(refresh).catch(e => setError(String(e)))}>Clear history</button>}
  </section>
}

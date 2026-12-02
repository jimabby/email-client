import { useEffect, useState } from 'react'
import { workflowApi } from '../api/client'
export function ConnectionSettings() {
  const [current, setCurrent] = useState<any>(null); const [url, setUrl] = useState(''); const [code, setCode] = useState(''); const [token, setToken] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState('')
  useEffect(() => { workflowApi.connection().then(c => { setCurrent(c); setUrl(c.url) }).catch(() => {}) }, [])
  if (!current?.available) return null
  const change = async (local: boolean) => { setBusy(true); setError(''); try { if (local) await workflowApi.disconnect(); else await workflowApi.connect({ url, code, token }); location.reload() } catch (e) { setError(String(e)); setBusy(false) } }
  return <section className="settings-card space-y-3 mt-5">
    <h3 className="font-semibold">Server connection</h3>
    <p className="text-sm text-ink-2">{current.mode === 'remote' ? `Connected to ${current.url} · ${current.scope} access` : 'Using this computer’s mail server'}</p>
    <p className="text-sm text-ink-2">Pair with an always-on server to share mail across devices. Drafts and queued actions stay separate for each connection. Finish unsaved edits before switching.</p>
    <label className="block text-sm">Server address<input className="field w-full mt-1" placeholder="https://mail.example.com" value={url} onChange={e => setUrl(e.target.value)} /></label>
    <label className="block text-sm">Pairing code<input className="field w-full mt-1" autoComplete="off" value={code} onChange={e => setCode(e.target.value)} /></label>
    <details><summary className="text-sm cursor-pointer">Use a device token instead</summary><input aria-label="Device token" type="password" autoComplete="off" className="field w-full mt-2" value={token} onChange={e => setToken(e.target.value)} /></details>
    {error && <p role="alert" className="text-danger text-sm">{error}</p>}
    <div className="flex gap-3"><button type="button" className="btn-primary px-4 py-2" disabled={busy || !url || (!code && !token)} onClick={() => change(false)}>{busy ? 'Connecting…' : 'Connect and reload'}</button>{current.mode === 'remote' && <button type="button" disabled={busy} onClick={() => change(true)}>Use local server</button>}</div>
  </section>
}

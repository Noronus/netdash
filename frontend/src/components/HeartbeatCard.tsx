import React, { useCallback, useEffect, useState } from 'react'
import { Check, Copy, HeartPulse, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { Full } from '../api'
import { xget, xpost, xsum } from '../x'
import { ago, dur } from '../format'
import { Badge, Card } from './ui'
import './health.css'

type Check = {
  id: number; name: string; token: string; period_s: number; grace_s: number; last_ping: number | null
  status: 'ok' | 'late' | 'fail' | 'new'; path: string; pings: { t: number; status: string; body: string }[]
}
type Cert = { host: string; days: number | null; not_after: number | null; error: string | null }

const TONE: Record<string, 'ok' | 'warn' | 'bad' | undefined> = { ok: 'ok', late: 'warn', fail: 'bad', new: undefined }
const LABEL: Record<string, string> = { ok: 'OK', late: 'Late', fail: 'Failed', new: 'Waiting' }

function Copy1({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <button title="Copy" onClick={() => {
      const fin = () => { setDone(true); setTimeout(() => setDone(false), 1500) }
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(fin, () => {})
    }}>{done ? <Check size={13} /> : <Copy size={13} />}</button>
  )
}

function CurlLine({ cmd }: { cmd: string }) {
  return <div className="hb-curl"><code title={cmd}>{cmd}</code><Copy1 text={cmd} /></div>
}

export function CertRing({ c }: { c: Cert }) {
  const R = 30, C = 2 * Math.PI * R
  const d = c.days
  const t = d == null ? 'err' : d < 7 ? 'bad' : d < 30 ? 'warn' : 'ok'
  const frac = d == null ? 0 : Math.max(0.02, Math.min(1, d / 90))
  return (
    <div className={'hb-ring ' + t} title={c.error || (c.not_after ? 'Expires ' + new Date(c.not_after * 1000).toLocaleDateString('en-GB') : '')}>
      <svg width="76" height="76" viewBox="0 0 76 76" role="img" aria-label={`${c.host}: ${d == null ? 'unreachable' : d + ' days left'}`}>
        <circle className="trk" cx="38" cy="38" r={R} fill="none" strokeWidth="6" />
        <circle className="arc" cx="38" cy="38" r={R} fill="none" strokeWidth="6" strokeLinecap="round"
          strokeDasharray={C} strokeDashoffset={C * (1 - frac)} transform="rotate(-90 38 38)" />
        <text x="38" y={d == null ? 43 : 40} textAnchor="middle">{d == null ? '?' : Math.max(d, 0)}</text>
        {d != null && <text className="u" x="38" y="52" textAnchor="middle">days</text>}
      </svg>
      <span className="hb-meta hn" style={{ maxWidth: 104 }}>{c.host}</span>
    </div>
  )
}

function Editor({ c, onClose, onSaved }: { c: Check | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(c?.name || '')
  const [per, setPer] = useState(String(c ? c.period_s / 60 : 60))
  const [grace, setGrace] = useState(String(c ? c.grace_s / 60 : 10))
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true); setErr('')
    try {
      const body = { name, period_s: Math.round(parseFloat(per) * 60), grace_s: Math.round(parseFloat(grace) * 60) }
      await xpost('heartbeat', c ? 'update' : 'create', c ? { ...body, id: c.id } : body)
      onSaved(); onClose()
    } catch (e: any) { setErr(String(e?.message || e)) } finally { setBusy(false) }
  }
  return (
    <div className="modal-wrap" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: 0 }}>{c ? 'Edit check' : 'New check'}</h3>
        <div className="hb-form">
          <label className="dlabel">Name
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly backup" autoFocus />
          </label>
          <div className="two">
            <label className="dlabel">Expected every (minutes)
              <input className="input" type="number" min={1} value={per} onChange={(e) => setPer(e.target.value)} />
            </label>
            <label className="dlabel">Grace (minutes)
              <input className="input" type="number" min={0} value={grace} onChange={(e) => setGrace(e.target.value)} />
            </label>
          </div>
          {err && <div style={{ color: 'var(--bad)', fontSize: 12.5 }}>{err}</div>}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn ghost" onClick={onClose}>Cancel</button>
            <button className="btn primary" disabled={busy || !name.trim()} onClick={save}>Save</button>
          </div>
        </div>
      </div>
    </div>
  )
}

export default function HeartbeatCard({ full }: { full: Full }) {
  const [checks, setChecks] = useState<Check[] | null>(null)
  const [certs, setCerts] = useState<Cert[]>([])
  const [edit, setEdit] = useState<Check | null | undefined>(undefined)   // undefined: closed, null: new
  const [err, setErr] = useState('')
  const sum = xsum<any>(full, 'heartbeat')
  const sig = JSON.stringify(sum)
  const load = useCallback(() => {
    xget<{ checks: Check[] }>('heartbeat', 'list').then((r) => { setChecks(r.checks); setErr('') }, (e) => setErr(String(e?.message || e)))
    xget<{ certs: Cert[] }>('heartbeat', 'certs').then((r) => setCerts(r.certs), () => {})
  }, [])
  useEffect(() => { load() }, [load, sig])
  useEffect(() => { const t = setInterval(load, 30000); return () => clearInterval(t) }, [load])

  const origin = location.origin
  const remove = async (c: Check) => {
    if (!confirm(`Delete check "${c.name}"?`)) return
    await xpost('heartbeat', 'delete', { id: c.id }).catch((e) => setErr(String(e?.message || e)))
    load()
  }

  return (
    <>
      <Card title="Heartbeats" icon={<HeartPulse size={16} />}
        act={<button className="btn sm" onClick={() => setEdit(null)}><Plus size={14} /> New check</button>}>
        {err && <div className="dim" style={{ color: 'var(--bad)', marginBottom: 8 }}>{err}</div>}
        {checks && checks.length === 0 && <div className="empty">No checks yet. Create one and add the curl line to the end of a cron job.</div>}
        <div className="hb-grid">
          {(checks || []).map((c) => (
            <div key={c.id} className={'hb-tile ' + c.status}>
              <div className="row">
                <h4 style={{ flex: 1 }} title={c.name}>{c.name}</h4>
                <Badge t={TONE[c.status]}>{LABEL[c.status]}</Badge>
                <button className="btn ghost sm" title="Edit" onClick={() => setEdit(c)}><Pencil size={13} /></button>
                <button className="btn ghost sm" title="Delete" onClick={() => remove(c)}><Trash2 size={13} /></button>
              </div>
              <div className="hb-meta">
                {c.last_ping ? `last ping ${ago(c.last_ping)}` : 'no ping yet'} · every {dur(c.period_s)} + {dur(c.grace_s)} grace
              </div>
              {c.pings[0]?.body && <pre className="hb-log" title="Log of the last ping">{c.pings[0].body}</pre>}
              <CurlLine cmd={`curl -fsS -m 10 ${origin}${c.path}`} />
              <CurlLine cmd={`curl -fsS -m 10 ${origin}${c.path}/fail`} />
            </div>
          ))}
        </div>
      </Card>
      <Card title="Certificates" icon={<ShieldCheck size={16} />} className="hb-cert-card" style={{ marginTop: 16 }}
        act={<span>amber under 30 days, red under 7</span>}>
        {certs.length === 0 ? <div className="empty">No certificates read yet (checked every 6 h).</div> : (
          <div className="hb-certs">{certs.map((c) => <CertRing key={c.host} c={c} />)}</div>
        )}
      </Card>
      {edit !== undefined && <Editor c={edit} onClose={() => setEdit(undefined)} onSaved={load} />}
    </>
  )
}

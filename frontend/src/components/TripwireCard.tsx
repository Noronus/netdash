import { useEffect, useState } from 'react'
import { Bell, Settings2, ShieldAlert, ShieldCheck, ShieldOff, X } from 'lucide-react'
import type { Full } from '../api'
import { xget, xpost, xsum } from '../x'
import { ago, dateTime } from '../format'
import { Card } from './ui'
import './verify.css'

type Hit = { t: number; src: string; mac?: string | null; device?: string | null; dst: string; port: number }
type Status = {
  settings: { enabled: boolean; ports: number[]; ifaces: string[] }
  bound: { ip: string; port: number }[]; errors: { ip: string; port: number; error: string }[]
  hits: Hit[]; interfaces?: { device: string; ips: string[] }[]
}
type Sum = { enabled: boolean; armed: number; hits_24h: number; last_hit: { t: number; src: string; device?: string | null; port: number } | null }

/** honeypot tripwire tile (backend/feat_tripwire.py): grey off, green armed, red after a hit within 24 h */
export default function TripwireCard({ full }: { full: Full }) {
  const sum = xsum<Sum>(full, 'tripwire')
  const [open, setOpen] = useState(false)
  const [st, setSt] = useState<Status | null>(null)
  const load = () => xget<Status>('tripwire', 'status').then(setSt).catch(() => {})
  useEffect(() => { load() }, [sum?.hits_24h, sum?.armed])
  if (!sum) return null
  const hit = sum.hits_24h > 0 && sum.last_hit && Date.now() / 1000 - sum.last_hit.t < 86400
  const cls = hit ? 'hit' : sum.enabled && sum.armed > 0 ? 'armed' : ''
  const Icon = hit ? ShieldAlert : cls === 'armed' ? ShieldCheck : ShieldOff
  return (
    <Card title="Tripwire" icon={<Bell size={16} />}
      act={<button className="btn sm ghost" onClick={() => setOpen(true)}><Settings2 size={14} />Settings</button>}>
      <div className="tw-tile">
        <div className={'tw-state ' + cls}>
          <Icon size={26} />
          <div>
            {hit && sum.last_hit ? <>
              <b>{sum.last_hit.device || sum.last_hit.src} touched port {sum.last_hit.port}</b>
              <small>{ago(sum.last_hit.t)}, {sum.hits_24h} hit{sum.hits_24h === 1 ? '' : 's'} in 24 h</small>
            </> : cls === 'armed' ? <>
              <b>Armed</b><small>{sum.armed} listener{sum.armed === 1 ? '' : 's'}, no hits in 24 h</small>
            </> : <>
              <b>Disarmed</b><small>{sum.enabled ? 'Enabled, but no port could be bound' : 'Fake services are off'}</small>
            </>}
          </div>
        </div>
        {st && st.hits.length > 0 && (
          <div className="tw-hits">
            {st.hits.slice(0, 5).map((h, i) => <HitRow key={i} h={h} />)}
          </div>
        )}
      </div>
      {open && <Dialog full={full} st={st} onClose={() => setOpen(false)} onSaved={setSt} reload={load} />}
    </Card>
  )
}

function HitRow({ h }: { h: Hit }) {
  return (
    <div title={dateTime(h.t)}>
      <span className="muted">{ago(h.t)}</span>
      <span>{h.device || h.src}</span>
      <span className="mono">{h.dst}:{h.port}</span>
    </div>
  )
}

function Dialog({ full, st, onClose, onSaved, reload }: { full: Full; st: Status | null; onClose: () => void; onSaved: (s: Status) => void; reload: () => void }) {
  const s0 = st?.settings
  const [enabled, setEnabled] = useState(!!s0?.enabled)
  const [ports, setPorts] = useState((s0?.ports || [2323, 3389, 5900, 8291]).join(', '))
  const [ifs, setIfs] = useState<string[]>(s0?.ifaces || [])
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [])
  const internal = full.interfaces.filter((i) => (i.kind === 'net' || i.kind === 'vlan') && !i.wan && i.nets.length > 0)
  const save = () => {
    setBusy(true); setErr('')
    const list = ports.split(/[\s,;]+/).filter(Boolean).map(Number)
    xpost<Status>('tripwire', 'settings', { enabled, ports: list, ifaces: ifs })
      .then((r) => { onSaved(r); onClose() })
      .catch((e) => { setErr(e.message); reload() })
      .finally(() => setBusy(false))
  }
  const clear = () => xpost('tripwire', 'clear').then(reload)
  const toggle = (d: string) => setIfs((c) => c.includes(d) ? c.filter((x) => x !== d) : [...c, d])
  return (
    <div className="modal-wrap" onClick={onClose}>
      <div className="modal" style={{ width: 'min(560px, 100%)', maxHeight: '88vh', overflow: 'auto' }} onClick={(e) => e.stopPropagation()}>
        <div className="row"><h3 style={{ margin: 0 }}>Tripwire settings</h3><button className="btn ghost sm" style={{ marginLeft: 'auto' }} onClick={onClose}><X size={14} /></button></div>
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          Opens fake TCP ports on internal addresses. Anything that connects is logged and raises an alert; nothing is ever sent back.
        </p>
        <label className="row" style={{ gap: 10 }}>
          <button className={'switch' + (enabled ? ' on' : '')} onClick={() => setEnabled(!enabled)} aria-pressed={enabled} aria-label="Enable tripwire"><i /></button>
          <span>{enabled ? 'Enabled' : 'Disabled'}</span>
        </label>
        <label className="form" style={{ display: 'grid', gap: 4 }}>
          <span className="muted" style={{ fontSize: 12.5 }}>Ports (max 10, comma separated)</span>
          <input className="input" value={ports} onChange={(e) => setPorts(e.target.value)} />
        </label>
        <div style={{ display: 'grid', gap: 4 }}>
          <span className="muted" style={{ fontSize: 12.5 }}>Interfaces (none ticked = all internal)</span>
          <div className="tw-checks">
            {internal.map((i) => (
              <label key={i.device}><input type="checkbox" checked={ifs.includes(i.netif)} onChange={() => toggle(i.netif)} />{i.descr}</label>
            ))}
          </div>
        </div>
        {st && st.errors.length > 0 && <div className="tw-err">Not bound: {st.errors.map((e) => `${e.ip}:${e.port} (${e.error})`).join(', ')}</div>}
        {err && <div className="tw-err" style={{ color: 'var(--bad)' }}>{err}</div>}
        <div className="row"><button className="btn primary" disabled={busy} onClick={save}>Apply</button><button className="btn ghost" onClick={onClose}>Cancel</button></div>
        <div className="row" style={{ marginTop: 6 }}><b style={{ fontSize: 13 }}>Hits</b>
          {st && st.hits.length > 0 && <button className="btn ghost sm" style={{ marginLeft: 'auto' }} onClick={clear}>Clear</button>}</div>
        <div className="tw-hits">
          {(st?.hits || []).map((h, i) => <HitRow key={i} h={h} />)}
          {(!st || st.hits.length === 0) && <div className="empty" style={{ padding: 12 }}>No hits yet.</div>}
        </div>
      </div>
    </div>
  )
}

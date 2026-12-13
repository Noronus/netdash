import React, { useEffect, useState } from 'react'
import { Activity } from 'lucide-react'
import { Full } from '../api'
import { xget } from '../x'
import { dateTime, ms, pct } from '../format'
import { Card } from './ui'
import './health.css'

type Res = { t: number | null; ok: boolean; ms: number; errors: string[] }
type Ep = { key: string; name: string; group: string; results: Res[]; p50: number | null; p95: number | null; uptime: number | null }

function Bar({ ep }: { ep: Ep }) {
  const [hover, setHover] = useState<number | null>(null)
  const slots: (Res | null)[] = Array.from({ length: 90 }, (_, i) => ep.results[i - (90 - ep.results.length)] || null)
  const r = hover != null ? slots[hover] : null
  return (
    <div className="up-bar" onMouseLeave={() => setHover(null)}>
      {slots.map((s, i) => (
        <i key={i} className={s ? (s.ok ? 'ok' : 'bad') : ''} onMouseEnter={() => setHover(i)} />
      ))}
      {r && hover != null && (
        <div className="up-tip" style={{ left: `${Math.min(88, Math.max(12, ((hover + 0.5) / 90) * 100))}%` }}>
          <div>{dateTime(r.t)} · {r.ok ? ms(r.ms) : 'failed'}</div>
          {r.errors.length > 0 && <div className="e">{r.errors.join('; ')}</div>}
        </div>
      )}
    </div>
  )
}

export default function UptimeStrips({ full }: { full: Full }) {
  const [eps, setEps] = useState<Ep[] | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    const load = () => xget<{ endpoints: Ep[] }>('uptime', 'strips').then((r) => { setEps(r.endpoints); setErr('') }, (e) => setErr(String(e?.message || e)))
    load()
    const t = setInterval(load, 30000)
    return () => clearInterval(t)
  }, [])
  const groups = new Map<string, Ep[]>()
  for (const e of eps || []) groups.set(e.group || 'Other', [...(groups.get(e.group || 'Other') || []), e])
  return (
    <Card title="Uptime" icon={<Activity size={16} />} act={<span>last 90 checks</span>}>
      {err && <div className="empty">{err}</div>}
      {eps && eps.length === 0 && <div className="empty">No Gatus endpoints.</div>}
      {[...groups.entries()].map(([g, list]) => (
        <div key={g}>
          <div className="up-group">{g}</div>
          {list.map((e) => (
            <div className="up-row" key={e.key}>
              <span className="up-name" title={e.name}>{e.name}</span>
              <Bar ep={e} />
              <span className="up-stat">{pct(e.uptime, 1)} · p50 {ms(e.p50)} · p95 {ms(e.p95)}</span>
            </div>
          ))}
        </div>
      ))}
    </Card>
  )
}

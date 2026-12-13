import React, { useEffect, useState } from 'react'
import { Full } from '../api'
import { xget } from '../x'
import { bytes, pct } from '../format'
import './notify.css'

type Pool = { name: string; size: number; used: number; history: [number, number][]; slope_per_day: number | null; days_to_full: number | null }

function Chart({ p }: { p: Pool }) {
  const W = 200, H = 64
  const h = p.history.length ? p.history : [[Date.now() / 1000, p.used] as [number, number]]
  const t0 = h[0][0]
  const t1 = h[h.length - 1][0]
  const fcDays = p.days_to_full != null ? Math.min(p.days_to_full, 90) : 0
  const tEnd = Math.max(t1 + fcDays * 86400, t1 + 86400)
  const span = Math.max(tEnd - t0, 86400)
  const x = (t: number) => ((t - t0) / span) * W
  const y = (v: number) => H - 2 - Math.min(1, v / p.size) * (H - 4)
  const line = h.map((q, i) => (i ? 'L' : 'M') + x(q[0]).toFixed(1) + ' ' + y(q[1]).toFixed(1)).join(' ')
  const last = h[h.length - 1]
  const fc = p.slope_per_day && p.slope_per_day > 0
    ? `M${x(last[0]).toFixed(1)} ${y(last[1]).toFixed(1)} L${x(tEnd).toFixed(1)} ${y(Math.min(p.size, last[1] + p.slope_per_day * ((tEnd - last[0]) / 86400))).toFixed(1)}`
    : ''
  return (
    <svg className="pf-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Usage history of ${p.name}`}>
      <line className="cap" x1={0} x2={W} y1={y(p.size)} y2={y(p.size)} />
      <path className="area" d={line + ` L${x(last[0]).toFixed(1)} ${H} L0 ${H} Z`} />
      <path className="line" d={line} />
      {fc && <path className="fc" d={fc} />}
    </svg>
  )
}

export default function PoolForecast({ full }: { full: Full }) {
  const [pools, setPools] = useState<Pool[] | null>(null)
  const n = full.unraid?.pools?.length || 0
  useEffect(() => {
    const load = () => xget<{ pools: Pool[] }>('notify', 'pools').then((r) => setPools(r.pools)).catch(() => setPools([]))
    load()
    const id = setInterval(load, 300000)
    return () => clearInterval(id)
  }, [n])
  if (!pools || !pools.length) return <div className="dim">Usage history builds up daily, so the forecast appears after a few days.</div>
  return (
    <div className="pf-list">
      {pools.map((p) => {
        const u = (100 * p.used) / p.size
        const d = p.days_to_full
        const cls = u >= 95 || (d != null && d < 14) ? 'bad' : u >= 90 || (d != null && d < 30) ? 'warn' : ''
        return (
          <div className="pf-item" key={p.name}>
            <div className="pf-head"><b>{p.name}</b><span className="dim">{bytes(p.used)} of {bytes(p.size)} · {pct(u)}</span></div>
            <Chart p={p} />
            <div className={'pf-foot ' + cls}>
              {d != null ? `full in ~${d} days` : p.history.length < 3 ? 'Collecting history' : 'Not growing'}
              {p.slope_per_day != null && p.slope_per_day > 0 ? ` · +${bytes(p.slope_per_day)}/day` : ''}
            </div>
          </div>
        )
      })}
    </div>
  )
}

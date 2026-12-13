import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { xget } from '../x'
import { bytes } from '../format'
import './kiosk.css'

type Hourly = { cur: number[]; avg: number[] | null; t: number }

const HOUR = 3600

/** bytes per local clock hour (0..23) over the 24 h up to the current hour */
function last24(rows: [number, number][], now: number) {
  const end = Math.floor(now / HOUR) * HOUR
  const cur = new Array(24).fill(0)
  for (const [t, v] of rows) if (t > end - 24 * HOUR && t <= end) cur[new Date(t * 1000).getHours()] += v
  return cur
}

async function load(mac?: string): Promise<Hourly> {
  const now = Math.floor(Date.now() / 1000)
  if (!mac) {
    const [p, h] = await Promise.all([
      xget<{ rows: { t: number; rx: number; tx: number }[] }>('wanhist', 'periods', { unit: 'hour' }),
      xget<{ total: number[][] }>('wanhist', 'heatmap', { days: 7 }).catch(() => null),
    ])
    const cur = last24(p.rows.map((r) => [r.t, r.rx + r.tx]), now)
    const avg = h && h.total.length ? new Array(24).fill(0).map((_, i) => h.total.reduce((a, d) => a + (d[i] || 0), 0) / h.total.length) : null
    return { cur, avg, t: now }
  }
  const [d, hm] = await Promise.all([
    api<{ hours: { hour: number; up: number; down: number }[] }>('/api/device/' + mac),
    xget<{ t0: number; devices: { mac: string; cells: number[] }[] }>('heat', 'devices', { days: 7, limit: 100 }).catch(() => null),
  ])
  const cur = last24(d.hours.map((h) => [h.hour, h.up + h.down]), now)
  let avg: number[] | null = null
  const row = hm?.devices.find((x) => x.mac === mac)
  if (hm && row) {
    avg = new Array(24).fill(0)
    const days = Math.max(1, row.cells.length / 24)
    row.cells.forEach((v, i) => { avg![new Date((hm.t0 + i * HOUR) * 1000).getHours()] += v / days })
  }
  return { cur, avg, t: now }
}

const P = (r: number, a: number): [number, number] => [Math.sin(a) * r, -Math.cos(a) * r]

function seg(r0: number, r1: number, h: number) {
  const a0 = (h / 24) * 2 * Math.PI + 0.012, a1 = ((h + 1) / 24) * 2 * Math.PI - 0.012
  const [x0, y0] = P(r1, a0), [x1, y1] = P(r1, a1), [x2, y2] = P(r0, a1), [x3, y3] = P(r0, a0)
  return `M${x0} ${y0} A${r1} ${r1} 0 0 1 ${x1} ${y1} L${x2} ${y2} A${r0} ${r0} 0 0 0 ${x3} ${y3} Z`
}

export default function ActivityClock({ mac }: { mac?: string }) {
  const [data, setData] = useState<Hourly | null>(null)
  const [err, setErr] = useState('')
  const [hot, setHot] = useState<number | null>(null)
  useEffect(() => {
    let live = true
    const run = () => load(mac).then((d) => { if (live) { setData(d); setErr('') } }).catch((e) => live && setErr(String(e.message || e)))
    setData(null)
    run()
    const id = setInterval(run, 120000)
    return () => { live = false; clearInterval(id) }
  }, [mac])
  const nowH = new Date().getHours()
  const max = useMemo(() => Math.max(1, ...(data?.cur || [0]), ...(data?.avg || [0])), [data])
  const R0 = 34, R1 = 92
  const len = (v: number) => R0 + (R1 - R0) * Math.sqrt(v / max)
  if (err) return <div className="kc-empty">No hourly data: {err}</div>
  const shown = hot ?? nowH
  return (
    <div className="kc">
      <svg viewBox="-110 -110 220 220" className="kc-svg" role="img" aria-label="Traffic per hour over the last 24 hours">
        <circle r={R1} className="kc-ring" />
        <circle r={R0} className="kc-ring" />
        {[0, 6, 12, 18].map((h) => {
          const [x, y] = P(R1 + 9, (h / 24) * 2 * Math.PI)
          return <text key={h} x={x} y={y} className="kc-lbl" textAnchor="middle" dominantBaseline="central">{String(h).padStart(2, '0')}</text>
        })}
        {Array.from({ length: 24 }, (_, h) => {
          const v = data?.cur[h] || 0
          return (
            <g key={h} onMouseEnter={() => setHot(h)} onMouseLeave={() => setHot(null)}>
              <path d={seg(R0, R1, h)} className="kc-bg" />
              <path d={seg(R0, len(v), h)} className={'kc-seg' + (h === nowH ? ' now' : '')} />
              <title>{String(h).padStart(2, '0') + ':00  ' + bytes(v) + (data?.avg ? '  (7-day avg ' + bytes(data.avg[h]) + ')' : '')}</title>
            </g>
          )
        })}
        {data?.avg && (
          <polygon className="kc-avg" points={Array.from({ length: 24 }, (_, h) => {
            const a = ((h + 0.5) / 24) * 2 * Math.PI
            return P(len(data.avg![h]), a).map((n) => n.toFixed(1)).join(',')
          }).join(' ')} />
        )}
        <text y="-6" textAnchor="middle" className="kc-hour">{String(shown).padStart(2, '0') + ':00'}</text>
        <text y="10" textAnchor="middle" className="kc-val">{data ? bytes(data.cur[shown]) : '…'}</text>
      </svg>
      <div className="kc-legend">
        <span><i className="kc-sw" /> last 24 h</span>
        {data?.avg ? <span><i className="kc-sw avg" /> 7-day average</span> : <span className="muted">{mac ? 'No 7-day average for this device' : ''}</span>}
      </div>
    </div>
  )
}

import React, { useEffect, useState } from 'react'
import { xget } from '../x'
import { day } from '../format'
import './notify.css'

type PortFl = { port: string; events: [number, number][]; up: boolean | null; flaps: number }
type Resp = { days: number; t: number; ports: PortFl[] }

export default function LinkFlaps() {
  const [r, setR] = useState<Resp | null>(null)
  useEffect(() => {
    const load = () => xget<Resp>('notify', 'flaps', { days: 7 }).then(setR).catch(() => {})
    load()
    const id = setInterval(load, 60000)
    return () => clearInterval(id)
  }, [])
  if (!r) return <div className="dim">Loading…</div>
  if (!r.ports.length) return <div className="dim">No link changes in the last {r.days} days.</div>
  const span = r.days * 86400
  const t0 = r.t - span
  const W = 1000
  const x = (t: number) => ((t - t0) / span) * W
  return (
    <div>
      <div className="lf-axis"><span /><div><span>{day(t0)}</span><span>{day(r.t - span / 2)}</span><span>now</span></div><span /></div>
      {r.ports.map((p) => {
        // state before the first event is the opposite of what the first event switched to
        const segs: { a: number; b: number; up: boolean }[] = []
        let cur = p.events.length ? !p.events[0][1] : !!p.up
        let from = t0
        for (const [t, up] of p.events) {
          segs.push({ a: from, b: t, up: cur })
          from = t
          cur = !!up
        }
        segs.push({ a: from, b: r.t, up: cur })
        return (
          <div className="lf-row" key={p.port}>
            <span className="lf-name" title={p.port}>{p.port}</span>
            <svg className="lf-bar" viewBox={`0 0 ${W} 14`} preserveAspectRatio="none" role="img" aria-label={`Link history of ${p.port}`}>
              {segs.map((s, i) => <rect key={i} className={s.up ? 'up' : 'dn'} x={x(s.a)} width={Math.max(x(s.b) - x(s.a), s.up ? 0 : 3)} y={0} height={14} />)}
            </svg>
            <span className="lf-n" title="link changes">{p.flaps}×</span>
          </div>
        )
      })}
    </div>
  )
}

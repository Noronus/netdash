import React, { useEffect, useMemo, useState } from 'react'
import { Full } from '../api'
import { openDevice } from '../App'
import { xget } from '../x'
import { bytes } from '../format'
import { Card } from './ui'
import './kiosk.css'

type Heat = { t0: number; hours: number; max: number; devices: { mac: string; total: number; cells: number[] }[] }

const LABEL_W = 150, CELL = 5, ROW = 17

export default function DeviceHeatmap({ full }: { full: Full }) {
  const [d0, setD] = useState<Heat | null>(null)
  const [err, setErr] = useState('')
  const [tip, setTip] = useState('')
  useEffect(() => {
    let live = true
    const run = () => xget<Heat>('heat', 'devices', { days: 7, limit: 25 }).then((r) => live && (setD(r), setErr(''))).catch((e) => live && setErr(String(e.message || e)))
    run()
    const id = setInterval(run, 60000)
    return () => { live = false; clearInterval(id) }
  }, [])
  const names = useMemo(() => new Map(full.devices.map((x) => [x.mac, x.name || x.mac])), [full.devices])
  if (err) return <Card title="Devices by hour (7 days)"><div className="dh-empty">Heatmap unavailable: {err}</div></Card>
  const wanSide = new Set(full.devices.filter((x) => x.wan_side).map((x) => x.mac))
  const T = 'Devices by hour (7 days)'
  if (!d0) return <Card title={T}><div className="dh-empty">Loading…</div></Card>
  const d = { ...d0, devices: d0.devices.filter((r) => !wanSide.has(r.mac)) }
  if (!d.devices.length) return <Card title={T}><div className="dh-empty">No traffic recorded yet.</div></Card>
  const w = LABEL_W + d.hours * CELL
  const days = d.hours / 24
  // log scale so a few huge hours do not wash out the rest
  const lvl = (v: number) => (v <= 0 || d.max <= 0 ? 0 : Math.min(1, Math.log10(1 + v) / Math.log10(1 + d.max)))
  const ts = (i: number) => new Date((d.t0 + i * 3600) * 1000)
  const body = (
    <div className="dh">
      <div className="dh-scroll">
        <svg width={w} height={d.devices.length * ROW + 18} className="dh-svg" onMouseLeave={() => setTip('')}>
          {Array.from({ length: d.hours }, (_, i) => i).filter((i) => ts(i).getHours() === 0).map((i) => (
            <text key={i} x={LABEL_W + i * CELL} y={10} className="dh-day">{ts(i).toLocaleDateString('en-GB', { weekday: 'short' })}</text>
          ))}
          {d.devices.map((r, y) => (
            <g key={r.mac} className="dh-row" transform={`translate(0 ${18 + y * ROW})`} onClick={() => openDevice(r.mac)}>
              <rect x="0" y="0" width={w} height={ROW} className="dh-hit" />
              <text x="0" y={ROW - 5} className="dh-name">{(names.get(r.mac) || r.mac).slice(0, 22)}</text>
              {r.cells.map((v, i) => (
                <rect key={i} x={LABEL_W + i * CELL} y="1" width={CELL - 0.6} height={ROW - 2}
                  className="dh-cell" style={{ opacity: v > 0 ? 0.12 + 0.88 * lvl(v) : 0.05 }}
                  onMouseEnter={() => setTip((names.get(r.mac) || r.mac) + ', ' + ts(i).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) + ': ' + bytes(v))} />
              ))}
            </g>
          ))}
        </svg>
      </div>
      <div className="dh-foot">{tip || 'Top ' + d.devices.length + ' devices by traffic, last ' + days + ' days. Click a row to open the device.'}</div>
    </div>
  )
  return <Card title={T}>{body}</Card>
}

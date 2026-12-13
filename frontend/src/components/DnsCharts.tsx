import React, { useState } from 'react'
import { num, pct } from '../format'

export type ClientRef = { key: string; label: string; sub?: string; mac?: string }

const CLIENT_COLORS = ['#7aa2ff', '#a78bfa', '#2ec4a9', '#f5a524', '#ff7eb6', '#6fd3ff', '#c3e88d', '#ffb86c', '#9aa3b4']

/** Sankey-style flow: clients -> AdGuard -> outcome (blocked, cache, upstreams) */
export function DnsFlowChart({ clients, outcomes, total, onClient }: {
  clients: (ClientRef & { n: number })[]
  outcomes: { label: string; n: number; color: string; sub?: string }[]
  total: number
  onClient?: (c: ClientRef) => void
}) {
  const [hover, setHover] = useState<string | null>(null)
  const W = 1000, H = 360, padY = 10, nodeW = 14, gap = 8
  if (!total) return <div className="empty">Noch keine Daten</div>
  const colX = [230, 470, 690]
  const minH = 18
  const stack = <T extends { n: number }>(items: T[]) => {
    // every node gets at least minH so labels never overlap, the rest is shared by count
    const avail = H - 2 * padY - gap * Math.max(items.length - 1, 0) - minH * items.length
    const sum = items.reduce((a, i) => a + i.n, 0) || 1
    let y = padY
    return items.map((it) => {
      const h = minH + (it.n / sum) * avail
      const r = { ...it, y, h }
      y += h + gap
      return r
    })
  }
  const L = stack(clients)
  const R = stack(outcomes)
  const midH = H - 2 * padY
  const band = (x0: number, y0: number, h0: number, x1: number, y1: number, h1: number) => {
    const cx = (x0 + x1) / 2
    return `M${x0},${y0} C${cx},${y0} ${cx},${y1} ${x1},${y1} L${x1},${y1 + h1} C${cx},${y1 + h1} ${cx},${y0 + h0} ${x0},${y0 + h0} Z`
  }
  const line = (x0: number, y0: number, x1: number, y1: number) => {
    const cx = (x0 + x1) / 2
    return `M${x0},${y0} C${cx},${y0} ${cx},${y1} ${x1},${y1}`
  }
  // left links land on the AdGuard node in order, scaled to its height
  const lsum = L.reduce((a, c) => a + c.n, 0) || 1
  const rsum = R.reduce((a, c) => a + c.n, 0) || 1
  let ly = padY, ry = padY
  return (
    <div className="dnsflow" style={{ position: 'relative' }}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
        {L.map((c, i) => {
          const th = (c.n / lsum) * midH
          const y1 = ly
          ly += th
          const col = CLIENT_COLORS[i % CLIENT_COLORS.length]
          const dim = hover && hover !== c.key
          return (
            <g key={c.key} onMouseEnter={() => setHover(c.key)} onMouseLeave={() => setHover(null)}
              onClick={() => onClient?.(c)} style={{ cursor: c.mac ? 'pointer' : undefined }}>
              <path d={band(colX[0] + nodeW, c.y, c.h, colX[1], y1, th)} fill={col} opacity={dim ? 0.08 : hover ? 0.45 : 0.22} />
              <path className="flow-dash" d={line(colX[0] + nodeW, c.y + c.h / 2, colX[1], y1 + th / 2)} stroke={col}
                strokeWidth={Math.max(1, Math.min(3, th / 6))} fill="none" opacity={dim ? 0.1 : 0.9}
                style={{ animationDuration: Math.max(0.6, 4 - 3 * (c.n / lsum) * 3) + 's' }} />
              <rect x={colX[0]} y={c.y} width={nodeW} height={c.h} rx={3} fill={col} />
              <text x={colX[0] - 8} y={c.y + c.h / 2} textAnchor="end" dominantBaseline="middle" className="flow-lbl">
                <tspan fontWeight={600}>{c.label.length > 24 ? c.label.slice(0, 23) + '…' : c.label}</tspan>
                <tspan className="flow-num" dx={6}>{num(c.n)}</tspan>
              </text>
            </g>
          )
        })}
        <rect x={colX[1]} y={padY} width={nodeW} height={midH} rx={3} fill="var(--violet)" />
        <text x={colX[1] + nodeW / 2} y={H / 2} textAnchor="middle" dominantBaseline="middle" className="flow-lbl flow-mid"
          transform={`rotate(-90 ${colX[1] + nodeW / 2} ${H / 2})`} dy={-16}>AdGuard · {num(total)}</text>
        {R.map((o) => {
          const th = (o.n / rsum) * midH
          const y0 = ry
          ry += th
          const dim = hover && hover !== 'o:' + o.label
          return (
            <g key={o.label} onMouseEnter={() => setHover('o:' + o.label)} onMouseLeave={() => setHover(null)}>
              <path d={band(colX[1] + nodeW, y0, th, colX[2], o.y, o.h)} fill={o.color} opacity={dim ? 0.08 : hover ? 0.5 : 0.25} />
              <path className="flow-dash" d={line(colX[1] + nodeW, y0 + th / 2, colX[2], o.y + o.h / 2)} stroke={o.color}
                strokeWidth={Math.max(1, Math.min(3, th / 6))} fill="none" opacity={dim ? 0.1 : 0.9} />
              <rect x={colX[2]} y={o.y} width={nodeW} height={o.h} rx={3} fill={o.color} />
              <text x={colX[2] + nodeW + 8} y={o.y + o.h / 2} dominantBaseline="middle" className="flow-lbl">
                <tspan fontWeight={600}>{o.label}</tspan>
                <tspan className="flow-num" dx={6}>{num(o.n)} · {pct((100 * o.n) / total, 1)}</tspan>
                {o.sub && <tspan className="flow-num" dx={6}>{o.sub}</tspan>}
              </text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}

/** clients x 24 hours, cell intensity = queries */
export function Heatmap({ hours, rows, fmtHour, onRow }: {
  hours: number[]; rows: { ref: ClientRef; v: number[] }[]; fmtHour: (t: number) => string; onRow?: (r: ClientRef) => void
}) {
  if (!rows.length) return <div className="empty">Noch keine Daten</div>
  const max = Math.max(1, ...rows.flatMap((r) => r.v))
  const lv = (v: number) => (v ? 0.12 + 0.88 * (Math.log1p(v) / Math.log1p(max)) : 0)
  return (
    <div className="heat">
      {rows.map((r) => (
        <div key={r.ref.key} className={'heat-row' + (r.ref.mac ? ' click' : '')} onClick={() => onRow?.(r.ref)}>
          <span className="heat-lbl ell" title={r.ref.label}>{r.ref.label}</span>
          {r.v.map((v, i) => (
            <span key={i} className="heat-cell" title={`${r.ref.label} · ${fmtHour(hours[i])} Uhr: ${num(v)} Anfragen`}
              style={{ background: v ? `color-mix(in srgb, var(--violet) ${Math.round(lv(v) * 100)}%, transparent)` : undefined }} />
          ))}
        </div>
      ))}
      <div className="heat-row heat-axis">
        <span className="heat-lbl" />
        {hours.map((h, i) => <span key={i} className="heat-cell">{i % 3 === 0 ? fmtHour(h).slice(0, 2) : ''}</span>)}
      </div>
    </div>
  )
}

/** horizontal bar list with share */
export function HBars({ rows, color = 'var(--accent)', total }: {
  rows: { label: React.ReactNode; n: number; sub?: React.ReactNode; color?: string; key?: string }[]; color?: string; total?: number
}) {
  if (!rows.length) return <div className="empty">Noch keine Daten</div>
  const max = Math.max(1, ...rows.map((r) => r.n))
  return (
    <div className="hbars">
      {rows.map((r, i) => (
        <div key={r.key || i} className="hbar">
          <div className="hbar-top"><span className="ell grow">{r.label}</span>{r.sub && <span className="dim">{r.sub}</span>}
            <span className="num">{num(r.n)}{total ? <span className="dim"> · {pct((100 * r.n) / total, 1)}</span> : null}</span></div>
          <div className="hbar-track"><div style={{ width: (100 * r.n) / max + '%', background: r.color || color }} /></div>
        </div>
      ))}
    </div>
  )
}

export function Legend({ parts, total }: { parts: { label: string; v: number; color: string }[]; total: number }) {
  return (
    <div className="col" style={{ gap: 4, fontSize: 12.5, minWidth: 0 }}>
      {parts.map((p) => (
        <div key={p.label} className="row" style={{ gap: 6 }}>
          <i style={{ width: 9, height: 9, borderRadius: 3, background: p.color, flex: 'none' }} />
          <span className="ell grow mono">{p.label}</span>
          <span className="num dim">{pct((100 * p.v) / Math.max(total, 1), 1)}</span>
        </div>
      ))}
    </div>
  )
}

export const PALETTE = CLIENT_COLORS

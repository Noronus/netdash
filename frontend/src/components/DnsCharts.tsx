import React, { useState } from 'react'
import { num, pct } from '../format'

export type ClientRef = { key: string; label: string; sub?: string; mac?: string }

const CLIENT_COLORS = ['#7aa2ff', '#a78bfa', '#2ec4a9', '#f5a524', '#ff7eb6', '#6fd3ff', '#c3e88d', '#ffb86c', '#9aa3b4']

export function Heatmap({ hours, rows, fmtHour, onRow }: {
  hours: number[]; rows: { ref: ClientRef; v: number[] }[]; fmtHour: (t: number) => string; onRow?: (r: ClientRef) => void
}) {
  if (!rows.length) return <div className="empty">No data yet</div>
  const max = Math.max(1, ...rows.flatMap((r) => r.v))
  const lv = (v: number) => (v ? 0.12 + 0.88 * (Math.log1p(v) / Math.log1p(max)) : 0)
  return (
    <div className="heat">
      {rows.map((r) => (
        <div key={r.ref.key} className={'heat-row' + (r.ref.mac ? ' click' : '')} onClick={() => onRow?.(r.ref)}>
          <span className="heat-lbl ell" title={r.ref.label}>{r.ref.label}</span>
          {r.v.map((v, i) => (
            <span key={i} className="heat-cell" title={`${r.ref.label} · ${fmtHour(hours[i])}: ${num(v)} queries`}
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
  if (!rows.length) return <div className="empty">No data yet</div>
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

import React, { useState } from 'react'
import './segrows.css'

export type Seg = { key: string; v: number; color: string; title?: string }
export type SegRow = { key: string; label: React.ReactNode; sub?: React.ReactNode; segs: Seg[]; onClick?: () => void }
export type SegLegend = { key: string; label: string; color: string; v?: number; onClick?: () => void }

/** one 100 % bar split into parts, with a legend below: replaces flow diagrams for "where does it go" */
export function ShareBar({ parts, fmt, onPart }: {
  parts: SegLegend[]; fmt: (v: number) => string; onPart?: (key: string) => void
}) {
  const total = parts.reduce((a, p) => a + (p.v || 0), 0)
  if (!total) return <div className="empty">No data yet</div>
  return (
    <div className="sbar">
      <div className="sbar-track">
        {parts.filter((p) => p.v).map((p) => (
          <div key={p.key} style={{ flexGrow: p.v, background: p.color }} title={`${p.label}: ${fmt(p.v!)} (${((100 * p.v!) / total).toFixed(1)} %)`}
            className={onPart ? 'click' : ''} onClick={() => onPart?.(p.key)} />
        ))}
      </div>
      <div className="sbar-legend">
        {parts.filter((p) => p.v).map((p) => (
          <div key={p.key} className={'sbar-item' + (onPart ? ' click' : '')} onClick={() => onPart?.(p.key)}>
            <i style={{ background: p.color }} />
            <span className="ell">{p.label}</span>
            <b className="num">{((100 * p.v!) / total).toFixed(p.v! / total < 0.1 ? 1 : 0)} %</b>
            <span className="dim num">{fmt(p.v!)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

/** rows of stacked bars, bar length relative to the largest row; hovering a legend entry dims the other parts */
export function SegRows({ rows, legend, fmt, empty = 'No data yet' }: {
  rows: SegRow[]; legend?: SegLegend[]; fmt: (v: number) => string; empty?: string
}) {
  const [hl, setHl] = useState<string | null>(null)
  if (!rows.length) return <div className="empty">{empty}</div>
  const tot = (r: SegRow) => r.segs.reduce((a, s) => a + s.v, 0)
  const max = Math.max(1, ...rows.map(tot))
  return (
    <div className="segrows">
      {legend && (
        <div className="segrows-legend">
          {legend.map((l) => (
            <span key={l.key} className={'segrows-chip' + (l.onClick ? ' click' : '') + (hl && hl !== l.key ? ' dim' : '')}
              onMouseEnter={() => setHl(l.key)} onMouseLeave={() => setHl(null)} onClick={l.onClick}>
              <i style={{ background: l.color }} />{l.label}
            </span>
          ))}
        </div>
      )}
      {rows.map((r) => {
        const t = tot(r)
        return (
          <div key={r.key} className={'segrow' + (r.onClick ? ' click' : '')} onClick={r.onClick}>
            <div className="segrow-label ell">{r.label}{r.sub && <span className="dim"> · {r.sub}</span>}</div>
            <div className="segrow-track">
              <div className="segrow-fill" style={{ width: (100 * t) / max + '%' }}>
                {r.segs.filter((s) => s.v > 0).map((s) => (
                  <div key={s.key} style={{ flexGrow: s.v, background: s.color, opacity: hl && hl !== s.key ? 0.18 : 1 }}
                    title={(s.title || s.key) + ': ' + fmt(s.v)} />
                ))}
              </div>
            </div>
            <div className="segrow-val num">{fmt(t)}</div>
          </div>
        )
      })}
    </div>
  )
}

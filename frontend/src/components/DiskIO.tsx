import React, { useEffect, useMemo, useState } from 'react'
import { HardDrive } from 'lucide-react'
import { Full } from '../api'
import { xget, xsum } from '../x'
import { bytes, dateTime, num } from '../format'
import { AreaChart, Series } from './charts'
import { Badge, Card, Meter, Seg } from './ui'
import './diskio.css'

type Health = {
  pct: number | null; written?: number; read?: number; hours: number | null; warn: number | null
  media: number | null; unsafe: number | null; spare: number | null; temp: number | null
}
type Disk = { dev: string; model?: string; serial?: string; size?: number; ctl?: string; pool?: string; health?: Health | null }
type DevNow = { r: number; w: number; rops: number; wops: number; msr: number; msw: number; busy: number; q: number }
type Sum = { disks: Disk[]; now: Record<string, DevNow>; top: [string, number, number][]; t: number | null }
type LivePt = { t: number; devs: Record<string, DevNow>; top: [string, number, number][] }
type Hist = {
  range: string; bucket: number; series: Record<string, { t: number; r: number; w: number; msw: number; busy: number }[]>
  procs: { name: string; rops: number; wops: number }[]; datasets: { ds: string; rb: number; wb: number }[]
  peaks: { t: number; wb: number; rb: number; who: { name: string; wops: number; rops: number }[] }[]
}
type Range = 'live' | '24h' | '7d' | '30d' | '1y'

// one hue per disk for writes, reads in teal shades; red/orange stay reserved for health states
const W_COL = ['var(--accent)', 'var(--violet)', 'var(--accent-2)', 'var(--down)']
const R_COL = ['var(--up)', 'var(--ok)', 'var(--up)', 'var(--ok)']

const bps = (v: number) => bytes(v) + '/s'
const short = (d: Disk) => (d.model || d.dev).replace(/NVMe|SAMSUNG|INTEL/gi, '').replace(/\s+/g, ' ').trim() || d.dev

function warnText(w: number | null) {
  if (!w) return null
  const bits: string[] = []
  if (w & 1) bits.push('spare low')
  if (w & 2) bits.push('temperature')
  if (w & 4) bits.push('reliability degraded')
  if (w & 8) bits.push('read-only')
  if (w & 16) bits.push('backup failed')
  return bits.join(', ') || '0x' + w.toString(16)
}

function DiskTile({ d, now, i }: { d: Disk; now?: DevNow; i: number }) {
  const h = d.health
  const wear = h?.pct ?? null
  const t = h?.warn ? 'bad' : wear != null && wear >= 100 ? 'bad' : wear != null && wear >= 80 ? 'warn' : 'ok'
  const perDay = h?.written && h?.hours ? (h.written / h.hours) * 24 : null
  return (
    <div className={'dio-disk ' + t}>
      <div className="dio-disk-h">
        <i style={{ background: W_COL[i % 4] }} />
        <b title={d.model}>{short(d)}</b>
        <span className="dim">{d.dev}{d.pool ? ' · ' + d.pool : ''}</span>
        {h?.warn ? <Badge t="bad">{warnText(h.warn)}</Badge> : null}
      </div>
      {wear != null && (
        <div className="dio-wear">
          <span className="dim">Wear</span>
          <Meter value={Math.min(wear, 100)} t={t === 'ok' ? undefined : t} />
          <b>{wear}%</b>
        </div>
      )}
      <div className="dio-kv">
        <span>Now</span><b>{now ? `↑ ${bps(now.w)} · ↓ ${bps(now.r)}` : '–'}</b>
        <span>Latency (write)</span><b style={now && now.msw > 100 ? { color: 'var(--bad)' } : undefined}>{now ? `${num(now.msw)} ms · ${num(now.busy)}% busy` : '–'}</b>
        {h?.written != null && <><span>Written total</span><b>{bytes(h.written)}{perDay ? ` · ⌀ ${bytes(perDay)}/day` : ''}</b></>}
        {h?.hours != null && <><span>Power-on</span><b>{num(Math.round(h.hours / 24))} days</b></>}
        {h?.temp != null && <><span>Temperature</span><b>{Math.round(h.temp)} °C</b></>}
        {h && (h.media || h.unsafe) ? <><span>Errors</span><b>{h.media || 0} media · {h.unsafe || 0} unsafe shutdowns</b></> : null}
      </div>
    </div>
  )
}

function Shares({ rows, total, fmt }: { rows: { name: string; v: number; sub?: string }[]; total: number; fmt: (v: number) => string }) {
  if (!rows.length) return <div className="dim">Nothing yet.</div>
  return (
    <div className="dio-shares">
      {rows.map((r) => (
        <div key={r.name} className="dio-share" title={r.sub}>
          <span className="n">{r.name}</span>
          <span className="bar"><i style={{ width: Math.max(1, (100 * r.v) / (total || 1)) + '%' }} /></span>
          <span className="v">{fmt(r.v)}</span>
        </div>
      ))}
    </div>
  )
}

export default function DiskIO({ full }: { full: Full }) {
  const sum = xsum<Sum>(full, 'diskio')
  const [range, setRange] = useState<Range>('live')
  const [live, setLive] = useState<LivePt[]>([])
  const [hist, setHist] = useState<Hist | null>(null)
  const [err, setErr] = useState('')

  useEffect(() => {
    let stop = false
    const load = () => {
      const p = range === 'live'
        ? xget<{ points: LivePt[] }>('diskio', 'live').then((r) => { if (!stop) setLive(r.points) })
        : xget<Hist>('diskio', 'history', { range }).then((r) => { if (!stop) setHist(r) })
      p.then(() => setErr('')).catch((e) => setErr(String(e?.message || e)))
    }
    load()
    const id = setInterval(load, range === 'live' ? 10000 : 120000)
    return () => { stop = true; clearInterval(id) }
  }, [range])

  const disks = sum?.disks || []
  const idx = (dev: string) => Math.max(0, disks.findIndex((d) => d.dev === dev))
  const name = (dev: string) => { const d = disks.find((x) => x.dev === dev); return d ? short(d) : dev }

  const series: Series[] = useMemo(() => {
    const out: Series[] = []
    if (range === 'live') {
      const devs = Array.from(new Set(live.flatMap((p) => Object.keys(p.devs)))).sort()
      for (const dev of devs) {
        out.push({ label: name(dev) + ' write', color: W_COL[idx(dev) % 4], data: live.map((p) => [p.t, p.devs[dev]?.w || 0]) })
        out.push({ label: name(dev) + ' read', color: R_COL[idx(dev) % 4], data: live.map((p) => [p.t, p.devs[dev]?.r || 0]) })
      }
    } else if (hist) {
      for (const dev of Object.keys(hist.series).sort()) {
        const s = hist.series[dev]
        out.push({ label: name(dev) + ' write', color: W_COL[idx(dev) % 4], data: s.map((p) => [p.t, p.w]) })
        out.push({ label: name(dev) + ' read', color: R_COL[idx(dev) % 4], data: s.map((p) => [p.t, p.r]) })
      }
    }
    return out
  }, [range, live, hist, disks.length])

  // processes: live = sum over the last hour of 10 s samples, otherwise from the history
  const procs = useMemo(() => {
    if (range === 'live') {
      const m = new Map<string, [number, number]>()
      for (const p of live) for (const [n, r, w] of p.top) {
        const a = m.get(n) || [0, 0]
        a[0] += r; a[1] += w
        m.set(n, a)
      }
      return Array.from(m, ([name, [rops, wops]]) => ({ name, rops, wops })).sort((a, b) => b.wops + b.rops - a.wops - a.rops).slice(0, 10)
    }
    return hist?.procs || []
  }, [range, live, hist])
  const procTotal = procs.reduce((a, p) => a + p.wops + p.rops, 0)

  const peaks = useMemo(() => {
    if (range !== 'live') return hist?.peaks || []
    return [...live].filter((p) => p.top.length)
      .map((p) => ({ t: p.t, wb: Object.values(p.devs).reduce((a, d) => a + d.w * 10, 0), rb: Object.values(p.devs).reduce((a, d) => a + d.r * 10, 0), who: p.top.slice(0, 3).map(([name, rops, wops]) => ({ name, rops, wops })) }))
      .sort((a, b) => b.wb - a.wb).slice(0, 8)
  }, [range, live, hist])

  if (!sum) return null
  const dsTotal = (hist?.datasets || []).reduce((a, d) => a + d.wb + d.rb, 0)
  const bucketLabel = range === 'live' ? '10 s' : hist ? (hist.bucket >= 86400 ? 'day' : hist.bucket >= 3600 ? hist.bucket / 3600 + ' h' : hist.bucket / 60 + ' min') : ''

  return (
    <Card title="Disk I/O (firewall)" icon={<HardDrive size={16} />}
      act={<Seg value={range} onChange={setRange} options={[['live', '1 h'], ['24h', '24 h'], ['7d', '7 d'], ['30d', '30 d'], ['1y', '1 y']]} />}>
      <div className="dio-disks">
        {disks.map((d, i) => <DiskTile key={d.dev} d={d} i={i} now={sum.now[d.dev]} />)}
        {!disks.length && <div className="dim">No disks found (not running on the firewall?).</div>}
      </div>
      {err && <div style={{ margin: '8px 0', color: 'var(--bad)' }}>{err}</div>}
      <div className="dio-chart">
        <div className="dim dio-cap">Bytes per second, average per {bucketLabel}. With a mirror every write goes to both disks.</div>
        <AreaChart series={series} h={200} fmt={bps} xfmt={range === 'live' || range === '24h' ? undefined : (t) => dateTime(t)} />
      </div>
      <div className="dio-cols">
        <div>
          <h4>Processes <span className="dim">({range === 'live' ? 'last hour' : range}, I/O operations)</span></h4>
          <Shares total={procTotal} fmt={(v) => num(v)}
            rows={procs.map((p) => ({ name: p.name, v: p.wops + p.rops, sub: `${num(p.wops)} writes · ${num(p.rops)} reads` }))} />
        </div>
        <div>
          <h4>Busiest moments <span className="dim">(per {bucketLabel}, both disks)</span></h4>
          <div className="dim dio-cap">Processes with the most I/O operations in that slot. ZFS writes data out up to 5 s after a process hands it over, so short slots can name a neighbour.</div>
          {peaks.length ? (
            <table className="tbl dio-peaks">
              <tbody>
                {peaks.map((p) => (
                  <tr key={p.t}>
                    <td className="dim">{dateTime(p.t)}</td>
                    <td className="r"><b>{bytes(p.wb)}</b> <span className="dim">w</span></td>
                    <td className="who">{p.who.map((w) => w.name).join(', ') || '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="dim">Nothing yet.</div>}
        </div>
        {range !== 'live' && (
          <div>
            <h4>ZFS datasets <span className="dim">(logical bytes)</span></h4>
            <Shares total={dsTotal} fmt={bytes}
              rows={(hist?.datasets || []).map((d) => ({ name: d.ds, v: d.wb + d.rb, sub: `${bytes(d.wb)} written · ${bytes(d.rb)} read` }))} />
          </div>
        )}
      </div>
    </Card>
  )
}

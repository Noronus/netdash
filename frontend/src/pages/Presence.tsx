import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Ban, Check, Search } from 'lucide-react'
import { Full } from '../api'
import { Badge, Card, Seg } from '../components/ui'
import { ago, dateTime } from '../format'
import { xget, xpost, xsum } from '../x'
import '../components/presence.css'

type Range = '24h' | '7d' | '30d'
type Hist = { range: Range; from: number; to: number; devices: { mac: string; name: string; online: boolean; first_seen?: number; last_seen?: number; spans: [number, number][] }[] }
type QItem = { mac: string; name?: string; vendor?: string; ip?: string; network?: string; online: boolean; first_seen?: number }

const open = (mac: string) => { location.hash = '#/presence?d=' + mac }

export default function Presence({ full }: { full: Full }) {
  const sum = xsum<{ new: number; queue: string[] }>(full, 'presence')
  const [queue, setQueue] = useState<QItem[]>([])
  const [err, setErr] = useState('')
  const loadQ = useCallback(() => { xget('presence', 'queue').then((r) => setQueue(r.queue || [])).catch((e) => setErr(String(e.message || e))) }, [])
  useEffect(loadQ, [loadQ, sum?.new])

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="row wrap" style={{ gap: 12 }}>
        {sum && sum.new > 0 && <Badge t="warn">{sum.new} new</Badge>}
      </div>
      {err && <div className="dim" style={{ color: 'var(--bad)' }}>{err}</div>}
      <History queue={queue} reload={loadQ} setErr={setErr} />
    </div>
  )
}

function History({ queue, reload, setErr }: { queue: QItem[]; reload: () => void; setErr: (e: string) => void }) {
  const [range, setRange] = useState<Range>('24h')
  const [hist, setHist] = useState<Hist | null>(null)
  const [q, setQ] = useState('')
  useEffect(() => {
    let live = true
    const load = () => xget<Hist>('presence', 'history', { range }).then((h) => live && setHist(h)).catch((e) => setErr(String(e.message || e)))
    load()
    const t = setInterval(load, 30000)
    return () => { live = false; clearInterval(t) }
  }, [range, setErr])

  const act = async (path: 'trust' | 'block', mac: string, name?: string) => {
    if (path === 'block' && !confirm(`Block ${name || mac}? It loses network access until you unblock it.`)) return
    try { await xpost('presence', path, { mac }); setErr(''); reload() } catch (e: any) { setErr(String(e.message || e)) }
  }

  const rows = useMemo(() => {
    const f = q.trim().toLowerCase()
    return (hist?.devices || []).filter((d) => !f || d.name?.toLowerCase().includes(f) || d.mac.includes(f))
      .sort((a, b) => Number(b.online) - Number(a.online) || (a.name || '').localeCompare(b.name || ''))
  }, [hist, q])

  const span = hist ? hist.to - hist.from : 1
  const ticks = hist ? [0, 0.5, 1].map((p) => hist.from + p * span) : []
  const fmtTick = (t: number) => range === '24h'
    ? new Date(t * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    : new Date(t * 1000).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })

  return (
    <>
      {queue.length > 0 && (
        <Card title="New devices" icon={<Check size={16} />} act={<span>{queue.length} to review</span>}>
          <div className="pr-feed">
            {queue.map((d) => (
              <div className="pr-new" key={d.mac}>
                <div className="who" onClick={() => open(d.mac)}>
                  <b>{d.name || d.mac}</b> {d.online ? <Badge t="ok">online</Badge> : <Badge>offline</Badge>}
                  <div className="sub">{[d.ip, d.network, d.vendor].filter(Boolean).join(' · ')} · first seen {ago(d.first_seen)}</div>
                </div>
                <div className="acts">
                  <button className="btn sm" onClick={() => act('trust', d.mac)}><Check size={14} /> Trust</button>
                  <button className="btn sm" onClick={() => act('block', d.mac, d.name)}><Ban size={14} /> Block</button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
      <Card title="Presence history" act={<Seg<Range> value={range} onChange={setRange} options={[['24h', '24 h'], ['7d', '7 d'], ['30d', '30 d']]} />}>
        <div className="pr-bar">
          <label className="search"><Search size={14} /><input placeholder="Filter devices" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        </div>
        {hist && (
          <div className="pr-axis"><div /><div>{ticks.map((t, i) => <span key={i}>{fmtTick(t)}</span>)}</div><div /></div>
        )}
        {rows.map((d) => (
          <div className="pr-row" key={d.mac}>
            <div className="pr-name" onClick={() => open(d.mac)}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', flex: 'none', background: d.online ? 'var(--ok)' : 'var(--text-3)' }} />
              <span>{d.name || d.mac}</span>
            </div>
            <svg className="pr-band" viewBox="0 0 1000 14" preserveAspectRatio="none" role="img" aria-label={`${d.name} presence`}>
              {d.spans.map(([s, e], i) => {
                const x = ((s - hist!.from) / span) * 1000
                const w = Math.max(1.5, ((e - s) / span) * 1000)
                return <rect key={i} x={x} y={0} width={w} height={14} />
              })}
            </svg>
            <div className="pr-seen">First seen {dateTime(d.first_seen)}<br />Last seen {d.online ? 'now' : dateTime(d.last_seen)}</div>
          </div>
        ))}
        {hist && !rows.length && <div className="dim">No devices match.</div>}
      </Card>
    </>
  )
}


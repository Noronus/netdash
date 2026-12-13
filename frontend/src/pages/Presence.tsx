import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Ban, Check, Search } from 'lucide-react'
import { Device, Full } from '../api'
import { Badge, Card, Seg } from '../components/ui'
import { ago, dateTime } from '../format'
import { xget, xpost, xsum } from '../x'
import '../components/presence.css'

type Tab = 'history' | 'radar' | 'orbit'
type Range = '24h' | '7d' | '30d'
type Hist = { range: Range; from: number; to: number; devices: { mac: string; name: string; online: boolean; first_seen?: number; last_seen?: number; spans: [number, number][] }[] }
type QItem = { mac: string; name?: string; vendor?: string; ip?: string; network?: string; online: boolean; first_seen?: number }

const open = (mac: string) => { location.hash = '#/presence?d=' + mac }

function hash01(s: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  h ^= h >>> 15; h = Math.imul(h, 2246822519); h ^= h >>> 13
  return ((h >>> 0) % 100000) / 100000
}

const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches

export default function Presence({ full }: { full: Full }) {
  const [tab, setTab] = useState<Tab>('history')
  const sum = xsum<{ new: number; queue: string[] }>(full, 'presence')
  const [queue, setQueue] = useState<QItem[]>([])
  const [err, setErr] = useState('')
  const loadQ = useCallback(() => { xget('presence', 'queue').then((r) => setQueue(r.queue || [])).catch((e) => setErr(String(e.message || e))) }, [])
  useEffect(loadQ, [loadQ, sum?.new])

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="row wrap" style={{ gap: 12 }}>
        <Seg<Tab> value={tab} onChange={setTab} options={[['history', 'History'], ['radar', 'Radar'], ['orbit', 'Orbit']]} />
        {sum && sum.new > 0 && <Badge t="warn">{sum.new} new</Badge>}
      </div>
      {err && <div className="dim" style={{ color: 'var(--bad)' }}>{err}</div>}
      {tab === 'history' && <History queue={queue} reload={loadQ} setErr={setErr} />}
      {tab === 'radar' && <Radar devices={full.devices} />}
      {tab === 'orbit' && <Orbit devices={full.devices} />}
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

function Radar({ devices }: { devices: Device[] }) {
  const [motion, setMotion] = useState(false)
  const rm = reduced()
  const now = Date.now() / 1000
  const blips = devices.map((d) => {
    const a = hash01(d.mac) * Math.PI * 2
    const j = hash01(d.mac, 7)
    const r = d.online ? 14 + j * 34 : 68 + j * 22
    const bps = (d.up || 0) + (d.down || 0)
    const size = 1.5 + Math.min(3.5, Math.log10(1 + bps) / 1.6)
    const age = d.online ? 0 : now - (d.last_seen || 0)
    const color = d.online ? 'var(--ok)' : age < 3600 ? 'var(--accent-2)' : age < 86400 ? 'var(--warn)' : 'var(--text-3)'
    const op = d.online ? 0.95 : Math.max(0.3, 0.85 - age / (7 * 86400))
    return { d, x: Math.cos(a) * r, y: Math.sin(a) * r, size, color, op, fresh: !!d.first_seen && now - d.first_seen < 3600 }
  })
  return (
    <Card title="Radar" act={
      <label className="pr-toggle"><input type="checkbox" checked={motion && !rm} disabled={rm} onChange={(e) => setMotion(e.target.checked)} /> Motion</label>}>
      <div className="pr-scope-wrap">
        <svg className="pr-scope" viewBox="-100 -100 200 200" role="img" aria-label="Device radar">
          <circle className="bg" r="98" />
          {[24, 48, 72, 94].map((r) => <circle key={r} className="ring" r={r} />)}
          <line className="cross" x1="-98" x2="98" y1="0" y2="0" /><line className="cross" y1="-98" y2="98" x1="0" x2="0" />
          <g className={'pr-sweep' + (motion && !rm ? ' on' : '')}>
            <line x1="0" y1="0" x2="98" y2="0" stroke="var(--accent-2)" strokeWidth=".6" opacity={motion && !rm ? 0.8 : 0} />
            <path d="M0 0 L98 0 A98 98 0 0 0 83 -52 Z" fill="var(--accent)" opacity={motion && !rm ? 0.12 : 0} />
          </g>
          {blips.map(({ d, x, y, size, color, op, fresh }) => (
            <g key={d.mac} onClick={() => open(d.mac)}>
              {fresh && <circle className={'pr-pulse' + (rm ? '' : ' anim')} cx={x} cy={y} r={size + 1.5} />}
              <circle className="blip" cx={x} cy={y} r={size} fill={color} opacity={op}><title>{d.name} · {d.online ? 'online' : 'last seen ' + ago(d.last_seen)}</title></circle>
            </g>
          ))}
        </svg>
        <div className="pr-legend">
          <span><i style={{ background: 'var(--ok)' }} />Online (centre)</span>
          <span><i style={{ background: 'var(--accent-2)' }} />Seen under 1 h ago</span>
          <span><i style={{ background: 'var(--warn)' }} />Under 24 h</span>
          <span><i style={{ background: 'var(--text-3)' }} />Older</span>
          <span>Dot size follows traffic · pulse = joined in the last hour</span>
        </div>
      </div>
    </Card>
  )
}

function Orbit({ devices }: { devices: Device[] }) {
  const groups = useMemo(() => {
    const m = new Map<string, Device[]>()
    for (const d of devices) {
      if (d.wan_side) continue
      const k = d.network || d.netif || 'Unknown'
      if (!m.has(k)) m.set(k, [])
      m.get(k)!.push(d)
    }
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length)
  }, [devices])
  const n = groups.length || 1
  const pos = groups.map(([name, list], gi) => {
    const R = 26 + ((gi + 1) / n) * 68
    return {
      name, R, list: list.map((d, i) => {
        const a = ((i + 0.5) / list.length) * Math.PI * 2 + gi * 0.7 - Math.PI / 2
        return { d, x: Math.cos(a) * R, y: Math.sin(a) * R }
      }),
    }
  })
  return (
    <Card title="Orbit" act={<span>{devices.length} devices on {groups.length} networks</span>}>
      <div className="pr-scope-wrap">
        <svg className="pr-scope" viewBox="-100 -100 200 200" role="img" aria-label="Devices by network">
          <circle className="bg" r="98" />
          {pos.map((g) => (
            <g key={g.name}>
              <circle className="ring lbl" r={g.R} />
              <text className="rl" x="0" y={-g.R + 1.2} style={{ paintOrder: 'stroke', stroke: 'var(--bg-2)', strokeWidth: 1.4 }}>{g.name}</text>
            </g>
          ))}
          <circle className="hub" r="13" /><text className="hubt" y="1.2">Router</text>
          {pos.flatMap((g) => g.list.map(({ d, x, y }) => (
            <circle key={d.mac} className="blip" cx={x} cy={y} r={n > 4 || g.list.length > 14 ? 2.2 : 3} onClick={() => open(d.mac)}
              fill={d.online ? 'var(--ok)' : 'var(--text-3)'} opacity={d.online ? 0.95 : 0.55}><title>{d.name} · {g.name}</title></circle>
          )))}
        </svg>
        <div className="pr-orbit-list">
          {pos.map((g) => <Badge key={g.name}>{g.name} · {g.list.length}</Badge>)}
        </div>
      </div>
    </Card>
  )
}

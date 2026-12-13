import React, { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, Gamepad2, Pencil, Settings as Cog } from 'lucide-react'
import { Full } from '../api'
import { Badge, Card } from '../components/ui'
import { bytes, dateTime, dur, ms, pct } from '../format'
import { xget, xpost } from '../x'
import '../components/games.css'

type Target = { kind: 'server' | 'hop'; ip: string }
type Live = {
  id: string; mac: string; device: string; game: string; game_src: string; server_ip: string; port: number
  host?: string | null; server_name?: string | null; since: number; target: Target; tracing: boolean
  rtt: number | null; series: (number | null)[]; avg: number | null; p95: number | null; jitter: number | null
  loss: number; bytes_up: number; bytes_down: number
}
type Row = {
  id: number; game: string; mac: string; device: string; server_ip: string; port: number; start: number
  duration: number; grade: string | null; avg: number | null; p95: number | null; jitter: number | null
  loss: number; bytes_up: number; bytes_down: number
}
type Stats = { sent: number; ok: number; loss: number; avg: number | null; p50: number | null; p95: number | null; min: number | null; max: number | null; jitter: number | null }
type Report = {
  id: number; game: string; device: string; server_ip: string; port: number; host?: string | null; server_name?: string | null
  start: number; end: number; duration: number; bytes_up: number; bytes_down: number; pkts_up: number; pkts_down: number
  target: Target; stats: Stats; spike_count: number; grade: string | null; grade_note: string
  series: [number, number | null][]; spikes: { t: number; rtt: number }[]
  history: { id: number; start: number; grade: string | null; avg: number | null; p95: number | null; jitter: number | null; loss: number }[]
  baseline: { n: number; p95?: number | null; loss?: number | null; jitter?: number | null }
}
type Settings = { devices: string[]; ignore_ports: string[]; default_ignore: string[]; candidates: { mac: string; name: string; icon: string; auto: boolean }[] }

const pingTone = (v: number | null | undefined): 'ok' | 'warn' | 'bad' => (v == null ? 'bad' : v < 50 ? 'ok' : v < 100 ? 'warn' : 'bad')
const gradeTone = (g: string | null): 'ok' | 'acc' | 'warn' | 'bad' | undefined => (g === 'A' ? 'ok' : g === 'B' ? 'acc' : g === 'C' || g === 'D' ? 'warn' : g === 'F' ? 'bad' : undefined)

export const Grade = ({ g, big }: { g: string | null; big?: boolean }) => (
  <span className={'gm-grade ' + (g || '') + (big ? ' gm-big' : '')} title={g ? 'Grade ' + g : 'No grade'}>{g || '–'}</span>
)

/** line chart that breaks at lost samples; optional spike markers */
function Line({ pts, w = 600, h = 64, spikes, axes, color = 'var(--accent-2)' }: {
  pts: [number, number | null][]; w?: number; h?: number; spikes?: { t: number; rtt: number }[]; axes?: boolean; color?: string
}) {
  const ok = pts.filter((p) => p[1] != null) as [number, number][]
  if (ok.length < 2) return <svg className={axes ? 'gm-chart' : 'gm-spark'} viewBox={`0 0 ${w} ${h}`} />
  const padL = axes ? 38 : 2, padB = axes ? 20 : 2, padT = 6, padR = 6
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0] || 1
  const max = Math.max(...ok.map((p) => p[1])) * 1.1 || 1
  const X = (t: number) => padL + ((t - t0) / (t1 - t0 || 1)) * (w - padL - padR)
  const Y = (v: number) => padT + (1 - v / max) * (h - padT - padB)
  let d = ''
  let pen = false
  for (const [t, v] of pts) {
    if (v == null) { pen = false; continue }
    d += (pen ? 'L' : 'M') + X(t).toFixed(1) + ' ' + Y(v).toFixed(1)
    pen = true
  }
  const ticks = axes ? [0, 0.5, 1].map((f) => f * max) : []
  const lost = pts.filter((p) => p[1] == null)
  return (
    <svg className={axes ? 'gm-chart' : 'gm-spark'} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      {ticks.map((v) => (
        <g key={v}>
          <line x1={padL} x2={w - padR} y1={Y(v)} y2={Y(v)} stroke="var(--border-soft)" />
          <text x={padL - 5} y={Y(v) + 3} textAnchor="end">{Math.round(v)}</text>
        </g>
      ))}
      {axes && [0, 0.5, 1].map((f) => (
        <text key={f} x={X(t0 + f * (t1 - t0))} y={h - 5} textAnchor={f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}>{dur(f * (t1 - t0))}</text>
      ))}
      {lost.map(([t], i) => <line key={i} x1={X(t)} x2={X(t)} y1={padT} y2={h - padB} stroke="var(--bad)" strokeOpacity=".35" />)}
      <path d={d} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      {spikes?.map((s, i) => <circle key={i} cx={X(s.t)} cy={Y(s.rtt)} r="3.2" fill="var(--warn)" stroke="var(--surface)" />)}
    </svg>
  )
}

export default function Games({ full }: { full: Full }) {
  const [live, setLive] = useState<Live[]>([])
  const [rows, setRows] = useState<Row[]>([])
  const [sel, setSel] = useState<number | null>(null)
  const [cfg, setCfg] = useState(false)
  const [err, setErr] = useState('')
  const lastId = (full.x?.games?.last as { id?: number } | undefined)?.id
  const nLive = (full.x?.games?.live as unknown[] | undefined)?.length ?? 0

  const loadRows = useCallback(() => { xget<{ sessions: Row[] }>('games', 'sessions', { limit: 50 }).then((r) => setRows(r.sessions)).catch((e) => setErr(String(e.message || e))) }, [])
  useEffect(loadRows, [loadRows, lastId])
  useEffect(() => {
    let alive = true
    const load = () => xget<{ live: Live[]; error?: string | null }>('games', 'live').then((r) => { if (alive) { setLive(r.live); setErr(r.error || '') } }).catch((e) => alive && setErr(String(e.message || e)))
    load()
    const t = setInterval(load, nLive || live.length ? 2000 : 6000)
    return () => { alive = false; clearInterval(t) }
  }, [nLive, live.length])

  const rename = async (id: string | number, cur: string) => {
    const g = prompt('Game name for this server', cur)
    if (!g || !g.trim()) return
    try { await xpost('games', 'rename', { id, game: g.trim() }); loadRows() } catch (e: any) { setErr(String(e.message || e)) }
  }

  if (sel != null) return <ReportCard id={sel} back={() => { setSel(null); loadRows() }} rename={rename} />

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="row"><Gamepad2 size={18} /><b>Game sessions</b><span className="dim">UDP matches on your gaming devices, measured read-only</span></div>
        <button className="btn sm" onClick={() => setCfg(true)}><Cog size={14} /> Settings</button>
      </div>
      {err && <div className="dim" style={{ color: 'var(--bad)' }}>{err}</div>}
      {live.map((s) => <LiveCard key={s.id} s={s} rename={rename} />)}
      <Card title="Past matches" flush>
        {rows.length === 0 ? <div className="dim" style={{ padding: 16 }}>No match yet. A session starts after 30 s of steady game traffic.</div> : (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Grade</th><th>Game</th><th>Device</th><th>Started</th><th className="r">Length</th><th className="r">p95</th><th className="r">Jitter</th><th className="r">Loss</th><th className="r">Traffic</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} onClick={() => setSel(r.id)}>
                    <td><Grade g={r.grade} /></td>
                    <td><b>{r.game}</b> <span className="dim">{r.server_ip}:{r.port}</span></td>
                    <td>{r.device}</td>
                    <td>{dateTime(r.start)}</td>
                    <td className="r">{dur(r.duration)}</td>
                    <td className="r">{ms(r.p95)}</td>
                    <td className="r">{ms(r.jitter)}</td>
                    <td className="r">{pct(r.loss, 1)}</td>
                    <td className="r">{bytes(r.bytes_up + r.bytes_down)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {cfg && <SettingsDialog onClose={() => setCfg(false)} />}
    </div>
  )
}

function LiveCard({ s, rename }: { s: Live; rename: (id: string, cur: string) => void }) {
  const pts: [number, number | null][] = s.series.map((v, i) => [i, v])
  return (
    <Card title={<span className="row"><span className="gm-pulse" /> Live: {s.game}</span>} icon={<Gamepad2 size={16} />}
      act={<button className="btn ghost sm" onClick={() => rename(s.id, s.game)}><Pencil size={13} /> Rename</button>}>
      <div className="gm-live">
        <div className={'gm-ping ' + pingTone(s.rtt)}>
          <span className="v">{s.rtt != null ? Math.round(s.rtt) : '–'}</span>
          <span className="u">ms ping</span>
        </div>
        <div className="col" style={{ gap: 6 }}>
          <Line pts={pts} />
          <span className="dim" style={{ fontSize: 12 }}>
            {s.device} to {s.server_name || s.host || s.server_ip}:{s.port} · {dur(Date.now() / 1000 - s.since)} · pinging the {s.tracing && s.target.kind === 'server' ? 'server (trace running)' : s.target.kind === 'hop' ? 'last router hop (server drops ping)' : 'server'}
          </span>
        </div>
        <div className="gm-stats">
          <div className="gm-stat"><b>{ms(s.jitter)}</b><span>Jitter</span></div>
          <div className="gm-stat"><b>{pct(s.loss, 1)}</b><span>Loss</span></div>
          <div className="gm-stat"><b>{ms(s.p95)}</b><span>p95</span></div>
        </div>
      </div>
    </Card>
  )
}

function ReportCard({ id, back, rename }: { id: number; back: () => void; rename: (id: number, cur: string) => Promise<void> }) {
  const [r, setR] = useState<Report | null>(null)
  const [err, setErr] = useState('')
  const load = useCallback(() => { xget<Report>('games', 'session', { id }).then(setR).catch((e) => setErr(String(e.message || e))) }, [id])
  useEffect(load, [load])
  if (err) return <div className="col"><button className="btn sm" onClick={back}><ArrowLeft size={14} /> Back</button><div style={{ color: 'var(--bad)' }}>{err}</div></div>
  if (!r) return <div className="dim">Loading…</div>
  const st = r.stats
  const maxP = Math.max(r.stats.p95 || 0, ...r.history.map((h) => h.p95 || 0), 1)
  const cells: [string, string][] = [
    ['Average ping', ms(st.avg)], ['Median ping', ms(st.p50)], ['p95 ping', ms(st.p95)], ['Best / worst', `${ms(st.min)} / ${ms(st.max)}`],
    ['Jitter', ms(st.jitter)], ['Packet loss', pct(st.loss, 2)], ['Lag spikes', String(r.spike_count)],
    ['Sent', bytes(r.bytes_up)], ['Received', bytes(r.bytes_down)], ['Packets', `${r.pkts_up.toLocaleString('en-GB')} up, ${r.pkts_down.toLocaleString('en-GB')} down`],
    ['Ping samples', `${st.ok} of ${st.sent} answered`], ['Pinged', r.target.kind === 'hop' ? 'last router hop ' + r.target.ip : 'game server'],
  ]
  const reasoning = r.baseline.n > 0 ? `Your last ${r.baseline.n} ${r.game} matches had a median p95 of ${ms(r.baseline.p95)}.` : `No earlier ${r.game} matches to compare with.`
  return (
    <div className="col" style={{ gap: 14 }}>
      <div><button className="btn sm" onClick={back}><ArrowLeft size={14} /> All matches</button></div>
      <Card>
        <div className="gm-head">
          <Grade g={r.grade} big />
          <div className="col" style={{ gap: 6, flex: 1 }}>
            <h2>{r.game} <button className="btn ghost sm" onClick={() => rename(r.id, r.game).then(load)}><Pencil size={13} /> Rename</button></h2>
            <span className="dim">{r.device} to {r.server_name || r.host || r.server_ip}:{r.port} · {dateTime(r.start)} · {dur(r.duration)}</span>
            <span className="row wrap" style={{ gap: 8 }}>
              {r.grade && <Badge t={gradeTone(r.grade)}>Grade {r.grade}</Badge>}
              <span className="dim" style={{ fontSize: 12.5 }}>{r.grade_note}. {reasoning}</span>
            </span>
          </div>
        </div>
      </Card>
      <Card title="Latency" act={<span className="dim" style={{ fontSize: 12 }}>orange dots are spikes above 2x the median</span>}>
        <Line pts={r.series} w={900} h={220} spikes={r.spikes} axes />
      </Card>
      <Card title="Stats"><div className="gm-grid">{cells.map(([k, v]) => <div className="gm-cell" key={k}><span>{k}</span><b>{v}</b></div>)}</div></Card>
      <Card title={`Compared with your last ${r.history.length || 10} matches`}>
        {r.history.length === 0 ? <div className="dim">Nothing to compare with yet.</div> : (
          <div className="col" style={{ gap: 10 }}>
            <div className="gm-cmp" aria-label="p95 ping per match, newest on the right">
              {[...r.history].reverse().map((h) => <i key={h.id} title={`${dateTime(h.start)}: p95 ${ms(h.p95)}, grade ${h.grade || '–'}`} style={{ height: Math.max(4, ((h.p95 || 0) / maxP) * 100) + '%' }} />)}
              <i className="me" title={`This match: p95 ${ms(st.p95)}`} style={{ height: Math.max(4, ((st.p95 || 0) / maxP) * 100) + '%' }} />
            </div>
            <div className="row wrap" style={{ gap: 18 }}>
              <span>p95: <b>{ms(st.p95)}</b> <span className="dim">vs {ms(r.baseline.p95)} usual</span></span>
              <span>Loss: <b>{pct(st.loss, 2)}</b> <span className="dim">vs {pct(r.baseline.loss ?? 0, 2)} usual</span></span>
              <span>Jitter: <b>{ms(st.jitter)}</b> <span className="dim">vs {ms(r.baseline.jitter)} usual</span></span>
            </div>
            <div className="row wrap" style={{ gap: 6 }}>{r.history.map((h) => <span key={h.id} title={dateTime(h.start)}><Grade g={h.grade} /></span>)}</div>
          </div>
        )}
      </Card>
    </div>
  )
}

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const [s, setS] = useState<Settings | null>(null)
  const [devs, setDevs] = useState<string[]>([])
  const [ports, setPorts] = useState('')
  const [err, setErr] = useState('')
  useEffect(() => {
    xget<Settings>('games', 'settings').then((r) => { setS(r); setDevs(r.devices); setPorts(r.ignore_ports.join(', ')) }).catch((e) => setErr(String(e.message || e)))
  }, [])
  const save = async () => {
    try {
      await xpost('games', 'settings', { devices: devs, ignore_ports: ports.split(/[\s,]+/).filter(Boolean) })
      onClose()
    } catch (e: any) { setErr(String(e.message || e)) }
  }
  const toggle = (m: string) => setDevs((d) => (d.includes(m) ? d.filter((x) => x !== m) : [...d, m]))
  return (
    <div className="modal-wrap" onClick={onClose}>
      <div className="modal" style={{ width: 'min(520px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: 0 }}>Game detection settings</h3>
        {!s ? <div className="dim">Loading…</div> : (
          <>
            <div className="gm-field">
              Gaming devices
              <span className="dim" style={{ fontWeight: 400 }}>{devs.length ? 'Only the ticked devices are watched.' : 'Nothing ticked: every PC, laptop, console and VR device is watched.'}</span>
              <div className="gm-devs">
                {s.candidates.map((c) => (
                  <label key={c.mac}>
                    <input type="checkbox" checked={devs.includes(c.mac)} onChange={() => toggle(c.mac)} />
                    <span>{c.name || c.mac}</span>
                    {c.auto && <Badge t="acc">looks like gaming</Badge>}
                  </label>
                ))}
              </div>
            </div>
            <label className="gm-field">
              Ignored server ports
              <input className="input" value={ports} onChange={(e) => setPorts(e.target.value)} placeholder="53, 123, 3478-3481" />
              <span className="dim" style={{ fontWeight: 400 }}>Single ports or ranges, separated by commas. Voice chat, DNS, NTP and QUIC are skipped by default.</span>
            </label>
          </>
        )}
        {err && <div style={{ color: 'var(--bad)', fontSize: 12.5 }}>{err}</div>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          {s && <button className="btn ghost" onClick={() => setPorts(s.default_ignore.join(', '))}>Reset ports</button>}
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={save} disabled={!s}>Save</button>
        </div>
      </div>
    </div>
  )
}

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, Bell, CalendarClock, Gamepad2, Gauge, GitBranch, Globe, Pencil, Plus, Power, Route, ShieldCheck, Timer, Trash2, X } from 'lucide-react'
import { Full } from '../api'
import { Badge, Card, Seg } from '../components/ui'
import { xget, xpost, xsum } from '../x'
import { clock, dateTime, day, ms, pct } from '../format'
import '../components/latency.css'

type Tgt = { id: string; label: string; host: string }
type Sum = { targets: (Tgt & { p50: number | null; loss: number | null; status: 'ok' | 'warn' | 'bad' | 'off' })[] }
type Pt = { t: number; p10: number | null; p25: number | null; p50: number | null; p75: number | null; p90: number | null; max: number | null; loss: number; down: number; blame?: string | null }
type Series = { step: number; from: number; to: number; points: Pt[] }
type Hop = { n: number; addr: string | null; loss: number | null; avg: number | null; best: number | null; worst: number | null; jitter: number | null }
type Job = { id: string; host: string; state: 'trace' | 'ping' | 'done' | 'error'; hops: Hop[]; done: number; total: number; error?: string | null }
type Ev = { id: number; t: number; kind: string; level: string; title: string }
type BB = { t: number; grade: string; target: string; idle: number; down: number | null; up: number | null; add_down: number | null; add_up: number | null }
type Cell = { p50: number | null; loss: number; n: number } | null
type Best = { wd: number; h: number; p50: number; loss: number }
type RouteEntry = { t: number; hops: (string | null)[] }
type Range = '3h' | '24h' | '7d' | '30d'

const RANGES: [Range, string][] = [['3h', '3 h'], ['24h', '24 h'], ['7d', '7 d'], ['30d', '30 d']]
const dTone = (v: number | null | undefined) => (v == null ? 'off' : v < 40 ? 'ok' : v < 120 ? 'warn' : 'bad')

export default function Latency({ full }: { full: Full }) {
  const sum = xsum<Sum>(full, 'latency')
  const [range, setRange] = useState<Range>('24h')
  const [edit, setEdit] = useState(false)
  const [override, setOverride] = useState<Tgt[] | null>(null)
  const status = Object.fromEntries((sum?.targets || []).map((t) => [t.id, t]))
  const targets: Tgt[] = override || sum?.targets || []

  return (
    <>
      <Card title="Latency" icon={<Activity size={16} />}
        act={<><Seg value={range} options={RANGES} onChange={setRange} /><button className="btn sm" onClick={() => setEdit(true)}><Pencil size={13} />Edit targets</button></>}>
        <div className="dim" style={{ fontSize: 12.5 }}>20 pings per target every minute. Bands show how the round-trip time spreads within each period.</div>
      </Card>
      {!targets.length && <Card><div className="dim">No targets yet.</div></Card>}
      <div className="grid">
        {targets.map((t) => <SmokeCard key={t.id} t={t} st={status[t.id]} range={range} />)}
      </div>
      <Bufferbloat />
      <BestTime targets={targets} />
      <Routes targets={targets} />
      <PathLens targets={targets} />
      {edit && <EditDialog targets={targets} onClose={() => setEdit(false)} onSaved={(l) => { setOverride(l); setEdit(false) }} />}
    </>
  )
}

function SmokeCard({ t, st, range }: { t: Tgt; st?: Sum['targets'][number]; range: Range }) {
  const [data, setData] = useState<Series | null>(null)
  const [err, setErr] = useState('')
  const [evs, setEvs] = useState<Ev[]>([])
  useEffect(() => {
    let dead = false
    const load = () => xget<Series>('latency', 'series', { target: t.id, range }).then((d) => {
      if (dead) return
      setData(d); setErr('')
      xget<{ alerts: Ev[] }>('alerts', 'list', { since: d.from, limit: 200 }).then((a) => !dead && setEvs((a?.alerts || []).filter((e) => e.t >= d.from))).catch(() => !dead && setEvs([]))
    }).catch((e) => !dead && setErr(String(e.message || e)))
    setData(null)
    load()
    const iv = setInterval(load, 60000)
    return () => { dead = true; clearInterval(iv) }
  }, [t.id, range])
  const tone = st?.status === 'bad' ? 'bad' : st?.status === 'warn' ? 'warn' : st?.status === 'ok' ? 'ok' : undefined
  return (
    <Card className="c12" title={t.label} icon={<Activity size={16} />}
      act={<>
        {st && st.p50 != null && <span className="num">{ms(st.p50)}</span>}
        {st && st.loss != null && <span className="num dim">{pct(st.loss, st.loss > 0 && st.loss < 10 ? 1 : 0)} loss</span>}
        {tone && <Badge t={tone}>{tone === 'ok' ? 'OK' : tone === 'warn' ? 'Degraded' : 'Problem'}</Badge>}
      </>}>
      <div className="lat-head"><span className="host">{t.host}</span></div>
      {err && <div className="err">{err}</div>}
      {data ? <Smoke d={data} range={range} evs={evs} /> : !err && <div className="dim" style={{ height: 184 }}>Loading…</div>}
      <div className="lat-legend">
        <span><i className="b1" />10th–90th percentile</span><span><i className="b2" />25th–75th percentile</span>
        <span><i className="l" />Median</span><span><i className="d" />Minute with total loss</span>
        <span>Bands fade when packets are lost</span><span>Icons on top: alerts</span>
      </div>
    </Card>
  )
}

const EV_ICON: Record<string, React.ComponentType<any>> = { uptime: Power, wireguard: ShieldCheck, gateway: Globe, bandwidth: Gauge, game: Gamepad2, route: GitBranch, latency: Activity }

function Smoke({ d, range, evs }: { d: Series; range: Range; evs: Ev[] }) {
  const ref = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(800)
  const [hover, setHover] = useState<number | null>(null)
  const [hev, setHev] = useState<Ev[]>([])
  useEffect(() => {
    if (!ref.current) return
    const ro = new ResizeObserver(() => setW(Math.max(260, ref.current!.clientWidth)))
    ro.observe(ref.current)
    setW(Math.max(260, ref.current.clientWidth))
    return () => ro.disconnect()
  }, [])
  const H = 184, L = 44, R = 8, T = 22, B = 22
  const pw = w - L - R, ph = H - T - B
  const pts = d.points
  const top = Math.max(1, ...pts.map((p) => p.p90 ?? 0)) * 1.15
  const nice = niceMax(top)
  const x = (t: number) => L + ((t - d.from) / (d.to - d.from)) * pw
  const y = (v: number) => T + ph - (Math.min(v, nice) / nice) * ph
  const bw = Math.max(2, (d.step / (d.to - d.from)) * pw)

  // continuous runs of buckets that have data
  const runs: Pt[][] = []
  let cur: Pt[] = []
  for (const p of pts) {
    if (p.p50 == null || p.p10 == null || p.p90 == null) { if (cur.length) runs.push(cur); cur = [] } else {
      if (cur.length && p.t - cur[cur.length - 1].t > d.step * 1.5) { runs.push(cur); cur = [] }
      cur.push(p)
    }
  }
  if (cur.length) runs.push(cur)
  const band = (r: Pt[], lo: 'p10' | 'p25', hi: 'p90' | 'p75') => {
    if (r.length === 1) { const p = r[0]; return `M${x(p.t) - bw / 2},${y(p[hi]!)}h${bw}V${y(p[lo]!)}h${-bw}Z` }
    return 'M' + r.map((p) => `${x(p.t)},${y(p[hi]!)}`).join('L') + 'L' + [...r].reverse().map((p) => `${x(p.t)},${y(p[lo]!)}`).join('L') + 'Z'
  }
  const line = (r: Pt[]) => (r.length === 1 ? `M${x(r[0].t) - bw / 2},${y(r[0].p50!)}h${bw}` : 'M' + r.map((p) => `${x(p.t)},${y(p.p50!)}`).join('L'))

  const ticks = [0, 1, 2, 3, 4].map((i) => d.from + ((d.to - d.from) * i) / 4)
  const fmtT = (t: number) => (range === '3h' || range === '24h' ? clock(t) : day(t))
  const onMove = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect()
    const t = d.from + ((e.clientX - r.left - L) / pw) * (d.to - d.from)
    if (e.clientY - r.top < T) {   // top strip: alert icons
      const near = evs.filter((v) => Math.abs(x(v.t) - (e.clientX - r.left)) <= 8).slice(0, 4)
      setHev(near); setHover(null)
      return
    }
    setHev([])
    let best = -1, bd = Infinity
    pts.forEach((p, i) => { const dd = Math.abs(p.t - t); if (dd < bd) { bd = dd; best = i } })
    setHover(best >= 0 && bd <= d.step * 2 ? best : null)
  }
  const hp = hover != null ? pts[hover] : null
  const tipLeft = hp ? Math.min(Math.max(0, x(hp.t) + 12), w - 170) : 0
  const flip = hp && x(hp.t) > w - 200

  return (
    <div className="lat-wrap" ref={ref} onPointerMove={onMove} onPointerLeave={() => { setHover(null); setHev([]) }}>
      <svg className="lat-svg" width={w} height={H} role="img" aria-label="Latency percentile bands">
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line className="lat-grid" x1={L} x2={w - R} y1={y(nice * f)} y2={y(nice * f)} />
            <text x={L - 6} y={y(nice * f) + 3.5} textAnchor="end">{ms(nice * f).replace(' ms', '')} ms</text>
          </g>
        ))}
        {ticks.map((t, i) => <text key={i} x={x(t)} y={H - 6} textAnchor={i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}>{fmtT(t)}</text>)}
        {runs.map((r, i) => <path key={'a' + i} className="lat-band1" d={band(r, 'p10', 'p90')} />)}
        {runs.map((r, i) => <path key={'b' + i} className="lat-band2" d={band(r, 'p25', 'p75')} />)}
        {pts.filter((p) => p.loss > 0 && p.down < 1).map((p) => (
          <rect key={'f' + p.t} className="lat-fade" x={x(p.t) - bw / 2} y={T} width={bw} height={ph} opacity={Math.min(0.85, p.loss / 100 * 1.2)} />
        ))}
        {runs.map((r, i) => <path key={'c' + i} className="lat-p50" d={line(r)} />)}
        {pts.filter((p) => p.down > 0).map((p) => (
          <rect key={'d' + p.t} className="lat-down" x={x(p.t) - Math.max(1.5, bw) / 2} y={T + ph - 5} width={Math.max(1.5, bw)} height={9} rx={1} />
        ))}
        {evs.map((v) => {
          const Ic = EV_ICON[v.kind] || Bell
          return <Ic key={v.id} className={'lat-ev lat-ev-' + (v.level || 'info')} x={x(v.t) - 6} y={3} size={12} />
        })}
        {hp && <line className="lat-cursor" x1={x(hp.t)} x2={x(hp.t)} y1={T} y2={T + ph} />}
      </svg>
      {hp && (
        <div className="lat-tip" style={{ left: flip ? undefined : tipLeft, right: flip ? w - x(hp.t) + 12 : undefined }}>
          <b>{dateTime(hp.t)}</b>
          {hp.p50 == null ? <span style={{ color: 'var(--bad)' }}>No reply ({pct(hp.loss)} loss)</span> : <>
            <div><span className="k">Median</span><span className="num">{ms(hp.p50)}</span></div>
            <div><span className="k">25–75 %</span><span className="num">{ms(hp.p25)} – {ms(hp.p75)}</span></div>
            <div><span className="k">10–90 %</span><span className="num">{ms(hp.p10)} – {ms(hp.p90)}</span></div>
            <div><span className="k">Worst</span><span className="num">{ms(hp.max)}</span></div>
            <div><span className="k">Loss</span><span className="num">{pct(hp.loss, hp.loss > 0 && hp.loss < 10 ? 1 : 0)}</span></div>
          </>}
          {hp.blame && hp.loss > 0 && <div><span className="lat-chip" title="Where the loss most likely happens">{hp.blame}</span></div>}
        </div>
      )}
      {hev.length > 0 && (
        <div className="lat-tip" style={{ left: Math.min(Math.max(0, x(hev[0].t) - 20), w - 230), top: 24 }}>
          {hev.map((v) => <div key={v.id}><b style={{ display: 'inline' }}>{clock(v.t)}</b> <span className="dim">{v.kind}</span> {v.title}</div>)}
        </div>
      )}
    </div>
  )
}

function niceMax(v: number) {
  const m = Math.pow(10, Math.floor(Math.log10(v)))
  for (const k of [1, 2, 2.5, 5, 10]) if (k * m >= v) return k * m
  return 10 * m
}

function EditDialog({ targets, onClose, onSaved }: { targets: Tgt[]; onClose: () => void; onSaved: (l: Tgt[]) => void }) {
  const [rows, setRows] = useState<Tgt[]>(targets.map((t) => ({ ...t })))
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const set = (i: number, k: 'label' | 'host', v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)))
  const save = async () => {
    setBusy(true); setErr('')
    try {
      const r = await xpost<{ targets: Tgt[] }>('latency', 'targets', { targets: rows.filter((r) => r.host.trim()) })
      onSaved(r.targets || rows)
    } catch (e: any) { setErr(String(e.message || e)) }
    setBusy(false)
  }
  return (
    <div className="modal-wrap" onClick={onClose}>
      <div className="modal" style={{ width: 'min(560px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <div className="row"><b className="grow">Latency targets</b><button className="icon-btn" onClick={onClose}><X size={16} /></button></div>
        <div className="dim" style={{ fontSize: 12.5 }}>Up to 8 targets, IP address or hostname. Removing a target keeps no new data for it.</div>
        {rows.map((r, i) => (
          <div key={r.id + i} className="lat-edit-row">
            <input className="input" placeholder="Label" maxLength={40} value={r.label} onChange={(e) => set(i, 'label', e.target.value)} />
            <input className="input" placeholder="203.0.113.10 or example.org" value={r.host} onChange={(e) => set(i, 'host', e.target.value)} />
            <button className="icon-btn" title="Remove" onClick={() => setRows(rows.filter((_, j) => j !== i))}><Trash2 size={15} /></button>
          </div>
        ))}
        <div><button className="btn sm" disabled={rows.length >= 8} onClick={() => setRows([...rows, { id: '', label: '', host: '' }])}><Plus size={13} />Add target</button></div>
        {err && <div className="err">{err}</div>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={save}>Save</button>
        </div>
      </div>
    </div>
  )
}

function PathLens({ targets }: { targets: Tgt[] }) {
  const [host, setHost] = useState('')
  const [job, setJob] = useState<Job | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const jid = useRef<string | null>(null)

  const poll = useCallback(async () => {
    if (!jid.current) return
    try {
      const j = await xget<Job>('latency', 'trace', { id: jid.current })
      setJob(j)
      if (j.state === 'done' || j.state === 'error') { jid.current = null; setBusy(false) }
    } catch (e: any) { setErr(String(e.message || e)); jid.current = null; setBusy(false) }
  }, [])
  useEffect(() => {
    const iv = setInterval(() => { if (jid.current) poll() }, 1000)
    return () => clearInterval(iv)
  }, [poll])

  const start = async (h: string) => {
    h = h.trim()
    if (!h) return
    setErr(''); setJob(null); setBusy(true)
    try {
      const r = await xpost<{ id?: string }>('latency', 'trace', { host: h })
      jid.current = r.id ?? 'demo'
      poll()
    } catch (e: any) { setErr(String(e.message || e)); setBusy(false) }
  }

  const hops = job?.hops || []
  const hot = hotHop(hops)
  const prog = job ? (job.state === 'trace' ? 5 : job.state === 'ping' ? 10 + (90 * job.done) / Math.max(1, job.total) : 100) : 0

  return (
    <Card title="Path lens" icon={<Route size={16} />} act={job && <span className="dim">{job.host}</span>}>
      <div className="col" style={{ gap: 12 }}>
        <form className="row wrap" onSubmit={(e) => { e.preventDefault(); start(host) }}>
          <input className="input grow" style={{ minWidth: 200 }} placeholder="IP address or hostname" value={host} onChange={(e) => setHost(e.target.value)} />
          <button className="btn primary" disabled={busy || !host.trim()}><Route size={14} />{busy ? 'Tracing…' : 'Trace'}</button>
        </form>
        {targets.length > 0 && (
          <div className="lat-quick">
            {targets.map((t) => <button key={t.id} className="btn sm" disabled={busy} onClick={() => { setHost(t.host); start(t.host) }}>{t.label}</button>)}
          </div>
        )}
        {err && <div className="err">{err}</div>}
        {busy && <div className="lat-prog"><i style={{ width: prog + '%' }} /></div>}
        {job?.state === 'error' && <div className="err">{job.error || 'Trace failed'}</div>}
        {hops.length > 0 && <Chain hops={hops} hot={hot?.n} />}
        {hops.length > 0 && (
          <div className="tbl-wrap">
            <table className="tbl lat-tbl">
              <thead><tr><th>Hop</th><th>Address</th><th className="r">Loss</th><th className="r">Avg</th><th className="r">Best</th><th className="r">Worst</th><th className="r">Jitter</th></tr></thead>
              <tbody>
                {hops.map((h) => (
                  <tr key={h.n} className={hot?.n === h.n ? 'hot' : ''}>
                    <td className="num">{h.n}</td>
                    <td className="num">{h.addr || <span className="dim">No reply</span>}{hot?.n === h.n && <span className="lat-flag">{hot.why}</span>}</td>
                    <td className="r num">{h.addr && h.loss != null ? <span className={h.loss > 0 ? 'lat-cell-bad' : ''}>{pct(h.loss)}</span> : <span className="dim">–</span>}</td>
                    {[h.avg, h.best, h.worst].map((v, i) => <td key={i} className={'r num lat-cell-' + dTone(v)}>{ms(v)}</td>)}
                    <td className="r num">{ms(h.jitter)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!job && !busy && !err && <div className="dim" style={{ fontSize: 12.5 }}>Traces the route, then pings every hop 10 times. Routers often rank replies to these probes low, so a slow middle hop with a fine last hop is usually harmless.</div>}
      </div>
    </Card>
  )
}

/** first answering hop whose latency jumps by more than 15 ms over the previous one, or where loss starts */
function hotHop(hops: Hop[]): { n: number; why: string } | null {
  let prev: number | null = null
  for (const h of hops) {
    if (!h.addr || h.avg == null) continue
    if (h.loss != null && h.loss > 0 && h.loss < 100) return { n: h.n, why: 'loss starts here' }
    if (prev != null && h.avg - prev > 15) return { n: h.n, why: 'latency added here' }
    prev = h.avg
  }
  return null
}

function Chain({ hops, hot }: { hops: Hop[]; hot?: number }) {
  const gap = 74, pad = 30, W = pad * 2 + gap * (hops.length - 1)
  return (
    <div className="lat-chain">
      <svg width={Math.max(W, 120)} height={64} role="img" aria-label="Hop chain">
        {hops.slice(1).map((_, i) => <line key={i} className="ln" x1={pad + gap * i} x2={pad + gap * (i + 1)} y1={30} y2={30} />)}
        {hops.map((h, i) => {
          const cx = pad + gap * i
          return (
            <g key={h.n}>
              {hot === h.n && <circle className="hot" cx={cx} cy={30} r={13} />}
              <circle className={'lat-c-' + (h.addr ? dTone(h.avg) : 'off')} cx={cx} cy={30} r={8}><title>{h.addr || 'No reply'}</title></circle>
              <text x={cx} y={14} textAnchor="middle">{h.addr && h.avg != null ? ms(h.avg).replace(' ms', '') : ''}</text>
              <text x={cx} y={56} textAnchor="middle">{h.n}</text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}

const gradeTone = (g?: string) => (!g ? 'off' : g[0] === 'A' ? 'ok' : g === 'B' || g === 'C' ? 'warn' : 'bad')

function Bufferbloat() {
  const [hist, setHist] = useState<BB[] | null>(null)
  useEffect(() => { xget<{ history: BB[] }>('latency', 'bufferbloat').then((r) => setHist(r.history || [])).catch(() => setHist([])) }, [])
  const last = hist?.[0]
  const vals = last ? [['Idle', last.idle], ['Download', last.down], ['Upload', last.up]] as [string, number | null][] : []
  const mx = Math.max(1, ...vals.map(([, v]) => v ?? 0))
  return (
    <Card title="Bufferbloat" icon={<Timer size={16} />} act={last && <span className="dim">{last.target} · {dateTime(last.t)}</span>}>
      {hist && !last && <div className="dim">No grade yet. Run a speedtest on the Diagnostics page to measure it.</div>}
      {last && (
        <div className="lat-bb">
          <div className={'lat-grade lat-g-' + gradeTone(last.grade)}>{last.grade}</div>
          <div className="lat-bars">
            {vals.map(([l, v]) => (
              <div key={l} className="lat-bar"><span className="k">{l}</span>
                <span className="track"><i className={l === 'Idle' ? 'idle' : 'load'} style={{ width: v == null ? 0 : Math.max(2, (v / mx) * 100) + '%' }} /></span>
                <span className="num">{ms(v)}</span></div>
            ))}
            <div className="dim" style={{ fontSize: 12 }}>Added under load: download {last.add_down == null ? '–' : '+' + ms(last.add_down)}, upload {last.add_up == null ? '–' : '+' + ms(last.add_up)}</div>
          </div>
          <div className="lat-bbh">
            {(hist || []).slice(0, 8).map((h) => (
              <div key={h.t} className="row"><span className={'lat-gchip lat-g-' + gradeTone(h.grade)}>{h.grade}</span>
                <span className="grow dim">{dateTime(h.t)}</span>
                <span className="num dim">+{ms(h.add_down).replace(' ms', '')} / +{ms(h.add_up).replace(' ms', '')} ms</span></div>
            ))}
          </div>
        </div>
      )}
      <div className="dim" style={{ fontSize: 12.5, marginTop: 8 }}>The grade comes from the speedtest on the Diagnostics page: the gateway and 1.1.1.1 are pinged every 200 ms during the test and compared with 5 s before it. A+ under 5 ms added, A under 30, B under 60, C under 200, D under 400.</div>
    </Card>
  )
}

const HOURS = Array.from({ length: 24 }, (_, i) => i)
const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const hh = (h: number) => String(h).padStart(2, '0') + ':00'

function BestTime({ targets }: { targets: Tgt[] }) {
  const [tid, setTid] = useState('')
  const [data, setData] = useState<{ cells: Cell[][]; best: Best[] } | null>(null)
  const [err, setErr] = useState('')
  const cur = targets.find((t) => t.id === tid) ? tid : targets[0]?.id
  useEffect(() => {
    if (!cur) return
    let dead = false
    setData(null); setErr('')
    xget<{ cells: Cell[][]; best: Best[] }>('latency', 'besttime', { target: cur }).then((d) => !dead && setData(d)).catch((e) => !dead && setErr(String(e.message || e)))
    return () => { dead = true }
  }, [cur])
  const flat = (data?.cells || []).flat().filter((c): c is NonNullable<Cell> => !!c && c.p50 != null)
  const lo = Math.min(...flat.map((c) => c.p50!)), hi = Math.max(...flat.map((c) => c.p50!))
  const isBest = (d: number, h: number) => (data?.best || []).some((b) => b.wd === d && b.h === h)
  const sent = (b: Best) => `${WD[b.wd]} ${hh(b.h)}–${hh((b.h + 1) % 24)} (p50 ${ms(b.p50)}, ${pct(b.loss, b.loss > 0 && b.loss < 10 ? 1 : 0)} loss)`
  return (
    <Card title="Best time to play" icon={<CalendarClock size={16} />}
      act={targets.length > 0 && <Seg value={cur || ''} options={targets.map((t) => [t.id, t.label] as [string, string])} onChange={setTid} />}>
      {err && <div className="err">{err}</div>}
      {!data && !err && <div className="dim">Loading…</div>}
      {data && !flat.length && <div className="dim">Not enough data yet.</div>}
      {data && flat.length > 0 && (
        <div className="col" style={{ gap: 10 }}>
          {data.best.length > 0 && (
            <div>
              <b>Best time: {sent(data.best[0])}</b>
              {data.best.length > 1 && <div className="dim" style={{ fontSize: 12.5 }}>Also good: {data.best.slice(1).map(sent).join('; ')}</div>}
            </div>
          )}
          <div className="lat-heat" role="img" aria-label="Median latency by weekday and hour">
            <span />{HOURS.map((h) => <span key={h} className="hl">{h % 3 === 0 ? h : ''}</span>)}
            {data.cells.map((row, d) => (
              <React.Fragment key={d}>
                <span className="dl">{WD[d]}</span>
                {row.map((c, h) => {
                  const f = c && c.p50 != null && hi > lo ? (c.p50 - lo) / (hi - lo) : 0
                  return <span key={h} className={'cell' + (c && c.loss >= 1 ? ' loss' : '') + (isBest(d, h) ? ' best' : '')}
                    style={c && c.p50 != null ? { background: `color-mix(in srgb, var(--bad) ${Math.round(f * 100)}%, var(--ok))` } : undefined}
                    title={c && c.p50 != null ? `${WD[d]} ${hh(h)}: p50 ${ms(c.p50)}, ${pct(c.loss, 1)} loss` : `${WD[d]} ${hh(h)}: no data`} />
                })}
              </React.Fragment>
            ))}
          </div>
          <div className="lat-legend"><span>Last 30 days, median per weekday and hour</span><span><i style={{ background: 'var(--ok)' }} />{ms(lo)}</span><span><i style={{ background: 'var(--bad)' }} />{ms(hi)}</span><span>Red outline: 1 % or more loss</span><span>White outline: best slots</span></div>
        </div>
      )}
    </Card>
  )
}

function Routes({ targets }: { targets: Tgt[] }) {
  const [tid, setTid] = useState('')
  const [list, setList] = useState<RouteEntry[] | null>(null)
  const [err, setErr] = useState('')
  const cur = targets.find((t) => t.id === tid) ? tid : targets[0]?.id
  useEffect(() => {
    if (!cur) return
    let dead = false
    setList(null); setErr('')
    xget<{ routes: RouteEntry[] }>('latency', 'routes', { target: cur }).then((d) => !dead && setList(d.routes || [])).catch((e) => !dead && setErr(String(e.message || e)))
    return () => { dead = true }
  }, [cur])
  const block = (a: string) => a.includes(':') ? a.split(':').slice(0, 3).join(':') : a.split('.').slice(0, 3).join('.')
  const blocks = (r?: RouteEntry) => new Set((r?.hops || []).filter((h): h is string => !!h).map(block))
  return (
    <Card title="Route history" icon={<GitBranch size={16} />}
      act={targets.length > 0 && <Seg value={cur || ''} options={targets.map((t) => [t.id, t.label] as [string, string])} onChange={setTid} />}>
      {err && <div className="err">{err}</div>}
      {list && !list.length && <div className="dim">No route recorded yet. The route to each target is traced every 30 minutes.</div>}
      <div className="col" style={{ gap: 12 }}>
        {(list || []).map((r, i) => {
          const older = blocks(list![i + 1]), newer = blocks(list![i - 1])
          return (
            <div key={r.t}>
              <div className="dim" style={{ fontSize: 12 }}>{dateTime(r.t)}{i === 0 ? ' · current' : ''}{i === (list!.length - 1) ? ' · first seen' : ''}</div>
              <div className="lat-route">
                {r.hops.map((h, j) => {
                  const cls = !h ? 'star' : i < list!.length - 1 && !older.has(block(h)) ? 'new' : i > 0 && !newer.has(block(h)) ? 'gone' : ''
                  return <span key={j} className={'hop ' + cls} title={cls === 'new' ? 'New on this route' : cls === 'gone' ? 'Replaced by a later route' : undefined}>{h || '*'}</span>
                })}
              </div>
            </div>
          )
        })}
      </div>
    </Card>
  )
}

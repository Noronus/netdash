import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Plus, Trash2, Zap } from 'lucide-react'
import { Full } from '../api'
import { xget, xpost, xsum } from '../x'
import { Badge, Card, DevIcon, Rate, Seg } from '../components/ui'
import { bytes, num, rate } from '../format'
import '../components/traffic.css'

type Tab = 'live' | 'history' | 'wrapped'
type LiveDev = { mac: string; name: string; up: number; down: number; spark: [number, number][] }
type Rule = { id: string; mac: string; dir: 'down' | 'up' | 'both'; mbit: number; secs: number }
type Firing = { rule: string; mac: string; name: string; since: number; now?: number }
type Row = { t: number; label: string; rx: number; tx: number }
type Test = { t: number; down: number; up: number }
type Contract = { down_mbit?: number; up_mbit?: number }
type Month = {
  ym: string; days_with_data: number; days_in_month: number
  wan: { rx: number; tx: number; total: number }
  busiest_device: { mac: string; name: string; up: number; down: number } | null
  busiest_hour: { t: number; bytes: number } | null
  dns: { queries: number; blocked: number; top_client: { name: string; queries: number } | null }
  outage: { minutes: number; incidents: number }
  speedtests: { count: number; fastest: Test | null; slowest: Test | null }
  new_devices: number
}

const open = (mac: string) => { location.hash = '#/traffic?d=' + mac }

export default function Traffic({ full }: { full: Full }) {
  const [tab, setTab] = useState<Tab>('live')
  return (
    <>
      <div className="row" style={{ marginBottom: 16 }}>
        <Seg<Tab> value={tab} onChange={setTab} options={[['live', 'Live'], ['history', 'History'], ['wrapped', 'Wrapped']]} />
      </div>
      {tab === 'live' && <Live full={full} />}
      {tab === 'history' && <History />}
      {tab === 'wrapped' && <Wrapped />}
    </>
  )
}

/* ---------------------------------------------------------------- live */

function Spark({ data }: { data: [number, number][] }) {
  const w = 120, h = 28
  if (data.length < 2) return <svg className="tf-spark" viewBox={`0 0 ${w} ${h}`} />
  const max = Math.max(1, ...data.map((p) => Math.max(p[0], p[1])))
  const path = (i: 0 | 1) => data.map((p, k) => (k ? 'L' : 'M') + ((k / (data.length - 1)) * w).toFixed(1) + ' ' + (h - 2 - (p[i] / max) * (h - 4)).toFixed(1)).join(' ')
  return (
    <svg className="tf-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <path d={path(0) + ` L ${w} ${h} L 0 ${h} Z`} fill="var(--up)" opacity=".15" />
      <path d={path(1) + ` L ${w} ${h} L 0 ${h} Z`} fill="var(--down)" opacity=".2" />
      <path d={path(1)} fill="none" stroke="var(--down)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      <path d={path(0)} fill="none" stroke="var(--up)" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function Live({ full }: { full: Full }) {
  const [live, setLive] = useState<Record<string, LiveDev>>({})
  const [rules, setRules] = useState<Rule[]>([])
  const [err, setErr] = useState('')
  const sum = xsum<{ firing: Firing[] }>(full, 'bandwidth')
  const firing = sum?.firing || []
  const firingMacs = new Set(firing.map((f) => f.mac))

  useEffect(() => {
    let on = true
    const load = () => xget<{ devices: LiveDev[] }>('bandwidth', 'live').then((r) => on && setLive(Object.fromEntries(r.devices.map((d) => [d.mac, d])))).catch(() => {})
    load()
    const t = setInterval(load, 5000)
    xget<{ rules: Rule[] }>('bandwidth', 'rules').then((r) => on && setRules(r.rules)).catch(() => {})
    return () => { on = false; clearInterval(t) }
  }, [])

  const rows = useMemo(() => full.devices.filter((d) => d.up + d.down > 0).sort((a, b) => b.up + b.down - (a.up + a.down)).slice(0, 40), [full.devices])
  const total = rows.reduce((s, d) => s + d.up + d.down, 0) || 1
  const maxShare = rows.length ? (rows[0].up + rows[0].down) / total : 1

  async function save(next: Rule[]) {
    setErr('')
    try {
      const r = await xpost<{ rules: Rule[] }>('bandwidth', 'rules', { rules: next })
      setRules(r.rules)
    } catch (e: any) { setErr(e.message || String(e)) }
  }

  return (
    <div className="grid">
      <Card className="c12" title="Who is using the line" icon={<Zap size={16} />} act={<span>{rate(total)} total</span>} flush>
        <div className="tbl-wrap">
          <table className="tbl">
            <thead><tr><th>Device</th><th className="r">Down</th><th className="r">Up</th><th>Last 5 min</th><th>Share</th></tr></thead>
            <tbody>
              {rows.map((d) => (
                <tr key={d.mac} className={firingMacs.has(d.mac) ? 'tf-fire' : ''} onClick={() => open(d.mac)}>
                  <td><span className="row"><DevIcon icon={d.icon || d.icon_auto} on={d.online} size={16} /><span className="ell">{d.name}</span>{firingMacs.has(d.mac) && <Badge t="bad">over limit</Badge>}</span></td>
                  <td className="r"><Rate v={d.down} dir="d" /></td>
                  <td className="r"><Rate v={d.up} dir="u" /></td>
                  <td><Spark data={live[d.mac]?.spark || []} /></td>
                  <td className="tf-share"><div className="row"><div className="meter grow"><i style={{ width: (100 * (d.up + d.down)) / total / maxShare + '%' }} /></div><span className="num dim" style={{ width: 38, textAlign: 'right', fontSize: 12 }}>{Math.round((100 * (d.up + d.down)) / total)} %</span></div></td>
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={5} className="dim">No traffic right now.</td></tr>}
            </tbody>
          </table>
        </div>
      </Card>
      <Card className="c12 tf-rules" title="Rules" act={<span>{rules.length} / 20</span>}>
        <div className="col" style={{ gap: 8 }}>
          {rules.map((r) => {
            const fire = firing.filter((f) => f.rule === r.id)
            const dev = r.mac === 'any' ? 'Any device' : full.devices.find((d) => d.mac === r.mac)?.name || r.mac
            return (
              <div key={r.id} className={'tf-rule' + (fire.length ? ' fire' : '')}>
                <span className="grow ell"><b>{dev}</b> <span className="dim">{r.dir === 'both' ? 'up or down' : r.dir} above</span> {r.mbit} Mbit/s <span className="dim">for {r.secs} s</span></span>
                {fire.length > 0 && <Badge t="bad">firing: {fire.map((f) => f.name).join(', ')}</Badge>}
                <button className="btn ghost sm" title="Delete rule" onClick={() => save(rules.filter((x) => x.id !== r.id))}><Trash2 size={14} /></button>
              </div>
            )
          })}
          {!rules.length && <span className="dim">No rules yet. A rule raises an alert when a device stays above a speed.</span>}
        </div>
        <RuleForm full={full} disabled={rules.length >= 20} onAdd={(r) => save([...rules, r])} />
        {err && <div style={{ color: 'var(--bad)', marginTop: 8, fontSize: 12.5 }}>{err}</div>}
      </Card>
    </div>
  )
}

function RuleForm({ full, onAdd, disabled }: { full: Full; onAdd: (r: Rule) => void; disabled: boolean }) {
  const [mac, setMac] = useState('any')
  const [dir, setDir] = useState<Rule['dir']>('down')
  const [mb, setMb] = useState('100')
  const [secs, setSecs] = useState('120')
  const devs = [...full.devices].sort((a, b) => a.name.localeCompare(b.name))
  return (
    <div className="tf-form">
      <label className="dlabel">Device
        <select className="input" value={mac} onChange={(e) => setMac(e.target.value)}>
          <option value="any">Any device</option>
          {devs.map((d) => <option key={d.mac} value={d.mac}>{d.name}</option>)}
        </select>
      </label>
      <label className="dlabel">Direction
        <select className="input" value={dir} onChange={(e) => setDir(e.target.value as Rule['dir'])}>
          <option value="down">Download</option><option value="up">Upload</option><option value="both">Either</option>
        </select>
      </label>
      <label className="dlabel">Mbit/s<input className="input" style={{ width: 100 }} inputMode="decimal" value={mb} onChange={(e) => setMb(e.target.value)} /></label>
      <label className="dlabel">Seconds<input className="input" style={{ width: 100 }} inputMode="numeric" value={secs} onChange={(e) => setSecs(e.target.value.replace(/\D/g, ''))} /></label>
      <button className="btn primary" disabled={disabled} onClick={() => onAdd({ id: '', mac, dir, mbit: Number(mb), secs: Number(secs) })}><Plus size={14} />Add rule</button>
    </div>
  )
}

/* ---------------------------------------------------------------- history */

type Unit = 'hour' | 'day' | 'month' | 'year'

function StackBars({ rows, unit }: { rows: Row[]; unit: Unit }) {
  const W = 900, H = 220, L = 52, B = 22, T = 8
  const max = Math.max(1, ...rows.map((r) => r.rx + r.tx))
  const bw = (W - L) / Math.max(rows.length, 1)
  const every = Math.ceil(rows.length / 12)
  const short = (r: Row) => (unit === 'day' ? r.label.slice(5) : unit === 'hour' ? r.label : r.label)
  return (
    <svg className="tf-chart" viewBox={`0 0 ${W} ${H}`}>
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line className="grid-l" x1={L} x2={W} y1={T + (H - B - T) * (1 - f)} y2={T + (H - B - T) * (1 - f)} />
          <text x={L - 6} y={T + (H - B - T) * (1 - f) + 3} textAnchor="end">{bytes(max * f)}</text>
        </g>
      ))}
      {rows.map((r, i) => {
        const hr = ((r.rx + r.tx) / max) * (H - B - T)
        const hx = (r.tx / max) * (H - B - T)
        const x = L + i * bw
        return (
          <g key={r.t + r.label} className="bar">
            <rect className="bar-rx" x={x + bw * 0.12} width={bw * 0.76} y={H - B - hr} height={Math.max(0, hr - hx)} rx="1.5" />
            <rect className="bar-tx" x={x + bw * 0.12} width={bw * 0.76} y={H - B - hx} height={hx} />
            <rect x={x} width={bw} y={T} height={H - B - T} fill="transparent"><title>{`${r.label}: down ${bytes(r.rx)}, up ${bytes(r.tx)}`}</title></rect>
            {i % every === 0 && <text x={x + bw / 2} y={H - 6} textAnchor="middle">{short(r)}</text>}
          </g>
        )
      })}
    </svg>
  )
}

function Heatmap({ data }: { data: { days: string[]; total: number[][] } }) {
  const L = 48, T = 14, cw = 30, ch = 14
  const W = L + 24 * cw
  const H = T + data.days.length * ch + 4
  const max = Math.max(1, ...data.total.flat())
  return (
    <svg className="tf-heat" viewBox={`0 0 ${W} ${H}`}>
      {[0, 3, 6, 9, 12, 15, 18, 21].map((h) => <text key={h} x={L + h * cw + cw / 2} y={9} textAnchor="middle">{String(h).padStart(2, '0')}</text>)}
      {data.days.map((d, i) => (
        <g key={d}>
          {i % 3 === 0 && <text x={L - 6} y={T + i * ch + ch - 3} textAnchor="end">{d.slice(5)}</text>}
          {data.total[i].map((v, h) => (
            <rect key={h} className="cell" x={L + h * cw + 1} y={T + i * ch + 1} width={cw - 2} height={ch - 2} rx="2" opacity={v ? 0.08 + 0.92 * Math.sqrt(v / max) : 0.04}>
              <title>{`${d} ${String(h).padStart(2, '0')}:00, ${bytes(v)}`}</title>
            </rect>
          ))}
        </g>
      ))}
    </svg>
  )
}

function StChart({ tests, field, contract, cls }: { tests: Test[]; field: 'down' | 'up'; contract?: number; cls: string }) {
  const W = 900, H = 170, L = 52, B = 20, T = 8
  if (!tests.length) return <div className="dim" style={{ padding: 12 }}>No speedtests yet. Run one under Diagnostics.</div>
  const ts = tests.map((t) => t.t)
  const t0 = Math.min(...ts), t1 = Math.max(...ts, t0 + 1)
  const max = Math.max(contract || 0, ...tests.map((t) => t[field]), 1) * 1.1
  const X = (t: number) => L + ((t - t0) / (t1 - t0)) * (W - L - 10)
  const Y = (v: number) => T + (1 - v / max) * (H - B - T)
  const fmtD = (t: number) => new Date(t * 1000).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' })
  return (
    <svg className="tf-chart tf-st" viewBox={`0 0 ${W} ${H}`}>
      {[0, 0.5, 1].map((f) => <g key={f}><line className="grid-l" x1={L} x2={W} y1={Y(max * f)} y2={Y(max * f)} /><text x={L - 6} y={Y(max * f) + 3} textAnchor="end">{Math.round(max * f)}</text></g>)}
      {contract ? <><rect className="band" x={L} width={W - L} y={Y(contract)} height={Y(contract * 0.8) - Y(contract)} /><line className="line" x1={L} x2={W} y1={Y(contract)} y2={Y(contract)} /></> : null}
      {tests.map((t) => {
        const bad = contract ? t[field] < contract * 0.8 : false
        return <circle key={t.t} cx={X(t.t)} cy={Y(t[field])} r={bad ? 4.5 : 3.5} className={bad ? 'dot-bad' : cls}><title>{`${fmtD(t.t)}: ${t[field]} Mbit/s`}</title></circle>
      })}
      <text x={L} y={H - 5}>{fmtD(t0)}</text><text x={W - 10} y={H - 5} textAnchor="end">{fmtD(t1)}</text>
    </svg>
  )
}

function History() {
  const [unit, setUnit] = useState<Unit>('day')
  const [rows, setRows] = useState<Row[]>([])
  const [heat, setHeat] = useState<{ days: string[]; total: number[][] } | null>(null)
  const [st, setSt] = useState<{ tests: Test[]; contract: Contract }>({ tests: [], contract: {} })
  const [cd, setCd] = useState({ d: '', u: '' })
  const [err, setErr] = useState('')
  useEffect(() => { xget<{ rows: Row[] }>('wanhist', 'periods', { unit }).then((r) => setRows(r.rows)).catch(() => setRows([])) }, [unit])
  useEffect(() => {
    xget('wanhist', 'heatmap', { days: 30 }).then(setHeat).catch(() => {})
    xget<{ tests: Test[]; contract: Contract }>('wanhist', 'speedtests').then((r) => {
      setSt(r)
      setCd({ d: r.contract.down_mbit ? String(r.contract.down_mbit) : '', u: r.contract.up_mbit ? String(r.contract.up_mbit) : '' })
    }).catch(() => {})
  }, [])
  async function saveContract() {
    setErr('')
    try {
      const r = await xpost<{ contract: Contract }>('wanhist', 'contract', { down_mbit: Number(cd.d) || 0, up_mbit: Number(cd.u) || 0 })
      setSt((s) => ({ ...s, contract: r.contract }))
    } catch (e: any) { setErr(e.message || String(e)) }
  }
  const tests = [...st.tests].sort((a, b) => a.t - b.t)
  const tot = rows.reduce((s, r) => ({ rx: s.rx + r.rx, tx: s.tx + r.tx }), { rx: 0, tx: 0 })
  return (
    <div className="grid">
      <Card className="c12" title="Internet traffic" act={<Seg<Unit> value={unit} onChange={setUnit} options={[['hour', 'Hours'], ['day', 'Days'], ['month', 'Months'], ['year', 'Years']]} />}>
        <div className="tf-legend" style={{ marginBottom: 8 }}>
          <span><i style={{ background: 'var(--down)' }} />Download {bytes(tot.rx)}</span><span><i style={{ background: 'var(--up)' }} />Upload {bytes(tot.tx)}</span>
        </div>
        {rows.length ? <StackBars rows={rows} unit={unit} /> : <div className="dim" style={{ padding: 16 }}>No WAN history yet.</div>}
      </Card>
      <Card className="c12" title="Busiest hours, last 30 days" act={<span>brighter is busier</span>}>
        {heat ? <Heatmap data={heat} /> : <div className="dim">Loading</div>}
      </Card>
      <Card className="c12" title="Speedtests" act={
        <div className="tf-contract">
          <label className="dlabel">Contract down (Mbit/s)<input className="input" inputMode="decimal" value={cd.d} onChange={(e) => setCd({ ...cd, d: e.target.value })} /></label>
          <label className="dlabel">Contract up (Mbit/s)<input className="input" inputMode="decimal" value={cd.u} onChange={(e) => setCd({ ...cd, u: e.target.value })} /></label>
          <button className="btn sm" onClick={saveContract}>Save</button>
        </div>}>
        {err && <div style={{ color: 'var(--bad)', fontSize: 12.5 }}>{err}</div>}
        <div className="dim" style={{ fontSize: 12, margin: '2px 0' }}>Download (Mbit/s). Shaded band is 80 to 100 % of contract, red dots are below 80 %.</div>
        <StChart tests={tests} field="down" contract={st.contract.down_mbit} cls="dot-ok" />
        <div className="dim" style={{ fontSize: 12, margin: '10px 0 2px' }}>Upload (Mbit/s)</div>
        <StChart tests={tests} field="up" contract={st.contract.up_mbit} cls="dot-up" />
      </Card>
    </div>
  )
}

/* ---------------------------------------------------------------- wrapped */

const monthName = (ym: string) => new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })
const hourText = (t: number) => new Date(t * 1000).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

function tiles(m: Month): { k: string; v: string; s: string }[] {
  const out: { k: string; v: string; s: string }[] = []
  if (m.busiest_device) out.push({ k: 'Busiest device', v: m.busiest_device.name, s: bytes(m.busiest_device.up + m.busiest_device.down) })
  if (m.busiest_hour) out.push({ k: 'Busiest hour', v: hourText(m.busiest_hour.t), s: bytes(m.busiest_hour.bytes) })
  out.push({ k: 'DNS queries', v: num(m.dns.queries), s: `${num(m.dns.blocked)} blocked${m.dns.top_client ? ' · top ' + m.dns.top_client.name : ''}` })
  out.push({ k: 'Outages', v: m.outage.minutes ? Math.round(m.outage.minutes) + ' min' : 'None', s: m.outage.incidents ? `${m.outage.incidents} incident${m.outage.incidents > 1 ? 's' : ''}` : 'Rock solid' })
  const f = m.speedtests.fastest, s = m.speedtests.slowest
  out.push({ k: 'Speedtests', v: f ? `${f.down} Mbit/s` : '–', s: f && s ? `fastest · slowest ${s.down}` : 'none this month' })
  out.push({ k: 'New devices', v: String(m.new_devices), s: `${m.days_with_data} of ${m.days_in_month} days with data` })
  return out
}

function renderCanvas(m: Month): HTMLCanvasElement {
  const W = 1080, H = 1350
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const g = c.getContext('2d')!
  const bg = g.createLinearGradient(0, 0, W, H)
  bg.addColorStop(0, '#4c1d95'); bg.addColorStop(0.55, '#1e1b4b'); bg.addColorStop(1, '#0369a1')
  g.fillStyle = bg; g.fillRect(0, 0, W, H)
  const glow = g.createRadialGradient(W * 0.1, 0, 0, W * 0.1, 0, 700)
  glow.addColorStop(0, 'rgba(167,139,250,.55)'); glow.addColorStop(1, 'rgba(167,139,250,0)')
  g.fillStyle = glow; g.fillRect(0, 0, W, H)
  const font = 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif'
  g.textBaseline = 'alphabetic'; g.fillStyle = 'rgba(255,255,255,.8)'; g.font = `700 30px ${font}`
  g.fillText(monthName(m.ym).toUpperCase(), 80, 120)
  g.fillStyle = '#fff'; g.font = `800 150px ${font}`
  g.fillText(bytes(m.wan.total), 80, 290)
  g.fillStyle = 'rgba(255,255,255,.85)'; g.font = `500 36px ${font}`
  g.fillText(`through your internet line · ${bytes(m.wan.rx)} down, ${bytes(m.wan.tx)} up`, 80, 350)
  const ts = tiles(m)
  const tw = 450, th = 230, gap = 40, x0 = 80, y0 = 430
  const fit = (s: string, max: number) => { let t = s; while (g.measureText(t).width > max && t.length > 1) t = t.slice(0, -1); return t === s ? s : t.trimEnd() + '…' }
  ts.forEach((t, i) => {
    const x = x0 + (i % 2) * (tw + gap), y = y0 + Math.floor(i / 2) * (th + gap)
    g.fillStyle = 'rgba(255,255,255,.13)'
    g.beginPath(); g.roundRect(x, y, tw, th, 30); g.fill()
    g.strokeStyle = 'rgba(255,255,255,.2)'; g.lineWidth = 2; g.stroke()
    g.fillStyle = 'rgba(255,255,255,.7)'; g.font = `700 24px ${font}`; g.fillText(t.k.toUpperCase(), x + 30, y + 56)
    g.fillStyle = '#fff'; g.font = `800 50px ${font}`; g.fillText(fit(t.v, tw - 60), x + 30, y + 135)
    g.fillStyle = 'rgba(255,255,255,.8)'; g.font = `500 25px ${font}`; g.fillText(fit(t.s, tw - 60), x + 30, y + 185)
  })
  g.fillStyle = 'rgba(255,255,255,.6)'; g.font = `600 26px ${font}`; g.fillText('netdash wrapped', 80, H - 70)
  return c
}

function Wrapped() {
  const [months, setMonths] = useState<string[]>([])
  const [ym, setYm] = useState('')
  const [m, setM] = useState<Month | null>(null)
  const [err, setErr] = useState('')
  const first = useRef(true)
  useEffect(() => { xget<{ months: string[] }>('wrapped', 'months').then((r) => setMonths(r.months)).catch(() => {}) }, [])
  useEffect(() => {
    setErr('')
    xget<Month>('wrapped', 'month', ym ? { ym } : undefined).then((r) => { setM(r); if (first.current) { first.current = false; setYm(r.ym) } }).catch((e) => setErr(e.message || String(e)))
  }, [ym])
  function save() {
    if (!m) return
    renderCanvas(m).toBlob((b) => {
      if (!b) return
      const a = document.createElement('a')
      a.href = URL.createObjectURL(b); a.download = `netdash-wrapped-${m.ym}.png`; a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 2000)
    }, 'image/png')
  }
  const opts = months.includes(ym) || !ym ? months : [ym, ...months]
  return (
    <>
      <div className="tf-wrap-head">
        <select className="input" value={ym} onChange={(e) => setYm(e.target.value)}>
          {opts.map((x) => <option key={x} value={x}>{monthName(x)}</option>)}
        </select>
        <button className="btn primary" onClick={save} disabled={!m}><Download size={14} />Save image</button>
      </div>
      {err && <div style={{ color: 'var(--bad)' }}>{err}</div>}
      {m && (
        <div className="tf-card">
          <div className="tf-month">{monthName(m.ym)}</div>
          <div className="tf-big">{bytes(m.wan.total)}</div>
          <div className="tf-sub">through your internet line · {bytes(m.wan.rx)} down, {bytes(m.wan.tx)} up</div>
          <div className="tf-tiles">
            {tiles(m).map((t) => <div key={t.k} className="tf-tile"><div className="k">{t.k}</div><div className="v">{t.v}</div><div className="s">{t.s}</div></div>)}
          </div>
        </div>
      )}
    </>
  )
}

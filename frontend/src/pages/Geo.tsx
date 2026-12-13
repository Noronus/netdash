import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Download, Globe2, Map as MapIcon, RefreshCw, X } from 'lucide-react'
import { Full } from '../api'
import { Badge, Card, Seg } from '../components/ui'
import { bytes, dateTime, num, rate } from '../format'
import { xget, xpost, xsum } from '../x'
import worldRaw from '../components/world-110m.json'
import '../components/geo.css'

type WorldC = { cc: string; n: string; ll: [number, number]; r: number[][] }
const WORLD = worldRaw as unknown as WorldC[]
const CENTROID: Record<string, [number, number]> = {}
for (const c of WORLD) if (c.cc) CENTROID[c.cc] = c.ll
// small countries missing from the 110m outline
Object.assign(CENTROID, { SG: [103.8, 1.35], HK: [114.2, 22.3], MT: [14.4, 35.9], MC: [7.4, 43.7], LI: [9.55, 47.15], MU: [57.5, -20.3], BH: [50.55, 26.05], MV: [73.5, 3.2] })

type Attribution = { text: string; url: string; licence: string }
type Status = { db: boolean; date?: string; month?: string; size?: number; sha256?: string; downloaded?: number; approx_mb: number; error?: string
  auto_update: boolean; ptr: boolean; home?: string | null; attribution: Attribution }
type Country = { cc: string; name: string; up: number; down: number; conns: number; day_up: number; day_down: number }
type Live = { home: string | null; countries: Country[]; arcs: { from: string | null; to: string; up: number; down: number }[]; up: number; down: number
  spark: { t: number; up: number; down: number }[]; attribution: Attribution }
type Sankey = { hours: number; devices: { mac: string; name: string; total: number }[]; countries: { cc: string; name: string; total: number }[]
  links: { mac: string; cc: string; up: number; down: number }[]; attribution: Attribution }
type Detail = { cc: string; name: string; devices: { mac: string; name: string; up: number; down: number }[]
  ips: { ip: string; up: number; down: number; last: number; ptr: string | null; devices: { mac: string; name: string }[] }[]; ptr_enabled: boolean }

const ATTR: Attribution = { text: 'IP geolocation by DB-IP', url: 'https://db-ip.com', licence: 'CC BY 4.0' }
const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
const PALETTE = ['#7aa2ff', '#a78bfa', '#2ec4a9', '#f5a524', '#ff7eb6', '#6fd3ff', '#c3e88d', '#ffb86c', '#9aa3b4']
const openDev = (mac: string) => { if (mac && mac !== 'other') location.hash = '#/geo?d=' + mac }
const rad = Math.PI / 180

export function Attr({ a }: { a?: Attribution }) {
  const x = a || ATTR
  return <span className="geo-attr"><a href={x.url} target="_blank" rel="noopener noreferrer">{x.text}</a> ({x.licence})</span>
}

function usePoll<T>(path: string, query: Record<string, string | number> | undefined, ms: number, on: boolean, deps: any[] = []) {
  const [data, setData] = useState<T | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    if (!on) return
    let live = true
    const load = () => xget<T>('geo', path, query).then((d) => { if (live) { setData(d); setErr('') } }).catch((e) => live && setErr(String(e.message || e)))
    load()
    const t = setInterval(load, ms)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, path, ms, ...deps])
  return { data, err }
}

export default function Geo({ full }: { full: Full }) {
  const sum = xsum<{ db: boolean; countries_now: number }>(full, 'geo')
  const [st, setSt] = useState<Status | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const loadSt = useCallback(() => { xget<Status>('geo', 'status').then(setSt).catch((e) => setErr(String(e.message || e))) }, [])
  useEffect(loadSt, [loadSt, sum?.db])
  const hasDb = !!st?.db

  const download = async () => {
    setBusy(true); setErr('')
    try { const r = await xpost('geo', 'download'); setSt(r.status) } catch (e: any) { setErr(String(e.message || e)) }
    setBusy(false)
  }
  const setCfg = async (patch: Record<string, any>) => {
    try { const r = await xpost('geo', 'settings', patch); setSt(r.status) } catch (e: any) { setErr(String(e.message || e)) }
  }

  if (!st) return <div className="col" style={{ gap: 14 }}>{err ? <div className="dim" style={{ color: 'var(--bad)' }}>{err}</div> : <div className="empty">Loading</div>}</div>
  if (!hasDb) {
    return (
      <Card title="Traffic by country" icon={<Globe2 size={16} />}>
        <div className="geo-empty">
          <Globe2 size={40} strokeWidth={1.4} style={{ color: 'var(--text-3)' }} />
          <p>To show where your traffic goes, netdash needs a free IP-to-country database. It is not bundled: it is downloaded once
            from db-ip.com and stored on the firewall. It is updated monthly, manually or automatically if you enable it.</p>
          <button className="btn primary" disabled={busy} onClick={download}>
            <Download size={15} /> {busy ? 'Downloading' : `Download DB-IP Lite (CC BY 4.0, ~${st.approx_mb} MB)`}
          </button>
          {err && <div style={{ color: 'var(--bad)' }}>{err}</div>}
          <Attr a={st.attribution} />
        </div>
      </Card>
    )
  }
  return <GeoMain st={st} err={err} busy={busy} download={download} setCfg={setCfg} />
}

function GeoMain({ st, err, busy, download, setCfg }: { st: Status; err: string; busy: boolean; download: () => void; setCfg: (p: Record<string, any>) => void }) {
  const [sel, setSel] = useState<string | null>(null)
  const [hours, setHours] = useState<'24' | '168' | '720'>('24')
  const live = usePoll<Live>('live', undefined, 5000, true)
  const sk = usePoll<Sankey>('sankey', { hours }, 60000, true, [hours])
  const det = usePoll<Detail>('country', { cc: sel || '', hours }, 10000, !!sel, [sel, hours])
  const home = live.data?.home || st.home || null
  const homeOpts = useMemo(() => WORLD.filter((c) => c.cc).sort((a, b) => a.n.localeCompare(b.n)), [])
  return (
    <div className="col" style={{ gap: 14 }}>
      {(err || live.err) && <div className="dim" style={{ color: 'var(--bad)' }}>{err || live.err}</div>}
      <div className="geo-main">
        <GeoMap live={live.data} home={home} sel={sel} onSel={setSel} />
        <div className="geo-side">
          {sel ? <Side detail={det.data?.cc === sel ? det.data : null} cc={sel} name={live.data?.countries.find((c) => c.cc === sel)?.name || sel} onClose={() => setSel(null)} />
            : <Card title="Countries now" icon={<Globe2 size={16} />}>
              <div className="geo-list">
                {(live.data?.countries || []).filter((c) => c.cc !== '??').slice(0, 14).map((c) => (
                  <div key={c.cc} className="geo-row click" onClick={() => c.cc !== 'VPN' && setSel(c.cc)}>
                    <div><div>{c.name}</div><div className="sub">{c.conns} connections, 24 h {bytes(c.day_up + c.day_down)}</div></div>
                    <div className="val"><div className="u">{rate(c.up)}</div><div className="d">{rate(c.down)}</div></div>
                  </div>
                ))}
                {!live.data?.countries.length && <div className="empty">Waiting for traffic</div>}
              </div>
              <div style={{ marginTop: 8 }}><Attr a={live.data?.attribution} /></div>
            </Card>}
        </div>
      </div>
      <Card title="Devices to countries" icon={<MapIcon size={16} />}
        act={<Seg<'24' | '168' | '720'> value={hours} onChange={setHours} options={[['24', '24 h'], ['168', '7 days'], ['720', '30 days']]} />}>
        {sk.data ? <SankeyChart data={sk.data} onCountry={(cc) => cc !== 'other' && cc !== 'VPN' && setSel(cc)} /> : <div className="empty">Loading</div>}
        <div style={{ marginTop: 6 }}><Attr a={sk.data?.attribution} /></div>
      </Card>
      <Card title="Database" icon={<Download size={16} />}>
        <div className="geo-set">
          <span>DB-IP IP to Country Lite, built {st.date || 'unknown'}{st.size ? `, ${bytes(st.size)}` : ''}
            {st.downloaded ? `, downloaded ${dateTime(st.downloaded)}` : ''}</span>
          <button className="btn sm" disabled={busy} onClick={download}><RefreshCw size={13} /> {busy ? 'Updating' : 'Update'}</button>
          <label><input type="checkbox" checked={st.auto_update} onChange={(e) => setCfg({ auto_update: e.target.checked })} /> Update monthly</label>
          <label title="Reverse DNS lookups are sent to the firewall's resolver">
            <input type="checkbox" checked={st.ptr} onChange={(e) => setCfg({ ptr: e.target.checked })} /> Resolve host names (PTR)</label>
          <label>Home country{' '}
            <select value={home || ''} onChange={(e) => setCfg({ home: e.target.value })}>
              <option value="">{st.home ? 'Automatic' : 'Not set'}</option>
              {homeOpts.map((c) => <option key={c.cc} value={c.cc}>{c.n}</option>)}
            </select>
          </label>
          <Attr a={st.attribution} />
        </div>
        {(err || st.error) && <div style={{ color: 'var(--bad)', marginTop: 6 }}>{err || st.error}</div>}
      </Card>
    </div>
  )
}

function Side({ detail, cc, name, onClose }: { detail: Detail | null; cc: string; name: string; onClose: () => void }) {
  return (
    <Card title={detail?.name || name} icon={<Globe2 size={16} />} act={<button className="btn ghost sm" onClick={onClose} aria-label="Clear filter"><X size={14} /></button>}>
      {!detail ? <div className="empty">Loading</div> : <>
        <div className="geo-h" style={{ marginTop: 0 }}>Devices</div>
        <div className="geo-list">
          {detail.devices.map((d) => (
            <div key={d.mac} className="geo-row click" onClick={() => openDev(d.mac)}>
              <div>{d.name}</div>
              <div className="val"><span className="u">{bytes(d.up)}</span> / <span className="d">{bytes(d.down)}</span></div>
            </div>
          ))}
          {!detail.devices.length && <div className="empty">No traffic in this period</div>}
        </div>
        <div className="geo-h">Top remote addresses {!detail.ptr_enabled && <Badge>no host names</Badge>}</div>
        <div className="geo-list">
          {detail.ips.map((i) => (
            <div key={i.ip} className="geo-row">
              <div style={{ minWidth: 0 }}>
                <div className="mono">{i.ip}</div>
                <div className="sub">{i.ptr || i.devices.map((d) => d.name).join(', ')}</div>
              </div>
              <div className="val">{bytes(i.up + i.down)}</div>
            </div>
          ))}
          {!detail.ips.length && <div className="empty">No addresses seen since the last restart</div>}
        </div>
      </>}
      <div style={{ marginTop: 8 }}><Attr /></div>
    </Card>
  )
}

// ---- map (globe + flat) ---------------------------------------------------------------------------------------

type View = { lam: number; phi: number }

function GeoMap({ live, home, sel, onSel }: { live: Live | null; home: string | null; sel: string | null; onSel: (cc: string | null) => void }) {
  const [mode, setMode] = useState<'globe' | 'flat'>('globe')
  const wrap = useRef<HTMLDivElement>(null)
  const cv = useRef<HTMLCanvasElement>(null)
  const dragging = useRef(false)
  // everything the draw loop needs lives in refs so the rAF loop is created once
  const S = useRef({ view: { lam: 10, phi: 22 } as View, live, home, sel, mode, size: [800, 560] as [number, number], idle: 0, dirty: true, raf: 0, centered: false })
  S.current.live = live; S.current.home = home; S.current.sel = sel; S.current.mode = mode

  const schedule = useCallback(() => {
    const s = S.current
    s.dirty = true
    if (s.raf) return
    s.raf = requestAnimationFrame(function tick(ts) {
      s.raf = 0
      const c = cv.current
      if (!c) return
      if (!dragging.current && !reduced() && s.mode === 'globe' && ts - s.idle > 3000) s.view.lam = (s.view.lam + 0.04) % 360
      draw(c, s, ts)
      s.dirty = false
      if (!reduced()) s.raf = requestAnimationFrame(tick)
    })
  }, [])

  useEffect(() => {
    if (!S.current.centered && home && CENTROID[home]) { S.current.view = { lam: CENTROID[home][0], phi: Math.max(-50, Math.min(60, CENTROID[home][1] - 10)) }; S.current.centered = true }
    schedule()
  }, [live, home, sel, mode, schedule])

  useEffect(() => {
    const el = wrap.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      const c = cv.current
      if (!c) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const w = el.clientWidth, h = el.clientHeight
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr)
      S.current.size = [w, h]
      schedule()
    })
    ro.observe(el)
    return () => { ro.disconnect(); cancelAnimationFrame(S.current.raf); S.current.raf = 0 }
  }, [schedule])

  const last = useRef<{ x: number; y: number; moved: number }>({ x: 0, y: 0, moved: 0 })
  const down = (e: React.PointerEvent) => {
    dragging.current = true; last.current = { x: e.clientX, y: e.clientY, moved: 0 }
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
  }
  const move = (e: React.PointerEvent) => {
    if (!dragging.current) return
    const dx = e.clientX - last.current.x, dy = e.clientY - last.current.y
    last.current.x = e.clientX; last.current.y = e.clientY; last.current.moved += Math.abs(dx) + Math.abs(dy)
    const s = S.current
    if (s.mode === 'globe') {
      const R = Math.min(s.size[0], s.size[1]) * 0.46
      const k = 90 / R
      s.view.lam = (s.view.lam - dx * k + 360) % 360
      s.view.phi = Math.max(-80, Math.min(80, s.view.phi + dy * k))
    }
    s.idle = performance.now()
    schedule()
  }
  const up = (e: React.PointerEvent) => {
    dragging.current = false
    S.current.idle = performance.now()
    if (last.current.moved < 5) {
      const r = (e.target as HTMLElement).getBoundingClientRect()
      const ll = invert(S.current, e.clientX - r.left, e.clientY - r.top)
      onSel(ll ? hit(ll[0], ll[1]) : null)
    }
  }

  const top = (live?.countries || []).filter((c) => c.cc !== '??').slice(0, 6)
  const max = Math.max(1, ...top.map((c) => c.up + c.down))
  return (
    <div className="geo-map" ref={wrap}>
      <canvas ref={cv} className={dragging.current ? 'drag' : ''} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { dragging.current = false }}
        role="img" aria-label="Map of traffic to countries" />
      <div className="geo-hud">
        <div className="hud-t">Traffic now{home ? ` from ${home}` : ''}</div>
        <div className="tot"><span className="u">Up {rate(live?.up || 0)}</span><span className="d">Down {rate(live?.down || 0)}</span></div>
        <ol>
          {top.map((c) => (
            <li key={c.cc} className={sel === c.cc ? 'on' : ''} onClick={() => c.cc !== 'VPN' && onSel(sel === c.cc ? null : c.cc)}
              style={{ background: `linear-gradient(90deg, rgba(61,123,255,.16) ${((c.up + c.down) / max) * 100}%, transparent 0)` }}>
              <span className="cc">{c.cc}</span><span className="n">{c.name}</span><span className="v">{rate(c.up + c.down)}</span>
            </li>
          ))}
        </ol>
      </div>
      <div className="geo-tools">
        <Seg<'globe' | 'flat'> value={mode} onChange={setMode} options={[['globe', 'Globe'], ['flat', 'Flat']]} />
      </div>
      <div className="geo-legend"><span><i style={{ background: '#2ec4a9' }} />Outgoing</span><span><i style={{ background: '#4a8cff' }} />Incoming</span></div>
      <Attr a={live?.attribution} />
    </div>
  )
}

type St = { view: View; live: Live | null; home: string | null; sel: string | null; mode: 'globe' | 'flat'; size: [number, number] }

const FLAT_LAT = [84, -58]
function flatBox(w: number, h: number) {
  const aspect = 360 / (FLAT_LAT[0] - FLAT_LAT[1])
  let bw = w - 24, bh = bw / aspect
  if (bh > h - 24) { bh = h - 24; bw = bh * aspect }
  return { x: (w - bw) / 2, y: (h - bh) / 2, w: bw, h: bh }
}
const flatXY = (b: { x: number; y: number; w: number; h: number }, lon: number, lat: number): [number, number] =>
  [b.x + ((lon + 180) / 360) * b.w, b.y + ((FLAT_LAT[0] - lat) / (FLAT_LAT[0] - FLAT_LAT[1])) * b.h]

/** screen -> lon/lat */
function invert(s: St, px: number, py: number): [number, number] | null {
  const [w, h] = s.size
  if (s.mode === 'flat') {
    const b = flatBox(w, h)
    const lon = ((px - b.x) / b.w) * 360 - 180, lat = FLAT_LAT[0] - ((py - b.y) / b.h) * (FLAT_LAT[0] - FLAT_LAT[1])
    return lon < -180 || lon > 180 || lat > 84 || lat < -90 ? null : [lon, lat]
  }
  const R = Math.min(w, h) * 0.46
  const x = (px - w / 2) / R, y = -(py - h / 2) / R
  const rho = Math.hypot(x, y)
  if (rho > 1) return null
  const c = Math.asin(rho), phi0 = s.view.phi * rad
  if (rho < 1e-9) return [s.view.lam, s.view.phi]
  const phi = Math.asin(Math.cos(c) * Math.sin(phi0) + (y * Math.sin(c) * Math.cos(phi0)) / rho)
  const lam = s.view.lam * rad + Math.atan2(x * Math.sin(c), rho * Math.cos(phi0) * Math.cos(c) - y * Math.sin(phi0) * Math.sin(c))
  return [((lam / rad + 540) % 360) - 180, phi / rad]
}

function inside(rings: number[][], lon: number, lat: number) {
  let n = 0
  for (const r of rings) {
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1]
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) n++
    }
  }
  return n % 2 === 1
}
function hit(lon: number, lat: number): string | null {
  for (const c of WORLD) if (c.cc && inside(c.r, lon, lat)) return c.cc
  return null
}

function draw(c: HTMLCanvasElement, s: St & { [k: string]: any }, ts: number) {
  const ctx = c.getContext('2d')
  if (!ctx) return
  const [w, h] = s.size
  const dpr = c.width / Math.max(1, w)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  const globe = s.mode === 'globe'
  const R = Math.min(w, h) * 0.46, cx = w / 2, cy = h / 2
  const lam0 = s.view.lam * rad, phi0 = s.view.phi * rad
  const sp0 = Math.sin(phi0), cp0 = Math.cos(phi0)
  const fb = flatBox(w, h)
  const act: Record<string, Country> = {}
  for (const k of s.live?.countries || []) act[k.cc] = k
  const maxR = Math.max(1, ...(s.live?.countries || []).filter((k: Country) => k.cc !== 'VPN').map((k: Country) => k.up + k.down))

  // view-space unit vector of lon/lat (x right, y up, z towards the viewer)
  const vec = (lon: number, lat: number): [number, number, number] => {
    const l = lon * rad - lam0, p = lat * rad
    return [Math.cos(p) * Math.sin(l), cp0 * Math.sin(p) - sp0 * Math.cos(p) * Math.cos(l), sp0 * Math.sin(p) + cp0 * Math.cos(p) * Math.cos(l)]
  }

  if (globe) {
    const g = ctx.createRadialGradient(cx - R * 0.3, cy - R * 0.35, R * 0.1, cx, cy, R)
    g.addColorStop(0, '#12203a'); g.addColorStop(1, '#070b14')
    ctx.fillStyle = g
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.fill()
  } else {
    ctx.fillStyle = '#0a111d'
    ctx.fillRect(fb.x, fb.y, fb.w, fb.h)
  }

  // land
  for (const k of WORLD) {
    const a = act[k.cc]
    const share = a ? Math.min(1, (a.up + a.down) / maxR) : 0
    ctx.beginPath()
    for (const r of k.r) {
      const xy: number[] = []
      let any = !globe
      for (let i = 0; i < r.length; i += 2) {
        if (globe) {
          const v = vec(r[i], r[i + 1])
          let x = v[0], y = v[1]
          if (v[2] >= 0) any = true
          else { const L = Math.hypot(x, y) || 1; x /= L; y /= L }   // behind the horizon: pin to the rim
          xy.push(cx + R * x, cy - R * y)
        } else { const [X, Y] = flatXY(fb, r[i], r[i + 1]); xy.push(X, Y) }
      }
      if (!any) continue   // ring entirely on the far side
      ctx.moveTo(xy[0], xy[1])
      for (let i = 2; i < xy.length; i += 2) ctx.lineTo(xy[i], xy[i + 1])
      ctx.closePath()
    }
    const isSel = s.sel === k.cc
    ctx.fillStyle = isSel ? 'rgba(61,123,255,.62)' : a && a.cc !== 'VPN' ? `rgba(61,123,255,${0.2 + share * 0.35})` : '#182235'
    ctx.fill('evenodd')
    ctx.strokeStyle = isSel ? '#9dbdff' : 'rgba(120,140,175,.35)'
    ctx.lineWidth = isSel ? 1.2 : 0.6
    ctx.stroke()
  }

  if (globe) {
    ctx.strokeStyle = 'rgba(110,150,255,.35)'; ctx.lineWidth = 1.2
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.stroke()
    const g2 = ctx.createRadialGradient(cx, cy, R * 0.96, cx, cy, R * 1.12)
    g2.addColorStop(0, 'rgba(80,130,255,.18)'); g2.addColorStop(1, 'rgba(80,130,255,0)')
    ctx.fillStyle = g2; ctx.beginPath(); ctx.arc(cx, cy, R * 1.12, 0, 7); ctx.fill()
  }

  // arcs
  const h0 = s.home && CENTROID[s.home]
  if (!h0) return
  const t = reduced() ? 0 : ts / 1000
  const proj = (v: [number, number, number], lift: number): [number, number, number] => [cx + R * v[0] * lift, cy - R * v[1] * lift, v[2] * lift]
  const homeV = vec(h0[0], h0[1])
  const dots: [number, number, number, string][] = []
  ;(s.live?.arcs || []).forEach((arc: Live['arcs'][0], idx: number) => {
    const d = CENTROID[arc.to]
    if (!d || arc.to === s.home) return
    const tot = arc.up + arc.down
    const lw = 0.8 + 4.2 * Math.sqrt(tot / maxR)
    const N = 40
    const pts: [number, number, number][] = []
    if (globe) {
      const b = vec(d[0], d[1])
      const dot = Math.max(-1, Math.min(1, homeV[0] * b[0] + homeV[1] * b[1] + homeV[2] * b[2]))
      const om = Math.acos(dot), so = Math.sin(om) || 1
      for (let i = 0; i <= N; i++) {
        const u = i / N
        const A = Math.sin((1 - u) * om) / so, B = Math.sin(u * om) / so
        const lift = 1 + (0.06 + 0.22 * (om / Math.PI)) * Math.sin(Math.PI * u)
        pts.push(proj([A * homeV[0] + B * b[0], A * homeV[1] + B * b[1], A * homeV[2] + B * b[2]], lift))
      }
    } else {
      const [x0, y0] = flatXY(fb, h0[0], h0[1]), [x1, y1] = flatXY(fb, d[0], d[1])
      const bulge = Math.hypot(x1 - x0, y1 - y0) * 0.28
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2 - bulge
      for (let i = 0; i <= N; i++) {
        const u = i / N, a = (1 - u) * (1 - u), b2 = 2 * u * (1 - u), c2 = u * u
        pts.push([a * x0 + b2 * mx + c2 * x1, a * y0 + b2 * my + c2 * y1, 1])
      }
    }
    const strokeSeg = (width: number, style: string) => {
      ctx.lineWidth = width; ctx.strokeStyle = style
      ctx.beginPath()
      let pen = false
      for (const p of pts) {
        if (globe && p[2] < 0.02) { pen = false; continue }
        if (!pen) { ctx.moveTo(p[0], p[1]); pen = true } else ctx.lineTo(p[0], p[1])
      }
      ctx.stroke()
    }
    ctx.lineCap = 'round'
    const hot = s.sel === arc.to
    strokeSeg(lw + 5, `rgba(80,150,255,${hot ? 0.2 : 0.09})`)
    strokeSeg(lw, hot ? 'rgba(170,205,255,.9)' : 'rgba(110,170,255,.55)')
    // particles: outgoing teal, incoming blue; more of the busier direction
    const at = (u: number) => { const p = pts[Math.max(0, Math.min(N, Math.round(u * N)))]; return p }
    const dirs: [number, number, string, number][] = [[arc.up, 1, '#2ec4a9', 1], [arc.down, -1, '#4a8cff', -1]]
    for (const [val, dir, col] of dirs) {
      if (!val) continue
      const n = 1 + (val >= tot * 0.5 ? 1 : 0) + (val / maxR > 0.3 ? 1 : 0)
      for (let k = 0; k < n; k++) {
        let u = reduced() ? (k + 0.5) / n : (t * 0.22 + k / n + idx * 0.13) % 1
        if (dir < 0) u = 1 - u
        const p = at(u)
        if (!globe || p[2] > 0.02) dots.push([p[0], p[1], lw, col])
      }
    }
  })
  for (const [x, y, lw, col] of dots) {
    ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 8
    ctx.beginPath(); ctx.arc(x, y, 1.6 + lw * 0.45, 0, 7); ctx.fill()
  }
  ctx.shadowBlur = 0

  // markers: home and active countries
  const boxes: number[][] = []
  const mark = (cc: string, ll: [number, number], col: string, label: boolean, r: number) => {
    let x: number, y: number
    if (globe) { const v = vec(ll[0], ll[1]); if (v[2] < 0.02) return; x = cx + R * v[0]; y = cy - R * v[1] } else [x, y] = flatXY(fb, ll[0], ll[1])
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill()
    if (label) {
      ctx.font = '600 10.5px Inter, sans-serif'
      const bx = x + r + 3, bw = ctx.measureText(cc).width, by = y - 6
      // skip the label when it would sit on top of one that is already drawn
      if (boxes.some((b) => bx < b[0] + b[2] + 2 && bx + bw + 2 > b[0] && by < b[1] + b[3] + 1 && by + 12 > b[1])) return
      boxes.push([bx, by, bw, 12])
      ctx.fillStyle = 'rgba(232,235,241,.85)'; ctx.fillText(cc, bx, y + 3.5)
    }
  }
  mark(s.home as string, h0, '#f5a524', true, 4)
  ;(s.live?.arcs || []).slice(0, 10).forEach((a: Live['arcs'][0]) => CENTROID[a.to] && mark(a.to, CENTROID[a.to], '#cfe0ff', true, 2.6))
}

// ---- sankey: devices -> countries ----------------------------------------------------------------------------

function SankeyChart({ data, onCountry }: { data: Sankey; onCountry: (cc: string) => void }) {
  const [hover, setHover] = useState<string | null>(null)
  const L = data.devices, Rn = data.countries
  const total = data.links.reduce((a, l) => a + l.up + l.down, 0)
  if (!total) return <div className="empty">No traffic recorded in this period</div>
  const W = 1000, padY = 8, gap = 6, minH = 16, nodeW = 12, xl = 250, xr = W - 250
  const n = Math.max(L.length, Rn.length)
  const H = Math.max(280, n * 30 + 2 * padY)
  const stack = <T extends { total: number }>(items: T[]) => {
    const avail = H - 2 * padY - gap * Math.max(items.length - 1, 0) - minH * items.length
    const sum = items.reduce((a, i) => a + i.total, 0) || 1
    let y = padY
    return items.map((it) => { const hh = minH + (it.total / sum) * Math.max(avail, 0); const r = { ...it, y, h: hh }; y += hh + gap; return r })
  }
  const ls = stack(L), rs = stack(Rn)
  const lpos: Record<string, { y: number; h: number; total: number; off: number }> = {}
  const rpos: Record<string, { y: number; h: number; total: number; off: number }> = {}
  ls.forEach((n2) => { lpos[n2.mac] = { y: n2.y, h: n2.h, total: n2.total || 1, off: 0 } })
  rs.forEach((n2) => { rpos[n2.cc] = { y: n2.y, h: n2.h, total: n2.total || 1, off: 0 } })
  const color = (mac: string) => (mac === 'other' ? '#5b6577' : PALETTE[Math.max(0, L.findIndex((d) => d.mac === mac)) % PALETTE.length])
  const rIdx = Object.fromEntries(Rn.map((c, i) => [c.cc, i]))
  const lIdx = Object.fromEntries(L.map((c, i) => [c.mac, i]))
  const links = [...data.links].sort((a, b) => (lIdx[a.mac] - lIdx[b.mac]) || (rIdx[a.cc] - rIdx[b.cc]))
  const bands = links.map((l) => {
    const v = l.up + l.down
    const a = lpos[l.mac], b = rpos[l.cc]
    if (!a || !b || !v) return null
    const h0 = (v / a.total) * a.h, h1 = (v / b.total) * b.h
    const y0 = a.y + a.off, y1 = b.y + b.off
    a.off += h0; b.off += h1
    return { l, v, y0, h0, y1, h1 }
  }).filter(Boolean) as { l: Sankey['links'][0]; v: number; y0: number; h0: number; y1: number; h1: number }[]
  const x0 = xl + nodeW, x1 = xr, cxm = (x0 + x1) / 2
  const band = (y0: number, h0: number, y1: number, h1: number) =>
    `M${x0},${y0} C${cxm},${y0} ${cxm},${y1} ${x1},${y1} L${x1},${y1 + h1} C${cxm},${y1 + h1} ${cxm},${y0 + h0} ${x0},${y0 + h0} Z`
  return (
    <div className="geo-sankey">
      <svg viewBox={`0 0 ${W} ${H}`}>
        {bands.map((b, i) => {
          const key = b.l.mac + '>' + b.l.cc
          const dim = hover && hover !== b.l.mac && hover !== b.l.cc
          return <path key={i} d={band(b.y0, b.h0, b.y1, b.h1)} fill={color(b.l.mac)} opacity={dim ? 0.05 : hover ? 0.55 : 0.28}><title>{`${key.split('>')[0] === 'other' ? 'Other devices' : L.find((d) => d.mac === b.l.mac)?.name} to ${Rn.find((c) => c.cc === b.l.cc)?.name}: ${bytes(b.v)}`}</title></path>
        })}
        {ls.map((d) => (
          <g key={d.mac} className="node" onMouseEnter={() => setHover(d.mac)} onMouseLeave={() => setHover(null)} onClick={() => openDev(d.mac)}>
            <rect x={xl} y={d.y} width={nodeW} height={d.h} rx={3} fill={color(d.mac)} />
            <text x={xl - 8} y={d.y + d.h / 2 + 4} textAnchor="end">{d.name.length > 26 ? d.name.slice(0, 25) + '…' : d.name} · {bytes(d.total)}</text>
          </g>
        ))}
        {rs.map((c) => (
          <g key={c.cc} className="node" onMouseEnter={() => setHover(c.cc)} onMouseLeave={() => setHover(null)} onClick={() => onCountry(c.cc)}>
            <rect x={xr} y={c.y} width={nodeW} height={c.h} rx={3} fill="#8aa4d6" />
            <text x={xr + nodeW + 8} y={c.y + c.h / 2 + 4}>{c.name} · {bytes(c.total)}</text>
          </g>
        ))}
      </svg>
    </div>
  )
}

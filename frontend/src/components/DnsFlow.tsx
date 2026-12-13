import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Container, Database, Globe, LifeBuoy, Lock, MapPin, MonitorPlay, MonitorSmartphone, Radar, ShieldCheck, Shuffle, Smartphone, Tv, Waypoints } from 'lucide-react'
import { Badge, Card, Seg } from './ui'
import {
  DnsFlowData, DnsKind, DnsQuery, Edge, KIND, KINDS, LEVEL, NodeId, PERSP, Persp, dnsEdges, dnsNode, edgePath, edgeSealed,
  isExit, isSpecial, layout, legendKinds, pathLabel, queryRoute, specialOf,
} from './dns-model'
import './dnsflow.css'

/* The hero of the DNS page. SVG draws the lines, one canvas draws every moving query (requestAnimationFrame,
   positions from time so it stays smooth at any refresh rate, the loop sleeps when nothing moves), plain buttons
   are the stations. Each mark is a real query from the AdGuard log, replayed a few seconds late in its real order. */

const ICON: Record<string, React.ComponentType<any>> = {
  devices: MonitorSmartphone, adguard: ShieldCheck, dnscrypt: Lock, relay: Shuffle, resolver: Database, internet: Globe,
  nextdns: Smartphone, quad9: LifeBuoy, router: Waypoints, plain: LifeBuoy,
}
const spIcon = (name: string) => (/twitch/i.test(name) ? Tv : /proxy-b|youtube/i.test(name) ? MonitorPlay : /tiktok|probe/i.test(name) ? Radar : Container)
const clockS = (t: number) => new Date(t * 1000).toLocaleTimeString('de-DE')
const msText = (ms: number | null | undefined) => (ms == null ? '–' : ms < 1 ? '< 1 ms' : Math.round(ms) + ' ms')
const rateText = (n: number, s: number) => {
  if (!n) return 'ruhig'
  const r = n / Math.max(1, s)
  return r >= 0.95 ? r.toLocaleString('de-DE', { maximumFractionDigits: 1 }) + '/s' : Math.max(1, Math.round(r * 60)) + '/min'
}

/** one shape per outcome so colour is never the only cue */
export function QMark({ kind }: { kind: DnsKind | 'sealed' }) {
  const c = kind === 'sealed' ? 'var(--accent)' : `var(${KIND[kind].color})`
  return (
    <svg className="qm" viewBox="0 0 12 12" aria-hidden="true">
      {kind === 'forwarded' && <circle cx="6" cy="6" r="4.2" fill={c} />}
      {kind === 'cache' && <circle cx="6" cy="6" r="3.4" fill="none" stroke={c} strokeWidth="2.2" />}
      {kind === 'blocked' && <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke={c} strokeWidth="2.4" strokeLinecap="round" />}
      {kind === 'local' && <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.6" fill={c} />}
      {kind === 'special' && <rect x="2.6" y="2.6" width="6.8" height="6.8" rx="1" transform="rotate(45 6 6)" fill={c} />}
      {kind === 'fallback' && <path d="M6 1.6 11 10.4H1z" fill={c} />}
      {kind === 'nextdns' && <path d="M6 2v8M2 6h8" stroke={c} strokeWidth="2.4" strokeLinecap="round" />}
      {kind === 'sealed' && <><rect x="0.8" y="3.4" width="10.4" height="5.2" rx="2.6" fill={c} opacity=".3" /><rect x="2.6" y="4.4" width="6.8" height="3.2" rx="1.6" fill={c} /></>}
    </svg>
  )
}

function drawMark(c: CanvasRenderingContext2D, kind: DnsKind, x: number, y: number, col: string) {
  c.fillStyle = col; c.strokeStyle = col; c.beginPath()
  switch (kind) {
    case 'forwarded': c.arc(x, y, 4.3, 0, 6.2832); c.fill(); break
    case 'cache': c.lineWidth = 2.2; c.arc(x, y, 3.7, 0, 6.2832); c.stroke(); break
    case 'blocked': c.lineWidth = 2.4; c.lineCap = 'round'; c.moveTo(x - 3.6, y - 3.6); c.lineTo(x + 3.6, y + 3.6); c.moveTo(x + 3.6, y - 3.6); c.lineTo(x - 3.6, y + 3.6); c.stroke(); break
    case 'local': c.roundRect(x - 3.8, y - 3.8, 7.6, 7.6, 1.8); c.fill(); break
    case 'special': c.moveTo(x, y - 5); c.lineTo(x + 5, y); c.lineTo(x, y + 5); c.lineTo(x - 5, y); c.closePath(); c.fill(); break
    case 'fallback': c.moveTo(x, y - 5); c.lineTo(x + 5.2, y + 4.2); c.lineTo(x - 5.2, y + 4.2); c.closePath(); c.fill(); break
    default: c.lineWidth = 2.4; c.lineCap = 'round'; c.moveTo(x, y - 4); c.lineTo(x, y + 4); c.moveTo(x - 4, y); c.lineTo(x + 4, y); c.stroke()
  }
}

/** a sealed capsule along the direction of travel: the query is encrypted on this stretch */
function drawSealed(c: CanvasRenderingContext2D, x: number, y: number, ang: number, col: string) {
  c.save(); c.translate(x, y); c.rotate(ang); c.fillStyle = col
  c.globalAlpha *= 0.28; c.beginPath(); c.roundRect(-8, -4.6, 16, 9.2, 4.6); c.fill()
  c.globalAlpha /= 0.28; c.beginPath(); c.roundRect(-5.4, -2.6, 10.8, 5.2, 2.6); c.fill()
  c.restore()
}

type Box = { x: number; y: number; hw: number; hh: number }
type Trip = {
  pts: Float32Array; cum: Float32Array; len: number; stop: number; sealed: [number, number][]
  t0: number; out: number; dwell: number; back: number; kind: DnsKind; end: NodeId; arrived?: boolean
}
type Fx = { box: Box; t0: number; col: string; dur: number; burst?: [number, number] }
type Geo = { a: Float32Array; cum: Float32Array; len: number }

const smooth = (f: number) => f * f * (3 - 2 * f)

function locate(cum: Float32Array, L: number) {
  let lo = 1, hi = cum.length - 1
  while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < L) lo = m + 1; else hi = m }
  return lo
}
function at(t: Trip, L: number): [number, number, number] {
  L = Math.max(0, Math.min(t.len, L))
  const i = locate(t.cum, L), seg = t.cum[i] - t.cum[i - 1] || 1, k = (L - t.cum[i - 1]) / seg
  const ax = t.pts[2 * i - 2], ay = t.pts[2 * i - 1], bx = t.pts[2 * i], by = t.pts[2 * i + 1]
  return [ax + (bx - ax) * k, ay + (by - ay) * k, Math.atan2(by - ay, bx - ax)]
}
const isSealed = (t: Trip, L: number) => t.sealed.some(([a, b]) => L > a && L < b)
const inside = (b: Box, x: number, y: number) => Math.abs(x - b.x) < b.hw && Math.abs(y - b.y) < b.hh

function nodeMetric(id: NodeId, flow: DnsFlowData, deviceCount: number): string {
  const w = flow.win
  if (id === 'devices') return deviceCount + ' online'
  if (!w) return '–'
  const c = w.counts, total = KINDS.reduce((s, k) => s + (c[k] || 0), 0)
  if (id === 'adguard') return total ? Math.round(100 * (c.blocked || 0) / total) + ' % blockiert' : 'ruhig'
  if (id === 'dnscrypt') return rateText(c.forwarded, w.s) + (c.forwarded ? ' · ' + msText(w.ms.forwarded) : '')
  if (id === 'relay') {
    const active = new Set((flow.crypt?.servers || []).map((s) => s.relay).filter(Boolean)).size
    return active ? active + ' aktiv' : '–'
  }
  if (id === 'resolver') {
    const s = flow.crypt?.servers.find((x) => x.name === flow.crypt?.fastest)
    return s ? s.name + ' · ' + msText(s.rtt) : msText(flow.hops.find((h) => h.id === 'resolver')?.ms)
  }
  if (id === 'internet') return 'rekursiv'
  if (id === 'router') return w.router ? rateText(w.router, w.s) + ' weiter' : 'Reserve bereit'
  if (id === 'quad9') return flow.dnscrypt ? (c.fallback ? rateText(c.fallback, w.s) : 'unbenutzt') : rateText(c.forwarded, w.s)
  if (id === 'nextdns') return rateText(c.nextdns, w.s)
  if (isExit(id)) return rateText(w.targets[id.slice(5)] || 0, w.s)
  if (isSpecial(id)) {
    // for a rewrite proxy the time would be AdGuard's own answer time, not the proxy's
    const n = w.targets[id.slice(3)] || 0, own = !specialOf(id, flow)?.rewrite
    return rateText(n, w.s) + (n && own ? ' · ' + msText(w.ms[id.slice(3)]) : '')
  }
  return '–'
}

/** queries per edge in the live window, for the line weight */
function edgeLoad(flow: DnsFlowData): Record<string, number | null> {
  const w = flow.win
  if (!w) return {}
  const c = w.counts, total = KINDS.reduce((s, k) => s + (c[k] || 0), 0)
  const spRouter = (flow.special || []).filter((s) => s.router).reduce((s, x) => s + (w.targets[x.target] || 0), 0)
  const load: Record<string, number | null> = {
    'devices-adguard': total - w.router, 'devices-router': w.router, 'router-adguard': w.router, 'adguard-router': spRouter,
    'adguard-dnscrypt': c.forwarded, 'dnscrypt-relay': c.forwarded, 'relay-resolver': c.forwarded, 'dnscrypt-resolver': c.forwarded,
    'resolver-internet': null, 'router-quad9': null, 'router-plain': null,
    'adguard-quad9': flow.dnscrypt ? c.fallback : c.forwarded, 'adguard-nextdns': c.nextdns,
  }
  for (const s of flow.special || []) if (!s.router) {
    load['adguard-sp:' + s.target] = w.targets[s.target] || 0
    if (s.exit) load['sp:' + s.target + '-exit:' + s.target] = w.targets[s.target] || 0
  }
  for (const k in load) if (load[k] != null) load[k] = (load[k] as number) / Math.max(1, w.s)
  return load
}

export default function DnsFlow({ flow, deviceCount, onNode }: { flow: DnsFlowData; deviceCount: number; onNode: (id: NodeId) => void }) {
  const stage = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [persp, setPersp] = useState<Persp>('off')
  const [size, setSize] = useState({ w: 0, h: 0, tall: false })
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  const eng = useRef({
    trips: [] as Trip[], fx: [] as Fx[], geo: {} as Record<string, Geo>, boxes: {} as Record<string, Box>, col: {} as Record<string, string>,
    seen: new Set<number>(), first: true, lastBatch: 0, gap: 3000, w: 0, h: 0, dpr: 1, raf: 0, visible: true, persp: 'off' as Persp,
    lastPulse: {} as Record<string, number>, timers: [] as number[],
  })
  const edges = dnsEdges(flow)
  const edgeKey = edges.map((e) => e.join('>')).join(',')
  const nodes = useMemo(() => [...new Set(edges.flat())], [edgeKey])
  const nodeSet = useMemo(() => new Set(nodes), [nodes])
  const P = useMemo(() => layout(nodes, size.tall), [nodes, size.tall])
  const px = (id: NodeId): [number, number] => [P[id][0] * size.w, P[id][1] * size.h]
  eng.current.persp = persp
  const flowRef = useRef(flow)
  flowRef.current = flow

  useEffect(() => {
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  // stage size -> layout; below 760 px the stations stack vertically
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const measure = () => setSize((s) => {
      const w = el.clientWidth, h = el.clientHeight, tall = w < 760
      return s.w === w && s.h === h && s.tall === tall ? s : { w, h, tall }
    })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    const io = new IntersectionObserver(([e]) => { eng.current.visible = e.isIntersecting })
    io.observe(el)
    return () => { ro.disconnect(); io.disconnect() }
  }, [])

  // colours follow the theme
  useEffect(() => {
    const read = () => {
      const cs = getComputedStyle(stage.current || document.documentElement)
      for (const k of KINDS) eng.current.col[k] = cs.getPropertyValue(KIND[k].color).trim() || '#888'
      eng.current.col.sealed = cs.getPropertyValue('--accent').trim()
    }
    read()
    const m = matchMedia('(prefers-color-scheme: dark)')
    m.addEventListener('change', read)
    const mo = new MutationObserver(read)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] })
    return () => { m.removeEventListener('change', read); mo.disconnect() }
  }, [])

  // sample every edge and measure every station once per layout, so the marks can follow the curves cheaply
  useLayoutEffect(() => {
    const e = eng.current, s = svg.current, c = canvas.current, st = stage.current
    if (!s || !c || !st || !size.w) return
    e.geo = {}
    s.querySelectorAll<SVGPathElement>('path[data-e]').forEach((p) => {
      const L = p.getTotalLength(), n = Math.max(8, Math.ceil(L / 5)), a = new Float32Array(2 * n + 2), cum = new Float32Array(n + 1)
      for (let i = 0; i <= n; i++) {
        const q = p.getPointAtLength((L * i) / n)
        a[2 * i] = q.x; a[2 * i + 1] = q.y
        if (i) cum[i] = cum[i - 1] + Math.hypot(q.x - a[2 * i - 2], q.y - a[2 * i - 1])
      }
      e.geo[p.dataset.e!] = { a, cum, len: cum[n] }
    })
    e.boxes = {}
    st.querySelectorAll<HTMLElement>('[data-node]').forEach((n) => {
      const id = n.dataset.node!
      e.boxes[id] = { x: P[id][0] * size.w, y: P[id][1] * size.h, hw: n.offsetWidth / 2, hh: n.offsetHeight / 2 }
    })
    e.trips = []; e.fx = []; e.w = size.w; e.h = size.h
    e.dpr = Math.min(2, window.devicePixelRatio || 1)
    c.width = Math.round(size.w * e.dpr); c.height = Math.round(size.h * e.dpr)
  }, [size.w, size.h, size.tall, edgeKey, P])

  function frame(now: number) {
    const e = eng.current, c = canvas.current?.getContext('2d')
    e.raf = 0
    if (!c) return
    c.setTransform(e.dpr, 0, 0, e.dpr, 0, 0)
    c.clearRect(0, 0, e.w, e.h)
    for (const t of e.trips) {
      const el = now - t.t0, col = e.col[t.kind]
      if (el < t.out) {
        const L = t.stop * smooth(el / t.out)
        // tail: a few fading steps behind the head, same state as the head
        const sealed = isSealed(t, L)
        c.strokeStyle = sealed ? e.col.sealed : col; c.lineCap = 'round'
        let prev = at(t, L)
        for (let k = 1; k <= 6; k++) {
          const p = at(t, L - k * 5.5)
          c.globalAlpha = 0.32 * (1 - k / 7); c.lineWidth = (sealed ? 3.4 : 2.6) * (1 - k / 9)
          c.beginPath(); c.moveTo(prev[0], prev[1]); c.lineTo(p[0], p[1]); c.stroke()
          prev = p
        }
        c.globalAlpha = Math.min(1, el / 120)
        const h = at(t, L)
        if (sealed) drawSealed(c, h[0], h[1], h[2], e.col.sealed)
        else drawMark(c, t.kind, h[0], h[1], col)
      } else if (!t.arrived) {
        t.arrived = true
        arrive(t, now)
      } else if (t.kind !== 'blocked' && el > t.out + t.dwell && el < t.out + t.dwell + t.back) {
        // the answer: a small dot that runs back to the device
        const g = (el - t.out - t.dwell) / t.back, L = t.stop * (1 - smooth(g))
        const h = at(t, L), sealed = isSealed(t, L)
        c.globalAlpha = 0.85 * Math.min(1, (1 - g) * 6)
        if (sealed) drawSealed(c, h[0], h[1], h[2], e.col.sealed)
        else { c.fillStyle = col; c.beginPath(); c.arc(h[0], h[1], 2.3, 0, 6.2832); c.fill() }
      }
    }
    for (const f of e.fx) {
      const g = (now - f.t0) / f.dur
      if (g >= 1) continue
      const ease = 1 - (1 - g) * (1 - g), grow = 1 + ease * 9
      c.globalAlpha = 0.5 * (1 - g); c.strokeStyle = f.col; c.lineWidth = 1.6
      if (f.burst) {
        // blocked: a short red shock ring at the edge of AdGuard
        c.beginPath(); c.arc(f.burst[0], f.burst[1], 3 + ease * 13, 0, 6.2832); c.stroke()
        c.globalAlpha = 1 - g; drawMark(c, 'blocked', f.burst[0], f.burst[1], f.col)
      } else {
        c.beginPath(); c.roundRect(f.box.x - f.box.hw - grow, f.box.y - f.box.hh - grow, 2 * (f.box.hw + grow), 2 * (f.box.hh + grow), 14 + grow); c.stroke()
      }
    }
    c.globalAlpha = 1
    e.trips = e.trips.filter((t) => now - t.t0 < t.out + (t.kind === 'blocked' ? 0 : t.dwell + t.back) + 20 || !t.arrived)
    e.fx = e.fx.filter((f) => now - f.t0 < f.dur)
    if ((e.trips.length || e.fx.length) && !document.hidden) e.raf = requestAnimationFrame(frame)
  }
  const wake = () => { const e = eng.current; if (!e.raf && !document.hidden) e.raf = requestAnimationFrame(frame) }

  function arrive(t: Trip, now: number) {
    const e = eng.current, box = e.boxes[t.end]
    if (!box) return
    if (t.kind === 'blocked') {
      const p = at(t, t.stop)
      e.fx.push({ box, t0: now, col: e.col.blocked, dur: 650, burst: [p[0], p[1]] })
      return
    }
    if (now - (e.lastPulse[t.end] || 0) < 260) return
    e.lastPulse[t.end] = now
    e.fx.push({ box, t0: now, col: e.col[t.kind], dur: 700 })
  }

  function spawn(q: DnsQuery) {
    const e = eng.current, fl = flowRef.current
    if (e.persp !== 'off' || e.trips.length > 90 || document.hidden || !e.visible) return
    const route = queryRoute(q, fl, nodeSet)
    if (!route) return
    let n = 0
    const parts: Geo[] = [], sealedHops: boolean[] = []
    for (let i = 1; i < route.length; i++) {
      const g = e.geo[route[i - 1] + '>' + route[i]]
      if (!g) return
      parts.push(g); sealedHops.push(edgeSealed(route[i - 1], route[i], fl)); n += g.cum.length
    }
    const pts = new Float32Array(2 * n), cum = new Float32Array(n), sealed: [number, number][] = []
    let j = 0, base = 0
    parts.forEach((g, h) => {
      for (let i = 0; i < g.cum.length; i++, j++) { pts[2 * j] = g.a[2 * i]; pts[2 * j + 1] = g.a[2 * i + 1]; cum[j] = base + g.cum[i] }
      if (sealedHops[h]) sealed.push([base, base + g.len])
      base += g.len
    })
    const len = base, trip: Trip = { pts, cum, len, stop: len, sealed, t0: 0, out: 0, dwell: 0, back: 0, kind: q.kind, end: route[route.length - 1] }
    // marks vanish under a station card; stop where the path meets the end station (blocked ones bounce off its edge)
    const box = e.boxes[trip.end]
    if (box) {
      let L = len
      while (L > 0) { const p = at(trip, L); if (!inside(box, p[0], p[1])) break; L -= 3 }
      trip.stop = q.kind === 'blocked' ? Math.max(1, L) : Math.min(len, L + 10)
    }
    const v = Math.max(0.3, Math.min(0.55, e.w / 2500))
    trip.t0 = performance.now()
    trip.out = 260 + trip.stop / v
    trip.dwell = q.kind === 'blocked' ? 0 : 90 + 140 * Math.log10(1 + Math.max(0, q.ms))
    trip.back = 180 + trip.stop / (v * 1.7)
    e.trips.push(trip)
    wake()
  }

  // new log entries arrive in batches (every few seconds): replay each batch in its real order and spacing
  useEffect(() => {
    const e = eng.current
    const fresh = flow.recent.filter((q) => !e.seen.has(q.id))
    for (const q of fresh) e.seen.add(q.id)
    if (e.seen.size > 5000) e.seen = new Set(flow.recent.map((q) => q.id))
    const now = performance.now()
    if (e.lastBatch) e.gap = Math.max(1200, Math.min(5000, now - e.lastBatch))
    e.lastBatch = now
    if (reduced || !fresh.length) { e.first = false; return }
    let list = [...fresh].sort((a, b) => a.t - b.t)
    if (e.first) {
      // on load show the last few seconds instead of an empty stage
      e.first = false
      const last = list[list.length - 1].t
      list = list.filter((q) => q.t > last - 3)
    }
    if (list.length > 48) list = list.filter((_, i) => i % Math.ceil(list.length / 48) === 0)
    const t0 = list[0].t, span = Math.max(0.001, list[list.length - 1].t - t0), spread = e.gap * 0.92
    for (const q of list) {
      const id = window.setTimeout(() => { e.timers = e.timers.filter((x) => x !== id); spawn(q) }, list.length > 1 ? ((q.t - t0) / span) * spread : 0)
      e.timers.push(id)
    }
  }, [flow.recent, reduced])

  useEffect(() => () => { eng.current.timers.forEach(clearTimeout); cancelAnimationFrame(eng.current.raf) }, [])
  useEffect(() => {
    const vis = () => { if (document.hidden) { eng.current.trips = []; eng.current.fx = [] } }
    document.addEventListener('visibilitychange', vis)
    return () => document.removeEventListener('visibilitychange', vis)
  }, [])
  useEffect(() => {
    if (reduced || persp !== 'off') {
      const e = eng.current, c = canvas.current
      e.trips = []; e.fx = []
      c?.getContext('2d')?.clearRect(0, 0, c.width, c.height)
    }
  }, [reduced, persp])

  const view = PERSP[persp], on = persp !== 'off'
  const hops = new Map(flow.hops.map((h) => [h.id, h]))
  const load = edgeLoad(flow)
  const w = flow.win
  const winTotal = w ? KINDS.reduce((s, k) => s + (w.counts[k] || 0), 0) : 0
  const legend = legendKinds(flow)
  const perspectiveChoices: Persp[] = ['off', 'isp', ...(flow.anonymized ? ['relay', 'resolver'] as Persp[] : []), ...(flow.nextdns ? ['nextdns'] as Persp[] : [])]
  const offText = reduced
    ? 'Bewegung ist reduziert: die Linien zeigen nur die Last der letzten Minuten. Station auswählen, um Details zu sehen.'
    : `Jede Marke ist eine echte Anfrage aus dem AdGuard-Protokoll, wenige Sekunden versetzt. Auf verschlüsselten Strecken wird sie zur Kapsel, die Antwort läuft als kleiner Punkt zurück. Blockierte prallen an AdGuard ab, Cache und lokale Antworten kehren dort um. Raten und Linienstärke: letzte ${w ? Math.max(1, Math.round(w.s / 60)) : 10} min.`
  const visibility = on && persp === 'isp' && !flow.anonymized
    ? 'Der Provider sieht Ziel und Zeitpunkt der verschlüsselten DNS-Verbindungen. Nutzt der Router seinen Klartext-Upstream, kann der Provider auch die Domain lesen.'
    : on ? view.text : offText
  const zoneSplit = size.tall ? (P.dnscrypt[1] + P.relay[1]) / 2 : (P.dnscrypt[0] + P.relay[0]) / 2
  return (
    <Card title="Weg einer Anfrage" icon={<Waypoints size={16} />} act={<span className="num">≈ {flow.qps.toLocaleString('de-DE', { maximumFractionDigits: 1 })} Anfragen/s</span>}>
      <div className="flow-bar">
        <div className="legend flow-legend">
          {legend.map((k) => <span key={k}><QMark kind={k} /> {KIND[k].short}{w && winTotal > 0 && <b className="num">{Math.round(100 * (w.counts[k] || 0) / winTotal)} %</b>}</span>)}
          <span className="dim"><QMark kind="sealed" /> verschlüsselt</span>
        </div>
        <span className="grow" />
        <div className="flow-persp"><span className="lbl-sm">Wer sieht was</span>
          <Seg value={persp} onChange={setPersp} options={perspectiveChoices.map((k) => [k, PERSP[k].label] as [Persp, string])} /></div>
      </div>
      <div ref={stage} className={'flow-stage' + (size.tall ? ' tall' : '') + (on ? ' persp' : '')}
        style={{ ['--split' as any]: zoneSplit * 100 + '%' }}>
        <div className="fzone" /><div className="fzone net" /><span className="fzone-l">Heimnetz</span><span className="fzone-l out">Internet</span>
        <svg ref={svg} viewBox={`0 0 ${size.w || 1} ${size.h || 1}`} aria-hidden="true">
          {size.w > 0 && edges.map(([a, b]: Edge) => {
            const key = a + '-' + b, lv = on ? view.edges[key] || (persp === 'isp' && isExit(b) ? 'meta' : undefined) : undefined
            const l = load[key], sealed = edgeSealed(a, b, flow)
            const heat = l == null ? 0 : Math.min(1, Math.log10(1 + l * 12) / 1.6)
            const cls = 'fedge' + (sealed ? ' sealed' : '') + (l == null ? ' aux' : l === 0 ? ' idle' : '') + (lv ? ' lv-' + lv : '')
            const d = edgePath(a, b, px(a), px(b), size.tall)
            return <g key={key} className={cls} style={{ ['--heat' as any]: heat.toFixed(3) }}>
              {sealed && <path className="tube" d={d} />}
              <path data-e={a + '>' + b} d={d} />
            </g>
          })}
        </svg>
        <canvas ref={canvas} aria-hidden="true" style={{ opacity: on || reduced ? 0 : 1 }} />
        {size.w > 0 && nodes.map((id) => {
          const n = dnsNode(id, flow), hop = n.hop ? hops.get(n.hop) : undefined
          const Ic = isExit(id) ? MapPin : isSpecial(id) ? spIcon(n.name) : ICON[id]
          const lv = on ? view.nodes[id] || (persp === 'isp' && isExit(id) ? 'meta' : 'none') : null
          const metric = nodeMetric(id, flow, deviceCount)
          const idle = !on && (id === 'quad9' || id === 'plain' || id === 'nextdns' || isSpecial(id) || isExit(id) || id === 'router') && /ruhig|unbenutzt|Reserve bereit/.test(metric)
          return (
            <button key={id} data-node={id} aria-label={n.name + ', Details öffnen'} onClick={() => onNode(id)}
              className={'fnode' + (lv ? ' lv-' + lv : '') + (on && view.viewer === id ? ' viewer' : '') + (idle ? ' idle' : '')}
              style={{ left: P[id][0] * 100 + '%', top: P[id][1] * 100 + '%' }}>
              {hop && <span className={'dot st ' + hop.state} />}
              <span className={'dev-ic' + (id === 'devices' || id === 'adguard' || id === 'dnscrypt' ? ' on' : '')}><Ic size={15} strokeWidth={1.8} /></span>
              <b>{size.tall && n.short ? n.short : n.name}</b>
              <span className="sub">{n.sub}</span>
              <span className="m">{metric}</span>
              {lv && <Badge t={LEVEL[lv][1]}>{LEVEL[lv][0]}</Badge>}
            </button>
          )
        })}
      </div>
      <div className="flow-note">{visibility}</div>
    </Card>
  )
}

/** live list of the latest queries with device and result filter */
export function DnsFeed({ flow, nameOf, onDevice }: { flow: DnsFlowData; nameOf: (q: DnsQuery) => string; onDevice?: (mac: string) => void }) {
  const [dev, setDev] = useState('')
  const [kind, setKind] = useState<DnsKind | ''>('')
  const [search, setSearch] = useState('')
  const [frozen, setFrozen] = useState<DnsQuery[] | null>(null)
  const src = frozen || flow.recent
  const names = Array.from(new Set(flow.recent.map(nameOf))).sort()
  const rows = src.filter((q) => (!dev || nameOf(q) === dev) && (!kind || q.kind === kind) &&
    q.domain.includes(search.trim().toLowerCase())).slice(0, 80)
  return (
    <Card title="Live-Anfragen" flush act={
      <div className="row wrap gap6">
        <input className="input feed-search" aria-label="Domain suchen" placeholder="Domain suchen" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className="input" aria-label="Gerät" value={dev} onChange={(e) => setDev(e.target.value)} style={{ padding: '4px 8px', fontSize: 12.5 }}>
          <option value="">Alle Geräte</option>{names.map((n) => <option key={n}>{n}</option>)}
        </select>
        <select className="input" aria-label="Ergebnis" value={kind} onChange={(e) => setKind(e.target.value as DnsKind | '')} style={{ padding: '4px 8px', fontSize: 12.5 }}>
          <option value="">Alle Ergebnisse</option>{legendKinds(flow).map((k) => <option key={k} value={k}>{KIND[k].label}</option>)}
        </select>
        <button className="btn sm" onClick={() => setFrozen(frozen ? null : flow.recent)}>{frozen ? 'Fortsetzen' : 'Anhalten'}</button>
      </div>}>
      <div className="list feed">
        {rows.map((q) => (
          <div key={q.id} className={'li' + (q.mac && onDevice ? ' click' : '')} onClick={() => q.mac && onDevice?.(q.mac)}>
            <span className="dim num t">{clockS(q.t)}</span>
            <span className="dv ell">{nameOf(q)}</span>
            <span className="mono ell grow" title={q.domain}>{q.domain}</span>
            <span className="rs row gap6"><QMark kind={q.kind} /><span>{q.error ? 'DNS-Fehler' : KIND[q.kind].short}</span></span>
            <span className="dim ell pth hide-m" title={pathLabel(q, flow)}>{pathLabel(q, flow)}</span>
            <span className="num ms" title={msText(q.ms)}>{q.kind === 'blocked' ? '–' : msText(q.ms)}</span>
          </div>
        ))}
        {!rows.length && <div className="empty">Keine Anfragen für diesen Filter</div>}
      </div>
    </Card>
  )
}

/** small chain for the device drawer: which way this device's DNS takes */
export function DnsPath({ name, ip, path, upstreams }: { name: string; ip?: string | null; path: 'relay' | 'nextdns' | 'fallback' | 'direct'; upstreams?: string[] }) {
  const col = path === 'nextdns' ? '--violet' : path === 'fallback' ? '--warn' : '--accent'
  const hops: [React.ComponentType<any>, string, string][] = path === 'nextdns'
    ? [[Smartphone, name, ip || ''], [ShieldCheck, 'AdGuard', 'ungefiltert'], [Smartphone, 'NextDNS', 'Profil'], [Globe, 'Nameserver', '']]
    : path === 'fallback' || path === 'direct'
      ? [[MonitorSmartphone, name, ip || ''], [ShieldCheck, 'AdGuard', 'Filter · Cache'], [LifeBuoy, upstreams?.join(' · ') || 'Upstream', '']]
      : [[MonitorSmartphone, name, ip || ''], [ShieldCheck, 'AdGuard', 'Filter · Cache'], [Lock, 'dnscrypt', 'verschlüsselt'], [Shuffle, 'Relay', 'Betreiber A'], [Database, 'Resolver', 'Betreiber B']]
  return (
    <div className="path">
      {hops.map(([Ic, a, b], i) => (
        <React.Fragment key={i}>
          {i > 0 && <span className="ln" style={{ background: `var(${col})` }} />}
          <div className="hop"><span className={'dev-ic' + (i === 0 ? ' on' : '')}><Ic size={14} strokeWidth={1.8} /></span><span>{a}{b && <small>{b}</small>}</span></div>
        </React.Fragment>
      ))}
    </div>
  )
}

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Full } from '../api'
import { openDevice } from '../App'
import { num } from '../format'
import './dns-constellation.css'

const MAX_DOMAINS = 120
const MAX_CLIENTS = 150     // keeps the whole graph below 300 nodes, so SVG stays cheap
const ITER = 300
const W = 1000, H = 640

type N = { id: string; kind: 'dev' | 'dom'; label: string; sub?: string; mac?: string; n: number; r: number; blocked: boolean; x: number; y: number; vx: number; vy: number }
type L = { a: number; b: number; n: number }
type Graph = { nodes: N[]; links: L[]; adj: Map<number, number[]> }

function build(full: Full): Graph | null {
  const st = full.dns_top?.stats
  const pairs = st?.pairs || []
  if (!pairs.length) return null
  const blocked = new Set((full.dns_top?.blocked || []).map(([d]) => d))
  const byMac = new Map(full.devices.map((d) => [d.mac, d]))
  const byIp = new Map<string, (typeof full.devices)[number]>()
  for (const d of full.devices) for (const ip of [...d.ipv4, ...d.ipv6]) byIp.set(ip, d)
  const who = (key: string) => {
    const d = key.startsWith('ip:') ? byIp.get(key.slice(3)) : byMac.get(key)
    // clients seen under an ip and under a mac collapse to the device
    return { id: d ? d.mac : key, label: d?.name || (key.startsWith('ip:') ? key.slice(3) : key), sub: d?.ip || undefined, mac: d?.mac }
  }
  // totals per domain, keep the top domains, then merge clients
  const dTot = new Map<string, number>()
  for (const [, dom, n] of pairs) dTot.set(dom, (dTot.get(dom) || 0) + n)
  const doms = [...dTot.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_DOMAINS)
  const domSet = new Set(doms.map(([d]) => d))
  const cTot = new Map<string, { w: ReturnType<typeof who>; n: number }>()
  const edge = new Map<string, number>()
  for (const [c, dom, n] of pairs) {
    if (!domSet.has(dom)) continue
    const w = who(c)
    const e = cTot.get(w.id) || { w, n: 0 }
    e.n += n
    cTot.set(w.id, e)
    edge.set(w.id + '\u0000' + dom, (edge.get(w.id + '\u0000' + dom) || 0) + n)
  }
  const clients = [...cTot.values()].sort((a, b) => b.n - a.n).slice(0, MAX_CLIENTS)
  const maxC = Math.max(1, ...clients.map((c) => c.n)), maxD = Math.max(1, ...doms.map(([, n]) => n))
  const nodes: N[] = []
  const idx = new Map<string, number>()
  const place = (i: number, ring: number) => { const a = i * 2.39996; const rr = ring * Math.sqrt(i + 1) * 9; return [W / 2 + Math.cos(a) * rr, H / 2 + Math.sin(a) * rr] }
  clients.forEach((c, i) => {
    const [x, y] = place(i, 1.4)
    idx.set('c' + c.w.id, nodes.length)
    nodes.push({ id: c.w.id, kind: 'dev', label: c.w.label, sub: c.w.sub, mac: c.w.mac, n: c.n, r: 6 + 11 * Math.sqrt(c.n / maxC), blocked: false, x, y, vx: 0, vy: 0 })
  })
  doms.forEach(([d, n], i) => {
    const [x, y] = place(i + 7, 1)
    idx.set('d' + d, nodes.length)
    nodes.push({ id: d, kind: 'dom', label: d, n, r: 2.5 + 8 * Math.sqrt(n / maxD), blocked: blocked.has(d), x, y, vx: 0, vy: 0 })
  })
  const links: L[] = []
  const adj = new Map<number, number[]>()
  for (const [k, n] of edge) {
    const [c, d] = k.split('\u0000')
    const a = idx.get('c' + c), b = idx.get('d' + d)
    if (a === undefined || b === undefined) continue
    links.push({ a, b, n })
    ;(adj.get(a) || adj.set(a, []).get(a)!).push(b)
    ;(adj.get(b) || adj.set(b, []).get(b)!).push(a)
  }
  layout(nodes, links)
  return { nodes, links, adj }
}

/** small force simulation: grid-accelerated repulsion, link springs, centring; cools down over ITER steps */
function layout(nodes: N[], links: L[]) {
  const CELL = 90, CUT = CELL * CELL
  const deg = nodes.map(() => 1)
  for (const l of links) { deg[l.a]++; deg[l.b]++ }
  for (let it = 0; it < ITER; it++) {
    const alpha = Math.pow(1 - it / ITER, 2) * 0.9 + 0.02
    const grid = new Map<number, number[]>()
    nodes.forEach((n, i) => {
      const k = Math.floor(n.x / CELL) * 100003 + Math.floor(n.y / CELL)
      ;(grid.get(k) || grid.set(k, []).get(k)!).push(i)
    })
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]
      const cx = Math.floor(a.x / CELL), cy = Math.floor(a.y / CELL)
      for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) {
        const cell = grid.get(gx * 100003 + gy)
        if (!cell) continue
        for (const j of cell) {
          if (j <= i) continue
          const b = nodes[j]
          let dx = a.x - b.x, dy = a.y - b.y
          let d2 = dx * dx + dy * dy
          if (d2 > CUT) continue
          if (d2 < 1) { dx = (i % 2 ? 1 : -1) * 0.5; dy = (j % 2 ? 1 : -1) * 0.5; d2 = 1 }
          const d = Math.sqrt(d2)
          const f = (220 * (a.r + b.r + 4)) / d2 * alpha
          a.vx += (dx / d) * f; a.vy += (dy / d) * f
          b.vx -= (dx / d) * f; b.vy -= (dy / d) * f
        }
      }
    }
    for (const l of links) {
      const a = nodes[l.a], b = nodes[l.b]
      const dx = b.x - a.x, dy = b.y - a.y
      const d = Math.sqrt(dx * dx + dy * dy) || 1
      const rest = 50 + a.r + b.r
      const f = (d - rest) * 0.02 * alpha * (0.5 + Math.min(1, Math.log10(l.n + 1) / 4))
      a.vx += (dx / d) * f / Math.sqrt(deg[l.a]); a.vy += (dy / d) * f / Math.sqrt(deg[l.a])
      b.vx -= (dx / d) * f / Math.sqrt(deg[l.b]); b.vy -= (dy / d) * f / Math.sqrt(deg[l.b])
    }
    for (const n of nodes) {
      n.vx += (W / 2 - n.x) * 0.012 * alpha; n.vy += (H / 2 - n.y) * 0.016 * alpha
      n.vx *= 0.6; n.vy *= 0.6
      n.x += Math.max(-30, Math.min(30, n.vx)); n.y += Math.max(-30, Math.min(30, n.vy))
    }
  }
}

/** view box that frames all nodes (plus label room) at about 90 % of the canvas */
function fit(g: Graph): { x: number; y: number; w: number; h: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const n of g.nodes) {
    x0 = Math.min(x0, n.x - n.r - 30); x1 = Math.max(x1, n.x + n.r + 30)
    y0 = Math.min(y0, n.y - n.r); y1 = Math.max(y1, n.y + n.r + 14)
  }
  if (!isFinite(x0)) return { x: 0, y: 0, w: W, h: H }
  const bw = Math.max(x1 - x0, 50), bh = Math.max(y1 - y0, 50)
  const w = Math.max(bw / 0.9, (bh / 0.9) * (W / H), W / 2), h = w * (H / W)
  return { x: (x0 + x1) / 2 - w / 2, y: (y0 + y1) / 2 - h / 2, w, h }
}

const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches

export default function DnsConstellation({ full }: { full: Full }) {
  const st = full.dns_top?.stats
  const sig = (st?.pairs.length || 0) + ':' + (st?.pairs || []).reduce((a, p) => a + p[2], 0) + ':' + full.devices.length + ':' + (full.dns_top?.blocked.length || 0)
  const g = useMemo(() => build(full), [sig]) // eslint-disable-line react-hooks/exhaustive-deps
  const [sel, setSel] = useState<number | null>(null)
  const [view, setView] = useState({ x: 0, y: 0, w: W, h: H })
  const [still, setStill] = useState(reduced)
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null)
  const svg = useRef<SVGSVGElement>(null)

  useEffect(() => { if (g) setView(fit(g)) }, [g])
  useEffect(() => {
    const m = matchMedia('(prefers-reduced-motion: reduce)')
    const f = () => setStill(m.matches)
    m.addEventListener('change', f)
    return () => m.removeEventListener('change', f)
  }, [])
  // wheel must be non-passive to stop the page from scrolling
  useEffect(() => {
    const el = svg.current
    if (!el) return
    const f = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      const k = Math.exp(e.deltaY * 0.0015)
      setView((v) => {
        const w = Math.min(W * 3, Math.max(W / 8, v.w * k)), h = w * (H / W)
        const px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height
        return { x: v.x + (v.w - w) * px, y: v.y + (v.h - h) * py, w, h }
      })
    }
    el.addEventListener('wheel', f, { passive: false })
    return () => el.removeEventListener('wheel', f)
  }, [g])

  if (!g) return <div className="cn-empty dim">No client to domain data yet. It fills as AdGuard logs queries.</div>
  const { nodes, links, adj } = g
  const hi = sel === null ? null : new Set([sel, ...(adj.get(sel) || [])])
  const pairN = (a: number, b: number) => links.find((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a))?.n || 0
  const list = sel === null ? [] : (adj.get(sel) || []).map((j) => ({ j, n: pairN(sel, j) })).sort((a, b) => b.n - a.n)

  const onDown = (e: React.PointerEvent) => {
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false }
  }
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d || !svg.current) return
    const dx = e.clientX - d.x, dy = e.clientY - d.y
    if (!d.moved && Math.abs(dx) + Math.abs(dy) > 4) { d.moved = true; try { (e.currentTarget as Element).setPointerCapture(e.pointerId) } catch {} }
    if (!d.moved) return
    const r = svg.current.getBoundingClientRect()
    setView((v) => ({ ...v, x: d.vx - (dx / r.width) * v.w, y: d.vy - (dy / r.height) * v.h }))
  }
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current
    drag.current = null
    if (d && !d.moved && (e.target as Element) === e.currentTarget) setSel(null)
  }
  const label = (n: N, i: number) => n.kind === 'dev' || i === sel || (hi?.has(i) && sel !== null) || n.r > 8 || n.blocked
  const fmtN = (n: N) => `${n.label}${n.sub ? ' · ' + n.sub : ''} · ${num(n.n)} queries${n.blocked ? ' · blocked' : ''}`

  return (
    <div className="cn-wrap">
      <div className={'cn-sky' + (still ? ' still' : '')}>
        <svg ref={svg} viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`} className="cn-svg" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}>
          <g>
            {links.map((l, i) => {
              const on = !hi || (hi.has(l.a) && hi.has(l.b) && (l.a === sel || l.b === sel))
              const a = nodes[l.a], b = nodes[l.b]
              return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className={'cn-link' + (on ? (hi ? ' on' : '') : ' dim') + (b.blocked ? ' bad' : '')} strokeWidth={0.5 + Math.min(2.5, Math.log10(l.n + 1) * 0.7)} />
            })}
          </g>
          {nodes.map((n, i) => {
            const on = !hi || hi.has(i)
            return (
              <g key={n.kind + n.id} className={'cn-node ' + n.kind + (n.blocked ? ' bad' : '') + (on ? '' : ' dim') + (i === sel ? ' sel' : '')} transform={`translate(${n.x},${n.y})`}
                onClick={(e) => { e.stopPropagation(); setSel(i === sel ? null : i) }}>
                <title>{fmtN(n)}</title>
                {n.blocked && !still && <circle r={n.r} className="cn-pulse" />}
                <circle r={n.r} className="cn-dot" />
                {label(n, i) && <text y={n.r + 11} textAnchor="middle" className="cn-lbl">{n.label.length > 26 ? n.label.slice(0, 25) + '…' : n.label}</text>}
              </g>
            )
          })}
        </svg>
        <div className="cn-help">Drag to move, wheel to zoom, click a star to follow its connections</div>
        <div className="cn-key"><span><i className="cn-k dev" />device</span><span><i className="cn-k dom" />domain</span><span><i className="cn-k bad" />blocked domain</span></div>
      </div>
      <div className="cn-side">
        {sel === null ? (
          <div className="dim" style={{ fontSize: 12.5 }}>Nothing selected. Devices are the big stars, domains the small ones. Size is the number of queries. {nodes.filter((n) => n.kind === 'dev').length} devices, {nodes.filter((n) => n.kind === 'dom').length} domains.</div>
        ) : (
          <>
            <div className="cn-sel">
              <b className="ell">{nodes[sel].label}</b>
              <span className="dim" style={{ fontSize: 12 }}>{nodes[sel].kind === 'dev' ? 'Device' : nodes[sel].blocked ? 'Blocked domain' : 'Domain'} · {num(nodes[sel].n)} queries · {list.length} {nodes[sel].kind === 'dev' ? 'domains' : 'clients'}</span>
              {nodes[sel].mac && <button className="btn sm" onClick={() => openDevice(nodes[sel].mac!)}>Open device</button>}
            </div>
            <div className="cn-list">
              {list.map(({ j, n }) => (
                <button key={j} className={'cn-row' + (nodes[j].blocked ? ' bad' : '')} onClick={() => setSel(j)} title={nodes[j].label}>
                  <span className="ell">{nodes[j].label}</span><span className="num dim">{num(n)}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Full } from '../api'
import { rateShort } from '../format'
import './verify.css'

type Health = 'ok' | 'warn' | 'bad' | 'off'
type Cell = { key: string; label: string; health: Health; num: string; unit: string; mac?: string | null; title: string }
type Group = { title: string; cells: Cell[] }

const SQ3 = Math.sqrt(3)
const R = 30        // hexagon circumradius
const LABEL = 22    // room for the label below each hexagon
const LABEL_W = 84  // label width budget per column, so neighbouring labels never touch

const f1 = (n: number) => (n >= 100 ? Math.round(n) : Math.round(n * 10) / 10).toLocaleString('en-GB')
const short = (s: string, n = 12) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const numOf = (v: any) => { const n = typeof v === 'string' ? parseFloat(v.replace(',', '.')) : v; return typeof n === 'number' && isFinite(n) ? n : null }

function groups(full: Full): Group[] {
  const wan: Cell[] = (full.gateways || []).map((g) => {
    const st = (g.status || '').toLowerCase()
    const loss = numOf(g.loss) || 0
    const health: Health = st === 'none' || st === 'online' || st === 'up' ? (loss > 0 ? 'warn' : 'ok') : st.includes('down') ? 'bad' : st ? 'warn' : 'off'
    const d = numOf(g.delay)
    return { key: 'gw:' + g.name, label: g.name, health, num: d != null ? f1(d) : '–', unit: 'ms', title: `${g.name}: ${g.status_translated || g.status}, ${g.delay || '–'}, loss ${g.loss || '–'}` }
  })
  const svc: Cell[] = (full.gatus || []).map((e) => ({
    key: 'gatus:' + e.key, label: e.name, health: e.ok === true ? 'ok' : e.ok === false ? 'bad' : 'off',
    num: e.ms != null ? f1(e.ms) : '–', unit: 'ms', title: `${e.name}: ${e.ok === true ? 'ok' : e.ok === false ? 'failing' : 'no result'}`,
  }))
  const infra: Cell[] = []
  const infraMacs = new Set<string>()
  for (const u of full.unifi_devices || []) {
    if (u.mac) infraMacs.add(u.mac)
    const cpu = numOf(u.cpu)
    infra.push({ key: 'u:' + u.mac, label: u.name || u.model, mac: u.mac, health: u.state === 1 ? (u.upgradable ? 'warn' : 'ok') : 'bad',
      num: cpu != null ? f1(cpu) : '–', unit: '% CPU', title: `${u.name || u.model}${u.ip ? ' (' + u.ip + ')' : ''}` })
  }
  if (full.switch) {
    const up = full.switch.ports.filter((p) => p.up).length
    if (full.switch.mac) infraMacs.add(full.switch.mac)
    infra.push({ key: 'sw', label: full.switch.name || 'Switch', mac: full.switch.mac, health: full.sources.switch?.ok === false ? 'bad' : 'ok',
      num: String(up), unit: 'ports up', title: `${full.switch.name} (${full.switch.model})` })
  }
  if (full.unraid) {
    const u = full.unraid
    const dev = full.devices.find((d) => u.ip && d.ipv4.includes(u.ip))
    if (dev) infraMacs.add(dev.mac)
    infra.push({ key: 'unraid', label: u.hostname || 'Unraid', mac: dev?.mac, health: full.sources.unraid?.ok === false ? 'bad' : u.cpu > 90 ? 'warn' : 'ok',
      num: f1(u.cpu), unit: '% CPU', title: u.hostname })
  }
  const clients: Cell[] = full.devices.filter((d) => d.online && !infraMacs.has(d.mac) && !d.wan_side)
    .sort((a, b) => (b.up + b.down) - (a.up + a.down))
    .slice(0, 200)
    .map((d) => {
      const [n, u] = rateShort(d.up + d.down)
      return { key: 'd:' + d.mac, label: d.name, mac: d.mac, health: d.blocked ? 'warn' : 'ok', num: n, unit: u, title: `${d.name}${d.ip ? ' (' + d.ip + ')' : ''}` }
    })
  return [
    { title: 'WAN', cells: wan }, { title: 'Services', cells: svc },
    { title: 'Infrastructure', cells: infra }, { title: 'Clients', cells: clients },
  ].filter((g) => g.cells.length > 0)
}

const hexPoints = (cx: number, cy: number) =>
  [0, 1, 2, 3, 4, 5].map((i) => { const a = (Math.PI / 3) * i; return `${(cx + R * Math.cos(a)).toFixed(1)},${(cy + R * Math.sin(a)).toFixed(1)}` }).join(' ')

/** glance view: one flat-top hexagon per gateway, Gatus endpoint, infrastructure device and online client */
export default function HexGrid({ full }: { full: Full }) {
  const ref = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(640)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    setW(el.clientWidth || 640)
    const ro = new ResizeObserver(() => setW(el.clientWidth || 640))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const gs = useMemo(() => groups(full), [full])

  // flat-top honeycomb: column pitch is wide enough for a label, odd columns sit half a row lower
  const px = Math.max(1.5 * R + 6, LABEL_W)
  const py = SQ3 * R + LABEL + 6
  const cols = Math.max(1, Math.floor((w - LABEL_W) / px) + 1)
  let y = 0
  const out: React.ReactNode[] = []
  for (const g of gs) {
    out.push(<text key={'t' + g.title} className="hx-t" x={2} y={y + 11} fontSize={11}>{g.title}</text>)
    y += 24
    let bottom = y
    g.cells.forEach((c, i) => {
      const col = i % cols, row = Math.floor(i / cols)
      const cx = LABEL_W / 2 + col * px
      const cy = y + R * SQ3 / 2 + row * py + (col % 2 && cols > 1 ? py / 2 : 0)
      bottom = Math.max(bottom, cy + R * SQ3 / 2 + LABEL)
      const open = () => { if (c.mac) location.hash = '#/health?d=' + c.mac }
      out.push(
        <g key={c.key} className={'hx-g' + (c.mac ? ' click' : '')} onClick={c.mac ? open : undefined}
          role={c.mac ? 'link' : 'img'} tabIndex={c.mac ? 0 : undefined} aria-label={`${c.title}: ${c.health}, ${c.num} ${c.unit}`}
          onKeyDown={c.mac ? (e) => (e.key === 'Enter' || e.key === ' ') && open() : undefined}>
          <title>{c.label} - {c.title}</title>
          <polygon className={'hx ' + c.health} points={hexPoints(cx, cy)} />
          <text className="hx-n" x={cx} y={cy - 5} fontSize={c.num.length > 4 ? 12 : 15}>{c.num}</text>
          <text className="hx-u" x={cx} y={cy + 10} fontSize={8.5}>{short(c.unit, 9)}</text>
          <text className="hx-l" x={cx} y={cy + R * SQ3 / 2 + 15} fontSize={10.5}>{short(c.label)}<title>{c.label}</title></text>
        </g>,
      )
    })
    y = bottom + 10
  }
  return (
    <div className="hx-wrap" ref={ref}>
      <svg viewBox={`0 0 ${w} ${Math.max(y, 40)}`} width={w} height={Math.max(y, 40)} role="group" aria-label="Network at a glance">{out}</svg>
    </div>
  )
}

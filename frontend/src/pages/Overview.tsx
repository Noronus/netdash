import React, { useEffect, useRef, useState } from 'react'
import { Activity, ArrowUpCircle, Check, Cpu, Eye, EyeOff, Globe, GripVertical, HardDrive, History, MonitorSmartphone, Network, Pencil, RotateCcw, ShieldCheck, Waypoints } from 'lucide-react'
import { api, Full } from '../api'
import { go, openDevice, wanRates } from '../App'
import { xget, xpost } from '../x'
import { AreaChart, Sparkline } from '../components/charts'
import { Badge, Card, DevIcon, Dot, Meter, Rate, Seg, SrcError } from '../components/ui'
import DomainList from '../components/DomainList'
import { deviceOf, UpdateRow } from '../components/Updates'
import { vpnPeers } from './Networks'
import { bytes, num, pct, rate, rateShort, tone } from '../format'
import '../components/overview-edit.css'

type Hist = Record<string, [number, number, number][]>

export function wanHistory(full: Full, ifHist: Hist) {
  const wans = full.interfaces.filter((i) => i.wan).map((i) => i.device)
  const map = new Map<number, [number, number]>()
  for (const w of wans) for (const [t, rx, tx] of ifHist[w] || []) {
    const cur = map.get(t) || [0, 0]
    map.set(t, [cur[0] + rx, cur[1] + tx])
  }
  const pts = [...map.entries()].sort((a, b) => a[0] - b[0])
  return { down: pts.map(([t, v]) => [t, v[0]] as [number, number]), up: pts.map(([t, v]) => [t, v[1]] as [number, number]) }
}

// ---------------------------------------------------------------- tile registry

type Ctx = { full: Full; ifHist: Hist }

type Tile = {
  id: string
  title: string
  defaultSpan: number
  /** the tile's Card; `cls` is the grid span class and must go on the Card's className */
  render: (c: Ctx, cls: string) => React.ReactNode
  /** false = nothing to show right now (tile is skipped, also in edit mode) */
  show?: (c: Ctx) => boolean
  /** > 0 = needs attention (used by the first-run auto layout) */
  problem?: (c: Ctx) => number
}

const srcBad = (full: Full, k: string) => !!(full.sources && (full.sources as any)[k] && !(full.sources as any)[k].ok)

const TILES: Tile[] = [
  {
    id: 'internet', title: 'Internet', defaultSpan: 2,
    problem: ({ full }) => { const g = (full.gateways || []).filter((x) => x.delay && x.delay !== '~')[0]; return g && g.status_translated !== 'Online' ? 2 : 0 },
    render: ({ full, ifHist }, cls) => {
      const wan = wanRates(full)
      const wh = wanHistory(full, ifHist)
      const mainGw = (full.gateways || []).filter((g) => g.delay && g.delay !== '~')[0]
      const [dv, du] = rateShort(wan.rx)
      const [uv, uu] = rateShort(wan.tx)
      return (
      <Card className={cls} title="Internet" icon={<Globe size={16} />} onClick={() => go('networks')}
        act={mainGw ? <Badge t={mainGw.status_translated === 'Online' ? 'ok' : 'bad'}>{mainGw.status_translated}</Badge> : null}>
        <div className="kpi">
          <div className="v num" style={{ color: 'var(--down)' }}>{dv}<small>{du}</small></div>
          <div className="s"><span style={{ color: 'var(--up)' }}>↑ {uv} {uu}</span>{mainGw && <span>Ping {mainGw.delay}</span>}{mainGw && mainGw.loss !== '0.0 %' && <span>Loss {mainGw.loss}</span>}</div>
        </div>
        <div style={{ marginTop: 8 }}><Sparkline data={wh.down.slice(-90).map((p) => p[1])} color="var(--down)" /></div>
      </Card>
      )
    },
  },
  {
    id: 'devices', title: 'Devices', defaultSpan: 2,
    render: ({ full }, cls) => {
      const devs = full.devices
      const online = devs.filter((d) => d.online)
      const wifi = online.filter((d) => d.link === 'wifi').length
      return (
      <Card className={cls} title="Devices" icon={<MonitorSmartphone size={16} />} onClick={() => go('devices')}>
        <div className="kpi">
          <div className="v">{online.length}<small>online</small></div>
          <div className="s"><span>{wifi} Wi-Fi</span><span>{online.length - wifi} LAN/other</span><span>{devs.length - online.length} offline</span></div>
        </div>
        <div style={{ marginTop: 12 }}><Meter value={online.length} max={devs.length} /></div>
      </Card>
      )
    },
  },
  {
    id: 'dns', title: 'DNS', defaultSpan: 2,
    problem: ({ full }) => (srcBad(full, 'adguard') ? 2 : full.adguard && !full.adguard.protection ? 1 : 0),
    render: ({ full }, cls) => {
      const ag = full.adguard
      return (
      <Card className={cls} title="DNS" icon={<ShieldCheck size={16} />} onClick={() => go('dns')}
        act={ag ? <Badge t={ag.protection ? 'ok' : 'warn'}>{ag.protection ? 'Protection on' : 'Protection off'}</Badge> : null}>
        {ag ? (
          <div className="kpi">
            <div className="v">{num(ag.queries)}<small>queries</small></div>
            <div className="s"><span>{pct((100 * ag.blocked) / Math.max(ag.queries, 1), 1)} blocked</span><span>Ø {ag.avg_ms} ms</span></div>
            <div style={{ marginTop: 8 }}><Sparkline data={ag.series_q.slice(-24)} color="var(--violet)" /></div>
          </div>
        ) : <SrcError src={full.sources.adguard} label="AdGuard" />}
      </Card>
      )
    },
  },
  {
    id: 'monitoring', title: 'Monitoring', defaultSpan: 2,
    problem: ({ full }) => ((full.gatus || []).some((g) => g.ok === false) ? 3 : 0),
    render: ({ full }, cls) => {
      const gatus = full.gatus || []
      const gBad = gatus.filter((g) => g.ok === false)
      const svc = full.services || []
      return (
      <Card className={cls} title="Monitoring" icon={<Activity size={16} />} onClick={() => go('services')}
        act={<Badge t={gBad.length ? 'bad' : 'ok'}>{gBad.length ? gBad.length + (gBad.length === 1 ? ' error' : ' errors') : 'all ok'}</Badge>}>
        <div className="kpi">
          <div className="v">{gatus.length - gBad.length}<small>/ {gatus.length} reachable</small></div>
          <div className="s">{gBad.length ? gBad.slice(0, 3).map((g) => <span key={g.key} style={{ color: 'var(--bad)' }}>{g.name}</span>) : <span>Gatus · {svc.filter((x) => x.running).length}/{svc.length} services running</span>}</div>
        </div>
      </Card>
      )
    },
  },
  {
    id: 'vpn', title: 'VPN', defaultSpan: 2,
    problem: ({ full }) => (full.netbird && !full.netbird.management ? 2 : 0),
    render: ({ full }, cls) => {
      const nb = full.netbird
      const nbConn = (nb?.peers || []).filter((p) => p.status === 'Connected').length
      const wgPeers = (full.wireguard || []).filter((r) => r.type === 'peer')
      const wgUp = wgPeers.filter((p) => p['latest-handshake-age'] != null && p['latest-handshake-age'] < 300).length
      return (
      <Card className={cls} title="VPN" icon={<Waypoints size={16} />} onClick={() => go('vpn')}
        act={nb ? <Badge t={nb.management ? 'ok' : 'bad'}>NetBird</Badge> : null}>
        <div className="kpi">
          <div className="v">{nbConn}<small>/ {nb?.peers.length || 0} Peers</small></div>
          <div className="s"><span>WireGuard {wgUp}/{wgPeers.length} active</span></div>
        </div>
      </Card>
      )
    },
  },
  {
    id: 'firewall', title: 'Firewall', defaultSpan: 2,
    problem: ({ full }) => (full.system && ((full.system.cpu ?? 0) > 90 || (100 * full.system.mem_used) / full.system.mem_total > 90) ? 1 : 0),
    render: ({ full }, cls) => {
      const sys = full.system
      return (
      <Card className={cls} title="Firewall" icon={<Cpu size={16} />} onClick={() => go('servers')}>
        {sys && (
          <div className="kpi">
            <div className="v num">{pct(sys.cpu)}<small>CPU</small></div>
            <div className="s"><span>RAM {pct((100 * sys.mem_used) / sys.mem_total)}</span>{sys.temps[0] && <span>{sys.temps[0].c.toFixed(0)} °C</span>}<span>{num(sys.pf_states)} states</span></div>
            <div style={{ marginTop: 8 }}><Sparkline data={sys.cpu_hist.slice(-90).map((p) => p[1])} color="var(--accent)" /></div>
          </div>
        )}
      </Card>
      )
    },
  },
  {
    id: 'throughput', title: 'Internet throughput', defaultSpan: 8,
    render: ({ full, ifHist }, cls) => {
      const wh = wanHistory(full, ifHist)
      return (
      <Card className={cls} fill title="Internet throughput" icon={<Globe size={16} />}
        act={<div className="legend"><span><i style={{ background: 'var(--down)' }} />Download</span><span><i style={{ background: 'var(--up)' }} />Upload</span><span className="dim">last 15 min</span></div>}>
        <AreaChart h={260} grow fmt={rate} series={[
          { label: 'Download', color: 'var(--down)', data: wh.down },
          { label: 'Upload', color: 'var(--up)', data: wh.up },
        ]} />
      </Card>
      )
    },
  },
  {
    id: 'active', title: 'Most active devices now', defaultSpan: 4,
    render: ({ full }, cls) => {
      const online = full.devices.filter((d) => d.online)
      const top = [...online].sort((a, b) => b.up + b.down - (a.up + a.down)).slice(0, 7)
      const maxNow = Math.max(...top.map((d) => d.up + d.down), 1)
      return (
      <Card className={cls} title="Most active devices now" icon={<MonitorSmartphone size={16} />} flush>
        <div className="list">
          {top.map((d) => (
            <div key={d.mac} className="li click" onClick={() => openDevice(d.mac)}>
              <DevIcon icon={d.icon || d.icon_auto} on size={16} />
              <div className="col grow">
                <div className="row"><b className="ell grow">{d.name}</b><span className="num dim" style={{ fontSize: 12 }}>{rate(d.up + d.down)}</span></div>
                <div className="meter" style={{ height: 4 }}><i style={{ width: (100 * (d.up + d.down)) / maxNow + '%', background: 'linear-gradient(90deg, var(--down), var(--up))' }} /></div>
              </div>
            </div>
          ))}
          {!top.length && <div className="empty">No activity</div>}
        </div>
      </Card>
      )
    },
  },
  {
    id: 'networks', title: 'Networks', defaultSpan: 8,
    render: ({ full, ifHist }, cls) => {
      const online = full.devices.filter((d) => d.online)
      const lans = full.interfaces.filter((i) => ((i.kind === 'net' || i.kind === 'vlan') && i.nets.some((n) => !n.includes(':'))) || (i.kind === 'vpn' && i.device !== 'wireguard'))
      return (
      <Card className={cls} fill title="Networks" icon={<Network size={16} />} act={<a onClick={() => go('networks')} style={{ cursor: 'pointer' }}>All</a>}>
        <div className="tiles">
          {lans.map((i) => {
            const vp = i.kind === 'vpn' ? vpnPeers(full, i) : null
            const n = vp ? vp.up : online.filter((d) => d.netif === i.netif).length
            const h = (ifHist[i.device] || []).slice(-60).map((p) => p[1] + p[2])
            return (
              <div key={i.device} className="card click tile" style={{ background: 'var(--surface-2)', boxShadow: 'none' }} onClick={() => vp ? go('vpn') : go('devices', undefined, 'net:' + i.descr)}>
                <div className="card-b" style={{ padding: 12 }}>
                  <div className="row"><b className="grow ell">{i.descr}</b>{vp ? <span className="dim" style={{ fontSize: 11.5 }}>{vp.label}</span> : i.vlan ? <span className="dim" style={{ fontSize: 11.5 }}>VLAN {i.vlan}</span> : i.untagged ? <span className="dim" style={{ fontSize: 11.5 }}>untagged</span> : null}<span className={'badge' + (vp && vp.up ? ' ok' : '')} title={vp ? `${vp.up} of ${vp.total} peers active` : 'Devices online'}>{n}</span></div>
                  <div className="dim mono" style={{ fontSize: 11.5, margin: '2px 0 6px' }}>{i.nets.find((x) => !x.includes(':')) || i.device}</div>
                  <Sparkline data={h} h={26} color="var(--accent)" grow />
                  <div className="row" style={{ justifyContent: 'space-between', marginTop: 4, fontSize: 12 }}>
                    <Rate v={i.tx} dir="d" /><Rate v={i.rx} dir="u" />
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </Card>
      )
    },
  },
  {
    id: 'today', title: 'Most data today', defaultSpan: 4,
    render: ({ full }, cls) => {
      const topToday = [...full.devices].sort((a, b) => b.today_up + b.today_down - (a.today_up + a.today_down)).slice(0, 7)
      const maxToday = Math.max(...topToday.map((d) => d.today_up + d.today_down), 1)
      return (
      <Card className={cls} title="Most data today" icon={<HardDrive size={16} />} flush>
        <div className="list">
          {topToday.map((d) => (
            <div key={d.mac} className="li click" onClick={() => openDevice(d.mac)}>
              <DevIcon icon={d.icon || d.icon_auto} on={d.online} size={16} />
              <div className="col grow">
                <div className="row"><b className="ell grow">{d.name}</b><span className="num dim" style={{ fontSize: 12 }}>{bytes(d.today_up + d.today_down)}</span></div>
                <div className="meter" style={{ height: 4 }}><i style={{ width: (100 * (d.today_up + d.today_down)) / maxToday + '%', background: 'var(--violet)' }} /></div>
              </div>
            </div>
          ))}
        </div>
      </Card>
      )
    },
  },
  {
    id: 'services', title: 'OPNsense services', defaultSpan: 4,
    problem: ({ full }) => ((full.services || []).some((x) => !x.running) ? 2 : 0),
    render: ({ full }, cls) => {
      const svc = full.services || []
      const svcDown = svc.filter((x) => !x.running)
      return (
      <Card className={cls} title="OPNsense services" icon={<Activity size={16} />} act={<Badge t={svcDown.length ? 'bad' : 'ok'}>{svc.length - svcDown.length}/{svc.length}</Badge>}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '6px 12px' }}>
          {[...svcDown, ...svc.filter((x) => x.running)].slice(0, 16).map((x) => (
            <div key={x.id} className="row gap6" style={{ fontSize: 12.5 }}><Dot t={x.running ? 'ok' : 'bad'} /><span className="ell">{x.description}</span></div>
          ))}
        </div>
      </Card>
      )
    },
  },
  {
    id: 'unraid', title: 'Unraid', defaultSpan: 4,
    problem: ({ full }) => (srcBad(full, 'unraid') ? 2 : full.unraid && full.unraid.array_state !== 'STARTED' ? 1 : 0),
    render: ({ full }, cls) => {
      const un = full.unraid
      return (
      <Card className={cls} title={'Unraid' + (un ? ' · ' + un.hostname : '')} icon={<HardDrive size={16} />} onClick={() => go('servers')}
        act={un ? <Badge t={un.array_state === 'STARTED' ? 'ok' : 'warn'}>{un.array_state === 'STARTED' ? 'running' : un.array_state}</Badge> : null}>
        {un ? (
          <div className="col" style={{ gap: 10 }}>
            <div className="row"><span className="dim" style={{ width: 70 }}>CPU</span><div className="grow"><Meter value={un.cpu} t={tone(un.cpu, 70, 90)} /></div><span className="num" style={{ width: 52, textAlign: 'right' }}>{pct(un.cpu)}</span></div>
            <div className="row"><span className="dim" style={{ width: 70 }}>RAM</span><div className="grow"><Meter value={un.mem.total - un.mem.available} max={un.mem.total} /></div><span className="num" style={{ width: 52, textAlign: 'right' }}>{pct((100 * (un.mem.total - un.mem.available)) / un.mem.total)}</span></div>
            {un.pools.filter((p) => p.fs_size).map((p) => (
              <div key={p.name} className="row"><span className="dim ell" style={{ width: 70 }}>{p.name}</span><div className="grow"><Meter value={p.fs_used || 0} max={p.fs_size || 1} t={tone((100 * (p.fs_used || 0)) / (p.fs_size || 1), 80, 92)} /></div><span className="num" style={{ width: 52, textAlign: 'right' }}>{pct((100 * (p.fs_used || 0)) / (p.fs_size || 1))}</span></div>
            ))}
            <div className="dim" style={{ fontSize: 12.5 }}>{un.containers.filter((c) => c.state === 'RUNNING').length} of {un.containers.length} containers running</div>
          </div>
        ) : <SrcError src={full.sources.unraid} label="Unraid" />}
      </Card>
      )
    },
  },
  {
    id: 'blocked', title: 'Blocked (24 h)', defaultSpan: 4,
    problem: ({ full }) => (srcBad(full, 'adguard') ? 1 : 0),
    render: ({ full }, cls) => (
      <Card className={cls} title="Blocked (24 h)" icon={<ShieldCheck size={16} />} flush act={<a style={{ cursor: 'pointer' }} onClick={() => go('dns')}>DNS</a>}>
        {full.dns_top ? <DomainList rows={full.dns_top.blocked.slice(0, 7)} bad /> : <div className="card-b"><SrcError src={full.sources.adguard} label="AdGuard" /></div>}
      </Card>
    ),
  },
  {
    id: 'updates', title: 'Updates', defaultSpan: 12,
    show: ({ full }) => (full.updates || []).length > 0,
    render: ({ full }, cls) => <Updates full={full} cls={cls} />,
  },
]

export default function Overview({ full, ifHist }: { full: Full; ifHist: Hist }) {
  return <OverviewGrid ctx={{ full, ifHist }} />
}

function Updates({ full, cls }: { full: Full; cls: string }) {
  const [busy, setBusy] = useState('')
  const items = full.updates || []
  const n = items.filter((u) => u.update).length
  const check = async () => {
    setBusy('working …')
    try { await api('/api/updates/check', { method: 'POST', body: '{}' }); setBusy('Check started, OPNsense needs about a minute') }
    catch (e: any) { setBusy('Error: ' + e.message) }
  }
  return (
    <Card className={cls} title="Updates" icon={<ArrowUpCircle size={16} />}
      act={<div className="row gap6">
        {busy && <span className="dim" style={{ fontSize: 12 }}>{busy}</span>}
        <Badge t={n ? 'warn' : 'ok'}>{n ? `${n} available` : 'all up to date'}</Badge>
        <button className="btn sm" onClick={check}>Check now</button>
      </div>}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 8 }}>
        {items.map((u) => {
          const d = deviceOf(full, u)
          return <UpdateRow key={u.id} u={u} onClick={d ? () => openDevice(d.mac) : u.own ? () => go('servers') : undefined} />
        })}
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- layout model

type Density = 'comfortable' | 'compact'
type Layout = { v: 1; order: string[]; spans: Record<string, number>; hidden: string[]; density: Density }

const LS_KEY = 'nd_overview_layout'
const PREF_KEY = 'overview_layout'
const SIZES: [number, string][] = [[3, 'S'], [4, 'M'], [6, 'L'], [12, 'XL']]
const DEFAULT_ORDER = TILES.map((t) => t.id)

const defaultLayout = (): Layout => ({ v: 1, order: DEFAULT_ORDER, spans: {}, hidden: [], density: 'comfortable' })

/** accepts anything stored, returns a complete layout (unknown tiles dropped, new tiles appended) or null */
function normalize(raw: any): Layout | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.order)) return null
  const known = new Set(DEFAULT_ORDER)
  const order: string[] = []
  for (const id of raw.order) if (typeof id === 'string' && known.has(id) && !order.includes(id)) order.push(id)
  for (const id of DEFAULT_ORDER) if (!order.includes(id)) order.push(id)
  const spans: Record<string, number> = {}
  if (raw.spans && typeof raw.spans === 'object') for (const [k, v] of Object.entries(raw.spans)) if (known.has(k) && typeof v === 'number' && v >= 1 && v <= 12) spans[k] = Math.round(v)
  const hidden = Array.isArray(raw.hidden) ? raw.hidden.filter((id: any) => known.has(id)) : []
  return { v: 1, order, spans, hidden, density: raw.density === 'compact' ? 'compact' : 'comfortable' }
}

function readLocal(): Layout | null {
  try { return normalize(JSON.parse(localStorage.getItem(LS_KEY) || 'null')) } catch { return null }
}

/**
 * First-run layout: whole default rows are ordered by how badly something in them needs attention, and inside a row the
 * problem tiles come first. Rows keep their width, so the grid stays gap-free. Not persisted until the user edits.
 */
function autoLayout(c: Ctx): Layout {
  const score = (t: Tile) => (t.problem ? t.problem(c) : 0)
  const rows: Tile[][] = []
  let cur: Tile[] = [], w = 0
  for (const t of TILES) {
    if (t.show && !t.show(c)) continue
    if (w + t.defaultSpan > 12) { rows.push(cur); cur = []; w = 0 }
    cur.push(t); w += t.defaultSpan
  }
  if (cur.length) rows.push(cur)
  const ranked = rows
    .map((r, i) => ({ r: [...r].sort((a, b) => score(b) - score(a)), s: Math.max(...r.map(score)), i }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
  const order = ranked.flatMap((x) => x.r.map((t) => t.id))
  for (const id of DEFAULT_ORDER) if (!order.includes(id)) order.push(id)
  return { ...defaultLayout(), order }
}

const spanOf = (l: Layout, t: Tile) => l.spans[t.id] || t.defaultSpan

// ---------------------------------------------------------------- the grid

function OverviewGrid({ ctx }: { ctx: Ctx }) {
  const [saved, setSaved] = useState<Layout | null>(readLocal)
  const [auto] = useState(() => autoLayout(ctx))
  const [edit, setEdit] = useState(false)
  const [note, setNote] = useState('')
  const [drag, setDrag] = useState<{ id: string; x: number; y: number; to: number } | null>(null)
  const touched = useRef(false)
  const gridRef = useRef<HTMLDivElement>(null)
  const saveTimer = useRef(0)
  const dragRef = useRef<typeof drag>(null)
  const layout = saved || auto

  // server copy wins over the local one, unless the user already changed something in the meantime
  useEffect(() => {
    let live = true
    xget('prefs', 'get', { key: PREF_KEY }).then((r) => {
      const l = normalize(r?.value)
      if (live && l && !touched.current) {
        setSaved(l)
        try { localStorage.setItem(LS_KEY, JSON.stringify(l)) } catch { /* private mode */ }
      }
    }).catch(() => {})
    return () => { live = false; window.clearTimeout(saveTimer.current) }
  }, [])

  const persist = (l: Layout | null) => {
    try { if (l) localStorage.setItem(LS_KEY, JSON.stringify(l)); else localStorage.removeItem(LS_KEY) } catch { /* private mode */ }
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => { xpost('prefs', 'set', { key: PREF_KEY, value: l }).catch(() => {}) }, 600)
  }
  const commit = (l: Layout) => { touched.current = true; setSaved(l); persist(l); setNote('') }
  const patch = (p: Partial<Layout>) => commit({ ...layout, ...p })

  const reset = () => {
    touched.current = true
    setSaved(null); persist(null); setNote('')
  }
  const restoreYesterday = async () => {
    try {
      const r = await xget('prefs', 'history', { key: PREF_KEY })
      const today = new Date().toLocaleDateString('en-CA')
      const hit = (r?.items || []).find((i: any) => i.d < today && normalize(i.v))
      if (!hit) return setNote('No earlier snapshot yet')
      commit(normalize(hit.v)!)
      setNote('Restored ' + hit.d)
    } catch (e: any) { setNote('Error: ' + e.message) }
  }

  const byId = new Map(TILES.map((t) => [t.id, t]))
  const avail = layout.order.map((id) => byId.get(id)!).filter((t) => t && (!t.show || t.show(ctx)))
  const visible = avail.filter((t) => !layout.hidden.includes(t.id))
  const hiddenTiles = avail.filter((t) => layout.hidden.includes(t.id))

  // ---- dragging (mouse: from the grip; phones: long-press 400 ms anywhere on the tile)
  const onDown = (e: React.PointerEvent, id: string) => {
    if (!edit || e.button > 0) return
    const tg = e.target as HTMLElement
    if (tg.closest('button')) return
    const phone = window.innerWidth < 700
    if (!phone && !tg.closest('.ov-grip')) return
    const ids = visible.map((t) => t.id)
    const from = ids.indexOf(id)
    let px = e.clientX, py = e.clientY
    const sx = px, sy = py
    let started = false
    let timer = 0
    const cleanup = () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('touchmove', block)
      document.body.classList.remove('ov-dragging')
    }
    const begin = () => {
      started = true
      document.body.classList.add('ov-dragging')
      if (navigator.vibrate) try { navigator.vibrate(15) } catch { /* ignore */ }
      const d = { id, x: px, y: py, to: from }
      dragRef.current = d; setDrag(d)
    }
    const target = (x: number, y: number, cur: number) => {
      const grid = gridRef.current
      if (!grid) return cur
      const els = [...grid.querySelectorAll<HTMLElement>('[data-tid]')]
      const gw = grid.getBoundingClientRect().width
      let best = -1, bd = Infinity, k = 0, bk = 0
      for (const el of els) {
        const r = el.getBoundingClientRect()
        const inX = x >= r.left && x <= r.right, inY = y >= r.top && y <= r.bottom
        if (inX && inY) { if (el.dataset.tid === '__ph') return cur; best = k; bd = -1; bk = els.indexOf(el); break }
        const dx = Math.max(r.left - x, 0, x - r.right), dy = Math.max(r.top - y, 0, y - r.bottom)
        const dd = dx * dx + dy * dy
        if (dd < bd && el.dataset.tid !== '__ph') { bd = dd; best = k; bk = els.indexOf(el) }
        if (el.dataset.tid !== '__ph') k++
      }
      if (best < 0) return cur
      const el = els[bk], r = el.getBoundingClientRect()
      const wide = r.width > gw * 0.8
      const after = wide ? y > r.top + r.height / 2 : x > r.left + r.width / 2
      // best counts tiles without the placeholder, exactly the index space of the list without the dragged tile
      if (bd === -1) {
        let n = 0
        for (let i = 0; i < bk; i++) if (els[i].dataset.tid !== '__ph') n++
        best = n
      }
      return best + (after ? 1 : 0)
    }
    const move = (ev: PointerEvent) => {
      px = ev.clientX; py = ev.clientY
      if (!started) {
        if (Math.hypot(px - sx, py - sy) > 10 && (ev.pointerType !== 'mouse' || phone)) cleanup()
        return
      }
      if (py < 70) window.scrollBy(0, -14)
      else if (py > window.innerHeight - 70) window.scrollBy(0, 14)
      const cur = dragRef.current!
      const d = { ...cur, x: px, y: py, to: target(px, py, cur.to) }
      dragRef.current = d; setDrag(d)
    }
    const up = () => {
      const d = dragRef.current
      cleanup()
      if (started && d) {
        const rest = ids.filter((x) => x !== id)
        rest.splice(Math.min(d.to, rest.length), 0, id)
        if (rest.join() !== ids.join()) {
          // visible tiles take the visible slots, hidden ones keep theirs
          let n = 0
          const order = layout.order.map((x) => (ids.includes(x) ? rest[n++] : x))
          commit({ ...layout, order })
        }
      }
      dragRef.current = null; setDrag(null)
    }
    const cancel = () => { cleanup(); dragRef.current = null; setDrag(null) }
    const block = (ev: TouchEvent) => { if (started && ev.cancelable) ev.preventDefault() }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('touchmove', block, { passive: false })
    if (phone || e.pointerType !== 'mouse') {
      timer = window.setTimeout(begin, phone ? 400 : 120)
    } else {
      e.preventDefault()
      begin()
    }
  }

  const ctxOf = (t: Tile, cls: string) => t.render(ctx, cls)

  const items: React.ReactNode[] = []
  const list = drag ? visible.filter((t) => t.id !== drag.id) : visible
  const dt = drag ? byId.get(drag.id) : undefined
  list.forEach((t, i) => {
    if (drag && dt && i === drag.to) items.push(<div key="__ph" data-tid="__ph" className={'ov-ph c' + spanOf(layout, dt)}><span>{dt.title}</span></div>)
    items.push(edit ? (
      <div key={t.id} data-tid={t.id} className={'ov-item c' + spanOf(layout, t)} onPointerDown={(e) => onDown(e, t.id)}>
        <TileBar t={t} span={spanOf(layout, t)} onSpan={(s) => patch({ spans: { ...layout.spans, [t.id]: s } })}
          onHide={() => patch({ hidden: [...layout.hidden, t.id] })} />
        {ctxOf(t, 'ov-in')}
      </div>
    ) : <React.Fragment key={t.id}>{ctxOf(t, 'c' + spanOf(layout, t))}</React.Fragment>)
  })
  if (drag && dt && drag.to >= list.length) items.push(<div key="__ph" data-tid="__ph" className={'ov-ph c' + spanOf(layout, dt)}><span>{dt.title}</span></div>)

  return (
    <>
      <div className={'ov-bar' + (edit ? ' on' : '')}>
        {edit ? (
          <>
            <Seg<Density> value={layout.density} options={[['comfortable', 'Comfortable'], ['compact', 'Compact']]} onChange={(d) => patch({ density: d })} />
            <button className="btn sm" onClick={restoreYesterday} title="Load the last layout saved on an earlier day"><History size={14} />Restore yesterday</button>
            <button className="btn sm" onClick={reset}><RotateCcw size={14} />Reset layout</button>
            {note && <span className="dim" style={{ fontSize: 12 }}>{note}</span>}
            <button className="btn sm primary" onClick={() => setEdit(false)}><Check size={14} />Done</button>
          </>
        ) : (
          <button className="ov-pencil" title="Edit layout" aria-label="Edit layout" onClick={() => setEdit(true)}><Pencil size={13} /></button>
        )}
      </div>
      {edit && hiddenTiles.length > 0 && (
        <div className="ov-tray">
          <span className="dim">Hidden tiles</span>
          {hiddenTiles.map((t) => (
            <button key={t.id} className="btn sm" onClick={() => patch({ hidden: layout.hidden.filter((x) => x !== t.id) })}><Eye size={14} />{t.title}</button>
          ))}
        </div>
      )}
      <div ref={gridRef} className={'grid ov-grid' + (layout.density === 'compact' ? ' compact' : '') + (edit ? ' editing' : '')}>
        {items}
      </div>
      {drag && dt && <div className="ov-ghost" style={{ left: drag.x + 12, top: drag.y + 12 }}>{dt.title}</div>}
    </>
  )
}

function TileBar({ t, span, onSpan, onHide }: { t: Tile; span: number; onSpan: (s: number) => void; onHide: () => void }) {
  return (
    <div className="ov-tilebar">
      <span className="ov-grip" title="Drag to move"><GripVertical size={16} /></span>
      <b className="ell grow">{t.title}</b>
      <div className="seg ov-sizes" title={'Width ' + span + ' of 12 columns'}>
        {SIZES.map(([s, l]) => <button key={s} className={s === span ? 'on' : ''} onClick={() => onSpan(s)}>{l}</button>)}
      </div>
      <button className="icon-btn ov-hide" title="Hide tile" aria-label={'Hide ' + t.title} onClick={onHide}><EyeOff size={15} /></button>
    </div>
  )
}

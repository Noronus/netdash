import React, { createContext, useContext, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Link2, Save } from 'lucide-react'
import AssignDialog from '../components/Assign'
import PortDrawer from '../components/PortDrawer'
import PanZoom from '../components/PanZoom'
import { Ban, Download, Flame, Globe, Network, PowerOff, Router, Server, Sparkles, TriangleAlert, Wifi } from 'lucide-react'
import { api, Device, Full, SwPort } from '../api'
import { openDevice, wanRates } from '../App'
import { speedColor, speedLabel } from '../components/Attach'
import { Badge, DevIcon, Signal, SrcError } from '../components/ui'
import { ago, rate } from '../format'
import { exportMap, linkLook, loadColor, mbit } from '../components/topology-tools'
import '../components/topology-extra.css'

// ---------- problem badges on nodes ----------
type FlagKind = 'off' | 'talker' | 'new' | 'blocked' | 'gatus'
type Flag = { kind: FlagKind; tip: string }
const FlagCtx = createContext<Map<string, Flag[]>>(new Map())
const FLAG_ICON: Record<FlagKind, React.ComponentType<any>> = { off: PowerOff, talker: Flame, new: Sparkles, blocked: Ban, gatus: TriangleAlert }

function Flags({ mac, list }: { mac?: string; list?: Flag[] }) {
  const all = useContext(FlagCtx)
  const fl = list || (mac ? all.get(mac) : undefined)
  if (!fl?.length) return null
  return (
    <span className="tbadges">
      {fl.map((f) => { const I = FLAG_ICON[f.kind]; return <span key={f.kind} className={'tbadge k-' + f.kind} title={f.tip}><I size={9} strokeWidth={2.6} /></span> })}
    </span>
  )
}

function computeFlags(full: Full, infra: Set<string>): Map<string, Flag[]> {
  const out = new Map<string, Flag[]>()
  const add = (mac: string, f: Flag) => { const l = out.get(mac) || []; l.push(f); out.set(mac, l) }
  const devs = full.devices
  const now = Date.now() / 1000
  for (const d of devs) {
    if (!d.online && infra.has(d.mac)) add(d.mac, { kind: 'off', tip: 'Offline: this infrastructure device (switch, access point or uplink) does not answer' })
    if (d.blocked) add(d.mac, { kind: 'blocked', tip: 'Blocked: internet access for this device is switched off' })
    if (d.first_seen && now - d.first_seen < 86400) add(d.mac, { kind: 'new', tip: 'New device: first seen ' + ago(d.first_seen) })
  }
  let top: Device | undefined
  for (const d of devs) if (d.online && (!top || d.up + d.down > top.up + top.down)) top = d
  if (top && (top.up + top.down) * 8 > 10e6) add(top.mac, { kind: 'talker', tip: `Top talker: highest current traffic of all devices (↓ ${mbit(top.down)} ↑ ${mbit(top.up)})` })
  for (const g of full.gatus || []) {
    if (g.ok !== false) continue
    const n = g.name.toLowerCase()
    const d = devs.find((x) => x.name.length >= 3 && n.includes(x.name.toLowerCase()))
    if (d) add(d.mac, { kind: 'gatus', tip: `Gatus check failing: ${g.name}` })
  }
  return out
}

// ---------- weathermap links ----------
const LS_LOAD = 'netdash.topo.loadColors'
const speedText = (m: number) => (m >= 1000 ? m / 1000 + ' Gbit/s' : m + ' Mbit/s')

/** speed in Mbit/s from an interface media string like "1000baseT <full-duplex>" or "10Gbase-T" */
function mediaSpeed(media?: string): number | undefined {
  const m = /(\d+)\s*(G?)\s*base/i.exec(media || '')
  return m ? Number(m[1]) * (m[2] ? 1000 : 1) : undefined
}

function WLink({ rx, tx, speed, on, className = '', children }: { rx: number; tx: number; speed?: number | null; on: boolean; className?: string; children?: React.ReactNode }) {
  if (!on) return <div className={'tconn ' + className}>{children}</div>
  const cap = speed && speed > 0 ? speed : 1000
  const k = linkLook(rx, tx, cap)
  const pc = k.util * 100
  const tip = `↓ ${mbit(rx)} ↑ ${mbit(tx)} · ${pc < 10 ? pc.toFixed(1) : Math.round(pc)} % of ${speedText(cap)}`
  return (
    <div className={'tconn wl ' + className + (k.active ? ' flow' : '') + (k.reverse ? ' rev' : '')} title={tip}
      style={{ '--wl-c': k.color, '--wl-w': k.width + 'px', '--wl-d': k.dur + 's' } as React.CSSProperties}>{children}</div>
  )
}

function Legend() {
  return (
    <span className="tlegend">
      <span className="dim">Load</span>
      <span className="tlegend-bar" style={{ background: `linear-gradient(90deg, ${[0, 0.05, 0.3, 0.55, 0.7, 0.85].map((u) => loadColor(u)).join(',')})` }} />
      <span className="dim">idle</span><span className="dim">&gt; 80 %</span>
      <span className="dim">· width = traffic, dashes = speed</span>
    </span>
  )
}

function DevChip({ d, sub, hint, onAssign }: { d: Device; sub?: React.ReactNode; hint?: string; onAssign?: (d: Device) => void }) {
  const tip = [d.name, d.ip || d.mac, hint, d.vendor, d.online ? 'online' : 'offline'].filter(Boolean).join(' · ')
  return (
    <div className={'tdev' + (d.online ? '' : ' off')} onClick={() => openDevice(d.mac)} title={tip}>
      <DevIcon icon={d.icon || d.icon_auto} on={d.online} size={14} />
      <div className="col grow" style={{ gap: 0, minWidth: 0 }}>
        <span className="ell" style={{ fontWeight: 550 }}>{d.name}</span>
        <span className="dim ell mono" style={{ fontSize: 11 }}>{sub ?? d.ip}</span>
      </div>
      <Flags mac={d.mac} />
      {d.attach?.manual && <span className="dim" style={{ fontSize: 10 }} title="manually assigned">manual</span>}
      {d.down + d.up > 2000 && <span className="dot ok" title={rate(d.down + d.up)} />}
      {onAssign && <button className="icon-btn" style={{ width: 24, height: 24 }} title="Assign port" onClick={(e) => { e.stopPropagation(); onAssign(d) }}><Link2 size={13} /></button>}
    </div>
  )
}

/** show the first `n` children, the rest behind a "+N more" toggle */
function More({ items, n = 3 }: { items: React.ReactNode[]; n?: number }) {
  const [open, setOpen] = useState(false)
  if (n > 0 ? items.length <= n + 1 : items.length === 0) return <>{items}</>
  return (
    <>
      {open ? items : items.slice(0, n)}
      <button className="tmore" onClick={() => setOpen(!open)}>
        {open ? <><ChevronUp size={13} />less</> : <><ChevronDown size={13} />{items.length - n} more</>}
      </button>
    </>
  )
}

function PortPanel({ ports, uplink, sel, onSel, known }: { ports: SwPort[]; uplink?: string; sel: string | null; onSel: (p: string) => void; known: Map<string, string> }) {
  const groups: [string, SwPort[]][] = []
  const add = (label: string, list: SwPort[]) => { if (list.length) groups.push([label, list]) }
  const maxOf = (l: SwPort[]) => speedLabel(Math.max(...l.map((p) => (p.name.startsWith('MGE') ? 2500 : 10000))))
  const mge = ports.filter((p) => p.name.startsWith('MGE'))
  const rj = ports.filter((p) => !p.name.startsWith('MGE') && p.form !== 'sfp')
  const sfp = ports.filter((p) => !p.name.startsWith('MGE') && p.form === 'sfp')
  add(maxOf(mge) + ' RJ45', mge)
  add('10G RJ45', rj)
  add('10G SFP+', sfp)
  const Sq = ({ p }: { p: SwPort }) => (
    <button className={'tport' + (p.form === 'sfp' ? ' sfp' : '') + (p.up ? ' up' : known.has(p.name) ? ' known' : '') + (sel === p.name ? ' sel' : '') + (p.name === uplink ? ' uplink' : '')}
      style={p.up ? { borderColor: speedColor(p.speed), color: speedColor(p.speed) } : undefined}
      title={`${p.name} (${p.form === 'sfp' ? 'SFP+' : 'RJ45'})${p.descr ? ' · ' + p.descr : ''} · ${p.up ? speedLabel(p.speed) : known.has(p.name) ? 'in use, device off: ' + known.get(p.name) : 'free'}${p.name === uplink ? ' · Uplink to the OPNsense' : ''}`}
      onClick={() => onSel(p.name)}>
      <span>{p.name.replace(/^MGE|^TE/, '')}</span>
      <i>{p.up ? speedLabel(p.speed) : known.has(p.name) ? 'off' : ''}</i>
    </button>
  )
  return (
    <div className="tpanel">
      {groups.map(([label, list]) => (
        <div key={label} className="col" style={{ gap: 4 }}><span className="dim" style={{ fontSize: 10.5 }}>{label}</span><div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>{list.map((p) => <Sq key={p.name} p={p} />)}</div></div>
      ))}
    </div>
  )
}

// the map is a canvas to move and zoom (like in the Android app); narrower windows get this layout scaled down
const MIN_WIDTH = 1280

export default function Topology({ full }: { full: Full }) {
  const [sel, setSel] = useState<string | null>(null)
  const [portEdit, setPortEdit] = useState<string | null>(null)
  const [assign, setAssign] = useState<Device | null>(null)
  const [saving, setSaving] = useState('')
  const [loadOn, setLoadOn] = useState(() => { try { return localStorage.getItem(LS_LOAD) !== '0' } catch { return true } })
  const [exporting, setExporting] = useState('')
  const mapRef = useRef<HTMLDivElement>(null)
  const toggleLoad = (v: boolean) => { setLoadOn(v); try { localStorage.setItem(LS_LOAD, v ? '1' : '0') } catch {} }
  const sw = full.switch
  const devs = full.devices
  const byMac = useMemo(() => new Map(devs.map((d) => [d.mac, d])), [devs])
  const wan = wanRates(full)
  const gw = (full.gateways || []).find((g) => g.delay && g.delay !== '~')
  const wanIf = full.interfaces.find((i) => i.kind === 'wan')
  const trunk = full.interfaces.find((i) => i.kind === 'port')
  const uplink = sw?.uplink || undefined
  const apMacs = new Set((full.unifi_devices || []).filter((d) => d.type === 'uap').map((d) => d.mac))
  // ports with a link, plus ports where a device that is off now was last seen (kept until another device is plugged in)
  const cols = (sw?.ports || []).filter((p) => p.name !== uplink && (p.up || devs.some((d) => d.attach?.kind === 'switch' && d.attach.port === p.name)))
  // ports without link that still have a device (fixed or last seen): port -> device names
  const known = new Map<string, string>()
  for (const p of sw?.ports || []) {
    if (p.up) continue
    const names = devs.filter((d) => d.attach?.kind === 'switch' && d.attach.port === p.name && !d.attach.via).map((d) => d.name)
    if (names.length) known.set(p.name, names.join(', '))
  }
  const attached = new Set(devs.filter((d) => d.attach).map((d) => d.mac))
  const wanSide = devs.filter((d) => d.attach?.kind === 'firewall' && d.attach.wan)
  const gwIps = new Set((full.gateways || []).map((g) => g.address))
  const upstream = wanSide.filter((d) => gwIps.has(d.ip || '') || d.icon_auto === 'router')
  const wanOthers = wanSide.filter((d) => !upstream.includes(d)).sort((a, b) => Number(b.online) - Number(a.online))
  const direct = devs.filter((d) => d.online && d.attach?.kind === 'firewall' && !d.attach.wan)
  // ports with a link but no known MAC: guess the device from the port description
  const guesses = new Map<string, Device>()
  for (const p of cols) {
    if (p.lldp.length || devs.some((d) => d.attach?.kind === 'switch' && d.attach.port === p.name)) continue
    const g = p.descr ? devs.find((d) => !d.attach && (d.name.toLowerCase().includes(p.descr.toLowerCase()) || p.descr.toLowerCase().includes(d.name.toLowerCase().split(' ')[0]))) : undefined
    if (g) guesses.set(p.name, g)
  }
  const guessed = new Set([...guesses.values()].map((d) => d.mac))
  const unknown = devs.filter((d) => d.online && !d.attach && d.mac !== sw?.mac && !guessed.has(d.mac))

  const infraMacs = new Set<string>([...apMacs, ...devs.filter((d) => d.infra).map((d) => d.mac)])
  for (const p of sw?.ports || []) for (const l of p.lldp) infraMacs.add(l.mac)
  for (const d of upstream) infraMacs.add(d.mac)
  if (sw?.mac) infraMacs.add(sw.mac)
  const flags = useMemo(() => computeFlags(full, infraMacs), [full]) // eslint-disable-line react-hooks/exhaustive-deps
  const failing = (full.gatus || []).filter((g) => g.ok === false)
  const trunkSpeed = sw?.ports.find((p) => p.name === uplink)?.speed || mediaSpeed(trunk?.media)

  const map = (
    <div className="topo" ref={mapRef}>
      <div className="tnode">
        <span className="tic"><Globe size={20} /></span>
        <div className="col" style={{ gap: 0 }}><b>Internet</b><span className="dim" style={{ fontSize: 12 }}>{gw ? `${gw.name} · Ping ${gw.delay}` : ''}</span></div>
        {failing.length > 0 && <Flags list={[{ kind: 'gatus', tip: `Gatus: ${failing.length} check${failing.length > 1 ? 's' : ''} failing: ${failing.map((g) => g.name).join(', ')}` }]} />}
        <span className="num" style={{ fontSize: 12.5, marginLeft: 'auto' }}><span style={{ color: 'var(--down)' }}>↓ {rate(wan.rx)}</span> · <span style={{ color: 'var(--up)' }}>↑ {rate(wan.tx)}</span></span>
      </div>
      {upstream.map((d, i) => (
        <React.Fragment key={d.mac}>
          <WLink on={loadOn} rx={wan.rx} tx={wan.tx} speed={mediaSpeed(wanIf?.media)} />
          <div className="tnode" style={{ flexWrap: 'wrap' }}>
            <div className="row click" style={{ cursor: 'pointer', gap: 12, flex: 1, minWidth: 0 }} onClick={() => openDevice(d.mac)}>
              <DevIcon icon={d.icon || d.icon_auto} on={d.online} size={20} />
              <div className="col" style={{ gap: 0, minWidth: 0 }}><b>{d.name}</b><span className="dim ell" style={{ fontSize: 12 }}>{d.ip} · in front of the firewall ({d.attach?.iface})</span></div>
              <Flags mac={d.mac} />
            </div>
            {i === 0 && wanOthers.length > 0 && (
              <div className="row wrap" style={{ gap: 4, flexBasis: '100%', paddingLeft: 52 }}>
                {wanOthers.map((o) => (
                  <span key={o.mac} className={'tmini' + (o.online ? '' : ' off')} title={[o.name, o.ip || o.mac, o.vendor, o.online ? 'online' : 'offline'].filter(Boolean).join(' · ')} onClick={() => openDevice(o.mac)}>
                    <DevIcon icon={o.icon || o.icon_auto} on={o.online} size={11} />{o.name.length > 18 ? o.name.slice(0, 17) + '…' : o.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        </React.Fragment>
      ))}
      {!upstream.length && wanOthers.length > 0 && (
        <div className="tnode" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6, borderStyle: 'dashed', marginTop: 8 }}>
          <span className="dim" style={{ fontSize: 12 }}>{wanOthers.length} more devices in the {upstream[0]?.attach?.iface || 'WAN'} network ({wanOthers.filter((d) => d.online).length} online)</span>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 6 }}>
            <More n={0} items={wanOthers.map((d) => <DevChip key={d.mac} d={d} />)} />
          </div>
        </div>
      )}
      <WLink on={loadOn} rx={wan.rx} tx={wan.tx} speed={mediaSpeed(wanIf?.media)}><span>{wanIf ? `${wanIf.device} · ${wanIf.descr}` : 'WAN'}</span></WLink>
      <div className="tnode">
        <span className="tic"><Router size={20} /></span>
        <div className="col" style={{ gap: 0 }}><b>OPNsense</b><span className="dim" style={{ fontSize: 12 }}>{full.system?.model} · CPU {full.system?.cpu ?? '–'} %</span></div>
        <div className="row wrap" style={{ gap: 4, marginLeft: 'auto' }}>
          {full.interfaces.filter((i) => i.kind === 'wan' || i.kind === 'port' || (i.kind === 'net' && !i.parent)).map((i) => (
            <span key={i.device} className="badge" title={i.media || ''}>{i.device}{i.kind === 'port' ? ' Trunk' : i.kind === 'wan' ? ' WAN' : ''}</span>
          ))}
        </div>
      </div>
      {sw ? (
        <>
          <WLink on={loadOn} rx={trunk?.rx || 0} tx={trunk?.tx || 0} speed={trunkSpeed}><span>{trunk?.device || 'LAN'} ↔ {uplink || '?'} · {speedLabel(sw.ports.find((p) => p.name === uplink)?.speed)}</span></WLink>
          <div className="tnode wide">
            <span className="tic"><Network size={20} /></span>
            <div className="col" style={{ gap: 0 }}><b className="row gap6">{sw.name}<Flags mac={sw.mac} /></b><span className="dim" style={{ fontSize: 12 }}>{sw.model} · {sw.ip} · FW {sw.fw}</span>
              {sw.unsaved && <div className="row gap6" style={{ marginTop: 6 }}>
                <Badge t="warn">unsaved changes</Badge>
                <button className="btn sm" disabled={!!saving} onClick={async () => { setSaving('…'); try { await api('/api/switch/save', { method: 'POST', body: '{}' }); setSaving('') } catch (e: any) { setSaving(e.message) } }}><Save size={13} />Save to switch</button>
                {saving && saving !== '…' && <span className="err" style={{ fontSize: 12 }}>{saving}</span>}
              </div>}
            </div>
            <div style={{ marginLeft: 'auto' }}><PortPanel ports={sw.ports} uplink={uplink} sel={sel} known={known} onSel={(p) => { setSel(p); setPortEdit(p) }} /></div>
          </div>
          <div className="tbus" />
          <div className="tcols">
            {cols.map((p) => {
              const host = p.lldp[0]
              const hostDev = host ? byMac.get(host.mac) : undefined
              const isAp = !!(host && apMacs.has(host.mac))
              const here = devs.filter((d) => d.attach?.kind === 'switch' && d.attach.port === p.name && !d.attach.via && d.mac !== hostDev?.mac)
              const behind = devs.filter((d) => d.attach?.via_mac && d.attach.via_mac === host?.mac)
              const wifi = isAp ? devs.filter((d) => d.attach?.kind === 'wifi' && d.attach.ap_mac === host!.mac) : []
              const ssids = [...new Set(wifi.map((d) => d.attach?.ssid || '?'))]
              const onPort = [...new Set([...(hostDev ? [hostDev] : []), ...here, ...behind, ...wifi])]
              const pDown = onPort.reduce((a, d) => a + d.down, 0), pUp = onPort.reduce((a, d) => a + d.up, 0)
              return (
                <div key={p.name} id={'tp-' + p.name} className={'tcol' + (sel === p.name ? ' sel' : '') + (!p.up ? ' off' : '')}>
                  {p.up && loadOn && <WLink on rx={pDown} tx={pUp} speed={p.speed} className="tcol-link" />}
                  <div className="row gap6" style={{ marginBottom: 8, cursor: 'pointer' }} onClick={() => setPortEdit(p.name)} title="Port settings">
                    <b>{p.name}</b>
                    {p.up ? <span className="badge" style={{ color: speedColor(p.speed) }}>{speedLabel(p.speed)} {p.form === 'sfp' ? 'SFP+' : 'RJ45'}</span>
                      : <span className="badge" title="Port without link, the device is off">Device off · {p.form === 'sfp' ? 'SFP+' : 'RJ45'}</span>}
                    <span className="dim ell" style={{ fontSize: 12 }}>{p.descr}</span>
                  </div>
                  {hostDev && <DevChip d={hostDev} hint={isAp ? `Access point · ${wifi.length} clients` : behind.length ? behind.length + ' devices behind' : undefined}
                    sub={isAp ? `Access point · ${wifi.length} clients` : `${hostDev.ip || ''}${behind.length ? ' · ' + behind.length + ' behind' : ''}`} />}
                  {!hostDev && host && <div className="tdev"><span className="dev-ic"><Server size={14} /></span><span>{host.name || host.mac}</span></div>}
                  {isAp && ssids.map((s) => (
                    <div key={s} className="tsub">
                      <div className="dim row gap6" style={{ fontSize: 11.5, margin: '2px 0 4px' }}><Wifi size={12} />{s}</div>
                      <More items={wifi.filter((d) => (d.attach?.ssid || '?') === s).sort((a, b) => (b.up + b.down) - (a.up + a.down) || (b.wifi?.signal || -99) - (a.wifi?.signal || -99)).map((d) => (
                        <DevChip key={d.mac} d={d} hint={`${s} · ${d.wifi?.signal ?? '?'} dBm`} sub={<span className="row gap6"><Signal dbm={d.wifi?.signal} />{d.ip}</span>} />
                      ))} />
                    </div>
                  ))}
                  {behind.length > 0 && (
                    <div className="tsub">
                      <div className="dim" style={{ fontSize: 11.5, margin: '2px 0 4px' }}>via {hostDev?.name || host?.name}</div>
                      <More items={[...behind].sort((a, b) => Number(b.online) - Number(a.online) || (b.up + b.down) - (a.up + a.down)).map((d) => <DevChip key={d.mac} d={d} />)} />
                    </div>
                  )}
                  <More items={[...here].sort((a, b) => Number(b.online) - Number(a.online)).map((d) => <DevChip key={d.mac} d={d}
                    hint={d.attach?.manual ? 'fixed assignment (device settings)' : d.attach?.stale ? `last seen on this port ${ago(d.attach.stale)}, stays here until another device is plugged in` : undefined}
                    sub={d.attach?.manual && !d.online ? <span>{d.ip} · off · fixed assignment</span>
                      : d.attach?.stale ? <span>{d.ip} · {d.online ? 'last seen' : 'off'} {ago(d.attach.stale)}</span> : undefined} />)} />
                  {!hostDev && !host && !here.length && (() => {
                    const guess = guesses.get(p.name)
                    return guess ? <><DevChip d={guess} hint={`based on port name "${p.descr}" (no MAC on the port right now)`} sub={<span>{guess.ip} · based on port name</span>} /></> : <div className="dim" style={{ fontSize: 12 }}>Unknown device (MAC not assigned)</div>
                  })()}
                </div>
              )
            })}
          </div>
        </>
      ) : <div style={{ marginTop: 16 }}><SrcError src={full.sources.switch} label="Switch" /></div>}

      {(direct.length > 0 || unknown.length > 0) && (
        <div className="tcols" style={{ marginTop: 26, borderTop: 0 }}>
          {direct.length > 0 && (
            <div className="tcol">
              <div className="row gap6" style={{ marginBottom: 8 }}><b>Directly on the OPNsense</b></div>
              <More items={direct.map((d) => <DevChip key={d.mac} d={d} hint={d.attach?.iface || undefined} sub={`${d.ip} · ${d.attach?.iface || ''}`} />)} />
            </div>
          )}
          {unknown.length > 0 && (
            <div className="tcol">
              <div className="row gap6" style={{ marginBottom: 8 }}><b>Unknown connection</b><Badge>{unknown.length}</Badge></div>
              <div className="dim" style={{ fontSize: 11.5, marginBottom: 6 }}>online, but currently in no MAC table (e.g. behind an unmanaged switch)</div>
              <More items={unknown.map((d) => <DevChip key={d.mac} d={d} onAssign={setAssign} />)} />
            </div>
          )}
        </div>
      )}
    </div>
  )

  const doExport = async (kind: 'svg' | 'png') => {
    if (!mapRef.current) return
    setExporting(kind)
    try { await exportMap(mapRef.current, kind); setExporting('') } catch (e: any) { setExporting('Export failed: ' + (e?.message || e)) }
  }

  return (
    <>
      <div className="tbar">
        <label className="row gap6 tbar-toggle"><input type="checkbox" checked={loadOn} onChange={(e) => toggleLoad(e.target.checked)} />Load colours</label>
        {loadOn && <Legend />}
        <span className="tlegend">
          {(['off', 'talker', 'new', 'blocked', 'gatus'] as FlagKind[]).map((k) => { const I = FLAG_ICON[k]; return (
            <span key={k} className="row gap6"><span className={'tbadge k-' + k}><I size={9} strokeWidth={2.6} /></span><span className="dim">{{ off: 'offline', talker: 'top talker', new: 'new', blocked: 'blocked', gatus: 'Gatus' }[k]}</span></span>
          ) })}
        </span>
        <span className="grow" />
        {exporting.startsWith('Export') && <span className="err" style={{ fontSize: 12 }}>{exporting}</span>}
        <button className="btn sm" disabled={!!exporting && !exporting.startsWith('Export')} onClick={() => doExport('svg')} title="Download the map as an SVG file"><Download size={13} />SVG</button>
        <button className="btn sm" disabled={!!exporting && !exporting.startsWith('Export')} onClick={() => doExport('png')} title="Download the map as a PNG picture"><Download size={13} />PNG</button>
      </div>
      <FlagCtx.Provider value={flags}><PanZoom minWidth={MIN_WIDTH}>{map}</PanZoom></FlagCtx.Provider>
      {portEdit && sw && sw.ports.find((p) => p.name === portEdit) && <PortDrawer port={sw.ports.find((p) => p.name === portEdit)!} full={full} onClose={() => { setPortEdit(null); setSel(null) }} />}
      {assign && <AssignDialog d={assign} full={full} onClose={() => setAssign(null)} />}
    </>
  )
}

import React, { useMemo, useRef, useState } from 'react'
import { Full, Iface, SwPort } from '../api'
import { rate } from '../format'
import { speedLabel } from './Attach'
import PortDrawer from './PortDrawer'
import './rack.css'

/**
 * Living rack twin: front view of the 19" rack built from what the data says exists.
 * Mount: <RackTwin full={full} />  (inside a Card; it needs no other props)
 */

const W = 1000, RAIL = 34, X0 = RAIL + 10, UW = W - 2 * X0, U = 33, EAR = 168, GAP = 12
const NOT_NIC = /^(wg|lo|ovpn|tun|wt|bridge|pflog|pfsync|enc|gif|gre|epair|vlan)/
const isVlanDev = (d: string) => d.includes('.') || /^vlan/i.test(d)

/** blink period for a live rate in bit/s; null = no traffic (LED stays lit but steady) */
function blinkFor(bps: number): string | null {
  if (!(bps > 400)) return null
  const d = Math.min(1.4, Math.max(0.1, 1.7 - 0.18 * Math.log10(bps)))
  return d.toFixed(2) + 's'
}

function ifaceSpeed(i: Iface): number | null {
  const m = /(\d+)\s*(G?)base/i.exec(i.media || '')
  if (!m) return null
  const n = Number(m[1])
  return m[2] ? n * 1000 : n
}
const ifaceUp = (i: Iface) => (i.status ? /active|up/i.test(i.status) : true)
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

type Pop = { x: number; y: number; title: string; rows: [string, React.ReactNode][] }

function Leds({ cx, y, up, bps }: { cx: number; y: number; up: boolean; bps: number }) {
  const d = up ? blinkFor(bps) : null
  return (
    <>
      <circle className={'rk-led' + (up ? ' on' : '')} cx={cx - 4.5} cy={y} r={2.4} />
      <circle className={'rk-led rk-act' + (up ? ' on' : '') + (d ? ' blink' : '')} cx={cx + 4.5} cy={y} r={2.4} style={d ? ({ ['--d' as any]: d } as React.CSSProperties) : undefined} />
    </>
  )
}

function Unit({ y, u, title, sub, children }: { y: number; u: number; title: string; sub?: string; children?: React.ReactNode }) {
  const h = u * U
  return (
    <g>
      <rect className="rk-face" x={X0} y={y} width={UW} height={h} rx={3} />
      <line className="rk-face-top" x1={X0 + 3} x2={X0 + UW - 3} y1={y + 1} y2={y + 1} />
      {[[X0 + 8, y + 8], [X0 + UW - 8, y + 8], [X0 + 8, y + h - 8], [X0 + UW - 8, y + h - 8]].map(([cx, cy], i) => <circle key={i} className="rk-screw" cx={cx} cy={cy} r={2.6} />)}
      <text className="rk-title" x={X0 + 22} y={y + 24}>{title}</text>
      {sub && <text className="rk-sub" x={X0 + 22} y={y + 38}>{cut(sub, 30)}</text>}
      {children}
    </g>
  )
}

export default function RackTwin({ full }: { full: Full }) {
  const [pop, setPop] = useState<Pop | null>(null)
  const [portSel, setPortSel] = useState<string | null>(null)
  const outer = useRef<HTMLDivElement>(null)
  const sw = full.switch
  const uplink = sw?.uplink || undefined

  // router NICs
  const nics = useMemo(() => {
    const seen = new Set<string>()
    return full.interfaces.filter((i) => {
      if (!i.device || isVlanDev(i.device) || NOT_NIC.test(i.device) || seen.has(i.device)) return false
      if (i.kind === 'vlan' || i.kind === 'vpn' || i.kind === 'loopback') return false
      seen.add(i.device)
      return true
    })
  }, [full.interfaces])
  const lanNic = nics.find((i) => i.kind === 'port')
  const vlanIds = (dev: string) => full.interfaces.filter((i) => i.parent === dev && i.vlan != null).map((i) => String(i.vlan))

  // per switch port live traffic (bit/s): sum of the devices attached there
  const portBps = useMemo(() => {
    const m: Record<string, number> = {}
    for (const d of full.devices) {
      const a = d.attach
      if (a?.kind === 'switch' && a.port) m[a.port] = (m[a.port] || 0) + (d.up || 0) + (d.down || 0)
    }
    if (uplink && lanNic) m[uplink] = lanNic.rx + lanNic.tx
    return m
  }, [full.devices, uplink, lanNic])

  const aps = (full.unifi_devices || []).filter((d: any) => d.type === 'uap')
  const un = full.unraid

  // layout
  const ports = sw?.ports || []
  const perRow = Math.max(1, Math.min(ports.length, 16))
  const swRows = Math.ceil(ports.length / perRow)
  const units: { key: string; u: number; gapAfter: number }[] = []
  if (aps.length) units.push({ key: 'ap', u: 2, gapAfter: GAP })
  if (full.system || nics.length) units.push({ key: 'router', u: 3, gapAfter: lanNic && sw ? 44 : GAP })
  if (sw) units.push({ key: 'switch', u: swRows * 2, gapAfter: GAP })
  if (un) units.push({ key: 'unraid', u: 3, gapAfter: GAP })
  let cy = 26
  const pos: Record<string, { y: number; u: number }> = {}
  const rows: { y: number; n: number }[] = []
  let n = 1
  for (const k of units) {
    pos[k.key] = { y: cy, u: k.u }
    for (let i = 0; i < k.u; i++) rows.push({ y: cy + i * U, n: n++ })
    cy += k.u * U + k.gapAfter
    n += Math.round(k.gapAfter / U) > 0 ? 0 : 0
  }
  const H = cy + 16

  if (!units.length) return <div className="dim">No rack data yet.</div>

  const openAt = (e: React.MouseEvent, p: Omit<Pop, 'x' | 'y'>) => {
    e.stopPropagation()
    const r = outer.current!.getBoundingClientRect()
    setPop({ ...p, x: Math.max(4, Math.min(e.clientX - r.left + 8, r.width - 258)), y: e.clientY - r.top + 10 })
  }

  // router geometry
  const rp = pos.router
  const nPitch = Math.min(74, (UW - EAR - 30) / Math.max(1, nics.length))
  const nicX = (i: number) => X0 + EAR + 10 + i * nPitch + (nPitch - 34) / 2
  const nicIdx = lanNic ? nics.indexOf(lanNic) : -1

  // switch geometry
  const sp = pos.switch
  const sPitch = Math.min(46, (UW - EAR - 30) / perRow)
  const portX = (i: number) => {
    const c = i % perRow
    const sfpBefore = ports.slice(i - c, i + 1).filter((p, j, a) => j > 0 && (p.form === 'sfp') !== (a[j - 1].form === 'sfp')).length
    return X0 + EAR + 10 + c * sPitch + sfpBefore * 8 + (sPitch - 28) / 2
  }
  const upIdx = uplink ? ports.findIndex((p) => p.name === uplink) : -1

  const cable = rp && sp && lanNic && upIdx >= 0 ? (() => {
    const x1 = nicX(nicIdx) + 17, y1 = rp.y + 84
    const c = upIdx % perRow, r = Math.floor(upIdx / perRow)
    const x2 = portX(upIdx) + 14, y2 = sp.y + 10 + r * 66
    const dy = Math.max(30, (y2 - y1) * 0.8)
    return { d: `M${x1} ${y1} C${x1} ${y1 + dy} ${x2} ${y2 - dy} ${x2} ${y2}`, c }
  })() : null

  const portPop = (e: React.MouseEvent, p: SwPort) => {
    e.stopPropagation()
    setPop(null)
    setPortSel(p.name)
  }

  const cableClick = (e: React.MouseEvent) => {
    const sp0 = ports[upIdx]
    openAt(e, {
      title: 'Uplink cable',
      rows: [
        ['Router end', `${lanNic!.device}${lanNic!.descr ? ' · ' + lanNic!.descr : ''}`],
        ['Switch end', `${sw!.name} · ${sp0.name}`],
        ['Role', 'Trunk (tagged VLANs)'],
        ['Speed', speedLabel(sp0.speed || ifaceSpeed(lanNic!)) || 'link down'],
        ['VLANs', (vlanIds(lanNic!.device).join(', ') || sp0.vlans || 'untagged only')],
        ['Rate now', `↓ ${rate(lanNic!.rx)} · ↑ ${rate(lanNic!.tx)}`],
      ],
    })
  }

  return (
    <div className="rk-wrap" ref={outer} onClick={() => setPop(null)}>
      <div className="rk-scroll">
        <svg className="rk-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Rack front view">
          <defs>
            <linearGradient id="rk-rail-g" x1="0" x2="1"><stop offset="0" className="rk-g-b" /><stop offset=".5" className="rk-g-a" /><stop offset="1" className="rk-g-b" /></linearGradient>
            <linearGradient id="rk-face-g" x1="0" x2="0" y1="0" y2="1"><stop offset="0" className="rk-g-a" /><stop offset=".12" className="rk-g-b" /><stop offset="1" className="rk-g-c" /></linearGradient>
          </defs>
          <rect className="rk-rail" x={2} y={4} width={RAIL} height={H - 8} rx={3} />
          <rect className="rk-rail" x={W - 2 - RAIL} y={4} width={RAIL} height={H - 8} rx={3} />
          {rows.map((r) => (
            <g key={r.n}>
              <rect className="rk-hole" x={2 + 6} y={r.y + U / 2 - 3} width={6} height={9} rx={2} />
              <rect className="rk-hole" x={W - 2 - 12} y={r.y + U / 2 - 3} width={6} height={9} rx={2} />
              <text className="rk-unum" x={2 + 22} y={r.y + U / 2 + 3} textAnchor="middle">{r.n}</text>
              <text className="rk-unum" x={W - 2 - 22} y={r.y + U / 2 + 3} textAnchor="middle">{r.n}</text>
            </g>
          ))}

          {pos.ap && (
            <Unit y={pos.ap.y} u={pos.ap.u} title="Access points" sub={`${aps.length} device${aps.length === 1 ? '' : 's'}`}>
              {aps.map((a: any, i: number) => {
                const bw = Math.min(150, (UW - EAR - 30) / aps.length - 8)
                const bx = X0 + EAR + 10 + i * (bw + 8)
                const on = a.state === 1
                return (
                  <g key={a.mac || i} transform={`translate(${bx} ${pos.ap.y + 9})`}>
                    <rect className="rk-apbox" width={bw} height={pos.ap.u * U - 18} rx={5} />
                    <circle className={'rk-led' + (on ? ' on' : ' bad')} cx={12} cy={13} r={3} />
                    <text className="rk-t nm" x={22} y={16} style={{ textAnchor: 'start' }}>{cut(a.name || a.model || 'AP', Math.floor(bw / 6.2))}</text>
                    <text className="rk-t dim" x={12} y={30} style={{ textAnchor: 'start' }}>{cut(`${a.model || ''}${a.clients != null ? ' · ' + a.clients + ' clients' : ''}`, Math.floor(bw / 5))}</text>
                  </g>
                )
              })}
            </Unit>
          )}

          {rp && (
            <Unit y={rp.y} u={rp.u} title="OPNsense" sub={full.system?.model}>
              {nics.map((i, k) => {
                const x = nicX(k), up = ifaceUp(i), bps = i.rx + i.tx, sp0 = ifaceSpeed(i)
                const isLan = i === lanNic
                return (
                  <g key={i.device} className={'rk-port' + (isLan ? ' uplink' : '')} tabIndex={0}
                    onClick={(e) => openAt(e, {
                      title: i.device, rows: [
                        ['Description', i.descr || i.ifname || '–'], ['Role', i.wan ? 'WAN' : isLan ? 'Trunk to switch' : 'LAN'],
                        ['Link', up ? speedLabel(sp0) || 'up' : 'no carrier'], ['Address', i.addr4 || '–'],
                        ['VLANs', vlanIds(i.device).join(', ') || '–'], ['Rate now', `↓ ${rate(i.rx)} · ↑ ${rate(i.tx)}`],
                      ],
                    })}>
                    <text className="rk-t nm" x={x + 17} y={rp.y + 14}>{i.device}</text>
                    <text className="rk-t dim" x={x + 17} y={rp.y + 25}>{cut(i.descr || '', Math.floor(nPitch / 4.6))}</text>
                    <text className="rk-t" x={x + 17} y={rp.y + 36}>{up ? speedLabel(sp0) || 'up' : '–'}</text>
                    <Leds cx={x + 17} y={rp.y + 50} up={up} bps={bps} />
                    <rect className={'rk-jack' + (up ? ' up' : '')} x={x} y={rp.y + 62} width={34} height={22} rx={2} />
                    <rect className="rk-jack-in" x={x + 6} y={rp.y + 66} width={22} height={12} rx={1} />
                  </g>
                )
              })}
            </Unit>
          )}

          {sw && sp && (
            <Unit y={sp.y} u={sp.u} title={sw.name || 'Switch'} sub={sw.model}>
              {ports.map((p, i) => {
                const x = portX(i), r = Math.floor(i / perRow), y = sp.y + 10 + r * 66
                const sfp = p.form === 'sfp'
                const bps = portBps[p.name] || 0
                return (
                  <g key={p.name} className={'rk-port' + (p.name === uplink ? ' uplink' : '') + (portSel === p.name ? ' sel' : '')} tabIndex={0}
                    role="button" aria-label={`Port ${p.name}`} onClick={(e) => portPop(e, p)}
                    onKeyDown={(e) => { if (e.key === 'Enter') setPortSel(p.name) }}>
                    <title>{`${p.name}${p.descr ? ' · ' + p.descr : ''} · ${p.up ? speedLabel(p.speed) : 'down'}${bps ? ' · ' + rate(bps) : ''}`}</title>
                    <rect className={'rk-jack' + (sfp ? ' sfp' : '') + (p.up ? ' up' : '')} x={x} y={y} width={28} height={sfp ? 16 : 20} rx={sfp ? 1 : 2} />
                    <rect className="rk-jack-in" x={x + 5} y={y + 4} width={18} height={sfp ? 8 : 10} rx={1} />
                    <Leds cx={x + 14} y={y + 29} up={p.up} bps={bps} />
                    <text className="rk-t" x={x + 14} y={y + 42}>{p.up ? speedLabel(p.speed) : ''}</text>
                    <text className="rk-t dim" x={x + 14} y={y + 52}>{p.name.replace(/^MGE|^TE/, '')}</text>
                  </g>
                )
              })}
            </Unit>
          )}

          {un && pos.unraid && (
            <Unit y={pos.unraid.y} u={pos.unraid.u} title={un.hostname || 'Unraid'} sub={`Array ${un.array_state || '?'} · ${un.containers?.filter((c) => c.state === 'RUNNING').length ?? 0} containers`}>
              <circle className="rk-led on" cx={X0 + 30} cy={pos.unraid.y + 56} r={2.6} />
              <text className="rk-sub" x={X0 + 40} y={pos.unraid.y + 59}>CPU {Math.round(un.cpu ?? 0)} %</text>
              {un.pools.map((p, i) => {
                const bw = Math.min(150, (UW - EAR - 30) / Math.max(1, un.pools.length) - 8)
                const bx = X0 + EAR + 10 + i * (bw + 8), by = pos.unraid.y + 10, bh = pos.unraid.u * U - 20
                const ok = !p.status || /ok/i.test(p.status)
                const frac = p.fs_size ? Math.min(1, (p.fs_used || 0) / p.fs_size) : 0
                return (
                  <g key={p.name} className="rk-port"
                    onClick={(e) => openAt(e, { title: `Pool ${p.name}`, rows: [['Status', p.status || '–'], ['Temperature', p.temp != null ? p.temp + ' °C' : '–'], ['Used', p.fs_size ? Math.round(frac * 100) + ' %' : '–']] })}>
                    <rect className="rk-bay" x={bx} y={by} width={bw} height={bh} rx={3} />
                    <rect className={'rk-bayfill' + (frac > 0.9 ? ' hot' : '')} x={bx + 4} y={by + bh - 12} width={Math.max(0, (bw - 8) * frac)} height={5} rx={2} />
                    <circle className={'rk-led ' + (ok ? 'on' : 'bad')} cx={bx + 12} cy={by + 13} r={3} />
                    <text className="rk-t nm" x={bx + 22} y={by + 16} style={{ textAnchor: 'start' }}>{p.name}</text>
                    <text className="rk-t dim" x={bx + 12} y={by + 36} style={{ textAnchor: 'start' }}>{p.temp != null ? p.temp + ' °C' : '–'}</text>
                  </g>
                )
              })}
            </Unit>
          )}

          {cable && (
            <g className="rk-cable-g" onClick={cableClick}>
              <path className="rk-cable trunk" d={cable.d} />
              <path className="rk-cable-hl" d={cable.d} />
              <path className="rk-cable-hit" d={cable.d} />
            </g>
          )}
        </svg>
      </div>
      <div className="rk-legend">
        <span><span className="lk" style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: 'var(--ok)', marginRight: 5 }} />link</span>
        <span><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: 'var(--warn)', marginRight: 5 }} />activity, blinks faster with traffic</span>
        <span><i className="tr" />trunk</span>
        <span><i className="ac" />access</span>
      </div>
      {pop && (
        <div className="rk-pop" style={{ left: pop.x, top: pop.y }} onClick={(e) => e.stopPropagation()}>
          <h4>{pop.title}<button className="x" onClick={() => setPop(null)} aria-label="Close">×</button></h4>
          <dl>{pop.rows.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>
        </div>
      )}
      {portSel && sw && sw.ports.find((p) => p.name === portSel) && (
        <PortDrawer port={sw.ports.find((p) => p.name === portSel)!} full={full} onClose={() => setPortSel(null)} />
      )}
    </div>
  )
}

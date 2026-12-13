import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Pause, Play, Volume2, VolumeX, X } from 'lucide-react'
import { Full } from '../api'
import { wanRates } from '../App'
import NetWeather, { gwStats, openAlerts } from '../components/NetWeather'
import { bytes, ms, num, pct, rateShort } from '../format'
import '../components/kiosk.css'

const ROTATE_S = 20
const PIN_S = 30

type PanelId = 'wan' | 'devices' | 'services' | 'unraid' | 'vpn' | 'dns'
const PANELS: [PanelId, string][] = [
  ['wan', 'Internet'], ['devices', 'Devices online'], ['services', 'Services'],
  ['unraid', 'Unraid'], ['vpn', 'VPN tunnels'], ['dns', 'DNS'],
]

/** which panel an alert belongs to, guessed from its kind */
function alertPanel(kind: string): PanelId {
  const k = (kind || '').toLowerCase()
  if (/wireguard|netbird|vpn|wg/.test(k)) return 'vpn'
  if (/dns|adguard/.test(k)) return 'dns'
  if (/unraid|container|disk|zfs/.test(k)) return 'unraid'
  if (/gatus|service|uptime|heartbeat/.test(k)) return 'services'
  if (/device|presence|new|bandwidth/.test(k)) return 'devices'
  return 'wan'
}

function vpnState(full: Full) {
  const peers = (full.wireguard || []).filter((r) => r.type === 'peer')
  const wgUp = peers.filter((p) => (p['latest-handshake-age'] ?? 1e9) < 180).length
  const nb = full.netbird
  const nbPeers = nb?.peers || []
  const nbUp = nbPeers.filter((p) => p.status === 'Connected').length
  return { wgTotal: peers.length, wgUp, nbTotal: nbPeers.length, nbUp, nb }
}

/** short Web Audio tones; the context is created from a click because browsers demand a gesture */
function useSound() {
  const [on, setOn] = useState(false)
  const ctx = useRef<AudioContext | null>(null)
  const tone = (f: number, at: number, len: number, vol: number) => {
    const c = ctx.current
    if (!c) return
    const o = c.createOscillator(), g = c.createGain()
    o.type = 'sine'; o.frequency.value = f
    g.gain.setValueAtTime(0, c.currentTime + at)
    g.gain.linearRampToValueAtTime(vol, c.currentTime + at + 0.01)
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + at + len)
    o.connect(g).connect(c.destination)
    o.start(c.currentTime + at); o.stop(c.currentTime + at + len + 0.02)
  }
  return {
    on,
    toggle() {
      if (!on) {
        const AC = window.AudioContext || (window as any).webkitAudioContext
        if (!AC) return
        ctx.current = ctx.current || new AC()
        ctx.current.resume()
        setOn(true)
        tone(660, 0, 0.12, 0.08)
      } else setOn(false)
    },
    click: () => on && tone(1400, 0, 0.04, 0.05),
    alarm: () => { if (on) { tone(880, 0, 0.25, 0.15); tone(587, 0.3, 0.35, 0.15); tone(880, 0.75, 0.25, 0.15); tone(587, 1.05, 0.35, 0.15) } },
  }
}

const Big = ({ v, u, label, t }: { v: React.ReactNode; u?: string; label: string; t?: 'ok' | 'warn' | 'bad' }) => (
  <div className={'ki-big ' + (t || '')}>
    <div className="ki-num">{v}{u && <small>{u}</small>}</div>
    <div className="ki-lbl">{label}</div>
  </div>
)

export default function Kiosk({ full }: { full: Full }) {
  const [idx, setIdx] = useState(0)
  const [paused, setPaused] = useState(false)
  const [pin, setPin] = useState<{ id: PanelId; until: number } | null>(null)
  const [now, setNow] = useState(Date.now())
  const [left, setLeft] = useState(ROTATE_S)
  const snd = useSound()
  const seen = useRef<{ gatus: Set<string>; gw: Set<string>; alerts: Set<number>; blocked: number } | null>(null)

  const gw = gwStats(full)
  const gatus = full.gatus || []
  const gBad = gatus.filter((g) => g.ok === false)
  const alerts = openAlerts(full)
  const vpn = vpnState(full)
  const wan = wanRates(full)

  // panels that are broken right now get a red border whenever they are shown
  const bad: Record<PanelId, boolean> = {
    wan: gw.down || (gw.loss ?? 0) >= 5,
    devices: false,
    services: gBad.length > 0,
    unraid: !!full.unraid && !/started/i.test(full.unraid.array_state || 'started'),
    vpn: (vpn.wgTotal > 0 && vpn.wgUp === 0) || (vpn.nbTotal > 0 && vpn.nbUp === 0),
    dns: !!full.adguard && !full.adguard.protection,
  }

  // detect new breakage between updates
  useEffect(() => {
    const cur = {
      gatus: new Set(gBad.map((g) => g.key)),
      gw: new Set(gw.gws.filter((g) => /down/i.test(g.status || '')).map((g) => g.name)),
      alerts: new Set<number>(alerts.map((a: any) => a.id)),
      blocked: full.adguard?.blocked ?? 0,
    }
    const prev = seen.current
    seen.current = cur
    if (!prev) return
    let hit: PanelId | null = null
    cur.gatus.forEach((k) => { if (!prev.gatus.has(k)) hit = 'services' })
    cur.gw.forEach((k) => { if (!prev.gw.has(k)) hit = 'wan' })
    for (const a of alerts) if (!prev.alerts.has(a.id)) hit = alertPanel(a.kind)
    if (hit) {
      setPin({ id: hit, until: Date.now() + PIN_S * 1000 })
      snd.alarm()
    } else if (cur.blocked - prev.blocked >= 15) snd.click()
  }, [full]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  const pinned = pin && pin.until > now ? pin : null
  const cur = pinned ? PANELS.findIndex((p) => p[0] === pinned.id) : idx

  useEffect(() => {
    if (paused || pinned) return
    if (left <= 1) { setIdx((i) => (i + 1) % PANELS.length); setLeft(ROTATE_S) } else setLeft(left - 1)
  }, [now]) // eslint-disable-line react-hooks/exhaustive-deps

  const step = (d: number) => { setPin(null); setIdx((i) => (((pinned ? cur : i) + d) % PANELS.length + PANELS.length) % PANELS.length); setLeft(ROTATE_S) }
  const exit = () => { location.hash = '#/overview' }
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === ' ') { e.preventDefault(); setPaused((p) => !p) }
      else if (e.key === 'ArrowRight') step(1)
      else if (e.key === 'ArrowLeft') step(-1)
      else if (e.key === 'Escape') exit()
    }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  })

  const id = PANELS[cur][0]
  const clock = useMemo(() => new Date(now), [now])
  const [rxv, rxu] = rateShort(wan.rx), [txv, txu] = rateShort(wan.tx)
  const online = full.devices.filter((d) => d.online)
  const un = full.unraid

  return (
    <div className={'ki' + (pinned ? ' pinned' : '')}>
      <header className="ki-top">
        <div className="ki-title">{PANELS[cur][1]}{pinned && <span className="ki-pin">Pinned {Math.max(0, Math.ceil((pinned.until - now) / 1000))} s</span>}</div>
        <div className="ki-weather"><NetWeather full={full} compact /></div>
        <div className="ki-clock">
          <b>{clock.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</b>
          <span>{clock.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}</span>
        </div>
      </header>

      <main className={'ki-panel' + (bad[id] || pinned ? ' bad' : '')} key={id}>
        {id === 'wan' && (
          <div className="ki-grid">
            <Big v={rxv} u={rxu} label="Download" />
            <Big v={txv} u={txu} label="Upload" />
            <Big v={gw.delay == null ? '–' : ms(gw.delay).replace(' ms', '')} u="ms" label="Gateway delay" t={gw.down ? 'bad' : (gw.delay ?? 0) >= 40 ? 'warn' : 'ok'} />
            <Big v={gw.down ? 'DOWN' : gw.loss == null ? '–' : num(gw.loss)} u={gw.down ? '' : '% loss'} label="Gateway" t={gw.down ? 'bad' : (gw.loss ?? 0) >= 1 ? 'warn' : 'ok'} />
          </div>
        )}
        {id === 'devices' && (
          <div className="ki-grid">
            <Big v={online.length} label={'of ' + full.devices.length + ' devices online'} t="ok" />
            <Big v={online.filter((d) => d.link === 'wifi').length} label="On Wi-Fi" />
            <Big v={online.filter((d) => d.link === 'wired').length} label="Wired" />
            <Big v={bytes(full.devices.reduce((a, d) => a + d.today_up + d.today_down, 0))} label="Traffic today" />
          </div>
        )}
        {id === 'services' && (
          gatus.length ? (
            <div className="ki-tiles">
              {[...gatus].sort((a, b) => Number(a.ok !== false) - Number(b.ok !== false)).map((g) => (
                <div key={g.key} className={'ki-tile ' + (g.ok === false ? 'bad' : g.ok ? 'ok' : 'off')}>
                  <b>{g.name}</b><span>{g.ok === false ? 'DOWN' : g.ok ? (g.ms != null ? Math.round(g.ms) + ' ms' : 'OK') : 'unknown'}</span>
                </div>
              ))}
            </div>
          ) : <div className="ki-empty">No Gatus endpoints</div>
        )}
        {id === 'unraid' && (
          un ? (
            <div className="ki-grid">
              <Big v={un.array_state || '–'} label={un.hostname + ' array'} t={bad.unraid ? 'bad' : 'ok'} />
              <Big v={Math.round(un.cpu)} u="%" label="CPU" t={un.cpu > 90 ? 'bad' : un.cpu > 70 ? 'warn' : 'ok'} />
              <Big v={Math.round(un.mem.percentTotal)} u="%" label="Memory" t={un.mem.percentTotal > 90 ? 'bad' : un.mem.percentTotal > 80 ? 'warn' : 'ok'} />
              <Big v={un.containers.filter((c) => c.state === 'running').length + ' / ' + un.containers.length} label="Containers running" />
              {un.pools.slice(0, 4).map((p) => {
                const u = p.fs_size ? (100 * (p.fs_used || 0)) / p.fs_size : null
                return <Big key={p.name} v={u == null ? '–' : Math.round(u)} u="%" label={p.name + (p.temp != null ? ', ' + p.temp + ' °C' : '')} t={u != null && u > 90 ? 'bad' : u != null && u > 80 ? 'warn' : 'ok'} />
              })}
            </div>
          ) : <div className="ki-empty">Unraid is not configured</div>
        )}
        {id === 'vpn' && (
          <div className="ki-grid">
            <Big v={vpn.wgUp + ' / ' + vpn.wgTotal} label="WireGuard peers with a recent handshake" t={vpn.wgTotal && !vpn.wgUp ? 'bad' : 'ok'} />
            <Big v={vpn.nbUp + ' / ' + vpn.nbTotal} label="NetBird peers connected" t={vpn.nbTotal && !vpn.nbUp ? 'bad' : 'ok'} />
            <Big v={vpn.nb ? (vpn.nb.management && vpn.nb.signal ? 'OK' : 'Degraded') : '–'} label="NetBird management and signal" t={vpn.nb && !(vpn.nb.management && vpn.nb.signal) ? 'warn' : 'ok'} />
          </div>
        )}
        {id === 'dns' && (
          full.adguard ? (
            <div className="ki-grid">
              <Big v={num(full.adguard.queries)} label="Queries, 24 h" />
              <Big v={pct(full.adguard.queries ? (100 * full.adguard.blocked) / full.adguard.queries : 0, 1).replace('%', '')} u="%" label="Blocked" />
              <Big v={num(full.adguard.blocked)} label="Blocked queries" />
              <Big v={full.adguard.avg_ms.toFixed(1)} u="ms" label="Average answer time" />
            </div>
          ) : <div className="ki-empty">AdGuard is not configured</div>
        )}
      </main>

      <footer className="ki-bar">
        <div className="ki-dots">
          {PANELS.map((p, i) => <i key={p[0]} className={(i === cur ? 'on ' : '') + (bad[p[0]] ? 'bad' : '')} />)}
        </div>
        <div className="ki-btns">
          <button onClick={() => step(-1)} title="Previous panel (left arrow)"><ArrowLeft size={20} /></button>
          <button onClick={() => setPaused((p) => !p)} title="Pause or resume (space)">{paused ? <Play size={20} /> : <Pause size={20} />}</button>
          <button onClick={() => step(1)} title="Next panel (right arrow)"><ArrowRight size={20} /></button>
          <button onClick={snd.toggle} className={snd.on ? 'on' : ''} title="Sound for outages and blocked-query bursts">{snd.on ? <Volume2 size={20} /> : <VolumeX size={20} />}</button>
          <button onClick={exit} title="Exit (Esc)"><X size={20} /> Exit</button>
        </div>
        <div className="ki-hint">{paused ? 'Paused' : pinned ? 'Pinned' : 'Next in ' + left + ' s'}</div>
      </footer>
    </div>
  )
}

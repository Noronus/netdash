import React, { useEffect, useMemo, useRef, useState } from 'react'
import { History, Play, Pause, MonitorSmartphone, MonitorOff, FileCog, Bell, Activity, ShieldCheck, Globe, Radio } from 'lucide-react'
import { Card } from './ui'
import { xget } from '../x'
import { Full } from '../api'
import { openDevice } from '../App'
import { bytes, dateTime, day, clock, ago } from '../format'
import './timemachine.css'

type Tick = { t: number; k: 'alert' | 'config' | 'device'; level?: string; kind?: string }
type Range = { first: number; now: number; ticks: Tick[] }
type Dev = { mac: string; name: string }
type At = {
  t: number; hour: number; online: Dev[]
  alerts: { id: number; t: number; kind: string; level: string; title: string }[]
  traffic: { mac: string; name: string; up: number; down: number }[]
  wan: { rx: number; tx: number; total: number }
  revision: { time: number; user?: string | null; descr?: string | null } | null
}
type Changes = {
  appeared: (Dev & { t: number })[]; gone: Dev[]; returned: Dev[]
  alerts: { kind: string; n: number; level: string; items: { t: number; level: string; title: string }[] }[]
  config: { t: number; user?: string | null; descr?: string | null }[]
  adguard: { id: number; t: number }[]
  flaps: { port: string; t: number; up: boolean }[]
  domains: { n: number; items: { dom: string; t: number }[] } | null
}

const DAY = 86400
const lvl = (l?: string) => (l === 'bad' ? 'bad' : l === 'warn' ? 'warn' : 'info')
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

export default function TimeMachine({ full }: { full: Full }) {
  const [rng, setRng] = useState<Range | null>(null)
  const [t, setT] = useState(0)
  const [view, setView] = useState(0)            // debounced t used for fetching
  const [at, setAt] = useState<At | null>(null)
  const [ch, setCh] = useState<Changes | null>(null)
  const [err, setErr] = useState('')
  const [playing, setPlaying] = useState(false)
  const nowRef = useRef(0)

  useEffect(() => {
    const load = () => xget<Range>('timemachine', 'range').then((r) => {
      setRng(r); nowRef.current = r.now
      setT((cur) => cur || r.now - DAY)
    }).catch((e) => setErr(String(e.message || e)))
    load()
    const id = setInterval(load, 120000)
    return () => clearInterval(id)
  }, [])

  const lo = rng ? Math.max(rng.first, rng.now - 7 * DAY) : 0
  const hi = rng ? rng.now : 0

  useEffect(() => {
    if (!t) return
    const id = setTimeout(() => setView(t), 250)
    return () => clearTimeout(id)
  }, [t])

  useEffect(() => {
    if (!view) return
    let dead = false
    xget<At>('timemachine', 'at', { t: view }).then((r) => { if (!dead) { setAt(r); setErr('') } }).catch((e) => !dead && setErr(String(e.message || e)))
    xget<Changes>('timemachine', 'changes', { since: view, until: 'now' }).then((r) => { if (!dead) setCh(r) }).catch(() => {})
    return () => { dead = true }
  }, [view])

  // play: 1 h of history per second; only steps, no animation
  useEffect(() => {
    if (!playing) return
    const id = setInterval(() => {
      setT((cur) => {
        const n = cur + 3600
        if (n >= nowRef.current) { setPlaying(false); return nowRef.current }
        return n
      })
    }, 1000)
    return () => clearInterval(id)
  }, [playing])

  const presets = useMemo(() => {
    if (!rng) return []
    const n = rng.now
    const d = new Date(n * 1000)
    const eve = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 21, 0, 0).getTime() / 1000
    const wk = new Date((n - 7 * DAY) * 1000)
    const wkEve = new Date(wk.getFullYear(), wk.getMonth(), wk.getDate(), 21, 0, 0).getTime() / 1000
    const wd = wk.toLocaleDateString('en-GB', { weekday: 'long' })
    return [
      { label: '1 h ago', t: n - 3600 }, { label: '24 h ago', t: n - DAY },
      { label: 'Yesterday 21:00', t: eve }, { label: 'Last ' + wd + ' 21:00', t: wkEve },
      { label: '7 days ago', t: n - 7 * DAY },
    ]
  }, [rng])

  const set = (v: number) => { setPlaying(false); setT(Math.min(hi || v, Math.max(lo, Math.round(v)))) }
  const pos = (x: number) => (hi > lo ? ((x - lo) / (hi - lo)) * 100 : 0)

  if (err && !rng) return <Card title="Time machine" icon={<History size={16} />}><div className="dim">{err}</div></Card>
  if (!rng || !t) return <Card title="Time machine" icon={<History size={16} />}><div className="dim">Loading…</div></Card>

  const wan = at?.wan
  return (
    <Card title="Time machine" icon={<History size={16} />}>
      <div className="tm-bar">
        <button className="btn sm" onClick={() => { if (!playing && t >= hi - 3600) setT(lo); setPlaying(!playing) }} aria-label={playing ? 'Pause' : 'Play'}>
          {playing ? <Pause size={14} /> : <Play size={14} />}{playing ? 'Pause' : 'Play'}
        </button>
        {presets.map((p) => p.t >= lo && <button key={p.label} className="btn sm ghost" onClick={() => set(p.t)}>{p.label}</button>)}
        <span className="grow" />
        <span className="tm-when">{dateTime(t)}</span>
      </div>
      <div className="tm-slider">
        <div className="tm-ticks" aria-hidden="true">
          {rng.ticks.filter((k) => k.t >= lo).map((k, i) => (
            <span key={i} className={'tm-tick ' + (k.k === 'alert' ? lvl(k.level) : k.k)} style={{ left: pos(k.t) + '%' }}
              title={`${k.k === 'alert' ? 'Alert ' + (k.kind || '') : k.k === 'config' ? 'Config change' : 'New device'} · ${dateTime(k.t)}`} />
          ))}
        </div>
        <input type="range" min={lo} max={hi} step={60} value={Math.min(Math.max(t, lo), hi)}
          onChange={(e) => { setPlaying(false); setT(Number(e.target.value)) }} aria-label="Point in time" />
      </div>
      <div className="tm-axis"><span>{day(lo)}</span><span>{day((lo + hi) / 2)}</span><span>now</span></div>
      <div className="tm-legend">
        <span><i style={{ background: 'var(--bad)' }} />Alert bad</span><span><i style={{ background: 'var(--warn)' }} />Alert warn</span>
        <span><i style={{ background: 'var(--accent)' }} />Alert info</span><span><i style={{ background: 'var(--accent-2)' }} />Config change</span>
        <span><i style={{ background: 'var(--ok)', borderRadius: 1 }} />New device</span>
      </div>
      {err && <div className="dim" style={{ marginTop: 8 }}>{err}</div>}
      <div className="tm-cols">
        <div>
          <h4 className="tm-h"><MonitorSmartphone size={14} />At {dateTime(view || t)}</h4>
          {!at ? <div className="dim">Loading…</div> : <>
            <div className="tm-sec">
              <div className="tm-big">{at.online.length} <span className="dim" style={{ fontSize: 13, fontWeight: 500 }}>devices online</span></div>
              <div className="tm-chips">
                {at.online.map((d) => <button key={d.mac} className="tm-chip" onClick={() => openDevice(d.mac)}>{d.name}</button>)}
                {!at.online.length && <span className="dim">No presence data for this time.</span>}
              </div>
            </div>
            <div className="tm-sec">
              <h4 className="tm-h"><Activity size={14} />WAN traffic in that hour ({clock(at.hour)})</h4>
              {wan && wan.total ? <div>{bytes(wan.rx)} down · {bytes(wan.tx)} up</div> : <div className="dim">No traffic recorded.</div>}
              {at.traffic.length > 0 && <ul className="tm-list" style={{ marginTop: 6 }}>
                {at.traffic.slice(0, 5).map((r) => <li key={r.mac}><a href="#" onClick={(e) => { e.preventDefault(); openDevice(r.mac) }}>{r.name}</a><span className="t">{bytes(r.down)} down · {bytes(r.up)} up</span></li>)}
              </ul>}
            </div>
            <div className="tm-sec">
              <h4 className="tm-h"><Bell size={14} />Open alerts ({at.alerts.length})</h4>
              {at.alerts.length ? <ul className="tm-list">
                {at.alerts.slice(0, 10).map((a) => <li key={a.id}><span className={'tm-' + lvl(a.level)}>●</span><span>{a.title}</span><span className="t">{ago(a.t)}</span></li>)}
              </ul> : <div className="dim">None.</div>}
            </div>
            <div className="tm-sec">
              <h4 className="tm-h"><FileCog size={14} />Active config revision</h4>
              {at.revision ? <div>{dateTime(at.revision.time)}{at.revision.user ? ' · ' + at.revision.user : ''}<div className="dim">{at.revision.descr || 'No description'}</div></div> : <div className="dim">Unknown.</div>}
            </div>
          </>}
        </div>
        <div>
          <h4 className="tm-h"><History size={14} />What changed since then</h4>
          {!ch ? <div className="dim">Loading…</div> : <Changed ch={ch} />}
        </div>
      </div>
    </Card>
  )
}

function Changed({ ch }: { ch: Changes }) {
  const none = !ch.appeared.length && !ch.gone.length && !ch.returned.length && !ch.alerts.length && !ch.config.length &&
    !ch.adguard.length && !ch.flaps.length && !(ch.domains && ch.domains.n)
  if (none) return <div className="dim">Nothing changed.</div>
  const dev = (d: Dev) => <a href="#" onClick={(e) => { e.preventDefault(); openDevice(d.mac) }}>{d.name}</a>
  return (
    <div>
      {ch.appeared.length > 0 && <><div className="tm-grp"><MonitorSmartphone size={14} className="tm-ok" />New devices ({ch.appeared.length})</div>
        <ul className="tm-list">{ch.appeared.map((d) => <li key={d.mac}>{dev(d)}<span className="t">{dateTime(d.t)}</span></li>)}</ul></>}
      {ch.gone.length > 0 && <><div className="tm-grp"><MonitorOff size={14} className="tm-warn" />Gone offline ({ch.gone.length})</div>
        <ul className="tm-list">{ch.gone.slice(0, 15).map((d) => <li key={d.mac}>{dev(d)}</li>)}</ul></>}
      {ch.returned.length > 0 && <><div className="tm-grp"><MonitorSmartphone size={14} className="tm-ok" />Online now, offline then ({ch.returned.length})</div>
        <ul className="tm-list">{ch.returned.slice(0, 15).map((d) => <li key={d.mac}>{dev(d)}</li>)}</ul></>}
      {ch.config.length > 0 && <><div className="tm-grp"><FileCog size={14} />Config changes ({ch.config.length})</div>
        <ul className="tm-list">{ch.config.map((c, i) => <li key={i}><a href="#/changes">{c.descr || 'Config change'}</a><span className="t">{dateTime(c.t)}{c.user ? ' · ' + c.user : ''}</span></li>)}</ul></>}
      {ch.adguard.length > 0 && <><div className="tm-grp"><ShieldCheck size={14} />AdGuard snapshots ({ch.adguard.length})</div>
        <ul className="tm-list">{ch.adguard.map((s) => <li key={s.id}><a href="#/changes">Settings snapshot</a><span className="t">{dateTime(s.t)}</span></li>)}</ul></>}
      {ch.alerts.length > 0 && <><div className="tm-grp"><Bell size={14} />Alerts ({ch.alerts.reduce((a, g) => a + g.n, 0)})</div>
        <ul className="tm-list">{ch.alerts.map((g) => <li key={g.kind}><span className={'tm-' + lvl(g.level)}>●</span><span>{g.kind.replace(/_/g, ' ')}</span><span className="t">{g.n}×</span></li>)}</ul></>}
      {ch.flaps.length > 0 && <><div className="tm-grp"><Radio size={14} className="tm-warn" />Link flaps ({ch.flaps.length})</div>
        <ul className="tm-list">{ch.flaps.slice(0, 10).map((f, i) => <li key={i}><span>{f.port} {f.up ? 'up' : 'down'}</span><span className="t">{dateTime(f.t)}</span></li>)}</ul></>}
      {ch.domains && ch.domains.n > 0 && <><div className="tm-grp"><Globe size={14} />New DNS domains ({ch.domains.n})</div>
        <ul className="tm-list">{ch.domains.items.slice(0, 8).map((d) => <li key={d.dom}><span>{d.dom}</span><span className="t">{dateTime(d.t)}</span></li>)}</ul></>}
    </div>
  )
}

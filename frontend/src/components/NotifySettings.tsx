import React, { useEffect, useState } from 'react'
import { Bell, Plus, Send, Trash2 } from 'lucide-react'
import { xget, xpost } from '../x'
import { Badge } from './ui'
import { dateTime } from '../format'
import './notify.css'

type Chan = { id: string; type: 'ntfy' | 'discord' | 'webhook' | 'gatus'; url: string; token?: string; token_set?: boolean; enabled: boolean }
type Cfg = {
  channels: Chan[]; min_level: 'info' | 'warn' | 'bad'; kinds: Record<string, boolean>; cooldown_s: number; resolved: boolean
  quiet: { enabled: boolean; from: string; to: string; min_level: 'info' | 'warn' | 'bad' }; sources: Record<string, boolean>
}
type LogRow = { t: number; channel: string; type: string; title: string; ok: boolean; error?: string; status?: number; tries?: number }

const KINDS: [string, string][] = [
  ['new_device', 'New devices'], ['bandwidth', 'Bandwidth rules'], ['tripwire', 'Tripwire'], ['heartbeat', 'Heartbeats'],
  ['latency', 'Latency'], ['uptime', 'Uptime'], ['dns_bypass', 'DNS bypass'], ['gateway', 'WAN gateway'], ['wireguard', 'WireGuard'],
  ['ipv6', 'IPv6 prefix'], ['link_flap', 'Link flaps'], ['pool_full', 'Pool fill'], ['service', 'Services'],
]
const SOURCES: [string, string][] = [
  ['gateway', 'WAN gateway down or lossy'], ['wireguard', 'WireGuard handshake stale'], ['ipv6', 'IPv6 prefix change'],
  ['flaps', 'Switch link flaps'], ['pools', 'Pool fill and forecast'], ['services', 'Stopped services'],
]
const PH: Record<string, string> = {
  ntfy: 'https://ntfy.example.org/netdash', discord: 'https://discord.example.org/api/webhooks/…',
  webhook: 'https://hooks.example.org/netdash', gatus: 'https://gatus.example.org/api/v1/endpoints/<key>/external',
}

export default function NotifySettings() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [log, setLog] = useState<LogRow[]>([])
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)

  const loadLog = () => xget<{ log: LogRow[] }>('notify', 'log').then((r) => setLog(r.log)).catch(() => {})
  useEffect(() => {
    xget<Cfg>('notify', 'settings').then(setCfg).catch((e) => setMsg({ ok: false, t: String(e.message || e) }))
    loadLog()
    const id = setInterval(loadLog, 15000)
    return () => clearInterval(id)
  }, [])
  if (!cfg) return <div className="dim">{msg ? msg.t : 'Loading…'}</div>

  const set = (p: Partial<Cfg>) => { setCfg({ ...cfg, ...p }); setDirty(true) }
  const setChan = (i: number, p: Partial<Chan>) => set({ channels: cfg.channels.map((c, j) => (j === i ? { ...c, ...p } : c)) })
  const save = async () => {
    setBusy(true); setMsg(null)
    try {
      const r = await xpost<Cfg>('notify', 'settings', cfg)
      setCfg(r); setDirty(false); setMsg({ ok: true, t: 'Saved' })
    } catch (e: any) { setMsg({ ok: false, t: String(e.message || e) }) }
    setBusy(false)
  }
  const test = async (c: Chan) => {
    setMsg(null)
    try {
      const r = await xpost<{ ok: boolean; message: string }>('notify', 'test', { channel: c.id })
      setMsg({ ok: r.ok, t: `Test via ${c.type}: ${r.message}` })
    } catch (e: any) { setMsg({ ok: false, t: String(e.message || e) }) }
    loadLog()
  }
  const add = () => set({ channels: [...cfg.channels, { id: 'c' + Date.now().toString(36), type: 'ntfy', url: '', enabled: true }] })
  const kinds = [...KINDS, ...Object.keys(cfg.kinds).filter((k) => !KINDS.some(([x]) => x === k)).map((k) => [k, k] as [string, string])]
  const lv = (v: string, f: (x: any) => void) => (
    <select className="input" value={v} onChange={(e) => f(e.target.value)}>
      <option value="info">Info and up</option><option value="warn">Warnings and up</option><option value="bad">Problems only</option>
    </select>
  )

  return (
    <div>
      <div className="row" style={{ marginBottom: 6 }}>
        <span className="dim grow" style={{ fontSize: 12.5 }}>
          <Bell size={13} style={{ verticalAlign: -2 }} /> Nothing is sent until you add a channel. The journal always records alerts.
        </span>
        <button className="btn sm" onClick={add}><Plus size={13} />Add channel</button>
      </div>
      {cfg.channels.length === 0 && <div className="dim" style={{ padding: '8px 0' }}>No channels yet.</div>}
      {cfg.channels.map((c, i) => (
        <div className="nf-chan" key={c.id}>
          <select className="input" value={c.type} onChange={(e) => setChan(i, { type: e.target.value as Chan['type'] })}>
            <option value="ntfy">ntfy</option><option value="discord">Discord</option><option value="webhook">Webhook</option><option value="gatus">Gatus</option>
          </select>
          <input className="input url" value={c.url} placeholder={PH[c.type]} onChange={(e) => setChan(i, { url: e.target.value })} />
          <input className="input" type="password" autoComplete="off" value={c.token || ''} disabled={c.type === 'discord'}
            placeholder={c.token_set ? 'Token set' : 'Token (optional)'} onChange={(e) => setChan(i, { token: e.target.value })} />
          <button className={'switch' + (c.enabled ? ' on' : '')} title={c.enabled ? 'Enabled' : 'Disabled'} onClick={() => setChan(i, { enabled: !c.enabled })}><i /></button>
          <button className="btn sm" disabled={dirty} title={dirty ? 'Save first' : 'Send a test message'} onClick={() => test(c)}><Send size={13} />Test</button>
          <button className="btn sm ghost" title="Delete" onClick={() => set({ channels: cfg.channels.filter((_, j) => j !== i) })}><Trash2 size={14} /></button>
        </div>
      ))}

      <div className="nf-sec">What to send</div>
      <div className="nf-opts">
        <label>Level {lv(cfg.min_level, (v) => set({ min_level: v }))}</label>
        <label>Cooldown per alert
          <input className="input sm" type="number" min={0} max={86400} value={cfg.cooldown_s} onChange={(e) => set({ cooldown_s: Number(e.target.value) })} /> s</label>
        <label className="nf-chk"><input type="checkbox" checked={cfg.resolved} onChange={(e) => set({ resolved: e.target.checked })} />Send “resolved” messages</label>
      </div>
      <div className="nf-sec">Alert kinds</div>
      <div className="nf-grid">
        {kinds.map(([k, l]) => (
          <label className="nf-chk" key={k}>
            <input type="checkbox" checked={cfg.kinds[k] !== false} onChange={(e) => set({ kinds: { ...cfg.kinds, [k]: e.target.checked } })} />{l}
          </label>
        ))}
      </div>
      <div className="nf-sec">Quiet hours</div>
      <div className="nf-opts">
        <label className="nf-chk"><input type="checkbox" checked={cfg.quiet.enabled} onChange={(e) => set({ quiet: { ...cfg.quiet, enabled: e.target.checked } })} />Enabled</label>
        <label>From <input className="input sm" type="time" value={cfg.quiet.from} onChange={(e) => set({ quiet: { ...cfg.quiet, from: e.target.value } })} /></label>
        <label>to <input className="input sm" type="time" value={cfg.quiet.to} onChange={(e) => set({ quiet: { ...cfg.quiet, to: e.target.value } })} /></label>
        <label>Still send {lv(cfg.quiet.min_level, (v) => set({ quiet: { ...cfg.quiet, min_level: v } }))}</label>
      </div>
      <div className="nf-sec">Extra alert sources</div>
      <div className="nf-grid">
        {SOURCES.map(([k, l]) => (
          <label className="nf-chk" key={k}>
            <input type="checkbox" checked={cfg.sources[k] !== false} onChange={(e) => set({ sources: { ...cfg.sources, [k]: e.target.checked } })} />{l}
          </label>
        ))}
      </div>

      <div className="row" style={{ marginTop: 16 }}>
        <button className="btn primary" disabled={busy || !dirty} onClick={save}>Save</button>
        {msg && <span className={'nf-msg ' + (msg.ok ? 'ok' : 'bad')}>{msg.t}</span>}
      </div>

      <div className="nf-sec">Delivery log</div>
      {log.length === 0 ? <div className="dim">Nothing sent yet.</div> : (
        <div className="nf-log">
          {log.map((e, i) => (
            <div key={i}>
              <span className="dim">{dateTime(e.t)}</span><span className="dim">{e.type}</span>
              <span title={e.title}>{e.title}</span>
              <span>{e.ok ? <Badge t="ok">sent</Badge> : <Badge t="bad">{e.error || 'failed'}</Badge>}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

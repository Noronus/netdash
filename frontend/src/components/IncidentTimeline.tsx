import React, { useCallback, useEffect, useState } from 'react'
import { Activity, BellOff, Gauge, HeartPulse, Network, ShieldAlert, Siren } from 'lucide-react'
import { Full } from '../api'
import { xget, xpost, xsum } from '../x'
import { dateTime, dur } from '../format'
import { Badge, Card } from './ui'
import './health.css'

type Inc = {
  id: number; kind: string; level: string; title: string; detail: string; start: number; end: number | null
  ack: number; ongoing: boolean; duration: number | null
}
const ICON: Record<string, [React.ComponentType<any>, string]> = {
  uptime: [Activity, 'Uptime'], heartbeat: [HeartPulse, 'Heartbeat'], latency: [Gauge, 'Latency'],
  tripwire: [ShieldAlert, 'Tripwire'], bandwidth: [Siren, 'Bandwidth'], new_device: [Network, 'New device'],
}

/** turn raw Gatus condition syntax into plain words; anything unknown stays as it is */
function friendly(d: string): { text: string; raw: boolean } {
  if (!/\[[A-Z_]+\]/.test(d)) return { text: d, raw: false }
  const parts = d.split(/[,;]\s*|\s+&&\s+/).map((c) => {
    const t = c.trim()
    if (/^\[CONNECTED\]|^\[CONNECTION\]/.test(t)) return 'connection failed'
    if (/^\[STATUS\]/.test(t)) return 'status was not as expected'
    if (/^\[RESPONSE_TIME\]/.test(t)) return 'response too slow'
    if (/^\[CERTIFICATE_EXPIRATION\]/.test(t)) return 'certificate expires soon'
    if (/^\[DNS_RCODE\]/.test(t)) return 'DNS lookup failed'
    if (/^\[BODY\]/.test(t)) return 'unexpected response body'
    return null
  })
  if (parts.every((p) => p)) return { text: Array.from(new Set(parts as string[])).join(', '), raw: false }
  return { text: d, raw: true }
}

export default function IncidentTimeline({ full }: { full: Full }) {
  const [list, setList] = useState<Inc[] | null>(null)
  const [err, setErr] = useState('')
  const unread = xsum<any>(full, 'alerts')?.unread
  const load = useCallback(() => {
    xget<{ incidents: Inc[] }>('uptime', 'incidents', { days: 7 }).then((r) => { setList(r.incidents); setErr('') }, (e) => setErr(String(e?.message || e)))
  }, [])
  useEffect(() => { load() }, [load, unread])
  useEffect(() => { const t = setInterval(load, 30000); return () => clearInterval(t) }, [load])
  const ackAll = () => xpost('alerts', 'ack', {}).then(load, (e) => setErr(String(e?.message || e)))
  return (
    <Card title="Incidents" icon={<Siren size={16} />}
      act={<><span>last 7 days</span><button className="btn sm" onClick={ackAll}><BellOff size={13} /> Acknowledge all</button></>}>
      {err && <div className="empty">{err}</div>}
      {list && list.length === 0 && <div className="empty">No incidents in the last 7 days.</div>}
      <ul className="tl">
        {(list || []).map((i) => {
          const [Ic, label] = ICON[i.kind] || [Siren, i.kind]
          const tone = i.ongoing ? 'bad' : i.end ? 'ok' : i.level === 'bad' ? 'bad' : i.level === 'warn' ? 'warn' : ''
          return (
            <li key={i.id} className={tone + (i.ongoing ? ' ongoing' : '')}>
              <span className="ic" title={label}><Ic size={15} /></span>
              <div className="bd">
                <div className="tt">
                  <span>{i.title}</span>
                  {i.ongoing && <Badge t="bad">ongoing</Badge>}
                  {i.duration != null && <Badge>{dur(i.duration)}</Badge>}
                </div>
                <div className="sub">
                  {label} · {dateTime(i.start)}{i.end ? ` to ${dateTime(i.end)}` : ''}
                  {i.detail ? (() => { const f = friendly(i.detail); return <> · <span className={f.raw ? 'tl-raw' : ''} title={i.detail}>{f.text}</span></> })() : ''}
                </div>
              </div>
            </li>
          )
        })}
      </ul>
    </Card>
  )
}

import React, { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Info } from 'lucide-react'
import { Full } from '../api'
import { Badge, Card, Meter, Seg } from '../components/ui'
import { ago, dateTime, num, pct } from '../format'
import { xget, xpost, xsum } from '../x'
import '../components/privacy.css'

type Tab = 'spy' | 'new' | 'bypass'
type Dom = { domain: string; n: number; blocked: number; normal: boolean }
type Beacon = { domain: string; period_s: number; cv: number; n: number; last: number; normal: boolean }
type Dev = {
  mac: string; name: string; score: number; breakdown: Record<string, number>
  raw: { domains: number; blocked_share: number; idle_per_hour: number; beacons: number }
  queries_7d: number; top_domains: Dom[]; beacons: Beacon[]
}
type Formula = { key: string; label: string; weight: number; desc: string }
type NewItem = { domain: string; t: number; mac: string; name: string; scope: string }
type Bypass = {
  devices: { mac: string; name: string; attempts_24h: number; attempts_7d: number; last: number; targets: { dst: string; port: number; n: number }[] }[]
  recent: { t: number; mac: string; name: string; dst: string; port: number; via: string; n: number }[]
}

const open = (mac: string) => { location.hash = '#/privacy?d=' + mac }
const tone = (s: number): 'ok' | 'warn' | 'bad' => (s >= 65 ? 'bad' : s >= 35 ? 'warn' : 'ok')

function period(s: number): string {
  if (s < 90) return `every ${Math.round(s)} s`
  if (s < 5400) return `every ${Math.round(s / 60)} min`
  return `every ${(s / 3600).toFixed(1)} h`
}

export default function Privacy({ full }: { full: Full }) {
  const [tab, setTab] = useState<Tab>('spy')
  const [help, setHelp] = useState(false)
  const sum = xsum<{ new_domains_24h: number; beacons: number; bypass_24h: number }>(full, 'privacy')
  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="row wrap" style={{ gap: 12 }}>
        <Seg<Tab> value={tab} onChange={setTab} options={[['spy', 'Spy score'], ['new', 'New domains'], ['bypass', 'Bypass attempts']]} />
        {sum && sum.beacons > 0 && <Badge t="warn">{sum.beacons} beacons</Badge>}
        {sum && sum.new_domains_24h > 0 && <Badge t="acc">{sum.new_domains_24h} new today</Badge>}
        {sum && sum.bypass_24h > 0 && <Badge t="warn">{sum.bypass_24h} bypassing</Badge>}
        <div className="pv-help">
          <button className="btn ghost" onClick={() => setHelp(!help)} aria-expanded={help}><Info size={15} /> Limits</button>
          {help && (
            <div className="pv-pop" role="note">
              <b>What this can and cannot see</b>
              <p>Everything here comes from DNS queries (AdGuard) and the firewall. It shows which names a device asks for, not what it sends.</p>
              <ul>
                <li>Hardcoded IP addresses never ask DNS and stay invisible.</li>
                <li>DNS over HTTPS or TLS to a foreign server hides the queries; bypass attempts show only the ones that reach the firewall.</li>
                <li>Cached answers hide repeated queries, so beacons can look slower than they are.</li>
                <li>Beacons are learnt in memory and are rediscovered after a restart.</li>
              </ul>
            </div>
          )}
        </div>
      </div>
      {tab === 'spy' && <Spy />}
      {tab === 'new' && <NewDomains />}
      {tab === 'bypass' && <BypassTab />}
    </div>
  )
}

function Spy() {
  const [devs, setDevs] = useState<Dev[] | null>(null)
  const [formula, setFormula] = useState<Formula[]>([])
  const [openMac, setOpenMac] = useState<string | null>(null)
  const [how, setHow] = useState(false)
  const [err, setErr] = useState('')
  const load = useCallback(() => {
    xget('privacy', 'devices').then((r) => { setDevs(r.devices); setFormula(r.formula || []) }).catch((e) => setErr(String(e.message || e)))
  }, [])
  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t) }, [load])

  const mark = (mac: string, domain: string, on: boolean) =>
    xpost('privacy', on ? 'normal' : 'unnormal', { mac, domain }).then(load).catch((e) => setErr(String(e.message || e)))

  return (
    <Card title="Spy score" act={<button className="btn ghost" onClick={() => setHow(!how)}>How is this computed?</button>}>
      {err && <div style={{ color: 'var(--bad)' }}>{err}</div>}
      {how && (
        <div className="pv-how">
          <p>Score = sum of four parts (0 to 100, higher = chattier), over the last 7 days. Domains marked normal are left out of the first, second and fourth part.</p>
          {formula.map((f) => (
            <div key={f.key} className="pv-how-row"><b>{f.label}</b><span className="dim">up to {f.weight} points</span><span>{f.desc}</span></div>
          ))}
        </div>
      )}
      {!devs && !err && <div className="dim">Loading</div>}
      {devs && devs.length === 0 && <div className="dim">No DNS data collected yet. Scores appear after a few hours.</div>}
      <div className="pv-list">
        {devs?.map((d) => {
          const isOpen = openMac === d.mac
          return (
            <div key={d.mac} className="pv-dev">
              <div className="pv-head" onClick={() => setOpenMac(isOpen ? null : d.mac)}>
                {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                <span className="pv-name" onClick={(e) => { e.stopPropagation(); open(d.mac) }}>{d.name}</span>
                <div className="pv-bar"><Meter value={d.score} t={tone(d.score)} /></div>
                <b className="pv-score">{d.score}</b>
                <span className="pv-chips">
                  <span className="pv-chip">{num(d.raw.domains)} domains</span>
                  <span className="pv-chip">{pct(d.raw.blocked_share * 100)} blocked</span>
                  <span className="pv-chip">{num(d.raw.idle_per_hour)}/h idle</span>
                  {d.raw.beacons > 0 && <span className="pv-chip warn">{d.raw.beacons} beacon{d.raw.beacons > 1 ? 's' : ''}</span>}
                </span>
              </div>
              {isOpen && (
                <div className="pv-body">
                  <div className="pv-parts">
                    {formula.map((f) => <span key={f.key} className="dim">{f.label}: <b>{d.breakdown[f.key]}</b> / {f.weight}</span>)}
                    <span className="dim">{num(d.queries_7d)} queries in 7 days</span>
                  </div>
                  <h4>Beacons</h4>
                  {d.beacons.length === 0 && <div className="dim">None detected.</div>}
                  {d.beacons.map((b) => (
                    <div key={b.domain} className="pv-line">
                      <span className="mono">{b.domain}</span>
                      <Badge t={b.normal ? undefined : 'warn'}>{period(b.period_s)}</Badge>
                      <span className="dim">last {ago(b.last)}</span>
                      <button className="btn ghost" onClick={() => mark(d.mac, b.domain, !b.normal)}>{b.normal ? 'Undo normal' : 'This is normal'}</button>
                    </div>
                  ))}
                  <h4>Top domains</h4>
                  {d.top_domains.map((t) => (
                    <div key={t.domain} className="pv-line">
                      <span className={'mono' + (t.normal ? ' dim' : '')}>{t.domain}</span>
                      <span className="dim">{num(t.n)} queries{t.blocked > 0 ? `, ${num(t.blocked)} blocked` : ''}</span>
                      <button className="btn ghost" onClick={() => mark(d.mac, t.domain, !t.normal)}>{t.normal ? 'Undo normal' : 'This is normal'}</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </Card>
  )
}

function NewDomains() {
  const [days, setDays] = useState<'1' | '7' | '30'>('7')
  const [scope, setScope] = useState<'network' | 'device'>('network')
  const [data, setData] = useState<{ network: NewItem[]; device: NewItem[] } | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    xget('privacy', 'new_domains', { days }).then(setData).catch((e) => setErr(String(e.message || e)))
  }, [days])
  const items = data ? data[scope] : []
  return (
    <Card title="First-seen domains">
      <div className="row wrap" style={{ gap: 10, marginBottom: 10 }}>
        <Seg<'network' | 'device'> value={scope} onChange={setScope} options={[['network', 'New on the network'], ['device', 'New for a device']]} />
        <Seg<'1' | '7' | '30'> value={days} onChange={setDays} options={[['1', '24 h'], ['7', '7 days'], ['30', '30 days']]} />
      </div>
      {err && <div style={{ color: 'var(--bad)' }}>{err}</div>}
      {data && items.length === 0 && <div className="dim">Nothing new. The first hour after the first start counts as baseline and is not listed.</div>}
      <div className="pv-list">
        {items.map((i) => (
          <div key={i.domain + i.mac + i.t} className="pv-line">
            <span className="mono">{i.domain}</span>
            <span className="pv-name" onClick={() => open(i.mac)}>{i.name}</span>
            <span className="dim" title={dateTime(i.t)}>{ago(i.t)}</span>
          </div>
        ))}
      </div>
    </Card>
  )
}

function BypassTab() {
  const [d, setD] = useState<Bypass | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => { xget('privacy', 'bypass').then(setD).catch((e) => setErr(String(e.message || e))) }, [])
  return (
    <Card title="DNS bypass attempts">
      <div className="dim" style={{ marginBottom: 10 }}>Devices that talk to an outside DNS server on port 53 or 853 instead of the local resolver.</div>
      {err && <div style={{ color: 'var(--bad)' }}>{err}</div>}
      {d && d.devices.length === 0 && <div className="dim">No attempts in the last 7 days.</div>}
      <div className="pv-list">
        {d?.devices.map((x) => (
          <div key={x.mac} className="pv-line">
            <span className="pv-name" onClick={() => open(x.mac)}>{x.name}</span>
            <Badge t={x.attempts_24h > 0 ? 'warn' : undefined}>{x.attempts_24h} in 24 h</Badge>
            <span className="dim">{x.attempts_7d} in 7 days, last {ago(x.last)}</span>
            <span className="dim mono">{x.targets.map((t) => `${t.dst}:${t.port}`).join(', ')}</span>
          </div>
        ))}
      </div>
      {d && d.recent.length > 0 && (
        <>
          <h4 className="pv-h">Recent</h4>
          <div className="pv-list">
            {d.recent.map((r, i) => (
              <div key={i} className="pv-line">
                <span className="dim">{dateTime(r.t)}</span>
                <span>{r.name}</span>
                <span className="mono">{r.dst}:{r.port}</span>
                <Badge>{r.via === 'block' ? 'blocked' : 'connection'}</Badge>
              </div>
            ))}
          </div>
        </>
      )}
    </Card>
  )
}

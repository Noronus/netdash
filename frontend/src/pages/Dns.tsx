import React, { useState } from 'react'
import { Activity, Eye, EyeOff, Gauge, Repeat, ShieldCheck, Waypoints } from 'lucide-react'
import { Full, hideDomain } from '../api'
import { go, openDevice } from '../App'
import { AreaChart, Bars, Donut } from '../components/charts'
import { ClientRef, DnsFlowChart, HBars, Heatmap, Legend, PALETTE } from '../components/DnsCharts'
import DomainList from '../components/DomainList'
import AdguardSettings from '../components/AdguardSettings'
import { Badge, Card, DevIcon, Seg, SrcError } from '../components/ui'
import DnsFlow, { DnsFeed } from '../components/DnsFlow'
import { DnsNodeDrawer, DnsStations } from '../components/DnsPanels'
import type { NodeId } from '../components/dns-model'
import { clock, num, pct } from '../format'

const QT_COLORS = ['#7aa2ff', '#a78bfa', '#2ec4a9', '#f5a524', '#ff7eb6', '#6fd3ff', '#c3e88d', '#9aa3b4']
const RC_COLORS: Record<string, string> = { NOERROR: 'var(--ok)', NXDOMAIN: 'var(--warn)', SERVFAIL: 'var(--bad)', REFUSED: '#ff7eb6' }
const REASONS: Record<string, string> = {
  none: 'normal', allowlist: 'Ausnahme', blocklist: 'Sperrliste', safebrowsing: 'Safe Browsing', parental: 'Jugendschutz',
  invalid: 'ungültig', safesearch: 'SafeSearch', service: 'gesperrter Dienst', rewrite: 'Umschreibung',
}
const every = (n: number) => {
  // a client asking for one domain n times in 24 h: how often is that
  const s = 86400 / Math.max(n, 1)
  return s < 60 ? `alle ${Math.round(s)} s` : s < 3600 ? `alle ${Math.round(s / 60)} min` : `alle ${Math.round(s / 3600)} h`
}
const upName = (u: string) => u === 'cache' ? 'Cache' : u.replace(/^(udp|tcp|tls|https|quic):\/\//, '').replace(/:53$/, '')

type Tab = 'live' | 'stats' | 'settings'
const TABS: [Tab, string][] = [['live', 'Live'], ['stats', 'Statistik'], ['settings', 'Einstellungen']]

export default function Dns({ full, section }: { full: Full; section?: string }) {
  const flow = full.dns_flow
  const tab: Tab = TABS.find(([id]) => id === section)?.[0] || (flow ? 'live' : 'stats')
  const [node, setNode] = useState<NodeId | null>(null)
  const ag = full.adguard
  const top = full.dns_top
  const [showHidden, setShowHidden] = useState(false)
  const [pattern, setPattern] = useState('')
  const [toast, setToast] = useState('')
  const say = (m: string) => { setToast(m); setTimeout(() => setToast(''), 5000) }
  if (!ag) return <Card title="AdGuard"><SrcError src={full.sources.adguard} label="AdGuard" /></Card>
  const now = Math.floor(Date.now() / 3600000) * 3600
  const hours = ag.series_q.map((q, i) => ({ label: clock(now - (ag.series_q.length - 1 - i) * 3600), a: q, b: ag.series_b[i] || 0 }))
  const byMac = new Map(full.devices.map((d) => [d.mac, d]))
  const byIp = new Map<string, typeof full.devices[number]>()
  for (const d of full.devices) for (const ip of [...d.ipv4, ...d.ipv6]) byIp.set(ip, d)
  const ref = (key: string): ClientRef => {
    const d = key.startsWith('ip:') ? byIp.get(key.slice(3)) : byMac.get(key)
    return { key, label: d?.name || (key.startsWith("ip:") ? key.slice(3) : key), sub: d?.ip || undefined, mac: d?.mac }
  }
  const openRef = (r: ClientRef) => r.mac && openDevice(r.mac)
  const nameOf = (q: { mac?: string | null; ip: string }) => (q.mac ? byMac.get(q.mac)?.name : undefined) || byIp.get(q.ip)?.name || (q.ip === '127.0.0.1' || q.ip === '::1' ? 'Firewall selbst' : q.ip)
  const st = top?.stats
  const tl = st?.timeline || []
  const sum = (i: number) => tl.reduce((a, r) => a + ((r[i] as number) || 0), 0)
  const logQ = sum(1), logB = sum(2), logC = sum(3), logE = sum(4)
  const timed = tl.filter((r) => r[5] != null && r[1] > 0)
  const logMs = timed.length ? timed.reduce((a, r) => a + (r[5] as number) * r[1], 0) / Math.max(timed.reduce((a, r) => a + r[1], 0), 1) : ag.avg_ms
  // flow: top clients (rest grouped), outcomes
  const cl = top?.clients || []
  const flowClients = cl.slice(0, 8).map(([k, n]) => ({ ...ref(k), n }))
  const rest = logQ - flowClients.reduce((a, c) => a + c.n, 0)
  if (rest > 0) flowClients.push({ key: '_rest', label: `${Math.max(cl.length - 8, 0)}+ weitere`, n: rest })
  const ups = (st?.upstreams || []).filter(([u]) => u !== 'cache')
  const outcomes = [
    { label: 'Blockiert', n: logB, color: 'var(--bad)' },
    { label: 'Cache', n: logC, color: 'var(--ok)' },
    ...ups.slice(0, 4).map(([u, n, ms], i) => ({ label: upName(u), n, color: ['var(--accent)', '#6fd3ff', 'var(--violet)', '#ffb86c'][i], sub: ms != null ? `Ø ${ms} ms` : undefined })),
  ]
  const known = outcomes.reduce((a, o) => a + o.n, 0)
  if (logQ - known > logQ * 0.005) outcomes.push({ label: 'Sonstige', n: logQ - known, color: 'var(--text-3)', sub: 'Rewrite, Fehler' })
  const qt = st?.qtypes || []
  const qtTot = qt.reduce((a, [, n]) => a + n, 0)
  const qtParts = qt.slice(0, 7).map(([l, v], i) => ({ label: l, v, color: QT_COLORS[i] }))
  if (qt.length > 7) qtParts.push({ label: 'andere', v: qt.slice(7).reduce((a, [, n]) => a + n, 0), color: QT_COLORS[7] })
  const rc = st?.rcodes || []
  const rcTot = rc.reduce((a, [, n]) => a + n, 0)
  const rcParts = rc.map(([l, v], i) => ({ label: l, v, color: RC_COLORS[l] || PALETTE[(i + 4) % PALETTE.length] }))
  const lat = st?.latency
  const latData = lat ? lat.counts.map((v, i) => ({ label: i < lat.edges.length ? '≤' + lat.edges[i] : '>' + lat.edges[lat.edges.length - 1], a: v, title: (i < lat.edges.length ? 'bis ' + lat.edges[i] : 'über ' + lat.edges[lat.edges.length - 1]) + ' ms' })) : []
  const hidden = top?.hidden || []
  return (
    <>
      {flow && <Seg value={tab} options={TABS} onChange={(v) => go('dns', v)} />}
      <div className="grid dns-kpis">
        <Card className="c2" title="Anfragen (24 Std)"><div className="kpi"><div className="v">{num(ag.queries)}</div><div className="s">{top ? num(top.unique) + ' Domains · ' + (logQ / 86400).toFixed(1) + '/s' : ''}</div></div></Card>
        <Card className="c2" title="Blockiert"><div className="kpi"><div className="v" style={{ color: 'var(--bad)' }}>{num(ag.blocked)}<small>{pct((100 * ag.blocked) / Math.max(ag.queries, 1), 1)}</small></div></div></Card>
        <Card className="c2" title="Aus dem Cache"><div className="kpi"><div className="v" style={{ color: 'var(--ok)' }}>{st ? pct((100 * logC) / Math.max(logQ, 1), 0) : '–'}</div><div className="s">{st ? num(logC) + ' Antworten' : ''}</div></div></Card>
        <Card className="c2" title="Antwortzeit"><div className="kpi"><div className="v">{Math.round(logMs * 10) / 10}<small>ms Ø</small></div><div className="s">AdGuard: {ag.avg_ms} ms</div></div></Card>
        <Card className="c2" title="Fehler"><div className="kpi"><div className="v" style={{ color: logE ? 'var(--warn)' : undefined }}>{st ? num(logE) : '–'}</div><div className="s">NXDOMAIN, SERVFAIL, REFUSED</div></div></Card>
        <Card className="c2" title="Schutz" act={<Badge t={ag.protection ? 'ok' : 'warn'}>{ag.protection ? 'aktiv' : 'aus'}</Badge>}><div className="kpi"><div className="v" style={{ fontSize: 18 }}>AdGuard {ag.version}</div></div></Card>
      </div>
      {flow && tab === 'live' && <>
        <DnsFlow flow={flow} deviceCount={full.devices.filter((d) => d.online).length} onNode={setNode} />
        <div className="grid">
          <div className="c8 dns-feed-card"><DnsFeed flow={flow} onDevice={openDevice} nameOf={nameOf} /></div>
          <div className="c4"><DnsStations flow={flow} select={setNode} /></div>
        </div>
      </>}
      {node && flow && <DnsNodeDrawer flow={flow} node={node} close={() => setNode(null)} nameOf={nameOf} onDevice={(mac) => { setNode(null); openDevice(mac) }} />}
      {(!flow || tab === 'stats') && <>
      {st && (
        <>
          <Card title="Wohin die Anfragen gehen (24 Std)" icon={<Waypoints size={16} />} act={<span className="dim" style={{ fontSize: 12 }}>Fahr über einen Strang, klick auf ein Gerät</span>}>
            <DnsFlowChart clients={flowClients} outcomes={outcomes} total={logQ} onClient={openRef} />
          </Card>
          <div className="grid">
            <Card className="c8" title="Verlauf (10-Minuten-Schritte)" icon={<Activity size={16} />}
              act={<div className="legend"><span><i style={{ background: 'var(--violet)' }} />Anfragen</span><span><i style={{ background: 'var(--ok)' }} />Cache</span><span><i style={{ background: 'var(--bad)' }} />Blockiert</span></div>}>
              <AreaChart h={220} fmt={num} series={[
                { label: 'Anfragen', color: 'var(--violet)', data: tl.map((r) => [r[0], r[1]]) },
                { label: 'Cache', color: 'var(--ok)', data: tl.map((r) => [r[0], r[3]]) },
                { label: 'Blockiert', color: 'var(--bad)', data: tl.map((r) => [r[0], r[2]]) },
              ]} />
            </Card>
            <Card className="c4" title="Antwortzeit Ø" icon={<Gauge size={16} />}>
              <AreaChart h={220} fmt={(v) => Math.round(v) + ' ms'} series={[{ label: 'Ø ms', color: 'var(--warn)', data: timed.map((r) => [r[0], r[5] as number]) }]} />
            </Card>
          </div>
          <Card title="Aktivität pro Gerät und Stunde" act={<span className="dim" style={{ fontSize: 12 }}>dunkler = mehr Anfragen</span>}>
            <Heatmap hours={st.heat.hours} rows={st.heat.rows.map(([k, v]) => ({ ref: ref(k), v }))} fmtHour={clock} onRow={openRef} />
          </Card>
          <div className="grid">
            <Card className="c4" title="Abfragetypen">
              <div className="row" style={{ gap: 16, alignItems: 'center' }}>
                <Donut parts={qtParts} size={110} stroke={16} center={<div><b>{qt[0]?.[0] || '–'}</b><div className="dim" style={{ fontSize: 11 }}>häufigster</div></div>} />
                <Legend parts={qtParts} total={qtTot} />
              </div>
            </Card>
            <Card className="c4" title="Antwortcodes">
              <div className="row" style={{ gap: 16, alignItems: 'center' }}>
                <Donut parts={rcParts} size={110} stroke={16} center={<div><b>{pct((100 * (rc.find(([l]) => l === 'NOERROR')?.[1] || 0)) / Math.max(rcTot, 1), 0)}</b><div className="dim" style={{ fontSize: 11 }}>ok</div></div>} />
                <Legend parts={rcParts} total={rcTot} />
              </div>
            </Card>
            <Card className="c4" title="Verteilung der Antwortzeit">
              <Bars h={150} fmt={num} data={latData} a={{ color: 'var(--warn)', label: 'Anfragen' }} />
            </Card>
          </div>
          <div className="grid">
            <Card className="c6" title="Dauerabfrager" icon={<Repeat size={16} />} act={<span className="dim" style={{ fontSize: 12 }}>Gerät fragt dieselbe Domain immer wieder</span>}>
              <HBars color="var(--violet)" rows={st.pairs.slice(0, 12).map(([k, d, n]) => {
                const r = ref(k)
                return {
                  key: k + d, n, sub: every(n),
                  label: <span className={r.mac ? 'click' : ''} onClick={() => openRef(r)}><b>{r.label}</b> <span className="dim">→</span> <span className="mono">{d}</span></span>,
                }
              })} />
            </Card>
            <Card className="c6" title="Upstreams und Gründe">
              <HBars total={logQ} rows={[
                ...(st.upstreams || []).map(([u, n, ms]) => ({ key: u, label: <span className="mono">{upName(u)}</span>, n, sub: ms != null ? `Ø ${ms} ms` : 'sofort', color: u === 'cache' ? 'var(--ok)' : 'var(--accent)' })),
                ...st.reasons.filter(([r]) => r !== 'none').map(([r, n]) => ({ key: 'r' + r, label: REASONS[r] || r, n, color: ['blocklist', 'service', 'parental', 'safebrowsing'].includes(r) ? 'var(--bad)' : 'var(--text-3)' })),
              ]} />
              {st.nxdomain.length > 0 && (
                <>
                  <div className="dim" style={{ fontSize: 12, margin: '14px 0 6px' }}>Häufigste Domains ohne Antwort (NXDOMAIN)</div>
                  <DomainList rows={st.nxdomain.slice(0, 8)} onChanged={say} />
                </>
              )}
            </Card>
          </div>
        </>
      )}
      <Card title="Anfragen pro Stunde (AdGuard)" icon={<ShieldCheck size={16} />} act={<div className="legend"><span><i style={{ background: 'var(--violet)' }} />Anfragen</span><span><i style={{ background: 'var(--bad)' }} />Blockiert</span></div>}>
        <Bars h={180} fmt={num} data={hours} a={{ color: 'var(--violet)', label: 'Anfragen' }} b={{ color: 'var(--bad)', label: 'Blockiert' }} />
      </Card>
      <div className="row wrap" style={{ gap: 8 }}>
        <button className="btn sm" onClick={() => setShowHidden(!showHidden)}>
          {showHidden ? <Eye size={14} /> : <EyeOff size={14} />} Ausgeblendete Domains ({hidden.length})
        </button>
        <span className="dim" style={{ fontSize: 12.5 }}>Ausblenden entfernt eine Domain nur aus den Listen hier, gezählt wird sie weiter.</span>
      </div>
      {showHidden && (
        <Card title="Ausgeblendet">
          <div className="row wrap" style={{ gap: 6, marginBottom: 12 }}>
            {hidden.map((h) => (
              <span key={h} className="chip">{h}<button title="Wieder anzeigen" onClick={() => hideDomain(h, false)}>✕</button></span>
            ))}
            {!hidden.length && <span className="dim">Noch nichts ausgeblendet. Fahr über eine Domain und klick auf das Augen-Symbol.</span>}
          </div>
          <form className="row" onSubmit={async (e) => { e.preventDefault(); if (pattern.trim()) { await hideDomain(pattern.trim()); setPattern('') } }}>
            <input className="input grow mono" placeholder="domain.tld oder *.domain.tld (alle Subdomains)" value={pattern} onChange={(e) => setPattern(e.target.value)} />
            <button className="btn">Ausblenden</button>
          </form>
        </Card>
      )}
      <div className="grid">
        <Card className="c4" title="Top-Domains" flush><DomainList rows={(top?.domains || []).slice(0, 20)} onChanged={say} /></Card>
        <Card className="c4" title="Top blockiert" flush><DomainList rows={(top?.blocked || []).slice(0, 20)} bad onChanged={say} /></Card>
        <Card className="c4" title="Top-Clients" flush>
          <div className="list">{(top?.clients || []).slice(0, 20).map(([key, n, b]) => {
            const d = key.startsWith('ip:') ? byIp.get(key.slice(3)) : byMac.get(key)
            const label = ref(key).label
            return (
              <div key={key} className={'li' + (d ? ' click' : '')} onClick={() => d && openDevice(d.mac)}>
                {d && <DevIcon icon={d.icon || d.icon_auto} on={d.online} size={15} />}
                <div className="col grow" style={{ gap: 0 }}><b className="ell">{label}</b>{d && <span className="dim mono" style={{ fontSize: 11.5 }}>{d.ip}</span>}</div>
                <span className="num dim">{num(n)}</span>
                {b > 0 && <span className="num" style={{ color: 'var(--bad)', fontSize: 12, width: 48, textAlign: 'right' }}>{num(b)}</span>}
              </div>
            )
          })}</div>
        </Card>
      </div>
      </>}
      {(!flow || tab === 'settings') && <AdguardSettings toast={say} />}
      {toast && <div className="toast">{toast}</div>}
    </>
  )
}

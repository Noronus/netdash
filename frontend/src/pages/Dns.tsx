import React, { useState } from 'react'
import { Eye, EyeOff, ShieldCheck } from 'lucide-react'
import { Full, hideDomain } from '../api'
import { go, openDevice } from '../App'
import { Bars } from '../components/charts'
import DomainList from '../components/DomainList'
import AdguardSettings from '../components/AdguardSettings'
import DnsFlow, { DnsFeed } from '../components/DnsFlow'
import { DnsChain, DnsMetrics, DnsNodeDrawer, DnsPrivacy, DnsStations } from '../components/DnsPanels'
import type { NodeId } from '../components/dns-model'
import { Badge, Card, DevIcon, Seg, SrcError } from '../components/ui'
import { clock, num, pct, ms } from '../format'

type Tab = 'live' | 'stats' | 'privacy' | 'settings'
const TABS: [Tab, string][] = [['live', 'Live'], ['stats', 'Statistik'], ['privacy', 'Datenschutz'], ['settings', 'Einstellungen']]

export default function Dns({ full, section }: { full: Full; section?: string }) {
  const ag = full.adguard
  const top = full.dns_top
  const flow = full.dns_flow
  const tab: Tab = TABS.find(([id]) => id === section)?.[0] || (flow ? 'live' : 'stats')
  const [node, setNode] = useState<NodeId | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [pattern, setPattern] = useState('')
  const [toast, setToast] = useState('')
  const say = (m: string) => { setToast(m); setTimeout(() => setToast(''), 5000) }
  if (!ag && !flow) return <Card title="AdGuard"><SrcError src={full.sources.adguard} label="AdGuard" /><SrcError src={full.sources.dns_log} label="Abfrageprotokoll" /></Card>
  const now = Math.floor(Date.now() / 3600000) * 3600
  const hours = flow ? flow.hours.map((h) => ({ label: clock(h.t), a: h.q, b: h.b }))
    : (ag?.series_q || []).map((q, i, a) => ({ label: clock(now - (a.length - 1 - i) * 3600), a: q, b: ag?.series_b[i] || 0 }))
  const byMac = new Map(full.devices.map((d) => [d.mac, d]))
  const byIp = new Map<string, typeof full.devices[number]>()
  for (const d of full.devices) for (const ip of [...d.ipv4, ...d.ipv6]) byIp.set(ip, d)
  const nameOf = (q: { mac?: string | null; ip: string }) => (q.mac ? byMac.get(q.mac)?.name : undefined) || byIp.get(q.ip)?.name || (q.ip === '127.0.0.1' ? 'AdGuard-Host' : q.ip)
  const hidden = top?.hidden || []
  const queries = flow?.total ?? ag?.queries ?? 0
  const blocked = flow?.counts.blocked ?? ag?.blocked ?? 0
  return (
    <>
      {flow && <Seg value={tab} options={TABS} onChange={(value) => go('dns', value)} />}
      <SrcError src={full.sources.dns_log} label="Abfrageprotokoll" />
      <div className="grid dns-kpis">
        <Card className="c3" title="Anfragen (24 Std)"><div className="kpi"><div className="v">{num(queries)}</div><div className="s">{flow ? flow.qps.toLocaleString('de-DE') + ' Anfragen/s' : top ? num(top.unique) + ' verschiedene Domains' : ''}</div></div></Card>
        <Card className="c3" title="Blockiert"><div className="kpi"><div className="v" style={{ color: 'var(--bad)' }}>{num(blocked)}<small>{pct((100 * blocked) / Math.max(queries, 1), 1)}</small></div></div></Card>
        <Card className="c3" title="Antwortzeit"><div className="kpi"><div className="v">{ms(flow?.p50 ?? ag?.avg_ms).replace(' ms', '')}<small>ms {flow ? 'p50' : 'Ø'}</small></div>
          {flow && <div className="s"><span>p95 {ms(flow.p95)}</span><span>· Cache {pct(100 * flow.counts.cache / Math.max(1, queries), 1)}</span></div>}
        </div></Card>
        <Card className="c3" title="Schutz" act={ag && <Badge t={ag.protection ? 'ok' : 'warn'}>{ag.protection ? 'aktiv' : 'aus'}</Badge>}><div className="kpi"><div className="v" style={{ fontSize: 18 }}>AdGuard {ag?.version}</div>
          {flow && <div className="s">{flow.anonymized ? 'Anonymized DNSCrypt' : flow.upstreams.join(' · ') || '–'}{flow.special?.length ? ' · ' + flow.special.length + ' Sonderwege' : ''}{flow.win ? ' · Reserve ' + num(flow.win.counts.fallback || 0) + ' in ' + Math.max(1, Math.round(flow.win.s / 60)) + ' min' : ''}</div>}
        </div></Card>
      </div>
      {flow && tab === 'live' && <>
        <DnsFlow flow={flow} deviceCount={full.devices.filter((d) => d.online).length} onNode={setNode} />
        <div className="grid">
          <div className="c8 dns-feed-card"><DnsFeed flow={flow} onDevice={openDevice} nameOf={nameOf} /></div>
          <div className="c4"><DnsStations flow={flow} select={setNode} /></div>
        </div>
        <DnsChain flow={flow} />
      </>}
      {flow && tab === 'privacy' && <DnsPrivacy flow={flow} full={full} />}
      {node && flow && <DnsNodeDrawer flow={flow} node={node} close={() => setNode(null)} nameOf={nameOf} onDevice={(mac) => { setNode(null); openDevice(mac) }} />}
      {(!flow || tab === 'stats') && <>
      <Card title="Anfragen pro Stunde" icon={<ShieldCheck size={16} />} act={<div className="legend"><span><i style={{ background: 'var(--violet)' }} />Anfragen</span><span><i style={{ background: 'var(--bad)' }} />Blockiert</span></div>}>
        <Bars h={180} fmt={num} data={hours} a={{ color: 'var(--violet)', label: 'Anfragen' }} b={{ color: 'var(--bad)', label: 'Blockiert' }} />
      </Card>
      {flow && <DnsMetrics flow={flow} />}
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
            const label = d?.name || (key.startsWith('ip:') ? key.slice(3) : key)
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
      {flow && tab === 'settings' && <Card title="Upstreams">
        <dl className="kv"><dt>AdGuard</dt><dd>{flow.upstreams.join(' · ') || '–'}</dd>
          <dt>Reserve</dt><dd>{flow.fallback.join(' · ') || '–'}</dd><dt>Router</dt><dd>{flow.router.join(' → ') || '–'}</dd></dl>
      </Card>}
      {(!flow || tab === 'settings') && <AdguardSettings toast={say} readOnly={full.setup?.read_only} />}
      {toast && <div className="toast">{toast}</div>}
    </>
  )
}

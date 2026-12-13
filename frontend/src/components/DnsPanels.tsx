import React from 'react'
import { X } from 'lucide-react'
import { ms, num, pct } from '../format'
import { DnsFlowData, DnsQuery, KIND, NodeId, dnsNode, isSpecial, pathLabel, specialOf, stationQueries } from './dns-model'
import { QMark } from './DnsFlow'
import { Card, Dot } from './ui'

/* Station list and station drawer, after the panels of the home/openwrt-unraid branch. */

const clockS = (t: number) => new Date(t * 1000).toLocaleTimeString('en-GB')

export function DnsStations({ flow, select }: { flow: DnsFlowData; select: (id: NodeId) => void }) {
  return <Card title="Stations" flush>
    <div className="list">{flow.hops.map((hop) => (
      <button type="button" className="li station-row" key={hop.id} onClick={() => select(hop.id)}>
        <Dot t={hop.state} />
        <span className="col grow"><b>{dnsNode(hop.id, flow).name}</b><span className="dim">{hop.detail}</span></span>
        <span className="num">{ms(hop.ms)}</span>
      </button>
    ))}</div>
  </Card>
}

function StationLog({ node, flow, nameOf, onDevice }: { node: NodeId; flow: DnsFlowData; nameOf: (q: DnsQuery) => string; onDevice?: (mac: string) => void }) {
  const all = stationQueries(node, flow)
  const rows = all.slice(0, 60)
  return <Card title="Recent queries here" flush act={<span className="dim">{num(all.length)} of {num(flow.recent.length)}</span>}>
    <div className="list feed">
      {rows.map((q) => <div key={q.id} className={'li' + (q.mac && onDevice ? ' click' : '')} onClick={() => q.mac && onDevice?.(q.mac)}>
        <span className="dim num t">{clockS(q.t)}</span>
        <span className="dv ell" title={q.ip}>{nameOf(q)}</span>
        <span className="mono ell grow" title={q.domain + ' · ' + q.type}>{q.domain}</span>
        <span className="rs row gap6"><QMark kind={q.kind} /><span>{q.error ? 'DNS error' : KIND[q.kind].short}</span></span>
        <span className="dim ell pth hide-m" title={pathLabel(q, flow)}>{pathLabel(q, flow)}</span>
        <span className="num ms">{q.kind === 'blocked' ? '–' : ms(q.ms)}</span>
      </div>)}
      {!rows.length && <div className="empty">{node === 'internet' ? 'The resolver\'s queries to the nameservers are not in the AdGuard log. Shown here are the queries it made them for.' : 'No recent queries through this station.'}</div>}
    </div>
  </Card>
}

export function DnsNodeDrawer({ node, flow, close, nameOf, onDevice }: { node: NodeId; flow: DnsFlowData; close: () => void; nameOf: (q: DnsQuery) => string; onDevice?: (mac: string) => void }) {
  const n = dnsNode(node, flow)
  const hop = flow.hops.find((h) => h.id === node)
  const sp = isSpecial(node) ? specialOf(node, flow) : undefined
  const c = flow.counts
  const count = node === 'devices' || node === 'adguard' ? flow.total
    : node === 'resolver' || node === 'upstream' || node === 'internet' ? c.forwarded || 0
    : node === 'fallback' ? c.fallback || 0 : sp ? null : null
  return <>
    <div className="scrim" onClick={close} />
    <aside className="drawer" aria-label={n.name}>
      <div className="drawer-h"><div className="col grow"><b>{n.name}</b><span className="dim">{n.sub}</span></div>
        <button className="icon-btn" aria-label="Close details" onClick={close}><X size={18} /></button>
      </div>
      <div className="drawer-b">
        <Card title="Role"><p>{n.does}</p>{n.note && <p className="dim">{n.note}</p>}</Card>
        <Card title="Visible data"><dl className="kv"><dt>Home IP</dt><dd>{n.sees.ip}</dd><dt>Domain</dt><dd>{n.sees.dom}</dd><dt>Device</dt><dd>{n.sees.dev}</dd></dl></Card>
        <Card title="Observed in the query log">
          <dl className="kv"><dt>Median (10 min)</dt><dd>{ms(hop?.ms)}</dd>
            <dt>Share (24 h)</dt><dd>{count == null ? '–' : pct(100 * count / Math.max(1, flow.total), 1)}</dd>
            {sp && <><dt>Queries (10 min)</dt><dd>{num(sp.count)}</dd></>}
            {sp && sp.domains.length > 0 && <><dt>Domains</dt><dd className="mono" style={{ fontSize: 12 }}>{sp.domains.join(', ')}</dd></>}
            {hop?.detail && <><dt>{sp ? 'Type' : 'Upstream'}</dt><dd>{hop.detail}</dd></>}
            {(node === 'resolver' || node === 'upstream') && <><dt>p50 / p95</dt><dd>{ms(flow.upstreamP50)} / {ms(flow.upstreamP95)}</dd></>}
          </dl>
        </Card>
        <StationLog node={node} flow={flow} nameOf={nameOf} onDevice={onDevice} />
      </div>
    </aside>
  </>
}

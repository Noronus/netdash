import React from 'react'
import { Activity, ListFilter, Shield, X } from 'lucide-react'
import { Full } from '../api'
import { openDevice } from '../App'
import { bytes, clock, num, pct, ms } from '../format'
import { AreaChart } from './charts'
import { DnsFlowData, DnsQuery, KIND, dnsEdges, dnsNode, NodeId, pathLabel, specialOf, stationQueries } from './dns-model'
import { QMark } from './DnsFlow'
import { Badge, Card, Dot, Meter } from './ui'


export function DnsStations({ flow, select }: { flow: DnsFlowData; select: (id: NodeId) => void }) {
  return <Card title="Stationen" flush>
    <div className="list">{flow.hops.map((hop) => (
      <button type="button" className="li station-row" key={hop.id} onClick={() => select(hop.id)}>
        <Dot t={hop.state} />
        <span className="col grow"><b>{dnsNode(hop.id, flow).name}</b><span className="dim">{hop.detail}</span></span>
        <span className="num">{ms(hop.ms)}</span>
      </button>
    ))}</div>
  </Card>
}

const clockS = (t: number) => new Date(t * 1000).toLocaleTimeString('de-DE')

/** the last queries that ran through one station, live */
function StationLog({ node, flow, nameOf, onDevice }: { node: NodeId; flow: DnsFlowData; nameOf: (q: DnsQuery) => string; onDevice?: (mac: string) => void }) {
  const all = stationQueries(node, flow)
  const rows = all.slice(0, 60)
  const outside = node === 'plain' || (node === 'quad9' && !all.length && flow.dnscrypt)
  const via = (q: DnsQuery) => node === 'relay' ? q.relay || '–' : node === 'resolver' || node === 'internet' ? q.resolver || '–' : pathLabel(q, flow)
  return <Card title="Letzte Anfragen hier" flush act={<span className="dim">{num(all.length)} von {num(flow.recent.length)}</span>}>
    <div className="list feed">
      {rows.map((q) => <div key={q.id} className={'li' + (q.mac && onDevice ? ' click' : '')} onClick={() => q.mac && onDevice?.(q.mac)}>
        <span className="dim num t">{clockS(q.t)}</span>
        <span className="dv ell" title={q.ip}>{nameOf(q)}</span>
        <span className="mono ell grow" title={q.domain + ' · ' + q.type}>{q.domain}</span>
        <span className="rs row gap6"><QMark kind={q.kind} /><span>{q.error ? 'DNS-Fehler' : KIND[q.kind].short}</span></span>
        <span className="dim ell pth hide-m" title={via(q)}>{via(q)}</span>
        <span className="num ms">{q.kind === 'blocked' ? '–' : ms(q.ms)}</span>
      </div>)}
      {!rows.length && <div className="empty">{outside ? 'Diese Anfragen laufen außerhalb von AdGuard und stehen nicht im Abfrageprotokoll.' : 'Zuletzt keine Anfragen über diese Station.'}</div>}
    </div>
  </Card>
}

export function DnsNodeDrawer({ node, flow, close, nameOf, onDevice }: { node: NodeId; flow: DnsFlowData; close: () => void; nameOf: (q: DnsQuery) => string; onDevice?: (mac: string) => void }) {
  const n = dnsNode(node, flow)
  const hop = flow.hops.find((h) => h.id === n.hop)
  const sp = specialOf(node, flow)
  const count = node === 'devices' || node === 'adguard' ? flow.total
    : node === 'router' ? flow.routerQueries : node === 'nextdns' ? flow.counts.nextdns
    : node === 'quad9' ? flow.dnscrypt ? flow.upstreamFallback : flow.counts.forwarded
    : node === 'dnscrypt' ? flow.counts.forwarded : sp ? sp.count : null
  return <>
    <div className="scrim" onClick={close} />
    <aside className="drawer" aria-label={n.name}>
      <div className="drawer-h"><div className="col grow"><b>{n.name}</b><span className="dim">{n.sub}</span></div>
        <button className="icon-btn" aria-label="Details schließen" onClick={close}><X size={18} /></button>
      </div>
      <div className="drawer-b">
        <Card title="Aufgabe"><p>{n.does}</p>{n.note && <p className="dim">{n.note}</p>}</Card>
        <Card title="Sichtbare Daten"><dl className="kv"><dt>Heim-IP</dt><dd>{n.sees.ip}</dd><dt>Domain</dt><dd>{n.sees.dom}</dd><dt>Gerät</dt><dd>{n.sees.dev}</dd></dl></Card>
        <Card title="Beobachtet im Abfrageprotokoll">
          <dl className="kv"><dt>Median</dt><dd>{ms(hop?.ms)}</dd><dt>Anteil (24 Std)</dt><dd>{count == null ? '–' : pct(100 * count / Math.max(1, flow.total), 1)}</dd>
            {hop?.detail && <><dt>{sp ? 'Regel' : 'Upstream'}</dt><dd>{hop.detail}</dd></>}</dl>
        </Card>
        <StationLog node={node} flow={flow} nameOf={nameOf} onDevice={onDevice} />
      </div>
    </aside>
  </>
}

export function DnsMetrics({ flow }: { flow: DnsFlowData }) {
  const series = (key: 'hit50' | 'hit95' | 'miss50' | 'miss95', label: string, color: string) => ({
    label, color, data: flow.lat.flatMap((b) => b[key] == null ? [] : [[b.t, b[key]!] as [number, number]]),
  })
  const busiest = [...flow.hours].sort((a, b) => b.q - a.q)[0]
  return <div className="grid">
    <Card className="c8" title="Antwortzeit · Cache und Upstream" icon={<Activity size={16} />}>
      <AreaChart h={185} fmt={ms} series={[
        series('miss95', 'Upstream p95', 'var(--violet)'), series('miss50', 'Upstream p50', 'var(--accent)'),
        series('hit95', 'Cache p95', 'var(--up)'), series('hit50', 'Cache p50', 'var(--ok)'),
      ]} />
      <div className="row wrap gap6 dim"><span>Cache {ms(flow.cacheP50)} / {ms(flow.cacheP95)}</span><span>· Upstream {ms(flow.upstreamP50)} / {ms(flow.upstreamP95)}</span></div>
    </Card>
    <Card className="c4" title="Genutzte Upstreams" flush>
      <div className="list">{flow.routes.map((r) => <div className="li" key={r.resolver}>
        <div className="col grow"><b className="ell">{r.resolver}</b><Meter value={r.share} />
          {!!r.errors && <span className="bad">{num(r.errors)} Fehler</span>}</div>
        <div className="col num"><span>{pct(r.share, 1)}</span><span className="dim">{ms(r.ms)}</span></div>
      </div>)}</div>
    </Card>
    <Card className="c12" title="Abfragetypen" icon={<ListFilter size={16} />} act={busiest && <span>Spitze {clock(busiest.t)} · {num(busiest.q)}</span>}>
      <div className="row wrap gap6">{flow.types.map(([type, count]) => <Badge key={type}>{type} · {num(count)}</Badge>)}</div>
    </Card>
  </div>
}

export function DnsPrivacy({ flow, full }: { flow: DnsFlowData; full: Full }) {
  const nodes = [...new Set(dnsEdges(flow).flat())]
  const bypass = full.devices.filter((d) => d.dns_bypass || d.dns_unfiltered)
  return <div className="grid">
    <Card className="c7" title="Wer sieht was" icon={<Shield size={16} />}>
      <div className="tbl-wrap"><table className="pm"><thead><tr><th>Station</th><th>Heim-IP</th><th>Domain</th><th>Gerät</th></tr></thead>
        <tbody>{nodes.map((id) => { const node = dnsNode(id, flow); return <tr key={id}><td>{node.name}</td><td>{node.sees.ip}</td><td>{node.sees.dom}</td><td>{node.sees.dev}</td></tr> })}</tbody>
      </table></div>
    </Card>
    <Card className="c5" title="Datenschutz und Zustand">
      <div className="col" style={{ gap: 12 }}>
        {!!flow.plaintext.length && <div className="banner warn">Router · Klartext-Reserve {flow.plaintext.join(', ')}</div>}
        {!!flow.routerQueries && <div className="banner warn">{num(flow.routerQueries)} Anfragen über Router-IP · Gerät nicht zuordenbar</div>}
        <dl className="kv"><dt>Abfrageprotokoll</dt><dd>{flow.retention ?? '–'} · {bytes(flow.size)}</dd>
          <dt>Cache</dt><dd>{flow.cacheBytes != null ? bytes(flow.cacheBytes) : '–'} · Optimistisch {flow.optimistic == null ? '–' : flow.optimistic ? 'an' : 'aus'}</dd>
          <dt>Treffer</dt><dd>{pct(100 * flow.counts.cache / Math.max(1, flow.total), 1)}</dd></dl>
        {bypass.map((d) => <button className="btn wrap" key={d.mac} onClick={() => openDevice(d.mac)}>
          {d.name}{d.dns_unfiltered ? ' · AdGuard-Filter aus' : ''}{d.dns_bypass ? ' · Verdacht auf Private Relay' : ''}
        </button>)}
      </div>
    </Card>
    <div className="c12"><DnsGuard flow={flow} /></div>
  </div>
}

export function DnsMini({ flow }: { flow: DnsFlowData }) {
  return <>
    <div className="miniflow" aria-hidden="true"><i className="home" style={{ left: 5 }} /><i className="home" style={{ left: '33%' }} />
      <i style={{ left: '66%' }} /><i style={{ left: 'calc(100% - 5px)' }} /><b /><b /><b /></div>
    <div className="s"><span>{flow.anonymized ? 'DNSCrypt · Relay' : flow.dnscrypt ? 'DNSCrypt' : flow.upstreams[0] || 'AdGuard'}</span>
      {!!flow.win?.counts.fallback && <span>{num(flow.win.counts.fallback)} Reserve</span>}
      {!!flow.win?.router && <span>{num(flow.win.router)} über Router</span>}
      {flow.win && <span className="dim">· {Math.max(1, Math.round(flow.win.s / 60))} min</span>}</div>
  </>
}

const GUARD_TEXT: Record<string, [string, string]> = {
  'DNS-to-AdGuard-client': ['Fremd-DNS im client-Netz', 'umgeleitet zu AdGuard'],
  'DNS-to-AdGuard-guest': ['Fremd-DNS im Gastnetz', 'umgeleitet zu AdGuard'],
  'DNS-Block-DoT': ['DoT und DoQ (Port 853)', 'abgelehnt'],
  'DNS-Block-v6-out': ['DNS über IPv6 ins Internet', 'abgelehnt'],
  'DNS-Block-lan-out': ['DNS aus lan ins Internet', 'abgelehnt außer AdGuard'],
}

/** fw4 rules and the dnsmasq order on the Router, read-only */
export function DnsGuard({ flow }: { flow: DnsFlowData }) {
  const rules = flow.guard || []
  const reserve = flow.routerReserve
  return <Card title="Durchsetzung am Router" icon={<Shield size={16} />} flush>
    <div className="list">
      {rules.map((r) => {
        const [title, verb] = GUARD_TEXT[r.name] || [r.name, '']
        return <div className="li" key={r.name}><Dot t={r.missing ? 'bad' : 'ok'} />
          <div className="col grow" style={{ gap: 0 }}><b>{title}</b>
            <span className="dim">{r.missing ? 'Regel fehlt' : verb + ' · ' + num(r.packets) + ' Pakete'}</span></div></div>
      })}
      {reserve && <div className="li"><Dot t={reserve.encrypted === false || reserve.running === false ? 'warn' : 'ok'} />
        <div className="col grow" style={{ gap: 0 }}><b>Router-Reserve {reserve.encrypted ? 'verschlüsselt' : 'im Klartext'}</b>
          <span className="dim">{reserve.label}{reserve.detail !== reserve.label ? ' · ' + reserve.detail : ''}{reserve.running === false ? ' · läuft nicht' : ''}</span></div></div>}
      {!!flow.routerLocal?.length && <div className="li"><Dot t="ok" />
        <div className="col grow" style={{ gap: 0 }}><b>NXDOMAIN vom Router</b>
          <span className="dim mono" style={{ overflowWrap: 'anywhere' }}>{flow.routerLocal.join(' · ')}</span></div></div>}
      {!rules.length && !reserve && <div className="li dim">Keine Router-Daten.</div>}
    </div>
    {!!rules.length && <div className="dim" style={{ fontSize: 12, padding: '8px 16px 12px' }}>Zähler seit dem letzten Firewall-Neustart{flow.guardT ? ' · Stand ' + new Date(flow.guardT * 1000).toLocaleTimeString('de-DE') : ''}</div>}
  </Card>
}

const CRYPT_STATE: Record<string, [string, 'ok' | 'warn' | 'bad']> = {
  running: ['läuft', 'ok'], restarting: ['startet neu', 'warn'], exited: ['gestoppt', 'bad'], missing: ['fehlt', 'bad'], unknown: ['unbekannt', 'warn'],
}

/** the live upstream chain behind AdGuard: dnscrypt-proxy routes, AdGuard upstream statistics, router order */
export function DnsChain({ flow }: { flow: DnsFlowData }) {
  const c = flow.crypt
  const [label, tone]: [string, 'ok' | 'warn' | 'bad'] = c ? CRYPT_STATE[c.status] || [c.status, 'warn'] : ['–', 'warn']
  const since = c?.started && !c.started.startsWith('0001') ? new Date(c.started).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : null
  const steps = ['Geräte', 'AdGuard Home', ...(flow.dnscrypt ? ['dnscrypt-proxy', ...(flow.anonymized ? ['Relay', 'Resolver'] : ['Resolver'])] : flow.upstreams)]
  return <Card title="Upstream-Kette" icon={<Activity size={16} />} act={c && <Badge t={tone}>dnscrypt {label}</Badge>}>
    <div className="chain-steps">{steps.map((s, i) => <React.Fragment key={s}>{i > 0 && <span className="dim">→</span>}<span className="chip">{s}</span></React.Fragment>)}
      {!!flow.fallback.length && <span className="dim">· Reserve {flow.fallback.join(' · ')}</span>}</div>
    {c && !!c.servers.length && <div className="tbl-wrap"><table className="pm chain-tbl"><thead><tr><th>Resolver</th><th>Relay aktiv</th><th>Zweites Relay</th><th>RTT</th></tr></thead>
      <tbody>{c.servers.map((s) => <tr key={s.name}>
        <td><span className="row gap6"><Dot t={s.warn ? 'warn' : s.ok ? 'ok' : 'warn'} /><b>{s.name}</b>{s.name === c.fastest && <Badge t="ok">schnellster</Badge>}</span>
          {s.warn && <div className="dim" style={{ fontSize: 12 }}>{s.warn}</div>}</td>
        <td className="mono">{s.relay || '–'}</td>
        <td className="mono dim">{s.via.filter((v) => v !== s.relay).join(' · ') || '–'}</td>
        <td className="num">{s.rtt == null ? '–' : s.rtt + ' ms'}</td>
      </tr>)}</tbody></table></div>}
    {c?.error && <div className="banner warn">{c.error}</div>}
    <dl className="kv" style={{ marginTop: 12 }}>
      {c && <><dt>dnscrypt-proxy</dt><dd>{[c.version && 'v' + c.version, c.container && 'Container ' + c.container, since && 'seit ' + since,
        c.live != null && c.live + ' Resolver erreichbar'].filter(Boolean).join(' · ') || '–'}</dd>
        <dt>Auswahl</dt><dd>{c.lb === 'p2' ? 'p2 · zufällig unter den zwei schnellsten' : c.lb || '–'}{c.require?.length ? ' · Pflicht: ' + c.require.map((r) => r === 'dnssec' ? 'DNSSEC' : r === 'nolog' ? 'kein Log' : 'kein Filter').join(', ') : ''}</dd></>}
      {!!flow.agUpstreams?.length && <><dt>AdGuard-Statistik</dt><dd>{flow.agUpstreams.map((u) => `${u.name} ${num(u.count)}× · Ø ${ms(u.ms)}`).join(' · ')}</dd></>}
      {!!flow.router.length && <><dt>Router</dt><dd>{flow.router.join(' → ')}</dd></>}
    </dl>
    {!!c?.warnings?.length && <div className="col" style={{ gap: 4, marginTop: 10 }}>{c.warnings.slice(-3).map((w) => <span key={w.t + w.msg} className="dim" style={{ fontSize: 12 }}>
      <Badge t={w.level === 'WARNING' ? 'warn' : 'bad'}>{w.level}</Badge> {w.t.slice(11)} {w.msg}</span>)}</div>}
  </Card>
}

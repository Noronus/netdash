/** Model for the live DNS flow: outcome kinds, stations, layout, "who sees what". No React in here.
    Diagram and replay idea from the home/openwrt-unraid branch (DnsFlow), stations rebuilt for AdGuard Home on
    OPNsense: AdGuard -> local resolver (Unbound, recursive) -> nameservers, or AdGuard -> an external upstream. */

export type DnsKind = 'forwarded' | 'cache' | 'blocked' | 'local' | 'special' | 'fallback'
export type BaseNode = 'devices' | 'adguard' | 'resolver' | 'internet' | 'upstream' | 'fallback'
/** domain-specific or private-PTR upstreams of AdGuard get their own station: "sp:<host>" */
export type NodeId = BaseNode | `sp:${string}`

/** one query as the backend sends it (remote.py AdGuard.live_snapshot), newest first in DnsFlowData.recent */
export type DnsQuery = {
  id: number
  t: number             // unix seconds with milliseconds
  ip: string
  mac?: string | null
  domain: string
  type: string
  kind: DnsKind
  ms: number            // AdGuard "Elapsed"
  upstream?: string
  target?: string | null   // special: host of that upstream
  error?: boolean
}
export type DnsHop = { id: NodeId; state: 'ok' | 'warn' | 'bad'; ms: number | null; detail?: string }
export type DnsSpecial = { target: string; count: number; ms: number | null; ptr: boolean; domains: string[]; clients: string[]; private: boolean }
export type DnsWindow = { s: number; counts: Partial<Record<DnsKind, number>>; targets: Record<string, number>; ms: Record<string, number | null> }
export type DnsFlowData = {
  recent: DnsQuery[]
  counts: Partial<Record<DnsKind, number>>   // 24 h
  total: number
  win: DnsWindow
  qps: number
  p50: number | null
  p95: number | null
  upstreamP50: number | null
  upstreamP95: number | null
  upstreams: string[]
  fallback: string[]
  mode?: string | null
  localResolver: boolean
  resolverName?: string | null
  /** the local resolver forwards instead of resolving itself: where to, and whether a tunnel or TLS hides it */
  resolverForward?: { addrs: string[]; tls: boolean; via: string | null; tunnel: boolean } | null
  special: DnsSpecial[]
  hops: DnsHop[]
}

export const KINDS: DnsKind[] = ['forwarded', 'cache', 'blocked', 'local', 'special', 'fallback']
export const KIND: Record<DnsKind, { label: string; short: string; color: string }> = {
  forwarded: { label: 'Weitergeleitet', short: 'Upstream', color: '--accent' },
  cache: { label: 'Cache-Treffer', short: 'Cache', color: '--ok' },
  blocked: { label: 'Blockiert', short: 'Blockiert', color: '--bad' },
  local: { label: 'Lokal beantwortet', short: 'Lokal', color: '--violet' },
  special: { label: 'Sonderweg', short: 'Sonderweg', color: '--up' },
  fallback: { label: 'Reserve', short: 'Reserve', color: '--warn' },
}
export function legendKinds(flow: DnsFlowData): DnsKind[] {
  const seen = flow.win?.counts || {}
  return KINDS.filter((k) => k === 'forwarded' || k === 'cache' || k === 'blocked' || k === 'local' ||
    (k === 'special' && (!!flow.special.length || !!seen.special)) || (k === 'fallback' && (!!flow.fallback.length || !!seen.fallback)))
}

/** encrypted transport, judged from the upstream URL scheme */
export const sealedUrl = (u: string) => /^(tls|https|quic|sdns|h3):\/\//.test(u)
const hostOf = (u: string) => u.replace(/^[a-z0-9]+:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '')
const KNOWN: Record<string, string> = {
  '9.9.9.9': 'Quad9', '149.112.112.112': 'Quad9', 'dns.quad9.net': 'Quad9', '1.1.1.1': 'Cloudflare', '1.0.0.1': 'Cloudflare',
  'cloudflare-dns.com': 'Cloudflare', '8.8.8.8': 'Google', '8.8.4.4': 'Google', 'dns.google': 'Google',
  '10.64.0.1': 'Mullvad DNS', '194.242.2.2': 'Mullvad DNS', 'dns.mullvad.net': 'Mullvad DNS',
}
export const upstreamName = (u: string) => KNOWN[hostOf(u)] || hostOf(u)

export type See = { ip: string; dom: string; dev: string }
type NodeInfo = { name: string; short?: string; sub: string; does: string; sees: See; note?: string }

export const isSpecial = (id: NodeId): id is `sp:${string}` => id.startsWith('sp:')
export const specialOf = (id: NodeId, flow: DnsFlowData) => flow.special.find((s) => 'sp:' + s.target === id)

export function dnsNode(id: NodeId, flow: DnsFlowData): NodeInfo {
  const ups = flow.upstreams
  const sealed = ups.length > 0 && ups.every(sealedUrl)
  if (isSpecial(id)) {
    const sp = specialOf(id, flow)
    const name = upstreamName(id.slice(3))
    if (sp?.ptr) return {
      name, sub: 'Reverse-Lookups', sees: { ip: sp.private ? 'bleibt im Haus' : 'ja, statisch', dom: 'private IPs (PTR)', dev: 'nein' },
      does: `AdGuard fragt ${name} (${id.slice(3)}) nach den Namen privater Adressen (in-addr.arpa / ip6.arpa), weil „Private Reverse-DNS-Server“ an sind und kein eigener eingetragen ist. Dann nimmt AdGuard die DNS-Server des Systems.`,
      note: sp.private ? undefined : 'Ein öffentlicher Resolver kennt diese Namen nicht. Er erfährt nur, welche privaten Adressen im Heimnetz nachgeschlagen werden. Besser: den eigenen Resolver als privaten Reverse-DNS-Server in AdGuard eintragen.',
    }
    return {
      name, sub: sp?.domains[0] || 'eigene Regel', sees: { ip: sp?.private ? 'bleibt im Haus' : 'ja, statisch', dom: 'nur diese Domains', dev: 'nein' },
      does: `AdGuard schickt einzelne Anfragen an ${name} (${id.slice(3)}) statt an den Standard-Upstream${sp?.domains.length ? ': ' + sp.domains.join(', ') : ''}.`,
    }
  }
  const fwd = flow.localResolver ? flow.resolverForward : null
  const fwdName = fwd ? upstreamName(fwd.addrs[0]) : ''
  const fwdHidden = !!fwd && (fwd.tunnel || fwd.tls)
  if (fwd && id === 'resolver') return { name: flow.resolverName || 'Resolver', sub: 'Cache · weiter an ' + fwdName, sees: { ip: 'bleibt im Haus', dom: 'ja', dev: 'nein' },
    does: `${flow.resolverName || 'Der Resolver'} läuft auf der Firewall, hält einen eigenen Cache und reicht alles Übrige an ${fwdName} (${fwd.addrs.join(', ')}) weiter${fwd.tunnel ? ', durch den WireGuard-Tunnel ' + fwd.via : fwd.tls ? ' per DNS over TLS' : ''}.` }
  if (fwd && id === 'internet') return { name: fwdName, sub: fwd.tunnel ? 'durch WireGuard · ' + fwd.via : fwd.tls ? 'DNS over TLS' : 'Klartext',
    sees: { ip: fwd.tunnel ? 'nein, nur die VPN-Adresse' : 'ja, statisch', dom: 'ja', dev: 'nein' },
    does: `${fwdName} löst die Domains auf. Die Nameserver im Internet sehen ${fwd.tunnel ? 'die Adresse des VPN-Servers' : 'die Adresse dieses Dienstes'}, nicht deine.`,
    note: fwdHidden ? 'Der Provider sieht nur verschlüsselten Verkehr zu diesem Dienst: Zeitpunkt und Menge, keine Domain.' : 'Klartext: der Provider kann jede Domain mitlesen.' }
  switch (id) {
    case 'devices': return { name: 'Geräte', sub: 'Heimnetz', sees: { ip: 'eigene', dom: 'eigene', dev: 'ja' },
      does: 'Per DHCP bekommen die Geräte AdGuard als DNS-Server. Was nicht über AdGuard läuft (feste DNS-Server, DoH im Browser), erscheint hier nicht.' }
    case 'adguard': return { name: 'AdGuard Home', short: 'AdGuard', sub: 'Filter · Cache', sees: { ip: 'bleibt im Haus', dom: 'ja', dev: 'ja' },
      does: 'Blockiert Werbung und Tracker, beantwortet Wiederholungen aus dem Cache und eigene Namen (Rewrites) selbst und reicht den Rest an den Upstream weiter.',
      note: 'Das Abfrageprotokoll liegt nur zu Hause.' }
    case 'resolver': return { name: flow.resolverName || 'Resolver', sub: 'rekursiv · ' + (ups.join(', ') || 'lokal'), sees: { ip: 'bleibt im Haus', dom: 'ja', dev: 'nein' },
      does: `${flow.resolverName || 'Der Resolver'} läuft auf der Firewall und löst jede Domain selbst auf: von den Root-Servern über die TLD bis zum zuständigen Nameserver. Kein fremder Resolver sieht alle Anfragen.`,
      note: 'Er hat einen eigenen Cache. Die Zeit hier ist, was AdGuard für die Antwort misst.' }
    case 'internet': return { name: 'Nameserver', sub: 'Root · TLD · Domain', sees: { ip: 'ja, statisch', dom: 'den Teil, für den er zuständig ist', dev: 'nein' },
      does: 'Root-, TLD- und Domain-Nameserver beantworten die rekursiven Fragen des Resolvers. Mit QNAME-Minimierung erfährt jeder nur den Teil der Domain, den er braucht.',
      note: 'Diese Anfragen gehen im Klartext über Port 53. Der Provider kann die Domains mitlesen, DNSSEC schützt nur vor gefälschten Antworten.' }
    case 'upstream': return { name: ups.length === 1 ? upstreamName(ups[0]) : 'Upstreams', sub: (sealed ? 'verschlüsselt' : 'Klartext') + (ups.length > 1 ? ' · ' + ups.length + ' Server' : ''),
      sees: { ip: 'ja, statisch', dom: 'ja', dev: 'nein' }, does: `AdGuard leitet alles ohne Cache-Treffer und Filterentscheidung weiter an: ${ups.join(', ') || '–'}${flow.mode ? ' (Modus ' + flow.mode + ')' : ''}.`,
      note: sealed ? 'Verschlüsselt: der Provider sieht nur, dass DNS-Verkehr zu diesem Dienst läuft.' : 'Klartext: der Provider kann jede Domain mitlesen.' }
    case 'fallback': return { name: flow.fallback.length === 1 ? upstreamName(flow.fallback[0]) : 'Reserve', sub: 'Fallback', sees: { ip: 'ja, statisch', dom: 'ja', dev: 'nein' },
      does: `Springt ein, wenn der Standard-Upstream nicht antwortet: ${flow.fallback.join(', ')}.` }
  }
}

export type Edge = [NodeId, NodeId]
/** encrypted on the wire */
export function edgeSealed(a: NodeId, b: NodeId, flow: DnsFlowData) {
  if (a === 'resolver' && b === 'internet') return !!flow.resolverForward && (flow.resolverForward.tunnel || flow.resolverForward.tls)
  if (b === 'upstream') return flow.upstreams.length > 0 && flow.upstreams.every(sealedUrl)
  if (b === 'fallback') return flow.fallback.length > 0 && flow.fallback.every(sealedUrl)
  return false
}

export function dnsEdges(flow: DnsFlowData): Edge[] {
  const edges: Edge[] = [['devices', 'adguard']]
  if (flow.localResolver) edges.push(['adguard', 'resolver'], ['resolver', 'internet'])
  else edges.push(['adguard', 'upstream'])
  if (flow.fallback.length) edges.push(['adguard', 'fallback'])
  for (const s of flow.special) edges.push(['adguard', `sp:${s.target}`])
  return edges
}

export function queryRoute(q: DnsQuery, flow: DnsFlowData, nodes: Set<NodeId>): NodeId[] | null {
  const r: NodeId[] = ['devices', 'adguard']
  if (q.kind === 'blocked' || q.kind === 'cache' || q.kind === 'local') return r
  if (q.kind === 'forwarded') return flow.localResolver ? [...r, 'resolver', 'internet'] : nodes.has('upstream') ? [...r, 'upstream'] : r
  if (q.kind === 'fallback') return nodes.has('fallback') ? [...r, 'fallback'] : null
  if (q.kind === 'special' && q.target) return nodes.has(`sp:${q.target}`) ? [...r, `sp:${q.target}`] : null
  return null
}

/** where the home network ends: the zone split runs between these two stations */
export function splitPair(flow: DnsFlowData): [NodeId, NodeId] {
  return flow.localResolver ? ['resolver', 'internet'] : ['adguard', 'upstream']
}

/** rows of the wide layout: specials above the main line, the fallback below; only rows in use take space */
export function wideRows(nodes: NodeId[]): { top: boolean; bottom: boolean; n: number } {
  const top = nodes.some(isSpecial), bottom = nodes.includes('fallback')
  return { top, bottom, n: 1 + (top ? 1 : 0) + (bottom ? 1 : 0) }
}

/** stage height in px: wide grows by rows, tall by the stations in the column */
export function stageHeight(nodes: NodeId[], tall: boolean): number {
  if (tall) return 120 + 130 * (nodes.filter((id) => id !== 'fallback' && !isSpecial(id)).length) + (nodes.some(isSpecial) || nodes.includes('fallback') ? 40 : 0)
  return 70 + 130 * wideRows(nodes).n
}

/** node centres as fractions of the stage; "tall" is used below 760 px stage width */
export function layout(nodes: NodeId[], tall: boolean, flow: DnsFlowData): Record<string, [number, number]> {
  const lr = flow.localResolver
  const sp = nodes.filter(isSpecial)
  const home = sp.filter((id) => specialOf(id, flow)?.private), out = sp.filter((id) => !specialOf(id, flow)?.private)
  if (tall) {
    // main chain top to bottom, side stations next to the step they branch off
    const chain = nodes.filter((id) => id !== 'fallback' && !isSpecial(id))
    const P: Record<string, [number, number]> = {}
    const top = 0.5 / (chain.length + .3)
    chain.forEach((id, i) => { P[id] = [.5, top + i * ((1 - 2 * top) / Math.max(1, chain.length - 1))] })
    const below = P[lr ? 'resolver' : 'upstream'] || P.adguard
    if (nodes.includes('fallback')) P.fallback = [.18, below[1]]
    home.forEach((id, i) => { P[id] = [.18, P.adguard[1] + .12 * (i + 1)] })
    const outRow = P[lr ? 'internet' : 'upstream'] || below
    out.forEach((id, i) => { P[id] = [.82, outRow[1] - .1 * i] })
    return P
  }
  // even rows: margin for the zone labels at the top, the rest shared
  const r = wideRows(nodes), H = stageHeight(nodes, false)
  const y0 = 30 / H, step = (1 - y0 - 12 / H) / r.n
  const yTop = y0 + step * .5, yMain = y0 + step * ((r.top ? 1 : 0) + .5), yBottom = y0 + step * (r.n - .5)
  const P: Record<string, [number, number]> = {
    devices: [.09, yMain], adguard: [.33, yMain], resolver: [.56, yMain], internet: [.87, yMain], upstream: [.72, yMain],
    fallback: [lr ? .56 : .72, yBottom],
  }
  home.forEach((id, i) => { P[id] = [.33 + (i - (home.length - 1) / 2) * .16, yTop] })
  out.forEach((id, i) => { P[id] = [lr ? .87 - i * .15 : .9 - i * .15, yTop] })
  return P
}

export type Level = 'none' | 'meta' | 'content' | 'full'
export const LEVEL: Record<Level, [string, 'warn' | 'acc' | 'bad' | undefined]> = {
  none: ['sieht nichts', undefined], meta: ['nur Metadaten', 'warn'], content: ['Inhalt, keine Heim-IP', 'acc'], full: ['Inhalt + Heim-IP', 'bad'],
}
export type Persp = 'off' | 'isp' | 'ns'
type View = { label: string; viewer?: NodeId; nodes: Partial<Record<string, Level>>; edges: Record<string, Level>; text: string }

/** "who sees what" depends on the chain: computed from the flow instead of a fixed table */
export function perspective(p: Persp, flow: DnsFlowData): View {
  if (p === 'off') return { label: 'Ablauf', nodes: {}, edges: {}, text: '' }
  const out = flow.special.filter((s) => !s.private)
  if (p === 'isp') {
    const nodes: Record<string, Level> = {}, edges: Record<string, Level> = {}
    const fs = edgeSealed('resolver', 'internet', flow)
    if (flow.localResolver) { nodes.internet = fs ? 'meta' : 'full'; edges['resolver-internet'] = fs ? 'meta' : 'full' }
    else { const s = edgeSealed('adguard', 'upstream', flow); nodes.upstream = s ? 'meta' : 'full'; edges['adguard-upstream'] = s ? 'meta' : 'full' }
    if (flow.fallback.length) { const s = edgeSealed('adguard', 'fallback', flow); nodes.fallback = s ? 'meta' : 'full'; edges['adguard-fallback'] = s ? 'meta' : 'full' }
    for (const s of out) { nodes['sp:' + s.target] = 'full'; edges['adguard-sp:' + s.target] = 'full' }
    return { label: 'Provider', nodes, edges, text: flow.localResolver && fs
      ? `Die DNS-Anfragen verlassen das Haus nur verschlüsselt (${flow.resolverForward?.tunnel ? 'WireGuard-Tunnel zu ' : 'DNS over TLS zu '}${upstreamName(flow.resolverForward!.addrs[0])}). Der Provider sieht Zeitpunkt und Menge, keine Domain. Weiter sichtbar bleiben die Ziel-IPs und meist der Servername (SNI) der eigentlichen Verbindungen.`
      : flow.localResolver
      ? 'Der Resolver fragt die Nameserver im Klartext. Der Provider sieht dabei jede Domain, die nicht im Cache liegt, und die Heim-IP. Er sieht nicht, welches Gerät gefragt hat. Abhilfe wäre DNS over TLS zu einem Resolver, dem man vertraut. Dann sieht dieser Dienst die Domains statt des Providers.'
      : edgeSealed('adguard', 'upstream', flow)
        ? 'Die Anfragen an den Upstream sind verschlüsselt. Der Provider sieht Zeitpunkt und Menge, keine Domain. Die eigentlichen Verbindungen danach verraten ihm aber meist den Servernamen (SNI).'
        : 'Die Anfragen an den Upstream gehen im Klartext. Der Provider kann jede Domain mitlesen.' }
  }
  const nodes: Record<string, Level> = {}, edges: Record<string, Level> = {}
  const fwd = flow.localResolver ? flow.resolverForward : null
  if (fwd) {
    const lv: Level = fwd.tunnel ? 'content' : 'full'
    nodes.internet = lv; edges['resolver-internet'] = lv
    for (const s of out) { nodes['sp:' + s.target] = 'full'; edges['adguard-sp:' + s.target] = 'full' }
    return { label: upstreamName(fwd.addrs[0]), viewer: 'internet', nodes, edges, text: fwd.tunnel
      ? `${upstreamName(fwd.addrs[0])} sieht jede Domain, die nicht im Cache liegt, aber nicht deine Heim-IP: die Anfragen kommen durch den Tunnel. Zuordnen könnte er sie nur über das VPN-Konto. Die Nameserver im Internet sehen die Adresse des VPN-Servers.`
      : `${upstreamName(fwd.addrs[0])} sieht jede Domain, die nicht im Cache liegt, zusammen mit deiner Heim-IP.` }
  }
  if (flow.localResolver) { nodes.internet = 'full'; edges['resolver-internet'] = 'full' }
  else { nodes.upstream = 'full'; edges['adguard-upstream'] = 'full' }
  for (const s of out) { nodes['sp:' + s.target] = 'full'; edges['adguard-sp:' + s.target] = 'full' }
  return { label: flow.localResolver ? 'Nameserver' : 'Upstream', viewer: flow.localResolver ? 'internet' : 'upstream', nodes, edges,
    text: flow.localResolver
      ? 'Jeder Nameserver sieht die Heim-IP und den Teil der Domain, für den er zuständig ist. Kein einzelner Dienst sieht alle Anfragen. Das ist der Vorteil eines eigenen rekursiven Resolvers.'
      : 'Der Upstream sieht jede weitergeleitete Domain zusammen mit der Heim-IP, aber nicht das Gerät. Die Anfragen aus dem Cache sieht er nicht.' }
}

/** SVG path between two node centres (pixels): straight on the main line, soft curves for the branches */
export function edgePath(a: NodeId, b: NodeId, pa: [number, number], pb: [number, number], tall: boolean): string {
  const [x1, y1] = pa, [x2, y2] = pb, dx = x2 - x1, dy = y2 - y1
  if (Math.abs(dx) < 2 || Math.abs(dy) < 2) return `M${x1} ${y1} L${x2} ${y2}`
  if (tall) return `M${x1} ${y1} C${x1} ${y1 + dy * .55} ${x2} ${y1 + dy * .45} ${x2} ${y2}`
  if (a === 'adguard') return `M${x1} ${y1} C${x1 + dx * .15} ${y1 + dy * .9} ${x2 - dx * .55} ${y2} ${x2} ${y2}`
  return `M${x1} ${y1} C${x1 + dx * .5} ${y1} ${x2 - dx * .5} ${y2} ${x2} ${y2}`
}

export function pathLabel(q: DnsQuery, flow?: DnsFlowData): string {
  if (q.kind === 'blocked') return 'AdGuard'
  if (q.kind === 'cache') return 'AdGuard-Cache'
  if (q.kind === 'local') return 'AdGuard · Rewrite / eigener Name'
  if (q.kind === 'special') return upstreamName(q.target || q.upstream || 'Sonderweg') + (q.domain.endsWith('.arpa') ? ' · PTR' : '')
  if (q.kind === 'fallback') return 'Reserve ' + upstreamName(q.upstream || '')
  if (flow?.localResolver && flow.resolverForward) return (flow.resolverName || 'Resolver') + ' → ' + upstreamName(flow.resolverForward.addrs[0])
  return flow?.localResolver ? (flow.resolverName || 'Resolver') + ' → Nameserver' : upstreamName(q.upstream || 'Upstream')
}

export function stationQueries(id: NodeId, flow: DnsFlowData): DnsQuery[] {
  const nodes = new Set(dnsEdges(flow).flat())
  return flow.recent.filter((q) => queryRoute(q, flow, nodes)?.includes(id))
}

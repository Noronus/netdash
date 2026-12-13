/** Model for the DNS flow: outcome kinds, stations, layout, "who sees what". No React in here. */

export type DnsKind = 'forwarded' | 'cache' | 'blocked' | 'local' | 'special' | 'fallback' | 'nextdns'
export type BaseNode = 'devices' | 'adguard' | 'dnscrypt' | 'relay' | 'resolver' | 'internet' | 'nextdns' | 'quad9' | 'router' | 'plain'
/** domain-specific upstreams of AdGuard that end in a LAN container get their own station: "sp:<ip>" */
export type NodeId = BaseNode | `sp:${string}` | `exit:${string}`
export type HopId = 'adguard' | 'dnscrypt' | 'relay' | 'resolver' | 'nextdns' | 'quad9' | 'router' | `sp:${string}`

/** one query as the backend sends it (home_dns.py HomeAdGuard.event), newest first in DnsFlowData.recent */
export type DnsQuery = {
  id: number            // running number, used to tell new entries from known ones
  t: number             // unix seconds, with fraction
  ip: string
  mac?: string | null   // device key if the IP is known, like everywhere else in netdash
  domain: string
  type: string          // A, AAAA, HTTPS ...
  kind: DnsKind
  ms: number            // AdGuard "Elapsed" in ms
  resolver?: string | null  // forwarded only: dnscrypt-proxy server name
  relay?: string | null     // forwarded only: relay of that route
  upstream?: string
  target?: string       // special: host of the domain-specific upstream; local: LAN proxy a $dnsrewrite rule points at
  rule?: boolean        // local only: answered by a $dnsrewrite rule (not the rewrites list)
  viaRouter?: boolean
  error?: boolean
}
export type DnsHop = { id: HopId; state: 'ok' | 'warn' | 'bad'; ms: number | null; detail?: string; hist?: ('ok' | 'warn' | 'bad')[] }
export type DnsRoute = { resolver: string; relay: string; share: number; ms: number | null; errors?: number; count?: number }
export type DnsCryptServer = { name: string; rtt: number | null; relay: string | null; via: string[]; ok: boolean; proto?: string | null; warn?: string | null; checked?: string | null }
export type DnsCrypt = {
  container?: string; status: string; started?: string | null; restarts?: number | null; image?: string | null; version?: string | null
  fastest?: string | null; live?: number | null; servers: DnsCryptServer[]; warnings?: { t: string; level: string; msg: string }[]
  lb?: string | null; require?: string[] | null; listen?: string[] | null; error?: string
}
export type DnsRouterServer = { server: string; label: string; detail: string; encrypted: boolean | null; running: boolean | null }
export type DnsGuardRule = { name: string; packets: number | null; bytes: number | null; missing?: boolean }
export type DnsLat = { t: number; hit50: number | null; hit95: number | null; miss50: number | null; miss95: number | null }
/** a "[/domain/]upstream" line in AdGuard, merged per upstream host */
/** where a rewrite proxy leaves the house: its VPN container, provider and country */
export type DnsExit = { provider: string; country: string | null; city: string | null; via: string; ok: boolean }
/** rewrite: not an upstream line but a $dnsrewrite rule, AdGuard answers with the address of a LAN proxy */
export type DnsSpecial = { target: string; upstream: string; domains: string[]; clients: string[]; router: boolean; name: string; running: boolean | null; ms: number | null; count: number; rewrite?: boolean; exit?: DnsExit | null }
/** the last few minutes of the query log, the source of all live rates in the diagram */
export type DnsWindow = { s: number; counts: Record<DnsKind, number>; targets: Record<string, number>; router: number; ms: Record<string, number | null> }
export type DnsFlowData = {
  anonymized: boolean                 // default upstream is dnscrypt-proxy with relay routes
  dnscrypt: boolean
  recent: DnsQuery[]                  // last ~300
  counts: Record<DnsKind, number>     // 24 h
  lat: DnsLat[]                       // 30-min buckets, oldest first
  hops: DnsHop[]
  routes: DnsRoute[]
  qps: number
  rev: number
  total: number
  p50: number | null
  p95: number | null
  cacheP50: number | null
  cacheP95: number | null
  upstreamP50: number | null
  upstreamP95: number | null
  types: [string, number][]
  hours: { t: number; q: number; b: number }[]
  routerQueries: number
  upstreamFallback: number
  router: string[]
  plaintext: string[]
  size: number
  nextdns: boolean
  upstreams: string[]
  fallback: string[]
  special?: DnsSpecial[]
  rewrites?: { hosts: number; rules: number } | null
  win?: DnsWindow
  cacheBytes: number | null
  optimistic: boolean | null
  retention: string | number | null
  crypt?: DnsCrypt | null              // dnscrypt-proxy container and its live routes (docker logs on Unraid)
  routerChain?: DnsRouterServer[]       // dnsmasq upstream order on the Router
  routerLocal?: string[]                // domains dnsmasq answers locally with NXDOMAIN
  routerReserve?: DnsRouterServer | null
  guard?: DnsGuardRule[] | null         // fw4 counters since the last firewall reload
  guardT?: number | null
  agUpstreams?: { name: string; count: number; ms: number | null }[]   // AdGuard statistics API
}

export const KINDS: DnsKind[] = ['forwarded', 'cache', 'blocked', 'local', 'special', 'fallback', 'nextdns']
export const KIND: Record<DnsKind, { label: string; short: string; color: string }> = {
  forwarded: { label: 'Verschlüsselt weitergeleitet', short: 'DNSCrypt', color: '--accent' },
  cache: { label: 'Cache-Treffer', short: 'Cache', color: '--ok' },
  blocked: { label: 'Blockiert', short: 'Blockiert', color: '--bad' },
  local: { label: 'Lokal beantwortet', short: 'Lokal', color: '--violet' },
  special: { label: 'Sonderweg', short: 'Sonderweg', color: '--up' },
  fallback: { label: 'Reserve (Quad9)', short: 'Reserve', color: '--warn' },
  nextdns: { label: 'NextDNS', short: 'NextDNS', color: '--text-2' },
}
/** kinds worth a legend entry: the core four always, the rest only while configured or seen */
export function legendKinds(flow: DnsFlowData): DnsKind[] {
  const seen = flow.win?.counts
  return KINDS.filter((k) => k === 'forwarded' || k === 'cache' || k === 'blocked' || k === 'local' ||
    (k === 'special' && !!flow.special?.length) || (k === 'fallback' && (!!flow.fallback.length || !!seen?.fallback)) ||
    (k === 'nextdns' && (flow.nextdns || !!seen?.nextdns)))
}

export type See = { ip: string; dom: string; dev: string }
type NodeInfo = { name: string; short?: string; sub: string; hop?: HopId; does: string; sees: See; note?: string }
export const NODES: Record<BaseNode | 'doh', NodeInfo> = {
  devices: { name: 'Geräte', sub: 'Heimnetz', does: 'Per DHCP bekommen alle Geräte AdGuard (192.168.1.11) als ersten und den Router als zweiten DNS-Server. Fremde DNS-Server im client- und Gastnetz leitet der Router auf AdGuard um.', sees: { ip: 'eigene', dom: 'eigene', dev: 'ja' } },
  adguard: { name: 'AdGuard Home', short: 'AdGuard', sub: 'Filter · Cache', hop: 'adguard', does: 'Blockiert Werbung und Tracker, beantwortet Wiederholungen aus dem Cache, eigene Hostnamen und Rewrite-Regeln selbst und wählt je Gerät und Domain den Upstream.', sees: { ip: 'bleibt im Haus', dom: 'ja', dev: 'ja' }, note: 'Das Log liegt nur zu Hause.' },
  dnscrypt: { name: 'dnscrypt-proxy', short: 'dnscrypt', sub: 'Anonymized DNSCrypt', hop: 'dnscrypt', does: 'Verschlüsselt jede Anfrage für den Ziel-Resolver und schickt sie über ein Relay eines anderen Betreibers (Anonymized DNSCrypt). Kein eigener Cache, das macht AdGuard.', sees: { ip: 'bleibt im Haus', dom: 'ja', dev: 'nein' } },
  relay: { name: 'Relays', sub: 'Betreiber A', hop: 'relay', does: 'Reicht das verschlüsselte Paket an den Resolver weiter und die Antwort zurück.', sees: { ip: 'ja, statisch', dom: 'nein', dev: 'nein' }, note: 'Kennt Zeitpunkt, Paketgröße und Ziel-Resolver, aber keinen Inhalt.' },
  resolver: { name: 'Resolver', sub: 'Betreiber B', hop: 'resolver', does: 'Löst die Domain auf, prüft DNSSEC und antwortet verschlüsselt. Nur Resolver ohne Log und ohne Filter.', sees: { ip: 'nein', dom: 'ja', dev: 'nein' }, note: 'Als Absender sieht er nur die IP des Relays.' },
  internet: { name: 'Nameserver', sub: 'der Domain', does: 'Der Resolver fragt die zuständigen Nameserver bei Bedarf. Diese Abfragen erscheinen nicht im AdGuard-Abfrageprotokoll.', sees: { ip: 'des Resolvers', dom: 'ja', dev: 'nein' } },
  nextdns: { name: 'NextDNS', sub: 'eigene Geräte-Regel', hop: 'nextdns', does: 'Sonderweg für einzelne Geräte: AdGuard reicht ihre Anfragen an das NextDNS-Profil weiter.', sees: { ip: 'ja, statisch', dom: 'ja', dev: 'nein' }, note: 'NextDNS kann diese Geräte dauerhaft dem Haushalt zuordnen.' },
  quad9: { name: 'Quad9 DoH', short: 'Quad9', sub: 'nur Reserve', hop: 'quad9', does: 'Springt ein, wenn dnscrypt-proxy nicht antwortet (AdGuard-Fallback). Verschlüsselt per DoH.', sees: { ip: 'ja, statisch', dom: 'ja', dev: 'nein' }, note: 'Jede Reserve-Anfrage verknüpft Domain und Heim-IP. Deshalb wird sie gezählt.' },
  router: { name: 'Router', sub: 'dnsmasq · DNAT', hop: 'router', does: 'Zweiter DNS-Server per DHCP: dnsmasq fragt zuerst AdGuard, erst wenn AdGuard schweigt die verschlüsselte Router-Reserve. Die Firewall lenkt fremdes DNS auf AdGuard um und sperrt DoT und DNS ins Internet.', sees: { ip: 'bleibt im Haus', dom: 'ja', dev: 'ja' }, note: 'AdGuard sieht bei weitergeleiteten Anfragen die Router-IP.' },
  plain: { name: 'Router-Reserve', sub: 'Klartext-DNS', does: 'Wenn der Router seinen Klartext-Upstream nutzt, läuft die Anfrage außerhalb von AdGuard.', sees: { ip: 'ja, statisch', dom: 'ja', dev: 'nein' } },
  doh: { name: 'Router-Reserve', sub: 'DoH', does: 'Antwortet AdGuard nicht, fragt dnsmasq auf dem Router über https-dns-proxy verschlüsselt per DoH. Diese Anfragen laufen außerhalb von AdGuard.', sees: { ip: 'ja, statisch', dom: 'ja', dev: 'nein' }, note: 'Nur Reserve. Der DoH-Anbieter sieht Domain und Heim-IP, der Provider nur verschlüsselte Pakete.' },
}

export const isSpecial = (id: NodeId): id is `sp:${string}` => id.startsWith('sp:')
export const isExit = (id: NodeId): id is `exit:${string}` => id.startsWith('exit:')
/** the special route behind a "sp:" or "exit:" station */
export const specialOf = (id: NodeId, flow: DnsFlowData) => flow.special?.find((s) => 'sp:' + s.target === id || 'exit:' + s.target === id)
const COUNTRY: Record<string, string> = { Albania: 'Albanien', Germany: 'Deutschland', Netherlands: 'Niederlande', Sweden: 'Schweden', Switzerland: 'Schweiz', Austria: 'Österreich' }
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
export const exitPlace = (e: DnsExit) => (e.country && (COUNTRY[e.country] || e.country)) || e.city || 'VPN'
export const exitName = (e: DnsExit) => cap(e.provider) + ' · ' + exitPlace(e)
const SHARED_DOH = (flow: DnsFlowData) => !!flow.routerReserve?.encrypted && flow.fallback.includes(flow.routerReserve.detail)
const short = (d: string[]) => d.length ? d[0] + (d.length > 1 ? ' +' + (d.length - 1) : '') : ''

export function dnsNode(id: NodeId, flow: DnsFlowData): NodeInfo {
  if (isExit(id)) {
    const sp = specialOf(id, flow), e = sp?.exit
    const place = e ? exitPlace(e) : '?'
    return { name: e ? exitName(e) : id.slice(5), short: e ? exitPlace(e) : undefined, sub: 'VPN-Ausgang', hop: `sp:${id.slice(5)}`, sees: { ip: 'ja, statisch', dom: 'nur Servername (SNI)', dev: 'nein' },
      does: `${sp?.name || 'Der Proxy'} schickt die Verbindungen zu ${sp?.domains.join(', ') || 'diesen Namen'} durch den WireGuard-Tunnel von ${e?.via || 'dem VPN-Container'}. Sie erreichen das offene Internet erst am Ausgang in ${place}, der Zielserver sieht dessen IP statt der Heim-IP.`,
      note: 'Kein DNS-Server: hier läuft die Verbindung nach der DNS-Antwort. Der VPN-Anbieter kennt Heim-IP und Servername, der Inhalt bleibt TLS-verschlüsselt. Fällt der Tunnel aus, laden diese Seiten nicht (kein Rückfall auf die Heim-IP).' }
  }
  if (isSpecial(id) && specialOf(id, flow)?.rewrite) {
    const sp = specialOf(id, flow)!
    return { name: sp.name, sub: short(sp.domains), hop: id, sees: { ip: 'bleibt im Haus', dom: 'nur Servername (SNI)', dev: 'ja' },
      does: `AdGuard beantwortet ${sp.domains.join(', ')} für ${sp.clients.join(', ')} selbst mit ${sp.target} (Rewrite-Regel). Dort nimmt ${sp.name} die Verbindung an und reicht den TLS-Strom unverändert weiter${sp.exit ? ' über ' + exitName(sp.exit) : ''}.`,
      note: 'Die DNS-Anfrage endet bei AdGuard. Die Marke läuft weiter, weil die Verbindung danach diesen Weg nimmt.' }
  }
  if (isSpecial(id)) {
    const sp = flow.special?.find((s) => 'sp:' + s.target === id)
    const name = sp?.name || id.slice(3)
    return { name, sub: short(sp?.domains || []), hop: id, sees: { ip: 'bleibt im Haus', dom: 'nur diese Domains', dev: 'ja' },
      does: `AdGuard schickt ${sp?.domains.join(', ') || 'einzelne Domains'} für ${sp?.clients.join(', ') || '?'} an ${name} (${sp?.target || id.slice(3)}). Der Container beantwortet diese Namen selbst.` }
  }
  if (id === 'router') {
    const nx = (flow.special || []).filter((s) => s.router).flatMap((s) => s.domains)
    return nx.length ? { ...NODES.router, does: NODES.router.does + ` Für ${nx.join(', ')} schickt AdGuard die Anfrage an den Router, der mit NXDOMAIN antwortet: iCloud Private Relay bleibt aus.` } : NODES.router
  }
  if (id === 'quad9' && !flow.dnscrypt) {
    return { ...NODES.quad9, name: flow.upstreams[0] || 'Upstream', sub: 'Standard-Upstream',
      does: 'AdGuard leitet DNS-Anfragen ohne Cache-Treffer oder Filterentscheidung an diesen Upstream weiter.', note: undefined }
  }
  if (id === 'quad9' && SHARED_DOH(flow)) {
    return { ...NODES.quad9, sub: 'Reserve · 2 Wege', does: NODES.quad9.does + ' Derselbe Dienst ist die Router-Reserve: dnsmasq fragt ihn über https-dns-proxy, wenn AdGuard nicht antwortet.' }
  }
  if (id === 'resolver' && !flow.anonymized) return { ...NODES.resolver, sub: 'DNSCrypt-Upstream',
    does: 'dnscrypt-proxy leitet Anfragen an den Resolver weiter.', sees: { ip: 'abhängig vom Routing', dom: 'ja', dev: 'nein' }, note: undefined }
  if (id === 'plain' && !flow.plaintext.length && flow.routerReserve?.encrypted) {
    return { ...NODES.doh, name: flow.routerReserve.detail || 'DoH', sub: 'Router-Reserve · DoH' }
  }
  if (id === 'plain') return { ...NODES.plain, name: flow.plaintext.join(' · ') || NODES.plain.name }
  return NODES[id]
}

export type Edge = [NodeId, NodeId]
/** encrypted on the wire: the DNSCrypt hops and both DoH reserves */
export function edgeSealed(a: NodeId, b: NodeId, flow: DnsFlowData) {
  return isExit(b) || a === 'dnscrypt' || a === 'relay' || (b === 'quad9' && flow.dnscrypt) || b === 'nextdns' || (b === 'plain' && !flow.plaintext.length)
}

export function dnsEdges(flow: DnsFlowData): Edge[] {
  const edges: Edge[] = [['devices', 'adguard']]
  if (flow.router.length) edges.push(['devices', 'router'], ['router', 'adguard'])
  for (const s of flow.special || []) {
    edges.push(s.router ? ['adguard', 'router'] : ['adguard', `sp:${s.target}`])
    if (s.exit && s.rewrite && !s.router) edges.push([`sp:${s.target}`, `exit:${s.target}`])
  }
  if (flow.dnscrypt) {
    edges.push(['adguard', 'dnscrypt'])
    if (flow.anonymized) edges.push(['dnscrypt', 'relay'], ['relay', 'resolver'])
    else edges.push(['dnscrypt', 'resolver'])
    edges.push(['resolver', 'internet'])
  }
  if (flow.fallback.length || (!flow.dnscrypt && flow.upstreams.length)) edges.push(['adguard', 'quad9'])
  if (flow.nextdns) edges.push(['adguard', 'nextdns'])
  if (flow.routerReserve && flow.router.length) edges.push(SHARED_DOH(flow) && flow.fallback.length ? ['router', 'quad9'] : ['router', 'plain'])
  else if (flow.plaintext.length) edges.push(['router', 'plain'])
  // a router special and the router reserve can both appear; keep every edge once
  return edges.filter((e, i) => edges.findIndex((f) => f[0] === e[0] && f[1] === e[1]) === i)
}

/** stations a query passes on its way out, or null if the diagram has no such path */
export function queryRoute(q: DnsQuery, flow: DnsFlowData, nodes: Set<NodeId>): NodeId[] | null {
  const r: NodeId[] = q.viaRouter && nodes.has('router') ? ['devices', 'router', 'adguard'] : ['devices', 'adguard']
  if (q.kind === 'local' && q.target) {
    // answered by AdGuard with the address of a LAN proxy: the mark follows the connection that comes next
    const sp = flow.special?.find((s) => s.rewrite && !s.router && s.target === q.target)
    if (sp && nodes.has(`sp:${sp.target}`)) return [...r, `sp:${sp.target}`, ...(nodes.has(`exit:${sp.target}`) ? [`exit:${sp.target}`] as NodeId[] : [])]
  }
  if (q.kind === 'blocked' || q.kind === 'cache' || q.kind === 'local') return r
  if (q.kind === 'forwarded') {
    if (!flow.dnscrypt) return nodes.has('quad9') ? [...r, 'quad9'] : r
    return [...r, 'dnscrypt', ...(flow.anonymized ? ['relay', 'resolver'] as NodeId[] : ['resolver'] as NodeId[])]
  }
  if (q.kind === 'special') {
    const sp = flow.special?.find((s) => s.target === q.target)
    if (!sp) return null
    const end: NodeId = sp.router ? 'router' : `sp:${sp.target}`
    return nodes.has(end) ? [...r, end] : null
  }
  if (q.kind === 'fallback') return nodes.has('quad9') ? [...r, 'quad9'] : null
  if (q.kind === 'nextdns') return nodes.has('nextdns') ? [...r, 'nextdns'] : null
  return null
}

/** node centres as fractions of the stage; "tall" is used below 760 px stage width */
export function layout(nodes: NodeId[], tall: boolean): Record<string, [number, number]> {
  const sp = nodes.filter(isSpecial)
  const P: Record<string, [number, number]> = tall
    ? { devices: [.5, .065], router: [.18, .2], adguard: [.5, .265], dnscrypt: [.5, .425], relay: [.5, .615], resolver: [.5, .77], internet: [.5, .925],
        quad9: [.18, .615], plain: [.18, .77], nextdns: [.82, .77] }
    : { devices: [.075, .5], router: [.17, .83], adguard: [.255, .5], dnscrypt: [.43, .5], relay: [.615, .5], resolver: [.78, .5], internet: [.93, .5],
        quad9: [.70, .83], plain: [.88, .83], nextdns: [.70, .16] }
  // containers behind domain-specific upstreams sit in a row above AdGuard (right column when stacked)
  const mid = Math.max(.255, .15 + (sp.length - 1) * .08)
  sp.forEach((id, i) => {
    P[id] = tall ? [.82, sp.length === 1 ? .2 : .14 + i * (.2 / Math.max(1, sp.length - 1))]
      : [mid + (i - (sp.length - 1) / 2) * .16, .16]
  })
  // VPN exits of rewrite proxies: internet side, on the row of the specials (right column below the split when stacked)
  const taken = nodes.includes('nextdns') ? 1 : 0
  nodes.filter(isExit).forEach((id, i) => {
    P[id] = tall ? [.82, taken ? .615 - i * .155 : .615 + i * .155] : [Math.min(.9, .70 + (i + taken) * .17), .16]
  })
  return P
}

export type Level = 'none' | 'meta' | 'content' | 'full'
export const LEVEL: Record<Level, [string, 'warn' | 'acc' | 'bad' | undefined]> = {
  none: ['sieht nichts', undefined], meta: ['nur Metadaten', 'warn'], content: ['Inhalt, keine Heim-IP', 'acc'], full: ['Inhalt + Heim-IP', 'bad'],
}
export type Persp = 'off' | 'isp' | 'relay' | 'resolver' | 'nextdns'
export const PERSP: Record<Persp, { label: string; viewer?: NodeId; nodes: Partial<Record<NodeId, Level>>; edges: Record<string, Level>; text: string }> = {
  off: { label: 'Ablauf', nodes: {}, edges: {}, text: '' },
  isp: { label: 'Provider', nodes: { relay: 'meta', nextdns: 'meta', quad9: 'meta', plain: 'meta' }, edges: { 'dnscrypt-relay': 'meta', 'adguard-nextdns': 'meta', 'adguard-quad9': 'meta', 'router-quad9': 'meta', 'router-plain': 'meta' }, text: 'Der Provider sieht verschlüsselte Pakete von der Heim-IP zu einem Relay und selten zu Quad9: Zeitpunkt und Menge, keine Domain. Unabhängig vom DNS sieht er weiter die Ziel-IPs und meist den Servernamen (SNI) der eigentlichen Verbindungen.' },
  relay: { label: 'Relay', viewer: 'relay', nodes: { relay: 'meta', resolver: 'meta' }, edges: { 'dnscrypt-relay': 'meta', 'relay-resolver': 'meta' }, text: 'Der Relay-Betreiber kennt die Heim-IP und weiß, wann wie viele Pakete an welchen Resolver gehen. Den Inhalt kann er nicht lesen, er ist für den Resolver verschlüsselt.' },
  resolver: { label: 'Resolver', viewer: 'resolver', nodes: { resolver: 'content', relay: 'meta', internet: 'content' }, edges: { 'relay-resolver': 'content', 'resolver-internet': 'content' }, text: 'Der Resolver liest Domain und Antwort, sieht als Absender aber nur das Relay. Er kann die Anfragen keinem Haushalt zuordnen, solange Relay und Resolver nicht zusammenarbeiten.' },
  nextdns: { label: 'NextDNS', viewer: 'nextdns', nodes: { nextdns: 'full', devices: 'meta' }, edges: { 'adguard-nextdns': 'full' }, text: 'NextDNS sieht für die Geräte mit eigener Regel Domain, Heim-IP und Profil und kann dauerhaft zuordnen. Alle anderen Geräte sieht es gar nicht.' },
}

/** SVG path between two node centres (pixels). Straight on the main line, soft curves for the branches. */
export function edgePath(a: NodeId, b: NodeId, pa: [number, number], pb: [number, number], tall: boolean): string {
  const [x1, y1] = pa, [x2, y2] = pb, dx = x2 - x1, dy = y2 - y1
  if (Math.abs(dx) < 2 || Math.abs(dy) < 2) return `M${x1} ${y1} L${x2} ${y2}`
  // AdGuard -> Router runs parallel to Router -> AdGuard, bowed to the other side
  if (a === 'adguard' && b === 'router') {
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, len = Math.hypot(dx, dy), bow = Math.min(46, len * .28)
    const nx = dy / len, ny = -dx / len
    return `M${x1} ${y1} Q${mx + nx * bow} ${my + ny * bow} ${x2} ${y2}`
  }
  if (a === 'router' && b === 'adguard') return `M${x1} ${y1} L${x2} ${y2}`
  // leave the source vertically, arrive horizontally (or the other way round in the tall layout)
  if (tall && a === 'adguard' && b === 'quad9') return `M${x1} ${y1} C${x1 + dx * .3} ${y1 + dy * .5} ${x2} ${y2 - dy * .4} ${x2} ${y2}`
  if (tall) return `M${x1} ${y1} C${x1} ${y1 + dy * .55} ${x2} ${y1 + dy * .45} ${x2} ${y2}`
  if (a === 'adguard' && b === 'quad9') return `M${x1} ${y1} C${x1 + dx * .12} ${y1 + dy * .9} ${x2 - dx * .55} ${y2} ${x2} ${y2}`
  if (a === 'router' && (b === 'quad9' || b === 'plain')) return `M${x1} ${y1} C${x1 + dx * .4} ${y1 + Math.max(dy, 18)} ${x2 - dx * .4} ${y2 + 18} ${x2} ${y2}`
  if (a === 'adguard' && isSpecial(b)) return `M${x1} ${y1} C${x1} ${y1 + dy * .6} ${x2} ${y1 + dy * .4} ${x2} ${y2}`
  if (a === 'devices' || b === 'adguard') return `M${x1} ${y1} C${x1 + dx * .5} ${y1} ${x2 - dx * .5} ${y2} ${x2} ${y2}`
  return `M${x1} ${y1} C${x1 + dx * .15} ${y2} ${x2 - dx * .35} ${y2} ${x2} ${y2}`
}

/** text for the "Weg" column of the feed */
export function pathLabel(q: DnsQuery, flow?: DnsFlowData): string {
  const pre = q.viaRouter ? 'Router → ' : ''
  if (q.kind === 'blocked') return pre + 'AdGuard'
  if (q.kind === 'cache') return pre + 'AdGuard-Cache'
  if (q.kind === 'local' && q.target) {
    const sp = flow?.special?.find((s) => s.rewrite && s.target === q.target)
    if (sp) return pre + 'AdGuard → ' + sp.name + (sp.exit ? ' → ' + exitPlace(sp.exit) : '')
  }
  if (q.kind === 'local') return pre + (q.rule ? 'AdGuard · Rewrite-Regel' : 'AdGuard · eigener Hostname')
  if (q.kind === 'special') {
    const sp = flow?.special?.find((s) => s.target === q.target)
    return pre + (sp ? (sp.router ? 'Router · NXDOMAIN' : sp.name) : q.upstream || 'Sonderweg')
  }
  if (q.resolver) return pre + [q.relay, q.resolver].filter(Boolean).join(' → ')
  if (q.kind === 'forwarded') return pre + (q.upstream === '127.0.0.1:5353' ? 'dnscrypt-proxy' : q.upstream || 'AdGuard')
  if (q.kind === 'fallback') return pre + (q.upstream || 'Reserve')
  return pre + 'NextDNS-Profil'
}

/** queries from the recent log whose path runs through this station, newest first */
export function stationQueries(id: NodeId, flow: DnsFlowData): DnsQuery[] {
  const nodes = new Set(dnsEdges(flow).flat())
  return flow.recent.filter((q) => {
    const r = queryRoute(q, flow, nodes)
    if (!r) return false
    return id === 'internet' ? r.includes('resolver') : r.includes(id)
  })
}

/* DEV ONLY. Loaded by main.tsx when `npm run dev` runs with ?mock in the URL; never part of a production build
   (the import sits behind import.meta.env.DEV). Fakes /api/me, /api/state, /api/history, /api/events
   so the DNS scene can be looked at without a backend. */
import type { DnsFlowData, DnsKind, DnsQuery } from '../components/dns-model'

const qs = new URLSearchParams(location.search)
let qid = 1000
const now = () => Date.now() / 1000
const DOMAINS: [string, DnsKind, string?][] = [
  ['www.google.com', 'forwarded'], ['i.ytimg.com', 'cache'], ['doubleclick.net', 'blocked'], ['nas.home', 'local'], ['github.com', 'forwarded'],
  ['ads.tiktok.com', 'blocked'], ['api.spotify.com', 'cache'], ['usher.ttvnw.net', 'special', '192.168.1.14'], ['www.youtube.com', 'local', '192.168.1.15'],
  ['cdn.discordapp.com', 'forwarded'], ['app-measurement.com', 'blocked'], ['unraid.home', 'local'], ['outlook.office.com', 'cache'], ['example.org', 'fallback'],
]
const IPS = ['192.168.1.23', '192.168.1.22', '192.168.1.21', '192.168.1.20']
function query(t: number): DnsQuery {
  const [domain, kind, target] = DOMAINS[Math.floor(Math.random() * DOMAINS.length)]
  return { id: qid++, t, ip: IPS[qid % IPS.length], mac: null, domain, type: 'A', kind, ms: kind === 'cache' ? 0.4 : kind === 'blocked' ? 0 : 18 + Math.random() * 40,
    resolver: kind === 'forwarded' ? 'quad9-dnscrypt-ip4-nofilter' : null, relay: kind === 'forwarded' ? 'anon-cs-de' : null, target, rule: kind === 'local' && !!target, viaRouter: Math.random() < 0.08 }
}
let recent: DnsQuery[] = []
for (let i = 0; i < 60; i++) recent.unshift(query(now() - 60 + i))
const counts: Record<DnsKind, number> = { forwarded: 41210, cache: 30122, blocked: 9877, local: 6011, special: 1210, fallback: 12, nextdns: 0 }
const win = () => ({ s: 600, counts: { forwarded: 820, cache: 610, blocked: 190, local: 120, special: 30, fallback: 2, nextdns: 0 }, targets: { '192.168.1.14': 30, '192.168.1.15': 22 }, router: 40, ms: { forwarded: 34, '192.168.1.14': 3 } })
let rev = 1

function flow(): DnsFlowData {
  return {
    anonymized: true, dnscrypt: true, recent, counts, lat: [], qps: 2.7, rev, total: 88442, p50: 2, p95: 61, cacheP50: 0.4, cacheP95: 1, upstreamP50: 31, upstreamP95: 88,
    hops: [{ id: 'adguard', state: 'ok', ms: 1, detail: 'v0.107' }, { id: 'dnscrypt', state: 'ok', ms: 31, detail: '127.0.0.1:5353' }, { id: 'relay', state: 'ok', ms: null, detail: '3 Relays' },
      { id: 'resolver', state: 'warn', ms: 33, detail: 'quad9' }, { id: 'quad9', state: 'ok', ms: 40, detail: 'Reserve' }, { id: 'router', state: 'ok', ms: 2, detail: 'dnsmasq' }],
    routes: [{ resolver: 'quad9-dnscrypt-ip4-nofilter', relay: 'anon-cs-de', share: 61, ms: 31 }, { resolver: 'dnscry.pt-frankfurt', relay: 'anon-scaleway', share: 39, ms: 38 }],
    types: [['A', 50000], ['AAAA', 30000], ['HTTPS', 8000]], hours: Array.from({ length: 24 }, (_, i) => ({ t: now() - (23 - i) * 3600, q: 3000 + i * 50, b: 300 })),
    routerQueries: 1200, upstreamFallback: 12, router: ['192.168.1.11', '127.0.0.1#5053'], plaintext: [], size: 12 << 20, nextdns: false,
    upstreams: ['127.0.0.1:5353'], fallback: ['https://dns.quad9.net/dns-query'],
    special: [
      { target: '192.168.1.14', upstream: '192.168.1.14', domains: ['ttvnw.net', 'twitch.tv'], clients: ['TV'], router: false, name: 'proxy-a', running: true, ms: 3, count: 1210 },
      { target: '192.168.1.15', upstream: '', domains: ['youtube.com', 'googlevideo.com'], clients: ['PC'], router: false, name: 'proxy-b', running: true, ms: null, count: 900, rewrite: true,
        exit: { provider: 'mullvad', country: 'Sweden', city: 'Stockholm', via: 'gluetun', ok: true } },
    ],
    win: win(), cacheBytes: 4 << 20, optimistic: true, retention: '24 h',
    routerReserve: { server: '127.0.0.1#5053', label: 'https-dns-proxy', detail: 'https://dns.quad9.net/dns-query', encrypted: true, running: true },
    crypt: { status: 'running', servers: [{ name: 'quad9-dnscrypt-ip4-nofilter', rtt: 31, relay: 'anon-cs-de', via: ['anon-cs-de'], ok: true }], fastest: 'quad9-dnscrypt-ip4-nofilter', live: 4 },
  } as DnsFlowData
}

function state() {
  const devices = IPS.map((ip, i) => ({ mac: '02:00:00:00:00:0' + i, name: ['PC', 'Handy', 'TV', 'Laptop'][i], ip, ipv4: [ip], ipv6: [], online: true, icon_auto: 'desktop', up: 0, down: 0, conns: 0,
    today_up: 0, today_down: 0, month_up: 0, month_down: 0, dns_q24: 0, dns_b24: 0, link: 'wired' }))
  return { t: now(), version: 'dev-mock', sources: { adguard: { ok: true }, dns_log: { ok: true } }, setup: { opnsense_api: true, home: true, read_only: true },
    interfaces: [], devices, adguard: { protection: true, version: 'v0.107.57', queries: 88442, blocked: 9877, avg_ms: 4, series_q: [], series_b: [], top_domains: [], top_blocked: [], top_clients: [] },
    dns_top: { domains: [], blocked: [], clients: [], unique: 3200, hidden: [] }, dns_flow: flow() }
}

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } })

class MockES {
  ls = new Map<string, ((e: MessageEvent) => void)[]>()
  onerror: (() => void) | null = null
  timer: number
  constructor() {
    this.timer = window.setInterval(() => {
      const t = now(), fresh: DnsQuery[] = []
      const n = 4 + Math.floor(Math.random() * 6)
      for (let i = 0; i < n; i++) fresh.push(query(t - 2 + (i / n) * 2))
      recent = [...fresh.reverse(), ...recent].slice(0, 300)
      rev++
      this.emit('fast', { t, dev: {}, if: {}, cpu: 12, dns_live: { recent, qps: 2.7, rev, win: win() } })
    }, 2500)
    setTimeout(() => this.emit('full', state()), 50)
  }
  emit(type: string, data: unknown) { for (const f of this.ls.get(type) || []) f(new MessageEvent(type, { data: JSON.stringify(data) })) }
  addEventListener(type: string, f: (e: MessageEvent) => void) { this.ls.set(type, [...(this.ls.get(type) || []), f]) }
  close() { clearInterval(this.timer) }
}

export function install() {
  const real = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const p = new URL(url, location.href).pathname
    if (p === '/api/me') return json({ user: 'dev' })
    if (p === '/api/state') return json(state())
    if (p === '/api/history') return json({ interfaces: {}, cpu: [] })
    if (p.startsWith('/api/')) return json({})
    return real(input, init)
  }
  ;(window as any).EventSource = MockES
}

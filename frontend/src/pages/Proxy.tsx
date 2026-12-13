import React, { useEffect, useMemo, useState } from 'react'
import { ArrowLeftRight, ExternalLink, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { api, Full } from '../api'
import { Badge, Card } from '../components/ui'

type Entry = {
  uuid: string; domain: string; host: string; port: string; https: boolean; websocket: boolean
  rewrite: string | null; locations: any[]; certificate: string
}
// domain suffix and rewrite answer come from the box (most common parent domain of the existing entries, LAN IP)
let SUFFIX = ''
let ANSWER = ''

function statusInfo(e: Entry, s: number | string | undefined): [('ok' | 'warn' | 'bad' | undefined), string, string?] {
  if (s === undefined) return [undefined, 'checking …']
  if (typeof s === 'string') return ['bad', s.includes('Timeout') ? 'no response' : 'unreachable', 'The target is not responding. Is the device or service running?']
  if (s < 400) return ['ok', String(s)]
  if (s === 400 && !e.https && ['443', '8443', '9443'].includes(e.port)) return ['bad', '400', 'The target expects HTTPS. Set the protocol to HTTPS.']
  if (s === 502 || s === 504) return ['bad', String(s), 'nginx cannot reach the target. Is the service running, and is the port correct?']
  if (s === 401 || s === 403) return ['ok', String(s), 'The target requires authentication, which is normal.']
  return ['warn', String(s)]
}

export default function Proxy({ full }: { full: Full }) {
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [health, setHealth] = useState<Record<string, number | string>>({})
  const [edit, setEdit] = useState<Entry | 'new' | null>(null)
  const [toast, setToast] = useState('')
  const [err, setErr] = useState('')
  const load = () => api<{ entries: Entry[]; suffix: string; answer: string }>('/api/proxy').then((r) => { SUFFIX = r.suffix || ''; ANSWER = r.answer || ''; setEntries(r.entries) }).catch((e) => setErr(e.message))
  const check = () => { setHealth({}); api('/api/proxy/health').then(setHealth).catch(() => {}) }
  const [prefill, setPrefill] = useState<{ sub: string; host: string; port: string } | null>(null)
  useEffect(() => {
    load(); check()
    // "Create proxy entry" from the container list: #/proxy?new=<sub>&host=<ip>&port=<port>
    const qs = new URLSearchParams(location.hash.split('?')[1] || '')
    if (qs.get('new')) {
      setPrefill({ sub: qs.get('new') || '', host: qs.get('host') || '', port: qs.get('port') || '' })
      setEdit('new')
      history.replaceState(null, '', '#/proxy')
    }
  }, [])
  useEffect(() => { if (toast) { const t = setTimeout(() => setToast(''), 7000); return () => clearTimeout(t) } }, [toast])
  const byIp = useMemo(() => {
    const m = new Map<string, string>()
    for (const d of full.devices) for (const ip of d.ipv4) m.set(ip, d.name)
    m.set('127.0.0.1', 'OPNsense (local)')
    return m
  }, [full.devices])

  return (
    <>
      <Card title="Reverse Proxy" icon={<ArrowLeftRight size={16} />} flush
        act={<><button className="btn sm ghost" onClick={check}><RefreshCw size={13} />Check status</button><button className="btn sm primary" onClick={() => setEdit('new')}><Plus size={14} />New entry</button></>}>
        {err && <div className="err" style={{ padding: 16 }}>{err}</div>}
        <div className="tbl-wrap">
          <table className="tbl">
            <thead><tr><th>Domain</th><th>Target</th><th>Protocol</th><th>DNS (AdGuard)</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {(entries || []).map((e) => {
                const [t, label, hint] = statusInfo(e, health[e.domain])
                return (
                  <tr key={e.uuid} onClick={() => setEdit(e)}>
                    <td><div className="row gap6"><b>{e.domain}</b><a href={'https://' + e.domain} target="_blank" rel="noreferrer" onClick={(x) => x.stopPropagation()} className="dim" title="Open"><ExternalLink size={13} /></a></div></td>
                    <td><div className="col" style={{ gap: 0 }}><span className="mono">{e.host}:{e.port}</span><span className="dim" style={{ fontSize: 12 }}>{byIp.get(e.host) || ''}</span></div></td>
                    <td><div className="row gap6"><Badge t={e.https ? 'acc' : undefined}>{e.https ? 'HTTPS' : 'HTTP'}</Badge>{e.websocket && <Badge>WebSocket</Badge>}</div></td>
                    <td>{e.rewrite ? <span className="mono dim">→ {e.rewrite}</span> : (
                      <button className="btn sm" onClick={async (x) => { x.stopPropagation(); await api('/api/proxy/rewrite', { method: 'POST', body: JSON.stringify({ domain: e.domain }) }); setToast('DNS rewrite created for ' + e.domain + '.'); load() }}>
                        <Plus size={13} />Create rewrite</button>)}</td>
                    <td title={hint}><div className="col" style={{ gap: 2 }}><Badge t={t}>{label}</Badge>{hint && t !== 'ok' && <span className="dim" style={{ fontSize: 11.5, whiteSpace: 'normal', maxWidth: 260 }}>{hint}</span>}</div></td>
                    <td className="r"><Pencil size={14} className="dim" /></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {!entries && !err && <div className="empty">Loading …</div>}
        </div>
      </Card>
      <div className="dim" style={{ fontSize: 12.5 }}>
        An entry here automatically creates the upstream server, upstream, location and HTTP server in the nginx plugin, and optionally the
        DNS rewrite in AdGuard. New entries reuse the certificate and settings of an existing entry.{SUFFIX && <> A wildcard certificate for *{SUFFIX} fits best.</>}
      </div>
      {edit && <ProxyEditor entry={edit === 'new' ? null : edit} prefill={edit === 'new' ? prefill : null} full={full} onClose={() => { setEdit(null); setPrefill(null) }}
        onDone={(m) => { setEdit(null); setToast(m); load(); setTimeout(check, 1500) }} />}
      {toast && <div className="toast">{toast}</div>}
    </>
  )
}

function ProxyEditor({ entry, prefill, full, onClose, onDone }: { entry: Entry | null; prefill?: { sub: string; host: string; port: string } | null; full: Full; onClose: () => void; onDone: (m: string) => void }) {
  const isNew = !entry
  const [sub, setSub] = useState(entry ? '' : prefill?.sub || '')
  const [custom, setCustom] = useState(false)
  const [domain, setDomain] = useState(entry?.domain || '')
  const [host, setHost] = useState(entry?.host || prefill?.host || '')
  const [port, setPort] = useState(entry?.port || prefill?.port || '')
  const [https, setHttps] = useState(entry?.https || false)
  const [ws, setWs] = useState(entry?.websocket || false)
  const [rewrite, setRewrite] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [confirmDel, setConfirmDel] = useState(false)
  const [delDns, setDelDns] = useState(true)
  const fqdn = isNew ? (custom || !SUFFIX ? domain.trim().toLowerCase() : (sub.trim().toLowerCase() ? sub.trim().toLowerCase() + SUFFIX : '')) : entry!.domain
  const devs = [...full.devices].filter((d) => d.ip).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))

  async function save() {
    setBusy(true); setErr('')
    try {
      if (isNew) {
        const r = await api<{ dns: boolean }>('/api/proxy', { method: 'POST', body: JSON.stringify({ domain: fqdn, host, port, https, websocket: ws, rewrite }) })
        onDone(`${fqdn} created${rewrite ? (r.dns ? ' incl. DNS rewrite' : ' (DNS rewrite already existed)') : ''}.`)
      } else {
        await api('/api/proxy/update', { method: 'POST', body: JSON.stringify({ uuid: entry!.uuid, host, port, https, websocket: ws }) })
        onDone(`${fqdn} saved.`)
      }
    } catch (x: any) { setErr(x.message) } finally { setBusy(false) }
  }
  async function del() {
    setBusy(true); setErr('')
    try {
      await api('/api/proxy/delete', { method: 'POST', body: JSON.stringify({ uuid: entry!.uuid, rewrite: delDns }) })
      onDone(`${entry!.domain} deleted${delDns ? ' incl. DNS rewrite' : ''}.`)
    } catch (x: any) { setErr(x.message) } finally { setBusy(false) }
  }

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer">
        <div className="drawer-h">
          <div className="col grow"><b style={{ fontSize: 17 }}>{isNew ? 'New proxy entry' : entry!.domain}</b><span className="dim" style={{ fontSize: 12.5 }}>nginx reverse proxy on the OPNsense</span></div>
          <button className="icon-btn" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="drawer-b">
          <div className="form">
            {isNew && (
              custom ? (
                <label>Domain<input className="input mono" value={domain} onChange={(x) => setDomain(x.target.value)} placeholder="service.example.com" autoFocus /></label>
              ) : (
                <label>Domain
                  <div className="row" style={{ gap: 0 }}>
                    <input className="input mono grow" style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }} value={sub} onChange={(x) => setSub(x.target.value.replace(/[^a-zA-Z0-9-]/g, ''))} placeholder="e.g. grafana" autoFocus />
                    <span className="input mono dim" style={{ borderTopLeftRadius: 0, borderBottomLeftRadius: 0, borderLeft: 0, width: 'auto' }}>{SUFFIX}</span>
                  </div>
                </label>
              )
            )}
            {isNew && <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setCustom(!custom)}>{custom ? `Subdomain of ${SUFFIX.slice(1)}` : 'Enter another domain'}</button>}
            {isNew && custom && !fqdn.endsWith(SUFFIX) && fqdn && <div className="src-err">The wildcard certificate only covers *{SUFFIX}. For other domains the browser shows a certificate warning.</div>}
            <label>Target device
              <select className="input" value={devs.some((d) => d.ip === host) ? host : ''} onChange={(x) => x.target.value && setHost(x.target.value)}>
                <option value="">– choose from the device list –</option>
                {devs.map((d) => <option key={d.mac} value={d.ip!}>{d.name} · {d.ip}{d.online ? '' : ' (offline)'}</option>)}
              </select>
            </label>
            <div className="row" style={{ gap: 10 }}>
              <label className="grow">IP or hostname<input className="input mono" value={host} onChange={(x) => setHost(x.target.value.trim())} placeholder="192.168.1.20" /></label>
              <label style={{ width: 110 }}>Port<input className="input mono" value={port} onChange={(x) => setPort(x.target.value.replace(/\D/g, ''))} placeholder="8080" /></label>
            </div>
            <label>Protocol to target
              <div className="seg">
                <button type="button" className={!https ? 'on' : ''} onClick={() => setHttps(false)}>HTTP</button>
                <button type="button" className={https ? 'on' : ''} onClick={() => setHttps(true)}>HTTPS (target certificate is not verified)</button>
              </div>
            </label>
            <label className="check" style={{ alignSelf: 'flex-start', paddingBottom: 0 }}><input type="checkbox" checked={ws} onChange={(x) => setWs(x.target.checked)} />Allow WebSocket <span className="dim" style={{ fontWeight: 400 }}>(Home Assistant, Unraid, UniFi, terminals …)</span></label>
            {isNew && (
              <label className="check" style={{ alignSelf: 'flex-start', paddingBottom: 0 }}><input type="checkbox" checked={rewrite} onChange={(x) => setRewrite(x.target.checked)} />
                Create DNS rewrite in AdGuard <span className="dim mono" style={{ fontWeight: 400 }}>{fqdn || 'domain'} → {ANSWER || 'OPNsense'}</span></label>
            )}
          </div>
          {err && <div className="err">{err}</div>}
          <div className="row" style={{ gap: 8 }}>
            <button className="btn primary" disabled={busy || !fqdn || !host || !port} onClick={save}>{busy ? 'Setting up …' : isNew ? 'Create' : 'Save'}</button>
            <span className="grow" />
            {!isNew && !confirmDel && <button className="btn" style={{ color: 'var(--bad)' }} onClick={() => setConfirmDel(true)}><Trash2 size={14} />Delete</button>}
          </div>
          {confirmDel && (
            <div className="form" style={{ borderColor: 'color-mix(in srgb, var(--bad) 45%, transparent)' }}>
              <b>Really delete {entry!.domain}?</b>
              <label className="check" style={{ alignSelf: 'flex-start', paddingBottom: 0 }}><input type="checkbox" checked={delDns} onChange={(x) => setDelDns(x.target.checked)} />Also delete DNS rewrite in AdGuard</label>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn" style={{ background: 'var(--bad)', borderColor: 'var(--bad)', color: '#fff' }} disabled={busy} onClick={del}>Delete permanently</button>
                <button className="btn ghost" onClick={() => setConfirmDel(false)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      </aside>
    </>
  )
}

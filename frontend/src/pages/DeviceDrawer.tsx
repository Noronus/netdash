import React, { useEffect, useState } from 'react'
import { Ban, Cable, Check, Database, Pencil, Pin, Power, Radar, X } from 'lucide-react'
import ZfsDialog from '../components/Zfs'
import ActivityClock from '../components/ActivityClock'
import { api, Detail, Full, refreshState, saveDevice } from '../api'
import { AreaChart, Bars } from '../components/charts'
import DomainList from '../components/DomainList'
import AttachCell from '../components/Attach'
import AssignDialog from '../components/Assign'
import { UpdateRow, updatesFor } from '../components/Updates'
import { Badge, Card, DevIcon, ICONS, Rate, Seg, Signal } from '../components/ui'
import { ago, bytes, clock, dateTime, day, num, radio, rate, since } from '../format'

function slots(rows: any[], step: number, n: number, key: string) {
  const by = new Map(rows.map((r) => [r[key], r]))
  const end = step === 3600 ? Math.floor(Date.now() / 3600000) * 3600 : Math.floor(Date.now() / 86400000) * 86400
  const out: { t: number; up: number; down: number }[] = []
  for (let i = n - 1; i >= 0; i--) {
    const t = end - i * step
    const r = by.get(t)
    out.push({ t, up: r?.up || 0, down: r?.down || 0 })
  }
  return out
}

export default function DeviceDrawer({ mac, full, onClose }: { mac: string; full: Full; onClose: () => void }) {
  const [det, setDet] = useState<Detail | null>(null)
  const [err, setErr] = useState('')
  const [edit, setEdit] = useState(false)
  const [name, setName] = useState('')
  const [icon, setIcon] = useState<string | null>(null)
  const [range, setRange] = useState<'48h' | '30d'>('48h')
  const [dnsTab, setDnsTab] = useState<'top' | 'blocked' | 'recent'>('top')
  const [assign, setAssign] = useState(false)
  const [busyAct, setBusyAct] = useState('')
  const [msg, setMsg] = useState('')
  const [staticForm, setStaticForm] = useState<{ ip: string; hostname: string } | null>(null)
  const [pinging, setPinging] = useState(false)
  const [pong, setPong] = useState<{ ok: boolean; ip: string; sent: number; received: number; ms: number | null; t: number; error?: string } | null>(null)
  async function ping() {
    setPinging(true); setPong(null)
    try { setPong({ ...(await api<any>('/api/device/' + mac + '/ping', { method: 'POST', body: '{}' })), t: Date.now() }) }
    catch (e: any) { setPong({ ok: false, ip: '', sent: 0, received: 0, ms: null, t: Date.now(), error: e.message }) }
    finally { setPinging(false) }
  }
  useEffect(() => { setPong(null) }, [mac])
  async function act(what: string, body: any, ok: string) {
    setBusyAct(what); setMsg('')
    try { await api('/api/device/' + mac + '/' + what, { method: 'POST', body: JSON.stringify(body) }); await refreshState(); reload(); setMsg(ok); setStaticForm(null) }
    catch (e: any) { setMsg('Error: ' + e.message) } finally { setBusyAct('') }
  }
  const dev = full.devices.find((d) => d.mac === mac) || det?.device
  const [zfs, setZfs] = useState(false)
  const un = full.unraid
  const isUnraid = !!(un?.zfs && un.ip && dev && (dev.ip === un.ip || dev.ipv4?.includes(un.ip)))

  const reload = () => api<Detail>('/api/device/' + mac).then(setDet).catch(() => {})
  useEffect(() => {
    let alive = true
    const load = () => api<Detail>('/api/device/' + mac).then((d) => alive && setDet(d)).catch((e) => alive && setErr(e.message))
    load()
    const t = setInterval(load, 4000)
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', esc)
    return () => { alive = false; clearInterval(t); window.removeEventListener('keydown', esc) }
  }, [mac])

  if (!dev) return null
  const w = dev.wifi
  const live = det?.live || []
  const upd = updatesFor(full, dev)
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer">
        <div className="drawer-h">
          <DevIcon icon={edit ? icon || dev.icon_auto : dev.icon || dev.icon_auto} on={dev.online} lg />
          <div className="col grow">
            {edit ? (
              <input className="input" autoFocus value={name} placeholder={dev.hostname || dev.ip || ''} onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && save()} />
            ) : (
              <div className="row"><b style={{ fontSize: 17 }} className="ell">{dev.name}</b>
                <button className="icon-btn" title="Rename" onClick={() => { setEdit(true); setName(dev.custom_name || ''); setIcon(dev.icon || null) }}><Pencil size={15} /></button></div>
            )}
            <div className="row gap6 wrap">
              <Badge t={dev.online ? 'ok' : undefined}>{dev.online ? 'online' : 'offline'}</Badge>
              {dev.blocked && <Badge t="bad">no internet</Badge>}
              {upd.some((u) => u.update) && <Badge t="warn">Update available</Badge>}
              {dev.link === 'wifi' && <Badge t="acc">Wi-Fi</Badge>}
              {dev.link === 'wired' && <Badge>LAN</Badge>}
              {dev.network && <Badge>{dev.network}</Badge>}
              <span className="dim ell" style={{ fontSize: 12.5 }}>{dev.vendor}</span>
            </div>
          </div>
          {edit ? (
            <>
              <button className="icon-btn" title="Save" onClick={save}><Check size={18} /></button>
              <button className="icon-btn" title="Cancel" onClick={() => setEdit(false)}><X size={18} /></button>
            </>
          ) : <button className="icon-btn" onClick={onClose} title="Close"><X size={18} /></button>}
        </div>
        <div className="drawer-b">
          {edit && (
            <Card title="Icon">
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(92px, 1fr))', gap: 8 }}>
                {Object.entries(ICONS).map(([k, [C, label]]) => (
                  <button key={k} className="btn" style={{ flexDirection: 'column', gap: 4, padding: 8, borderColor: (icon || dev.icon_auto) === k ? 'var(--accent)' : undefined }}
                    onClick={() => setIcon(k === dev.icon_auto ? null : k)}>
                    <C size={20} /><span style={{ fontSize: 11 }}>{label}</span>
                  </button>
                ))}
              </div>
            </Card>
          )}
          {edit && (
            <Card title="Connection">
              <div className="row wrap" style={{ gap: 10 }}>
                <span className="grow"><AttachCell d={dev} long />{dev.attach?.manual && <span className="dim" style={{ fontSize: 12 }}> · fixed assignment</span>}</span>
                <button className="btn sm" onClick={() => setAssign(true)}><Cable size={13} />{dev.place ? 'Change connection' : 'Assign switch port'}</button>
              </div>
            </Card>
          )}
          {err && <div className="err">{err}</div>}

          <div className="row wrap" style={{ gap: 8 }}>
            <button className="btn sm" disabled={pinging || (!dev.ip && !dev.ipv4.length && !dev.ipv6.length)} onClick={ping}
              title="Sends 3 pings to the device to see whether it is reachable right now (some phones do not answer while idle)">
              <Radar size={13} />{pinging ? 'Pinging …' : 'Ping'}</button>
            {isUnraid && <button className="btn sm primary" onClick={() => setZfs(true)}><Database size={13} />ZFS storage</button>}
            <button className="btn sm" disabled={!!busyAct} onClick={() => act('wol', {}, 'Magic packet sent.')}><Power size={13} />Wake (WoL)</button>
            {dev.link !== 'wifi' && <button className="btn sm" onClick={() => setAssign(true)}><Cable size={13} />{dev.place ? 'Change switch port' : 'Assign switch port'}</button>}
            <button className={'btn sm' + (dev.blocked ? ' primary' : '')} disabled={!!busyAct}
              onClick={() => (dev.blocked || confirm(`Cut ${dev.name} off from the internet? Local networks stay reachable.`)) && act('block', { on: !dev.blocked }, dev.blocked ? 'Internet access restored.' : 'Internet access blocked.')}>
              <Ban size={13} />{dev.blocked ? 'Allow internet' : 'Block internet'}</button>
            {dev.dhcp && <button className="btn sm" disabled={!!busyAct} onClick={() => setStaticForm({ ip: dev.ip || '', hostname: dev.hostname || dev.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') })}>
              <Pin size={13} />{dev.dhcp === 'static' ? 'Edit static DHCP lease' : 'Create static DHCP lease'}</button>}
            {dev.link === 'wifi' && <button className="btn sm" disabled={!!busyAct} onClick={async () => { setBusyAct('wifi'); try { await api('/api/unifi/client', { method: 'POST', body: JSON.stringify({ cmd: 'kick-sta', mac }) }); setMsg('Disconnected from Wi-Fi, will reconnect.') } catch (e: any) { setMsg('Error: ' + e.message) } finally { setBusyAct('') } }}>Disconnect Wi-Fi</button>}
            {(dev.link === 'wifi' || (full.wifi_blocked || []).includes(mac)) && <button className="btn sm" disabled={!!busyAct} onClick={async () => {
              const isB = (full.wifi_blocked || []).includes(mac)
              if (!isB && !confirm(`Block ${dev.name} on Wi-Fi? It will not be able to connect at all.`)) return
              setBusyAct('wifi'); try { await api('/api/unifi/client', { method: 'POST', body: JSON.stringify({ cmd: isB ? 'unblock-sta' : 'block-sta', mac }) }); await refreshState(); setMsg(isB ? 'Wi-Fi block lifted.' : 'Blocked on Wi-Fi.') } catch (e: any) { setMsg('Error: ' + e.message) } finally { setBusyAct('') } }}>
              {(full.wifi_blocked || []).includes(mac) ? 'Unblock Wi-Fi' : 'Block Wi-Fi'}</button>}
            {dev.dhcp === 'static' && <button className="btn sm ghost" disabled={!!busyAct} onClick={() => confirm('Remove the static DHCP lease? The device will get a dynamic address again.') && act('static', { remove: true }, 'Static DHCP lease removed.')}>Remove lease</button>}
            {busyAct && <span className="dim" style={{ fontSize: 12.5 }}>working …</span>}
            {msg && <span style={{ fontSize: 12.5, color: msg.startsWith('Error') ? 'var(--bad)' : 'var(--ok)' }}>{msg}</span>}
          </div>
          {pong && (
            <div className="row gap6" style={{ fontSize: 13, color: pong.ok ? 'var(--ok)' : 'var(--bad)' }}>
              <span className={'dot ' + (pong.ok ? 'ok' : 'bad')} />
              {pong.error ? 'Ping failed: ' + pong.error
                : pong.ok ? <span>replied · {pong.received}/{pong.sent} packets{pong.ms != null ? ` · ${pong.ms.toFixed(1)} ms` : ''} <span className="dim mono">{pong.ip}</span></span>
                  : <span>no reply · 0/{pong.sent} packets <span className="dim mono">{pong.ip}</span>{dev.online ? <span className="dim"> · may block ping or be asleep</span> : null}</span>}
            </div>
          )}
          {staticForm && (
            <div className="form">
              <div className="row" style={{ gap: 10 }}>
                <label className="grow">IP address<input className="input mono" value={staticForm.ip} onChange={(e) => setStaticForm({ ...staticForm, ip: e.target.value.trim() })} /></label>
                <label className="grow">Hostname<input className="input mono" value={staticForm.hostname} onChange={(e) => setStaticForm({ ...staticForm, hostname: e.target.value })} /></label>
              </div>
              <div className="dim" style={{ fontSize: 12 }}>Static DHCP lease in dnsmasq: the device (MAC {dev.mac}) always gets this address via DHCP. Takes effect the next time the device renews its DHCP lease.</div>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn sm primary" disabled={!!busyAct} onClick={() => act('static', { ...staticForm, descr: dev.name }, 'Static DHCP lease saved.')}>Save</button>
                <button className="btn sm ghost" onClick={() => setStaticForm(null)}>Cancel</button>
              </div>
            </div>
          )}

          <div className="grid" style={{ gap: 10 }}>
            <Card className="c6"><div className="kpi"><span className="dim">Now</span><div className="row" style={{ gap: 14 }}><Rate v={dev.down} dir="d" /><Rate v={dev.up} dir="u" /></div><span className="dim" style={{ fontSize: 12 }}>{dev.conns} connections</span></div></Card>
            <Card className="c6"><div className="kpi"><span className="dim">Today / Month</span><b className="num">{bytes(dev.today_down + dev.today_up)} <span className="dim">/ {bytes(dev.month_down + dev.month_up)}</span></b><span className="dim" style={{ fontSize: 12 }}>↓ {bytes(dev.today_down)} · ↑ {bytes(dev.today_up)} today</span></div></Card>
          </div>

          <Card title="Live (5 min)" act={<div className="legend"><span><i style={{ background: 'var(--down)' }} />Download</span><span><i style={{ background: 'var(--up)' }} />Upload</span></div>}>
            {live.length > 2 ? (
              <AreaChart h={150} fmt={rate} series={[
                { label: 'Download', color: 'var(--down)', data: live.map((p) => [p[0], p[2]]) },
                { label: 'Upload', color: 'var(--up)', data: live.map((p) => [p[0], p[1]]) },
              ]} />
            ) : <div className="empty">No traffic right now</div>}
          </Card>

          <Card title="Data volume" act={<Seg value={range} onChange={setRange} options={[['48h', '48 h'], ['30d', '30 days']]} />}>
            {range === '48h' ? (
              <Bars h={150} fmt={bytes} a={{ color: 'var(--down)', label: 'Download' }} b={{ color: 'var(--up)', label: 'Upload' }}
                data={slots(det?.hours || [], 3600, 48, 'hour').map((h) => ({ label: clock(h.t), title: day(h.t) + ' ' + clock(h.t), a: h.down, b: h.up }))} />
            ) : (
              <Bars h={150} fmt={bytes} a={{ color: 'var(--down)', label: 'Download' }} b={{ color: 'var(--up)', label: 'Upload' }}
                data={slots(det?.days || [], 86400, 30, 'day').map((h) => ({ label: day(h.t).slice(4), title: day(h.t), a: h.down, b: h.up }))} />
            )}
          </Card>

          <Card title="Activity by hour of day"><ActivityClock mac={dev.mac} /></Card>

          {upd.length > 0 && (
            <Card title="Firmware / updates">
              <div className="col" style={{ gap: 6 }}>{upd.map((u) => <UpdateRow key={u.id} u={u} />)}</div>
            </Card>
          )}

          {w && (
            <Card title="Wi-Fi">
              <dl className="kv">
                <dt>Network (SSID)</dt><dd>{w.essid}{w.guest ? ' (guest)' : ''}</dd>
                <dt>Access Point</dt><dd>{w.ap || w.ap_mac}</dd>
                <dt>Band / channel</dt><dd>{radio(w.radio)} · channel {w.channel} {w.proto ? '· Wi-Fi ' + w.proto : ''}</dd>
                <dt>Signal</dt><dd className="row gap6"><Signal dbm={w.signal} /> {w.signal} dBm</dd>
                <dt>Quality</dt><dd>{w.satisfaction != null ? w.satisfaction + ' %' : '–'}</dd>
                <dt>Link-Rate</dt><dd>↓ {w.tx_rate ? Math.round(w.tx_rate / 1000) + ' Mbit/s' : '–'} · ↑ {w.rx_rate ? Math.round(w.rx_rate / 1000) + ' Mbit/s' : '–'}</dd>
                <dt>Connected since</dt><dd>{w.uptime ? since(Date.now() / 1000 - w.uptime) : '–'}</dd>
              </dl>
            </Card>
          )}

          <Card title="Details">
            <dl className="kv">
              <dt>IPv4</dt><dd className="mono">{dev.ipv4.length ? dev.ipv4.join(', ') : dev.ip || '–'}</dd>
              {dev.ipv6.length > 0 && <><dt>IPv6</dt><dd className="mono" style={{ fontSize: 11.5 }}>{dev.ipv6.join('\n')}</dd></>}
              <dt>MAC</dt><dd className="mono">{dev.mac}{dev.private_mac ? <span className="dim"> · private/random MAC</span> : null}</dd>
              <dt>Connected to</dt><dd className="row gap6"><AttachCell d={dev} long />{dev.attach?.manual && <Badge>fixed assignment</Badge>}<button className="btn sm" onClick={() => setAssign(true)}>{dev.place ? 'change' : 'assign'}</button></dd>
              <dt>Network</dt><dd>{(dev.networks && dev.networks.length ? dev.networks : [dev.network]).join(', ') || '–'}</dd>
              <dt>Hostname</dt><dd>{dev.hostname || '–'}</dd>
              <dt>DHCP</dt><dd>{dev.dhcp === 'static' ? 'static DHCP lease (dnsmasq)' : dev.dhcp === 'dynamic' ? `dynamic, expires ${dateTime(dev.lease_expire)}` : 'no DHCP, IP is set statically on the device'}</dd>
              <dt>{dev.online ? 'Connected since' : 'Last seen'}</dt><dd>{dev.online ? `${since(dev.connected_since)} (${dateTime(dev.connected_since)})` : ago(dev.last_seen)}</dd>
              <dt>First seen</dt><dd>{dateTime(dev.first_seen)}</dd>
              {dev.switch && <><dt>Switch-Port</dt><dd>{dev.switch.name || dev.switch.mac} {dev.switch.port ? '· Port ' + dev.switch.port : ''}</dd></>}
            </dl>
          </Card>

          <Card title={`DNS · ${num(dev.dns_q24)} queries in 24 h`} act={dev.dns_b24 ? <Badge t="bad">{num(dev.dns_b24)} blocked</Badge> : null}>
            {det && det.dns.hours.length > 0 && (
              <Bars h={90} fmt={num} a={{ color: 'var(--violet)', label: 'Queries' }} b={{ color: 'var(--bad)', label: 'Blocked' }}
                data={det.dns.hours.map((h) => ({ label: clock(h.hour), a: h.q, b: h.b }))} />
            )}
            <div style={{ margin: '12px 0 8px' }}><Seg value={dnsTab} onChange={setDnsTab} options={[['top', 'Top domains'], ['blocked', 'Blocked'], ['recent', 'Recent queries']]} /></div>
            <div className="list" style={{ margin: '0 -16px' }}>
              {dnsTab === 'top' && <DomainList rows={det?.dns.top || []} onHidden={reload} />}
              {dnsTab === 'blocked' && <DomainList rows={det?.dns.top_blocked || []} bad onHidden={reload} />}
              {dnsTab === 'recent' && (det?.dns.recent || []).slice(0, 60).map((r, i) => (
                <div key={i} className="li"><span className="dim num" style={{ width: 44, fontSize: 12 }}>{clock(r.t)}</span><span className="mono ell grow" style={{ color: r.blocked ? 'var(--bad)' : undefined }}>{r.domain}</span><span className="dim" style={{ fontSize: 11.5 }}>{r.type}</span></div>
              ))}
              {det && dnsTab === 'recent' && !det.dns.recent.length && <div className="empty">No entries</div>}
            </div>
          </Card>
        </div>
      </aside>
      {assign && <AssignDialog d={dev} full={full} onClose={() => setAssign(false)} />}
      {zfs && <ZfsDialog title={un?.hostname || dev.name} onClose={() => setZfs(false)} />}
    </>
  )

  async function save() {
    try {
      await saveDevice(mac, { name: name.trim() || null, icon })
      setEdit(false)
    } catch (e: any) { setErr(e.message) }
  }
}

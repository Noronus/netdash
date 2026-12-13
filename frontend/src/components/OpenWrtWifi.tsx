import { useState } from 'react'
import { Radio, Wifi } from 'lucide-react'
import { api, Full } from '../api'
import { openDevice } from '../App'
import { num } from '../format'
import { Badge, Card, DevIcon, Signal, SrcError } from './ui'

export default function OpenWrtWifi({ full }: { full: Full }) {
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const clients = full.devices.filter((d) => d.wifi)
  async function toggle(ssid: string, enabled: boolean) {
    if (!confirm(ssid + (enabled ? ' einschalten?' : ' ausschalten? Verbundene Geräte werden getrennt.'))) return
    setBusy(true)
    setErr('')
    try { await api('/api/wifi/apply', { method: 'POST', body: JSON.stringify({ ssid, enabled }) }) }
    catch (e) { setErr((e as Error).message) }
    finally { setBusy(false) }
  }
  return <>
    <Card title="Router · Funknetze" icon={<Radio size={16} />} act={<Badge>{clients.length} Geräte</Badge>}>
      <SrcError src={full.sources.wifi} label="WLAN" />
      {err && <div className="err">{err}</div>}
      <div className="grid">{(full.wifi || []).map((r) => (
        <div className="c3 wifi-radio-card" key={r.name}>
          <div className="row wrap gap6"><Wifi size={16} /><b>{r.ssid}</b><Badge t="acc">{r.band}</Badge></div>
          <dl className="kv"><dt>Kanal</dt><dd>{r.channel} · {r.width}</dd><dt>Geräte</dt><dd>{r.clients}</dd>
            <dt>Rauschen</dt><dd>{r.noise == null ? '–' : r.noise + ' dBm'}</dd></dl>
        </div>
      ))}</div>
      {!full.setup?.read_only && <div className="row wrap gap6" style={{ marginTop: 12 }}>{(full.wlans || []).map((w) => (
        <button className="btn sm" key={w.id} disabled={busy} onClick={() => toggle(w.name, !w.enabled)}>{w.name} {w.enabled ? 'ausschalten' : 'einschalten'}</button>
      ))}</div>}
    </Card>
    <Card title="Verbundene WLAN-Geräte" icon={<Wifi size={16} />} flush>
      <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Gerät</th><th>SSID</th><th>Kanal</th><th>Signal</th><th className="r">Senden</th><th className="r">Empfangen</th></tr></thead>
        <tbody>{clients.map((d) => <tr key={d.mac} onClick={() => openDevice(d.mac)}>
          <td><div className="row gap6"><DevIcon icon={d.icon || d.icon_auto} on size={15} /><span>{d.name}</span></div></td>
          <td>{d.wifi?.essid} · {d.wifi?.radio === 'na' ? '5 GHz' : '2,4 GHz'}</td>
          <td>{d.wifi?.channel}</td><td><Signal dbm={d.wifi?.signal} /></td>
          <td className="r">{d.wifi?.tx_rate != null ? num(Math.round(d.wifi.tx_rate / 1000)) + ' Mbit/s' : '–'}</td>
          <td className="r">{d.wifi?.rx_rate != null ? num(Math.round(d.wifi.rx_rate / 1000)) + ' Mbit/s' : '–'}</td>
        </tr>)}</tbody>
      </table></div>
      {!clients.length && <div className="empty">Gerade keine WLAN-Geräte verbunden</div>}
    </Card>
  </>
}

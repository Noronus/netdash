import { useEffect, useState } from 'react'
import { Trash2, X } from 'lucide-react'
import { api, GatusEp } from '../api'

export default function KumaEditor({ item, close }: { item: GatusEp | null; close: () => void }) {
  const [data, setData] = useState({ name: item?.name || '', url: '', interval: 60, type: 'http' })
  const [busy, setBusy] = useState(!!item)
  const [err, setErr] = useState('')
  const post = (action: string, fields: object = {}) => api<{ monitor: typeof data }>('/api/kuma/monitor', {
    method: 'POST', body: JSON.stringify({ action, id: item?.key, ...fields }),
  })
  useEffect(() => {
    if (item) post('get').then((r) => setData(r.monitor)).catch((e: Error) => setErr(e.message)).finally(() => setBusy(false))
  }, [item])
  async function action(name: string) {
    setErr(''); setBusy(true)
    try { await post(name, data); close() }
    catch (e) { setErr((e as Error).message) }
    finally { setBusy(false) }
  }
  return <>
    <div className="scrim" onClick={close} />
    <aside className="drawer">
      <div className="drawer-h"><b className="grow">{item ? item.name : 'Neuer HTTP-Monitor'}</b><button className="icon-btn" aria-label="Schließen" onClick={close}><X size={18} /></button></div>
      <div className="drawer-b">
        {err && <div className="err">{err}</div>}
        {data.type === 'http' && <form className="form" onSubmit={(e) => { e.preventDefault(); action(item ? 'update' : 'add') }}>
          <label>Name<input className="input" required value={data.name} onChange={(e) => setData({ ...data, name: e.target.value })} /></label>
          <label>URL<input className="input mono" type="url" required value={data.url} onChange={(e) => setData({ ...data, url: e.target.value })} /></label>
          <label>Intervall (Sekunden)<input className="input" type="number" min="20" max="86400" value={data.interval} onChange={(e) => setData({ ...data, interval: Number(e.target.value) })} /></label>
          <button className="btn primary" disabled={busy}>Speichern</button>
        </form>}
        {item && <div className="row wrap gap6">
          <button className="btn" disabled={busy} onClick={() => action(item.state === 'Pausiert' ? 'resume' : 'pause')}>{item.state === 'Pausiert' ? 'Fortsetzen' : 'Pausieren'}</button>
          <button className="btn" disabled={busy} onClick={() => confirm('Monitor samt Verlauf löschen?') && action('delete')}><Trash2 size={14} />Löschen</button>
        </div>}
      </div>
    </aside>
  </>
}

import { useEffect, useState } from 'react'
import { api, refreshState } from '../api'

export type ChangeStatus = {
  status: 'clean' | 'dirty' | 'applied'
  pending: number
  remaining: number | null
  history: { t: number; what: string; errors?: string[] }[]
  can_undo: boolean
}

export default function ChangeConfirm() {
  const [txn, setTxn] = useState<ChangeStatus>()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  useEffect(() => {
    let active = true
    const load = () => api<ChangeStatus>('/api/firewall/txn').then((s) => active && setTxn(s)).catch(() => {})
    load()
    const timer = window.setInterval(load, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [])
  const post = async (action: 'confirm' | 'revert') => {
    setBusy(true)
    setMsg('')
    try {
      const r = await api<{ txn: ChangeStatus }>('/api/firewall/' + action, { method: 'POST', body: '{}' })
      setTxn(r.txn)
      await refreshState()
      setMsg(action === 'confirm' ? 'Änderung bestätigt.' : 'Änderung zurückgenommen.')
    } catch (e) { setMsg((e as Error).message) }
    finally { setBusy(false) }
  }
  if (txn?.status !== 'applied') return msg ? <div className="banner">{msg}</div> : null
  return <div className="banner warn">
    <b>Änderung prüfen</b><span className="dim grow">Automatische Rücknahme in {txn.remaining ?? '–'} s</span>
    {msg && <span className="err">{msg}</span>}
    <button className="btn sm" disabled={busy} onClick={() => post('revert')}>Zurücknehmen</button>
    <button className="btn sm primary" disabled={busy} onClick={() => post('confirm')}>Bestätigen</button>
  </div>
}

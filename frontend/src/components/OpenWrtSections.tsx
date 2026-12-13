import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2, X } from 'lucide-react'
import { api } from '../api'
import { ChangeStatus } from './ChangeConfirm'
import { Badge, Card } from './ui'

type Kind = 'zone' | 'redirect'
type Row = { uuid?: string; kind: Kind; enabled: boolean; fields: Record<string, string> }
const fields: Record<Kind, [string, string][]> = {
  zone: [['name', 'Name'], ['network', 'Netze'], ['device', 'Schnittstellen'], ['subnet', 'Subnetze'],
    ['input', 'Eingang'], ['output', 'Ausgang'], ['forward', 'Weiterleitung'], ['masq', 'Masquerading IPv4'],
    ['masq6', 'Masquerading IPv6'], ['mtu_fix', 'MSS-Clamping'], ['log', 'Protokollieren']],
  redirect: [['name', 'Name'], ['target', 'Zieltyp'], ['src', 'Quellzone'], ['src_ip', 'Quell-IP'],
    ['src_dip', 'Externe IP'], ['src_dport', 'Externer Port'], ['src_mac', 'Quell-MAC'], ['dest', 'Zielzone'],
    ['dest_ip', 'Interne IP'], ['dest_port', 'Interner Port'], ['proto', 'Protokoll'], ['family', 'IP-Familie'],
    ['reflection', 'NAT Reflection'], ['reflection_src', 'Reflection-Quelle']],
}

export default function OpenWrtSections({ kind, readOnly, onChange }: { kind: Kind; readOnly?: boolean; onChange: (txn: ChangeStatus) => void }) {
  const [rows, setRows] = useState<Row[]>([])
  const [edit, setEdit] = useState<Row>()
  const [err, setErr] = useState('')
  const load = () => api<{ entries: Row[] }>('/api/firewall/advanced').then((r) => setRows(r.entries.filter((item) => item.kind === kind))).catch((e: Error) => setErr(e.message))
  useEffect(() => { setEdit(undefined); setErr(''); load() }, [kind])
  async function post(path: string, data: object) {
    setErr('')
    try {
      const r = await api<{ txn: ChangeStatus }>('/api/firewall/' + path, { method: 'POST', body: JSON.stringify(data) })
      onChange(r.txn)
      await load()
      setEdit(undefined)
    } catch (e) { setErr((e as Error).message) }
  }
  return <>
    {err && <div className="err">{err}</div>}
    <Card title={kind === 'zone' ? 'Firewall-Zonen' : 'Weiterleitungen (NAT)'} flush act={!readOnly && (
      <button className="btn sm primary" onClick={() => setEdit({ kind, enabled: true, fields: kind === 'zone'
        ? { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' } : { target: 'DNAT', proto: 'tcp', family: 'any' } })}>
        <Plus size={14} />Hinzufügen
      </button>
    )}>
      <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Name</th><th>{kind === 'zone' ? 'Netze' : 'Quelle'}</th><th>{kind === 'zone' ? 'Eingang / Ausgang / Weiterleitung' : 'Ziel'}</th><th>Optionen</th>{!readOnly && <th>Aktionen</th>}</tr></thead>
        <tbody>{rows.map((row, i) => {
          const f = row.fields
          return <tr key={row.uuid}><td><b>{f.name || row.uuid}</b></td><td>{kind === 'zone' ? f.network || f.device || '–' : [f.src, f.src_ip, f.src_dport].filter(Boolean).join(' · ') || '–'}</td>
            <td>{kind === 'zone' ? [f.input, f.output, f.forward].join(' / ') : [f.dest, f.dest_ip, f.dest_port].filter(Boolean).join(' · ') || '–'}</td>
            <td>{kind === 'zone' ? <>{f.masq === '1' && <Badge>IPv4-NAT</Badge>}{f.masq6 === '1' && <Badge>IPv6-NAT</Badge>}</> : <Badge>{row.enabled ? f.target || 'DNAT' : 'Deaktiviert'} · {f.proto || 'alle'}</Badge>}</td>
            {!readOnly && <td><div className="row gap6">
              {kind === 'redirect' && <button className={'switch' + (row.enabled ? ' on' : '')} aria-label="Aktiv umschalten" onClick={() => post('rule/toggle', { uuid: row.uuid, enabled: !row.enabled })}><i /></button>}
              <button className="icon-btn" title="Nach oben" disabled={i === 0} onClick={() => post('rule/move', { uuid: row.uuid, before: rows[i - 1].uuid })}><ArrowUp size={14} /></button>
              <button className="icon-btn" title="Nach unten" disabled={i === rows.length - 1} onClick={() => post('rule/move', { uuid: rows[i + 1].uuid, before: row.uuid })}><ArrowDown size={14} /></button>
              <button className="icon-btn" title="Bearbeiten" onClick={() => setEdit(row)}><Pencil size={14} /></button>
            </div></td>}
          </tr>
        })}</tbody>
      </table></div>
      {!rows.length && <div className="empty">Keine Einträge</div>}
    </Card>
    {edit && <>
      <div className="scrim" onClick={() => setEdit(undefined)} />
      <aside className="drawer">
        <div className="drawer-h"><b className="grow">{edit.fields.name || (kind === 'zone' ? 'Neue Zone' : 'Neue Weiterleitung')}</b>
          <button className="icon-btn" aria-label="Schließen" onClick={() => setEdit(undefined)}><X size={18} /></button></div>
        <div className="drawer-b">
          {err && <div className="err">{err}</div>}
          <form className="form" onSubmit={(e) => { e.preventDefault(); post('advanced', edit) }}>
            {fields[kind].map(([field, label]) => <label key={field}>{label}<input className="input mono" value={edit.fields[field] || ''}
              onChange={(e) => setEdit({ ...edit, fields: { ...edit.fields, [field]: e.target.value } })} /></label>)}
            <div className="row wrap gap6"><button className="btn primary">Änderung vormerken</button>
              {edit.uuid && <button className="btn" type="button" onClick={() => confirm('Eintrag löschen?') && post('rule/delete', { uuid: edit.uuid })}><Trash2 size={14} />Löschen</button>}
            </div>
          </form>
        </div>
      </aside>
    </>}
  </>
}

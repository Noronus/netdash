import { useEffect, useState } from 'react'
import { CheckCircle2, CircleMinus, Loader2, Play, ShieldCheck, TriangleAlert, XCircle } from 'lucide-react'
import type { Full } from '../api'
import { xget, xpost } from '../x'
import { ago, dateTime } from '../format'
import { Card } from './ui'
import './verify.css'

type Res = { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; ms: number }
type Last = { t: number | null; ms: number | null; results: Res[] }

const ICON = { pass: CheckCircle2, warn: TriangleAlert, fail: XCircle, skip: CircleMinus }

/** one-click checklist of the router's health (backend/feat_verify.py); mount on the overview or health page */
export default function VerifyCard({ full }: { full: Full }) {
  const [d, setD] = useState<Last | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => { xget<Last>('verify', 'last').then(setD).catch((e) => setErr(e.message)) }, [])
  const run = () => {
    setBusy(true); setErr('')
    xpost<Last>('verify', 'run').then(setD).catch((e) => setErr(e.message)).finally(() => setBusy(false))
  }
  const res = d?.results || []
  const n = (s: string) => res.filter((r) => r.status === s).length
  const allOk = res.length > 0 && n('warn') === 0 && n('fail') === 0
  const cls = res.length === 0 ? '' : allOk ? 'vf-ok' : n('fail') ? 'vf-bad' : ''
  const sum = (full.x || {}).verify
  return (
    <Card className={cls} title="Verify" icon={<ShieldCheck size={16} />}
      act={<button className="btn sm primary" disabled={busy} onClick={run}>
        {busy ? <Loader2 size={14} className="vf-spin" /> : <Play size={14} />}{busy ? 'Running' : 'Run checks'}
      </button>}>
      <div className="vf-foot">
        {d?.t ? <span title={dateTime(d.t)}>Last run {ago(d.t)} ({d.ms != null ? (d.ms / 1000).toFixed(1) + ' s' : ''})</span>
          : <span>{sum?.t ? 'Last run ' + ago(sum.t) : 'Not run yet'}</span>}
        {res.length > 0 && <span>{n('pass')} passed, {n('warn')} warnings, {n('fail')} failed, {n('skip')} skipped</span>}
        {err && <span style={{ color: 'var(--bad)' }}>{err}</span>}
      </div>
      <div className="vf-list">
        {res.map((r) => {
          const I = ICON[r.status]
          return (
            <div className="vf-row" key={r.id}>
              <span className={'vf-ic ' + r.status}><I size={16} /></span>
              <b>{r.title}</b>
              <span className="vf-d">{r.detail}</span>
              <span className="vf-ms">{r.ms} ms</span>
            </div>
          )
        })}
        {res.length === 0 && !busy && <div className="empty">Run the checks to see the state of gateway, DNS, tunnels and more.</div>}
      </div>
    </Card>
  )
}

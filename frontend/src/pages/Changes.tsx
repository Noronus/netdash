import React, { useEffect, useMemo, useState } from 'react'
import { History } from 'lucide-react'
import { Full } from '../api'
import { xget } from '../x'
import { dateTime, num, bytes } from '../format'
import { Badge, Card, Seg } from '../components/ui'
import '../components/changes.css'

type Rev = { key: string; time: number; label: string; sub?: string; size?: number }
type Line = { t: ' ' | '+' | '-'; s: string }
type Hunk = { old_start: number; new_start: number; lines: Line[] }
type Diff = { hunks: Hunk[]; lines: number; truncated: boolean; added: number; removed: number }
type Src = 'opnsense' | 'adguard'

// one display row: old side and new side (null = empty), or a separator
type Row = { k: 'hunk' | 'gap'; text: string } | { k: 'row'; o?: [number, string, boolean]; n?: [number, string, boolean] }

function rowsOf(d: Diff): Row[] {
  const out: Row[] = []
  let prevEnd = 1
  for (const h of d.hunks) {
    const skipped = h.old_start - prevEnd
    if (skipped > 0) out.push({ k: 'gap', text: `${num(skipped)} unchanged lines` })
    let o = h.old_start, n = h.new_start
    out.push({ k: 'hunk', text: `Line ${o}` })
    let i = 0
    while (i < h.lines.length) {
      const l = h.lines[i]
      if (l.t === ' ') { out.push({ k: 'row', o: [o++, l.s, false], n: [n++, l.s, false] }); i++; continue }
      const dels: string[] = [], adds: string[] = []
      while (i < h.lines.length && h.lines[i].t === '-') dels.push(h.lines[i++].s)
      while (i < h.lines.length && h.lines[i].t === '+') adds.push(h.lines[i++].s)
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
        out.push({ k: 'row', o: k < dels.length ? [o++, dels[k], true] : undefined, n: k < adds.length ? [n++, adds[k], true] : undefined })
      }
    }
    prevEnd = o
  }
  return out
}

function unifiedRows(d: Diff) {
  const out: ({ k: 'hunk' | 'gap'; text: string } | { k: 'row'; o?: number; n?: number; t: string; s: string })[] = []
  let prevEnd = 1
  for (const h of d.hunks) {
    const skipped = h.old_start - prevEnd
    if (skipped > 0) out.push({ k: 'gap', text: `${num(skipped)} unchanged lines` })
    out.push({ k: 'hunk', text: `Line ${h.old_start}` })
    let o = h.old_start, n = h.new_start
    for (const l of h.lines) {
      if (l.t === ' ') out.push({ k: 'row', o: o++, n: n++, t: l.t, s: l.s })
      else if (l.t === '-') out.push({ k: 'row', o: o++, t: l.t, s: l.s })
      else out.push({ k: 'row', n: n++, t: l.t, s: l.s })
    }
    prevEnd = o
  }
  return out
}

function DiffView({ d, unified }: { d: Diff; unified: boolean }) {
  const split = useMemo(() => rowsOf(d), [d])
  const uni = useMemo(() => unifiedRows(d), [d])
  if (!d.hunks.length) return <div className="empty">No differences.</div>
  return (
    <div className="chg-diff">
      {unified ? uni.map((r, i) => r.k !== 'row' ? (
        r.k === 'hunk' ? <div key={i} className="chg-row uni"><span className="chg-hunk">{r.text}</span></div> : <div key={i} className="chg-row uni"><span className="chg-fold" style={{ cursor: 'default' }}>{r.text}</span></div>
      ) : (
        <div key={i} className="chg-row uni">
          <span className={'ln ' + (r.t === '-' ? 'del' : '')}>{r.o ?? ''}</span>
          <span className={'ln ' + (r.t === '+' ? 'add' : '')}>{r.n ?? ''}</span>
          <span className={r.t === '-' ? 'del' : r.t === '+' ? 'add' : ''}>{r.t === ' ' ? '  ' : r.t + ' '}{r.s}</span>
        </div>
      )) : split.map((r, i) => r.k !== 'row' ? (
        r.k === 'hunk' ? <div key={i} className="chg-row split"><span className="chg-hunk">{r.text}</span></div> : <div key={i} className="chg-row split"><span className="chg-fold" style={{ cursor: 'default' }}>{r.text}</span></div>
      ) : (
        <div key={i} className="chg-row split">
          <span className={'ln ' + (r.o?.[2] ? 'del' : '')}>{r.o?.[0] ?? ''}</span>
          <span className={r.o ? (r.o[2] ? 'del' : '') : 'empty-side'}>{r.o?.[1]}</span>
          <span className={'ln ' + (r.n?.[2] ? 'add' : '')}>{r.n?.[0] ?? ''}</span>
          <span className={r.n ? (r.n[2] ? 'add' : '') : 'empty-side'}>{r.n?.[1]}</span>
        </div>
      ))}
      {d.truncated && <div className="chg-fold" style={{ cursor: 'default' }}>Output cut off after {num(d.lines)} lines.</div>}
    </div>
  )
}

export default function Changes({ full }: { full: Full }) {
  const [src, setSrc] = useState<Src>('opnsense')
  const [revs, setRevs] = useState<Rev[]>([])
  const [picked, setPicked] = useState<string[]>([])   // keys, newest pick last
  const [diff, setDiff] = useState<Diff | null>(null)
  const [err, setErr] = useState('')
  const [unified, setUnified] = useState(() => window.innerWidth < 760)
  const latest = full.x?.confighist?.latest as number | undefined

  useEffect(() => {
    setRevs([]); setPicked([]); setDiff(null); setErr('')
    if (src === 'opnsense') {
      xget<{ items: any[]; current: any }>('confighist', 'list').then((r) => {
        const list: Rev[] = r.items.map((i) => ({ key: i.file, time: i.time, label: i.descr || 'Configuration change', sub: i.user || undefined, size: i.size }))
        if (r.current) list.unshift({ key: 'current', time: r.current.time, label: 'Current configuration', sub: r.current.user || undefined, size: r.current.size })
        setRevs(list)
        if (list.length >= 2) setPicked([list[1].key, list[0].key])
      }).catch((e) => setErr(e.message))
    } else {
      xget<{ items: { id: number; time: number; size: number }[] }>('confighist', 'snapshots', { src: 'adguard' }).then((r) => {
        const list: Rev[] = r.items.map((i) => ({ key: String(i.id), time: i.time, label: 'AdGuard settings changed', size: i.size }))
        setRevs(list)
        if (list.length >= 2) setPicked([list[1].key, list[0].key])
      }).catch((e) => setErr(e.message))
    }
  }, [src, latest])

  // older revision on the left, newer on the right
  const [a, b] = useMemo(() => {
    if (picked.length < 2) return [null, null]
    const idx = (k: string) => revs.findIndex((r) => r.key === k)
    return idx(picked[0]) > idx(picked[1]) ? [picked[0], picked[1]] : [picked[1], picked[0]]
  }, [picked, revs])

  useEffect(() => {
    if (!a || !b) { setDiff(null); return }
    let dead = false
    setDiff(null); setErr('')
    const q: Record<string, string> = src === 'adguard' ? { src: 'adguard', a, b } : { a, b }
    xget<Diff>('confighist', 'diff', q).then((d) => { if (!dead) setDiff(d) }).catch((e) => { if (!dead) setErr(e.message) })
    return () => { dead = true }
  }, [a, b, src])

  const pick = (k: string) => setPicked((p) => p.includes(k) ? p.filter((x) => x !== k) : [...p.slice(-1), k])
  const ra = revs.find((r) => r.key === a), rb = revs.find((r) => r.key === b)

  return (
    <div className="chg">
      <Card title="Revisions" icon={<History size={16} />} flush
        act={<Seg value={src} options={[['opnsense', 'OPNsense'], ['adguard', 'AdGuard']]} onChange={setSrc} />}>
        <div className="chg-list">
          {revs.map((r) => (
            <div key={r.key} className={'chg-item' + (r.key === a ? ' a' : r.key === b ? ' b' : '')} onClick={() => pick(r.key)}>
              <div className="row"><b className="grow ell" title={r.label}>{r.label}</b>
                {r.key === a && <span className="tag" style={{ color: 'var(--bad)' }}>OLD</span>}
                {r.key === b && <span className="tag" style={{ color: 'var(--ok)' }}>NEW</span>}</div>
              <span className="dim" style={{ fontSize: 12 }}>{dateTime(r.time)}{r.sub ? ' · ' + r.sub : ''}{r.size ? ' · ' + bytes(r.size) : ''}</span>
            </div>
          ))}
          {!revs.length && !err && <div className="empty">{src === 'adguard' ? 'No snapshots yet. A snapshot is taken every 5 minutes when something changed.' : 'Loading …'}</div>}
        </div>
      </Card>
      <Card title={ra && rb ? `${dateTime(ra.time)} → ${dateTime(rb.time)}` : 'Differences'} flush
        act={<>
          {diff && <><Badge t="ok">+{num(diff.added)}</Badge><Badge t="bad">−{num(diff.removed)}</Badge></>}
          <Seg value={unified ? 'u' : 's'} options={[['s', 'Side by side'], ['u', 'Unified']]} onChange={(v) => setUnified(v === 'u')} />
        </>}>
        {err && <div className="err" style={{ padding: 16 }}>{err}</div>}
        {!err && picked.length < 2 && <div className="empty">Pick two revisions to compare.</div>}
        {!err && picked.length === 2 && !diff && <div className="empty">Loading …</div>}
        {diff && <DiffView d={diff} unified={unified} />}
        {src === 'opnsense' && <div className="dim" style={{ fontSize: 12, padding: '8px 16px' }}>Passwords, keys and other secrets are masked; a changed secret shows a different short hash.</div>}
      </Card>
    </div>
  )
}

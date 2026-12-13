import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ScrollText } from 'lucide-react'
import { xget } from '../x'
import { Card } from './ui'
import './changes.css'

type Src = { id: string; label: string }
type Tail = { lines: string[]; offset: number; size: number; reset: boolean }
const MAX_KEEP = 3000

function level(l: string): '' | 'warn' | 'bad' {
  if (/\b(error|err|crit|critical|alert|emerg|fatal|failed|failure)\b/i.test(l)) return 'bad'
  if (/\b(warn|warning)\b/i.test(l)) return 'warn'
  return ''
}

/** Read-only log viewer for the fixed log sources of the backend. */
export default function LogPane() {
  const [sources, setSources] = useState<Src[]>([])
  const [src, setSrc] = useState('')
  const [follow, setFollow] = useState(true)
  const [filter, setFilter] = useState('')
  const [lines, setLines] = useState<string[]>([])
  const [err, setErr] = useState('')
  const offset = useRef<number | null>(null)
  const view = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const gen = useRef(0)

  useEffect(() => {
    xget<{ sources: Src[] }>('syslog', 'sources').then((r) => { setSources(r.sources); if (r.sources[0]) setSrc((s) => s || r.sources[0].id) }).catch((e) => setErr(e.message))
  }, [])

  const poll = useCallback(async (initial: boolean) => {
    if (!src) return
    const g = gen.current
    try {
      const q: Record<string, string | number> = { src, lines: 300 }
      if (filter) q.grep = filter
      if (!initial && offset.current != null) q.after = offset.current
      const r = await xget<Tail>('syslog', 'tail', q)
      if (g !== gen.current) return
      offset.current = r.offset
      setErr('')
      if (initial || r.reset) setLines(r.lines)
      else if (r.lines.length) setLines((p) => p.concat(r.lines).slice(-MAX_KEEP))
    } catch (e: any) { if (g === gen.current) setErr(e.message) }
  }, [src, filter])

  // a new source or filter starts from the end of the file again
  useEffect(() => {
    gen.current++
    offset.current = null
    stick.current = true
    setLines([])
    const t = setTimeout(() => poll(true), filter ? 250 : 0)
    return () => clearTimeout(t)
  }, [poll])

  useEffect(() => {
    if (!follow) return
    const t = setInterval(() => poll(false), 2000)
    return () => clearInterval(t)
  }, [follow, poll])

  useEffect(() => {
    const el = view.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [lines])

  const onScroll = () => {
    const el = view.current
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30
  }

  return (
    <Card title="Logs" icon={<ScrollText size={16} />} flush>
      <div className="logp-bar">
        <select className="input" value={src} onChange={(e) => setSrc(e.target.value)}>
          {sources.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        <input className="input grow" style={{ minWidth: 140 }} placeholder="Filter (plain text)" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="check row" style={{ gap: 6 }}>
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          {follow && <span className="logp-live" />}Follow
        </label>
      </div>
      {err && <div className="err" style={{ padding: '8px 16px 0' }}>{err}</div>}
      {!sources.length && !err && <div className="empty">No log sources found.</div>}
      <div className="logp-view" ref={view} onScroll={onScroll}>
        {lines.map((l, i) => <div key={i} className={'logp-line ' + level(l)}>{l}</div>)}
        {!lines.length && <div className="logp-line dim">No lines{filter ? ' match the filter' : ''}.</div>}
      </div>
    </Card>
  )
}

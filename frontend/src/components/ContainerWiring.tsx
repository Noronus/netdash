import React, { useEffect, useState } from 'react'
import { Box, ExternalLink, Plus } from 'lucide-react'
import { Full } from '../api'
import { xget } from '../x'
import { Badge, Card, Dot } from './ui'
import './changes.css'

type Item = {
  name: string; state: string | null; image: string | null; ports: { private: number; public: number | null; type: string }[]
  proxy_host: string | null; rewrite: string | null; suggested_host: string
}

/** Unraid containers with their reverse proxy entry and DNS rewrite; creating one happens on the Proxy page. */
export default function ContainerWiring({ full }: { full: Full }) {
  const [items, setItems] = useState<Item[] | null>(null)
  const [err, setErr] = useState('')
  const un = full.unraid
  const n = un?.containers?.length ?? 0
  useEffect(() => {
    let dead = false
    const load = () => xget<Item[]>('containers', 'list').then((r) => { if (!dead) { setItems(r); setErr('') } }).catch((e) => { if (!dead) setErr(e.message) })
    load()
    const t = setInterval(load, 60000)
    return () => { dead = true; clearInterval(t) }
  }, [n])
  if (!un) return null

  const link = (c: Item) => {
    const p = c.ports.find((x) => x.public)
    const q = new URLSearchParams({ new: c.suggested_host.split('.')[0], host: un.ip || '' })
    if (p?.public) q.set('port', String(p.public))
    return '#/proxy?' + q.toString()
  }
  const run = (items || []).filter((c) => (c.state || '').toUpperCase() === 'RUNNING')
  const open = run.filter((c) => !c.proxy_host && c.ports.length).length
  return (
    <Card title="Container wiring" icon={<Box size={16} />}
      act={items && <span>{open ? `${open} running without a proxy entry` : 'all running containers wired'}</span>}>
      {err && <div className="err">{err}</div>}
      {!items && !err && <div className="dim">Loading …</div>}
      <div className="cw-grid">
        {(items || []).map((c) => {
          const up = (c.state || '').toUpperCase() === 'RUNNING'
          return (
            <div key={c.name} className="cw-item">
              <div className="row">
                <Dot t={up ? 'ok' : 'off'} />
                <b className="grow ell">{c.name}</b>
                {c.ports.length > 0 && <span className="mono dim">{c.ports.filter((p) => p.public).map((p) => p.public).slice(0, 3).join(', ')}</span>}
              </div>
              <div className="cw-badges">
                {c.proxy_host
                  ? <a href={'https://' + c.proxy_host} target="_blank" rel="noreferrer" title="Open"><Badge t="ok">Proxy: {c.proxy_host} <ExternalLink size={10} /></Badge></a>
                  : <Badge>No proxy entry</Badge>}
                {c.proxy_host && <Badge t={c.rewrite ? 'ok' : 'warn'}>{c.rewrite ? 'DNS ' + c.rewrite : 'No DNS rewrite'}</Badge>}
              </div>
              {!c.proxy_host && c.ports.some((p) => p.public) && (
                <a className="btn sm" style={{ alignSelf: 'flex-start' }} href={link(c)}><Plus size={13} />Create proxy entry</a>
              )}
            </div>
          )
        })}
      </div>
    </Card>
  )
}

import React, { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, Lock, Pencil, Plus, ShieldAlert, ShieldHalf, Trash2, X } from 'lucide-react'
import { api, Full, refreshState } from '../api'
import { Badge, Card, SrcError } from '../components/ui'
import { ago, bytes, num } from '../format'

// firewall on the VPS (extras/vps/netdash-vps, chain NETDASH-FW): own rules + fixed and automatic ones from the helper
type Proto = 'tcp' | 'udp' | 'tcpudp' | 'icmp' | 'any'
type URule = { id: string; action: 'accept' | 'drop'; proto: Proto; port: string; source: string; family: 'both' | '4' | '6'; comment: string; enabled: boolean }
type Cfg = { enabled: boolean; ping: boolean; auto: { wg: boolean; forwards: boolean; docker: boolean }; rules: URule[] }
type Eff = { id: string; src: string; action: string; proto: string; port?: string; source?: string; family?: string; comment: string; enabled?: boolean; packets?: number | null; bytes?: number | null }
type Lst = { proto: string; port: number; process: string; state: 'open' | 'limited' | 'blocked'; why: string }
type Fw = { config: Cfg; effective: Eff[]; listeners: Lst[]; pending: boolean; timer: string; active: boolean; wan_if: string; wan_ip: string; file: string }

const SRC: Record<string, string> = { fixed: 'fixed', user: 'custom', wg: 'WireGuard', forward: 'Port forward', docker: 'Docker' }
const PROTO: Record<string, string> = { tcp: 'TCP', udp: 'UDP', tcpudp: 'TCP+UDP', icmp: 'ICMP', ping: 'Ping', any: 'any' }
const famLabel = (f?: string) => (f === '4' ? ' v4' : f === '6' ? ' v6' : '')

export default function VpsFirewall({ full }: { full: Full }) {
  const v = full.vps as any
  const fw: Fw | undefined = v?.fw
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [toast, setToast] = useState('')
  const [edit, setEdit] = useState<{ r: URule | null; idx: number } | null>(null)
  useEffect(() => { if (toast) { const t = setTimeout(() => setToast(''), 6000); return () => clearTimeout(t) } }, [toast])

  if (!v) return <Card title="VPS firewall"><SrcError src={full.sources.vps} label="VPS" /></Card>
  if (!fw) return (
    <Card title="VPS firewall" icon={<ShieldHalf size={16} />}>
      <div className="err">{v.fw_error || 'The helper on the VPS does not know the firewall yet (update netdash-vps, see extras/vps).'}</div>
    </Card>
  )
  const cfg = fw.config

  async function push(next: Cfg, msg: string) {
    setBusy(true); setErr('')
    try {
      await api('/api/vps/firewall', { method: 'POST', body: JSON.stringify({ config: next }) })
      await refreshState()
      setToast(msg); setEdit(null)
    } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  const setRules = (rules: URule[], msg: string) => push({ ...cfg, rules }, msg)
  const move = (i: number, d: number) => {
    const j = i + d
    if (j < 0 || j >= cfg.rules.length) return
    const r = [...cfg.rules]; [r[i], r[j]] = [r[j], r[i]]
    setRules(r, 'Order changed.')
  }
  const dropped = fw.effective.find((r) => r.id === 'default')
  const open = fw.listeners.filter((l) => l.state !== 'blocked')
  const userIdx = new Map(cfg.rules.map((r, i) => [r.id, i]))

  return (
    <>
      <div className="grid">
        <Card className="c3" title="Status" icon={<ShieldHalf size={16} />}>
          <div className="row" style={{ gap: 10 }}>
            <button className={'switch' + (cfg.enabled ? ' on' : '')} disabled={busy}
              onClick={() => (cfg.enabled ? confirm('Turn off the firewall on the VPS? Everything listening there becomes reachable (only the hosting provider\'s firewall remains in front).') : true)
                && push({ ...cfg, enabled: !cfg.enabled }, cfg.enabled ? 'Firewall turned off.' : 'Firewall turned on and confirmed.')}><i /></button>
            <div className="col" style={{ gap: 0 }}>
              <b>{cfg.enabled ? 'active' : 'off'}</b>
              <span className="dim" style={{ fontSize: 12 }}>{fw.wan_if} · {fw.wan_ip}</span>
            </div>
          </div>
        </Card>
        <Card className="c3" title="Custom rules"><div className="kpi"><div className="v">{cfg.rules.filter((r) => r.enabled).length}<small>/ {cfg.rules.length} active</small></div><div className="s">{fw.effective.filter((r) => ['wg', 'forward', 'docker'].includes(r.src)).length} automatic</div></div></Card>
        <Card className="c3" title="Open from outside"><div className="kpi"><div className="v">{open.length}<small>/ {fw.listeners.length} ports</small></div><div className="s">listening on the VPS</div></div></Card>
        <Card className="c3" title="Dropped" icon={<ShieldAlert size={16} />}><div className="kpi"><div className="v" style={{ color: cfg.enabled ? 'var(--bad)' : undefined }}>{dropped?.packets != null && cfg.enabled ? num(dropped.packets) : '–'}</div><div className="s">packets since the rules were last loaded</div></div></Card>
      </div>

      {fw.pending && <div className="banner acc"><b>Change is being verified …</b><span className="dim grow">Without confirmation the VPS rolls it back after 60 s.</span></div>}
      {err && <div className="err">{err}</div>}

      <Card title="Rules (top to bottom, first match wins)" icon={<ShieldHalf size={16} />} flush
        act={<button className="btn sm primary" disabled={busy} onClick={() => setEdit({ r: null, idx: -1 })}><Plus size={14} />New rule</button>}>
        <div className="tbl-wrap">
          <table className="tbl">
            <thead><tr><th style={{ width: 54 }}></th><th>Action</th><th>Direction</th><th>Protocol</th><th>Port</th><th>Source</th><th>Description</th><th>Origin</th><th className="r">Hits</th><th></th></tr></thead>
            <tbody>
              <tr style={{ cursor: 'default' }} title="Connections the VPS initiates itself (updates, DNS, NetBird, tunnel to the home network) are not filtered">
                <td><Lock size={13} className="dim" /></td>
                <td><Badge t="ok">Allow</Badge></td>
                <td><span className="badge">out</span></td>
                <td><span className="dim">any</span></td><td className="mono"><span className="dim">any</span></td><td className="mono"><span className="dim">any</span></td>
                <td>outbound traffic from the VPS (not filtered)</td>
                <td><span className="badge">fixed</span></td><td className="r num dim">–</td><td></td>
              </tr>
              {fw.effective.map((r) => {
                const ui = userIdx.get(r.id)
                const own = r.src === 'user' && ui !== undefined
                const u = own ? cfg.rules[ui!] : null
                const on = r.enabled !== false && (r.id !== 'default' || cfg.enabled)
                return (
                  <tr key={r.src + r.id} className={on ? '' : 'off'} style={own ? undefined : { cursor: 'default' }} onClick={() => own && setEdit({ r: u, idx: ui! })}>
                    <td onClick={(e) => e.stopPropagation()}>
                      {own ? <button className={'switch' + (u!.enabled ? ' on' : '')} disabled={busy} title={u!.enabled ? 'disable' : 'enable'}
                        onClick={() => setRules(cfg.rules.map((x, j) => (j === ui ? { ...x, enabled: !x.enabled } : x)), `Rule ${u!.enabled ? 'disabled' : 'enabled'}.`)}><i /></button>
                        : <Lock size={13} className="dim" />}
                    </td>
                    <td><Badge t={!on ? undefined : r.action === 'accept' ? 'ok' : 'bad'}>{r.action === 'accept' ? 'Allow' : 'Drop'}</Badge></td>
                    <td>{r.id === 'est'
                      ? <span className="badge" title="Packets belonging to an already allowed connection (conntrack ESTABLISHED/RELATED): replies to outbound connections and to inbound ones that a rule below has allowed. This rule never lets new connections in.">reply</span>
                      : <span className="badge">in</span>}</td>
                    <td>{PROTO[r.proto] || r.proto}<span className="dim">{famLabel(r.family)}</span></td>
                    <td className="mono">{r.port || <span className="dim">any</span>}</td>
                    <td className="mono">{r.source || <span className="dim">any</span>}</td>
                    <td className="ell" style={{ maxWidth: 340 }} title={r.comment}>{r.comment || <span className="dim">–</span>}</td>
                    <td><span className={'badge' + (r.src === 'user' ? ' acc' : '')}>{SRC[r.src] || r.src}</span></td>
                    <td className="r num dim" title={r.bytes != null ? bytes(r.bytes) : ''}>{r.packets ? num(r.packets) : '–'}</td>
                    <td className="r" onClick={(e) => e.stopPropagation()}>
                      {own && (
                        <div className="row" style={{ gap: 0, justifyContent: 'flex-end' }}>
                          <button className="icon-btn" style={{ width: 26, height: 26 }} disabled={busy} title="move up" onClick={() => move(ui!, -1)}><ArrowUp size={13} /></button>
                          <button className="icon-btn" style={{ width: 26, height: 26 }} disabled={busy} title="move down" onClick={() => move(ui!, 1)}><ArrowDown size={13} /></button>
                          <button className="icon-btn" style={{ width: 26, height: 26 }} title="edit" onClick={() => setEdit({ r: u, idx: ui! })}><Pencil size={13} /></button>
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid">
        <Card className="c6" title="What is listening, and is it reachable from outside?" flush>
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Port</th><th>Service</th><th>From outside</th><th>Why</th></tr></thead>
              <tbody>
                {fw.listeners.map((l) => (
                  <tr key={l.proto + l.port} style={{ cursor: 'default' }}>
                    <td className="mono">{l.proto.toUpperCase()} {l.port}</td>
                    <td className="dim">{l.process || '–'}</td>
                    <td><Badge t={l.state === 'open' ? 'warn' : l.state === 'limited' ? 'acc' : 'ok'}>{l.state === 'open' ? 'open' : l.state === 'limited' ? 'restricted' : 'blocked'}</Badge></td>
                    <td className="dim ell" style={{ maxWidth: 260, fontSize: 12.5 }} title={l.why}>{l.why}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="dim" style={{ fontSize: 12, padding: '8px 16px 12px' }}>Port forwards to the home network do not listen on the VPS itself; they appear in the rules as "Port forward".</div>
        </Card>
        <Card className="c6" title="Settings">
          <div className="col" style={{ gap: 10 }}>
            <Toggle on={cfg.ping} busy={busy} label="Reply to ping (ICMP echo)" onClick={() => push({ ...cfg, ping: !cfg.ping }, cfg.ping ? 'Ping blocked.' : 'Ping allowed.')} />
            <div className="lbl-sm" style={{ marginTop: 4 }}>Allow automatically</div>
            <Toggle on={cfg.auto.wg} busy={busy} label="Ports of all WireGuard tunnels (including NetBird)" onClick={() => push({ ...cfg, auto: { ...cfg.auto, wg: !cfg.auto.wg } }, 'Saved.')} />
            <Toggle on={cfg.auto.forwards} busy={busy} label="Ports of port forwards (new forwards are open immediately)" onClick={() => push({ ...cfg, auto: { ...cfg.auto, forwards: !cfg.auto.forwards } }, 'Saved.')} />
            <Toggle on={cfg.auto.docker} busy={busy} label="Ports published by Docker" onClick={() => push({ ...cfg, auto: { ...cfg.auto, docker: !cfg.auto.docker } }, 'Saved.')} />
            <div className="dim" style={{ fontSize: 12, lineHeight: 1.55 }}>
              Applies to everything arriving from the internet via {fw.wan_if} (IPv4 and IPv6); tunnels and Docker networks are left untouched.
              SSH is always open. Every change takes effect immediately; if the VPS no longer answers over a new SSH connection afterwards,
              it rolls the change back after 60 s. Rules are stored on the VPS in {fw.file}.
              {v.history?.[0] && <> · Last: {v.history[0].what} {ago(v.history[0].t)}</>}
            </div>
          </div>
        </Card>
      </div>

      {edit && <RuleEditor r={edit.r} busy={busy} err={err} onClose={() => { setEdit(null); setErr('') }}
        onSave={(nr) => setRules(edit.idx >= 0 ? cfg.rules.map((x, j) => (j === edit.idx ? nr : x)) : [...cfg.rules, nr], 'Rule saved and active.')}
        onDelete={edit.idx >= 0 ? () => setRules(cfg.rules.filter((_, j) => j !== edit.idx), 'Rule deleted.') : undefined} />}
      {toast && <div className="toast">{toast}</div>}
    </>
  )
}

function Toggle({ on, busy, label, onClick }: { on: boolean; busy: boolean; label: string; onClick: () => void }) {
  return <div className="row" style={{ gap: 10 }}><button className={'switch' + (on ? ' on' : '')} disabled={busy} onClick={onClick}><i /></button><span>{label}</span></div>
}

function RuleEditor({ r, busy, err, onClose, onSave, onDelete }: {
  r: URule | null; busy: boolean; err: string; onClose: () => void; onSave: (r: URule) => void; onDelete?: () => void
}) {
  const [x, setX] = useState<URule>(r ? { ...r } : { id: '', action: 'accept', proto: 'tcp', port: '', source: '', family: 'both', comment: '', enabled: true })
  const [del, setDel] = useState(false)
  const up = (p: Partial<URule>) => setX((o) => ({ ...o, ...p }))
  const hasPort = x.proto === 'tcp' || x.proto === 'udp' || x.proto === 'tcpudp'
  const portOk = !x.port || /^\d{1,5}(-\d{1,5})?$/.test(x.port.trim())
  const srcOk = !x.source || /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(x.source.trim())
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer">
        <div className="drawer-h">
          <div className="col grow"><b style={{ fontSize: 17 }}>{r ? 'Edit rule' : 'New rule'}</b><span className="dim" style={{ fontSize: 12.5 }}>VPS firewall · inbound from the internet</span></div>
          <button className="icon-btn" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="drawer-b">
          <div className="form">
            <div className="row" style={{ gap: 10 }}>
              <label className="grow">Action<select className="input" value={x.action} onChange={(e) => up({ action: e.target.value as any })}><option value="accept">Allow</option><option value="drop">Drop</option></select></label>
              <label className="grow">Protocol<select className="input" value={x.proto} onChange={(e) => up({ proto: e.target.value as Proto })}>
                <option value="tcp">TCP</option><option value="udp">UDP</option><option value="tcpudp">TCP+UDP</option><option value="icmp">ICMP</option><option value="any">any</option>
              </select></label>
            </div>
            {hasPort && <label>Port<input className="input mono" value={x.port} placeholder="empty = any, e.g. 443 or 8000-8100" onChange={(e) => up({ port: e.target.value.replace(/[^\d-]/g, '') })} /></label>}
            <label>Source<input className="input mono" value={x.source} placeholder="empty = any, e.g. 203.0.113.7 or 198.51.100.0/24" onChange={(e) => up({ source: e.target.value.trim() })} /></label>
            <label>IP version<select className="input" value={x.family} onChange={(e) => up({ family: e.target.value as any })}><option value="both">IPv4 and IPv6</option><option value="4">IPv4 only</option><option value="6">IPv6 only</option></select></label>
            <label>Description<input className="input" maxLength={60} value={x.comment} onChange={(e) => up({ comment: e.target.value })} placeholder="e.g. Web server" /></label>
            <label className="check" style={{ alignSelf: 'flex-start', padding: 0 }}><input type="checkbox" checked={x.enabled} onChange={(e) => up({ enabled: e.target.checked })} />active</label>
          </div>
          {err && <div className="err">{err}</div>}
          <div className="row" style={{ gap: 8 }}>
            <button className="btn primary" disabled={busy || !portOk || !srcOk} onClick={() => onSave({ ...x, port: hasPort ? x.port.trim() : '' })}>{busy ? 'Sending to VPS …' : 'Save'}</button>
            <span className="grow" />
            {onDelete && !del && <button className="btn" style={{ color: 'var(--bad)' }} onClick={() => setDel(true)}><Trash2 size={14} />Delete</button>}
            {onDelete && del && <button className="btn" style={{ background: 'var(--bad)', color: '#fff', borderColor: 'var(--bad)' }} disabled={busy} onClick={onDelete}>Really delete</button>}
          </div>
          <div className="dim" style={{ fontSize: 12 }}>New rules go to the end of the custom rules, before the automatic ones. Takes effect immediately; if the VPS stops answering afterwards, it rolls the change back after 60 s.</div>
        </div>
      </aside>
    </>
  )
}

import React from 'react'
import { Full } from '../api'
import './kiosk.css'

/** thresholds that decide the scene; every visual state maps to one of these numbers */
export const WEATHER = { cloudMs: 40, rainLoss: 1, spikeFactor: 3, spikeMin: 30, nightFrom: 20, nightTo: 6 }

export type Weather = {
  sky: 'clear' | 'clouds' | 'rain' | 'storm'
  night: boolean
  delay: number | null
  loss: number | null
  gwDown: boolean
  openAlerts: number
  spike: boolean
  caption: string
}

const numOf = (v: any): number | null => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(',', '.'))
  return isFinite(n) ? n : null
}

/** gateway numbers of the first monitored gateway (worst delay and loss over all of them) */
export function gwStats(full: Full) {
  const gws = (full.gateways || []).filter((g) => g.delay && g.delay !== '~')
  let delay: number | null = null, loss: number | null = null, down = false
  for (const g of gws) {
    const d = numOf(g.delay), l = numOf(g.loss)
    if (d != null && (delay == null || d > delay)) delay = d
    if (l != null && (loss == null || l > loss)) loss = l
    if (/down/i.test(g.status || '')) down = true
  }
  return { delay, loss, down, gws }
}

export function openAlerts(full: Full): any[] {
  const r = full.x?.alerts?.recent
  return Array.isArray(r) ? r.filter((a: any) => a && !a.ack && !a.resolved) : []
}

/** latest hour of blocked DNS queries is far above the earlier hours */
export function blockedSpike(full: Full): boolean {
  const s = full.adguard?.series_b || []
  if (s.length < 6) return false
  const last = s[s.length - 1]
  const prev = s.slice(0, -1)
  const avg = prev.reduce((a, b) => a + b, 0) / prev.length
  return last >= WEATHER.spikeMin && last > avg * WEATHER.spikeFactor
}

export function weatherOf(full: Full, hour = new Date().getHours()): Weather {
  const { delay, loss, down } = gwStats(full)
  const al = openAlerts(full).length
  const spike = blockedSpike(full)
  const night = hour >= WEATHER.nightFrom || hour < WEATHER.nightTo
  const rain = (loss ?? 0) >= WEATHER.rainLoss
  const storm = down || spike || al > 0
  const clouds = (delay ?? 0) >= WEATHER.cloudMs
  const sky = storm ? 'storm' : rain ? 'rain' : clouds ? 'clouds' : 'clear'
  const d = delay == null ? 'no gateway data' : Math.round(delay) + ' ms'
  const l = loss == null ? '' : loss > 0 ? ', ' + loss + ' % loss' : ', no loss'
  let caption: string
  if (down) caption = 'Storm: gateway down'
  else if (al > 0) caption = 'Storm: ' + al + (al === 1 ? ' open alert' : ' open alerts')
  else if (spike) caption = 'Storm: blocked queries spiking'
  else if (rain) caption = 'Rain: ' + d + l
  else if (clouds) caption = 'Cloudy: ' + d + ', no loss'
  else caption = (night ? 'Clear night: ' : 'Clear: ') + d + l
  return { sky, night, delay, loss, gwDown: down, openAlerts: al, spike, caption }
}

const TIP =
  `Clouds: gateway delay at least ${WEATHER.cloudMs} ms\n` +
  `Rain: packet loss at least ${WEATHER.rainLoss} %\n` +
  `Lightning: gateway down, an open alert, or blocked DNS queries in the last hour above ${WEATHER.spikeFactor}x the earlier hourly average (min ${WEATHER.spikeMin})\n` +
  `Night: ${WEATHER.nightFrom}:00 to ${WEATHER.nightTo}:00 local time`

const Cloud = ({ x, y, s = 1, dark }: { x: number; y: number; s?: number; dark?: boolean }) => (
  <g transform={`translate(${x} ${y}) scale(${s})`} className={'nw-cloud' + (dark ? ' dark' : '')}>
    <ellipse cx="0" cy="6" rx="22" ry="8" />
    <circle cx="-9" cy="0" r="9" />
    <circle cx="5" cy="-4" r="12" />
    <circle cx="16" cy="3" r="8" />
  </g>
)

export default function NetWeather({ full, compact }: { full: Full; compact?: boolean }) {
  const w = weatherOf(full)
  const wet = w.sky === 'rain' || w.sky === 'storm'
  const cloudy = w.sky !== 'clear'
  return (
    <div className={'nw nw-' + w.sky + (w.night ? ' night' : '') + (compact ? ' compact' : '')} title={TIP}>
      <svg viewBox="0 0 160 90" role="img" aria-label={w.caption} preserveAspectRatio={compact ? 'xMidYMid slice' : 'xMidYMid meet'}>
        <rect className="nw-sky" x="-600" y="-300" width="1360" height="690" />
        {w.night && (
          <g className="nw-stars">
            {[[14, 12], [38, 30], [62, 10], [96, 22], [128, 12], [144, 36], [80, 40], [24, 52]].map(([x, y], i) => (
              <circle key={i} cx={x} cy={y} r={i % 3 ? 0.9 : 1.3} style={{ animationDelay: i * 0.4 + 's' }} />
            ))}
          </g>
        )}
        {w.sky === 'clear' || w.sky === 'clouds' ? (
          <g transform="translate(122 32)" className={w.night ? 'nw-moon' : 'nw-sun'}>
            {w.night ? (
              <path d="M6 -12 A13 13 0 1 0 12 8 A10 10 0 0 1 6 -12 Z" />
            ) : (
              <>
                <g className="nw-rays">
                  {Array.from({ length: 12 }, (_, i) => (
                    <line key={i} x1="0" y1="-19" x2="0" y2="-26" transform={`rotate(${i * 30})`} />
                  ))}
                </g>
                <circle r="13" />
              </>
            )}
          </g>
        ) : null}
        {cloudy && (
          <>
            <g className="nw-drift a"><Cloud x={46} y={30} s={1.25} dark={wet} /></g>
            <g className="nw-drift b"><Cloud x={100} y={42} s={1} dark={wet} /></g>
          </>
        )}
        {w.sky === 'clear' && <g className="nw-drift c"><Cloud x={40} y={62} s={0.6} /></g>}
        {wet && (
          <g className="nw-rain">
            {Array.from({ length: 14 }, (_, i) => (
              <line key={i} x1={20 + i * 9} y1="52" x2={17 + i * 9} y2="62" style={{ animationDelay: (i % 5) * 0.18 + 's' }} />
            ))}
          </g>
        )}
        {w.sky === 'storm' && <path className="nw-bolt" d="M86 44 L74 64 L84 64 L78 82 L98 58 L87 58 L94 44 Z" />}
      </svg>
      <div className="nw-cap">{w.caption}</div>
    </div>
  )
}

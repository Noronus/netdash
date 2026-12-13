import { useSyncExternalStore } from 'react'
import { scheduleSnap } from './pixelSnap'

/* Appearance, stored per browser in localStorage and applied to <html> before the first render (main.tsx):
   - data-theme: absent = follow the system (the original dark/light look), "dark", "light", or "kontur" (theme-kontur.css)
   - class kp-<palette>: the Kontur palette (the DNS flow re-reads its canvas colours when the class attribute changes)
   - --k-accent-user: optional accent override for Kontur */

export type ThemeId = 'auto' | 'dark' | 'light' | 'kontur'
export type PaletteId = 'glut' | 'mokka' | 'tiefsee' | 'onyx' | 'schiefer'
export type Appearance = { theme: ThemeId; palette: PaletteId; accent: string | null }

export const THEMES: [ThemeId, string][] = [['auto', 'System'], ['dark', 'Dunkel'], ['light', 'Hell'], ['kontur', 'Kontur']]
export const PALETTES: [PaletteId, string, string][] = [
  ['glut', 'Glut', 'Dunkelgrau, Orange'],
  ['mokka', 'Mokka', 'Warmbraun, Lachs'],
  ['tiefsee', 'Tiefsee', 'Marine, Cyan'],
  ['onyx', 'Onyx', 'Schwarz, Rosé, ruhig'],
  ['schiefer', 'Schiefer', 'Anthrazit, Periwinkle'],
]

const KEY = 'netdash.appearance'
const DEFAULT: Appearance = { theme: 'auto', palette: 'glut', accent: null }

function load(): Appearance {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null')
    if (v && THEMES.some((t) => t[0] === v.theme)) {
      return { theme: v.theme, palette: PALETTES.some((p) => p[0] === v.palette) ? v.palette : 'glut', accent: /^#[0-9a-f]{6}$/i.test(v.accent || '') ? v.accent : null }
    }
  } catch { /* storage blocked: defaults */ }
  return DEFAULT
}

let cur = load()
const subs = new Set<() => void>()

export function applyAppearance(a: Appearance = cur) {
  const root = document.documentElement
  if (a.theme === 'auto') root.removeAttribute('data-theme')
  else root.setAttribute('data-theme', a.theme)
  if (a.theme === 'kontur' && a.accent) root.style.setProperty('--k-accent-user', a.accent)
  else root.style.removeProperty('--k-accent-user')
  const acc = a.theme === 'kontur' ? a.accent || paletteAccent(a.palette) : null
  if (acc) root.style.setProperty('--k-on-accent-user', onColor(acc))
  else root.style.removeProperty('--k-on-accent-user')
  // set last and always: the class mutation tells canvas consumers (DnsFlow) to re-read the colours
  // k-px: the four pixel-font palettes (ring borders, pixel type); Onyx is the calm sans one
  const keep = Array.from(root.classList).filter((c) => !c.startsWith('kp-') && c !== 'k-px')
  const add = a.theme === 'kontur' ? ['kp-' + a.palette, ...(a.palette === 'onyx' ? [] : ['k-px'])] : []
  root.setAttribute('class', [...keep, ...add].join(' '))
  scheduleSnap()
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', a.theme === 'kontur' ? getComputedStyle(root).getPropertyValue('--k-bg').trim() || '#0b0e14' : '#0b0e14')
}

/** a palette's own accent, read from its class in theme-kontur.css */
export function paletteAccent(p: PaletteId) {
  const el = document.createElement('span')
  el.className = 'kp-' + p
  el.hidden = true
  document.documentElement.appendChild(el)
  const v = getComputedStyle(el).getPropertyValue('--k-acc').trim()
  el.remove()
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : '#808080'
}

/** a palette role colour (e.g. --k-window, --k-ok) of one palette */
export function paletteColor(p: PaletteId, name: string) {
  const el = document.createElement('span')
  el.className = 'kp-' + p
  el.hidden = true
  document.documentElement.appendChild(el)
  const v = getComputedStyle(el).getPropertyValue(name).trim()
  el.remove()
  return v
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
/** WCAG relative luminance of a #rrggbb colour */
export function luminance(hex: string) {
  const [r, g, b] = rgb(hex).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
export function contrast(a: string, b: string) {
  const x = luminance(a), y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}
/** black or white, whichever reads better on this fill */
export function onColor(fill: string) {
  return contrast(fill, '#000000') >= contrast(fill, '#ffffff') ? '#000' : '#fff'
}
/** rough perceptual distance between two colours (redmean), 0..~765 */
export function colorDistance(a: string, b: string) {
  const [r1, g1, b1] = rgb(a), [r2, g2, b2] = rgb(b), rm = (r1 + r2) / 2
  return Math.sqrt((2 + rm / 256) * (r1 - r2) ** 2 + 4 * (g1 - g2) ** 2 + (2 + (255 - rm) / 256) * (b1 - b2) ** 2)
}

export function setAppearance(p: Partial<Appearance>) {
  cur = { ...cur, ...p }
  try { localStorage.setItem(KEY, JSON.stringify(cur)) } catch { /* not persisted */ }
  applyAppearance(cur)
  subs.forEach((f) => f())
}

export function useAppearance(): Appearance {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb) }, () => cur)
}

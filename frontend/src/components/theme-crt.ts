// CRT / retro theme switch: a class on <html> (theme-crt plus theme-crt-amber or theme-crt-green), see crt.css
import './crt.css'

export type CrtMode = 'off' | 'amber' | 'green'
const KEY = 'netdash.crt'

export function getCrt(): CrtMode {
  try {
    const v = localStorage.getItem(KEY)
    return v === 'amber' || v === 'green' ? v : 'off'
  } catch { return 'off' }
}

function apply(mode: CrtMode) {
  const c = document.documentElement.classList
  c.remove('theme-crt', 'theme-crt-amber', 'theme-crt-green')
  if (mode !== 'off') c.add('theme-crt', 'theme-crt-' + mode)
}

export function setCrt(mode: CrtMode) {
  try { mode === 'off' ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, mode) } catch { /* private mode */ }
  apply(mode)
}

/** call once on start (main.tsx) */
export function initCrt() { apply(getCrt()) }

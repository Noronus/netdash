// Helpers for the optional feature modules (backend/feat_*.py, routed under /api/x/<feature>/...)
import { api, Full } from './api'

export function xget<T = any>(feature: string, path = '', query?: Record<string, string | number>): Promise<T> {
  const qs = query ? '?' + new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString() : ''
  return api<T>(`/api/x/${feature}/${path}${qs}`)
}

export function xpost<T = any>(feature: string, path: string, body: any = {}): Promise<T> {
  return api<T>(`/api/x/${feature}/${path}`, { method: 'POST', body: JSON.stringify(body) })
}

/** the summary a feature sends with every full update (null while the backend does not ship it) */
export function xsum<T = any>(full: Full, feature: string): T | null {
  return (full.x && full.x[feature]) ?? null
}

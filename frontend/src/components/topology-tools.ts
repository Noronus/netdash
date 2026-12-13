// Helpers for the network map: weathermap colours / widths and the SVG / PNG export.

const STOPS: [number, [number, number, number]][] = [
  [0, [99, 109, 128]],      // idle grey
  [0.05, [47, 191, 113]],   // green
  [0.4, [47, 191, 113]],
  [0.6, [235, 200, 40]],    // yellow
  [0.7, [245, 165, 36]],    // orange
  [0.8, [242, 85, 90]],     // red
]

/** utilisation 0..1+ -> colour: grey, green, yellow, orange, red (> 80 %) */
export function loadColor(u: number): string {
  if (!(u > 0)) return rgb(STOPS[0][1])
  for (let i = 1; i < STOPS.length; i++) {
    const [x1, c1] = STOPS[i], [x0, c0] = STOPS[i - 1]
    if (u <= x1) {
      const f = (u - x0) / (x1 - x0)
      return rgb(c0.map((v, k) => v + (c1[k] - v) * f) as [number, number, number])
    }
  }
  return rgb(STOPS[STOPS.length - 1][1])
}
const rgb = (c: number[]) => `rgb(${c.map((v) => Math.round(v)).join(',')})`

/** 0..1 on a log scale: 10 kbit/s = 0, 1 Gbit/s = 1 */
const logNorm = (bitsPerS: number) => Math.min(1, Math.max(0, Math.log10(Math.max(bitsPerS, 1) / 1e4) / 5))

export type LinkLook = { color: string; width: number; dur: number; active: boolean; reverse: boolean; util: number }

/** rx / tx in bytes per second as given by the API, speed in Mbit/s (defaults to 1 Gbit/s) */
export function linkLook(rx: number, tx: number, speedMbit?: number | null): LinkLook {
  const cap = (speedMbit && speedMbit > 0 ? speedMbit : 1000) * 1e6
  const bits = (rx + tx) * 8
  const util = Math.max(rx, tx) * 8 / cap
  const n = logNorm(bits)
  return { color: loadColor(util), width: +(1.5 + 5.5 * n).toFixed(2), dur: +(2.4 - 2.0 * n).toFixed(2), active: bits > 2e4, reverse: tx > rx, util }
}

export function mbit(bytesPerS: number) {
  const m = bytesPerS * 8 / 1e6
  return (m >= 100 ? m.toFixed(0) : m >= 1 ? m.toFixed(1) : m.toFixed(2)) + ' Mbit/s'
}

// ---------- export ----------

const PROPS = [
  'display', 'position', 'top', 'left', 'right', 'bottom', 'box-sizing', 'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'align-items', 'align-self', 'justify-content', 'gap', 'row-gap', 'column-gap',
  'grid-template-columns', 'grid-template-rows', 'place-items',
  'color', 'background-color', 'background-image', 'opacity', 'transform', 'overflow', 'overflow-x', 'overflow-y',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
  'box-shadow', 'outline', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-align', 'text-overflow', 'white-space',
  'text-transform', 'vertical-align', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
]

function inline(src: Element, dst: Element) {
  const cs = getComputedStyle(src)
  let s = ''
  for (const p of PROPS) {
    const v = cs.getPropertyValue(p)
    if (v) s += `${p}:${v};`
  }
  ;(dst as HTMLElement).setAttribute('style', s)
  if (dst.tagName.toLowerCase() === 'button') dst.removeAttribute('disabled')
  const a = src.children, b = dst.children
  for (let i = 0; i < a.length && i < b.length; i++) inline(a[i], b[i])
}

let fontCss: Promise<string> | null = null
/** Inter as a data URL so the exported picture keeps the font (an SVG used as image can not load external fonts) */
function embeddedFont(): Promise<string> {
  fontCss ||= (async () => {
    try {
      const r = await fetch('/inter-latin-wght.woff2')
      if (!r.ok) return ''
      const buf = new Uint8Array(await r.arrayBuffer())
      let bin = ''
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
      return `@font-face{font-family:"Inter";font-weight:100 900;src:url(data:font/woff2;base64,${btoa(bin)}) format("woff2");}`
    } catch { return '' }
  })()
  return fontCss
}

/** The map is HTML, not one SVG: it is serialised as an SVG with a foreignObject that holds a copy of the DOM with inlined computed styles. */
export async function mapSvg(el: HTMLElement): Promise<{ svg: string; w: number; h: number }> {
  const w = Math.ceil(el.scrollWidth), h = Math.ceil(el.scrollHeight)
  const clone = el.cloneNode(true) as HTMLElement
  inline(el, clone)
  clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
  clone.style.transform = 'none'
  clone.style.width = w + 'px'
  clone.style.height = h + 'px'
  clone.style.overflow = 'visible'
  clone.style.background = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#0b0d12'
  const html = new XMLSerializer().serializeToString(clone)
  const font = await embeddedFont()
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    (font ? `<style>${font}</style>` : '') + `<foreignObject x="0" y="0" width="${w}" height="${h}">${html}</foreignObject></svg>`
  return { svg, w, h }
}

function save(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

export async function exportMap(el: HTMLElement, kind: 'svg' | 'png') {
  const { svg, w, h } = await mapSvg(el)
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
  if (kind === 'svg') return save(new Blob([svg], { type: 'image/svg+xml' }), `netdash-map-${stamp}.svg`)
  const img = new Image()
  await new Promise<void>((ok, err) => {
    img.onload = () => ok()
    img.onerror = () => err(new Error('The browser could not render the map picture'))
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  })
  const scale = Math.min(2, 8000 / Math.max(w, h))
  const c = document.createElement('canvas')
  c.width = Math.round(w * scale)
  c.height = Math.round(h * scale)
  const g = c.getContext('2d')!
  g.scale(scale, scale)
  g.drawImage(img, 0, 0, w, h)
  const blob: Blob | null = await new Promise((ok) => c.toBlob(ok, 'image/png'))
  if (!blob) throw new Error('PNG export failed')
  save(blob, `netdash-map-${stamp}.png`)
}

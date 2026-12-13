/* Kontur pixel palettes only (<html class="k-px">): the pixel faces smear when a text run or a ring border starts on
   a fraction of a device pixel, which flex centring and fractional grid columns produce. After layout, every text run
   and every framed box is measured; when it is off the grid, the topmost ancestor that carries the same fraction is
   nudged with `translate` onto whole device pixels, which moves its whole subtree. Nodes are never moved or wrapped,
   so React keeps owning the DOM; the only thing written is an inline `translate` (React never sets that property). */

const BOXES = '.card, .btn, .input, select, .badge, .meter, .dot, .dev-ic, .seg button, .chip, .fnode, .tport, .tdev, .tmini, .tile, .tip, .upd, .banner, .look-pal, .switch, input[type=checkbox]'
const MARK = 'data-ksnap'
let queued = 0
let last = 0
let obs: MutationObserver | null = null

const on = () => document.documentElement.classList.contains('k-px')

function frac(v: number, dpr: number) {
  // halves go left/up: a nudge to the right or down could poke 1px out of a scroll box and add a scrollbar
  const d = v * dpr
  return (Math.ceil(d - 0.5) - d) / dpr
}

function blocky(el: Element) {
  const d = getComputedStyle(el).display
  return d !== 'inline' && d !== 'contents' && d !== 'table-row' && d !== 'table-cell' && d !== 'table-row-group'
}

/** has its own background or border, so moving it alone would blur its edges */
function framed(el: Element) {
  const cs = getComputedStyle(el)
  return cs.backgroundImage !== 'none' || cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderLeftWidth) > 0
}

function snap() {
  queued = 0
  last = performance.now()
  const marked = document.querySelectorAll<HTMLElement>('[' + MARK + ']')
  marked.forEach((e) => {
    e.style.translate = ''; e.style.textIndent = ''
    if (e.hasAttribute('data-kpl')) { e.style.removeProperty('padding-left'); e.style.paddingLeft = e.getAttribute('data-kpl') || ''; e.removeAttribute('data-kpl') }
    e.removeAttribute(MARK)
  })
  if (!on()) return
  const dpr = window.devicePixelRatio || 1
  const range = document.createRange()
  const shifted = new Set<Element>()
  for (let pass = 0; pass < 4; pass++) {
    const jobs = new Map<HTMLElement, [number, number]>()
    const consider = (start: Element, left: number, top: number, text: boolean) => {
      const dx = frac(left, dpr), dy = frac(top, dpr)
      if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return
      // climb to the topmost block ancestor that is off the grid by the same amount
      let pick: HTMLElement | null = null
      for (let e: Element | null = start; e && e !== document.body; e = e.parentElement) {
        if (!blocky(e)) continue
        const b = e.getBoundingClientRect()
        if (Math.abs(frac(b.left, dpr) - dx) > 0.01 || Math.abs(frac(b.top, dpr) - dy) > 0.01) break
        pick = e as HTMLElement
      }
      // the box is on the grid but its text is not (centred inside it): move the text's own element when it is unframed
      // (a table cell may move sideways: its only frame is a horizontal hairline)
      if (!pick && text) {
        let e: Element | null = start
        while (e && getComputedStyle(e).display === 'inline') e = e.parentElement
        const d = e ? getComputedStyle(e).display : ''
        if (e && e !== document.body && (d === 'table-cell' ? Math.abs(dy) < 0.01 : blocky(e) && !framed(e))) pick = e as HTMLElement
        // a framed box with centred text (equal-width tabs): move only the text, by indenting the line twice the offset
        else if (e && (d === 'inline-block' || d === 'block') && Math.abs(dy) < 0.01 && getComputedStyle(e).textAlign === 'center') {
          const h = e as HTMLElement
          h.style.textIndent = +((parseFloat(h.style.textIndent) || 0) + 2 * dx).toFixed(3) + 'px'
          h.setAttribute(MARK, '')
        }
        // a stretched flex box centring its label (full-width buttons): widen the left padding by twice the offset
        else if (e && d.includes('flex') && Math.abs(dy) < 0.01 && getComputedStyle(e).justifyContent === 'center') {
          const h = e as HTMLElement
          if (!h.hasAttribute('data-kpl')) h.setAttribute('data-kpl', h.style.paddingLeft)
          h.style.setProperty('padding-left', +(parseFloat(getComputedStyle(h).paddingLeft) + 2 * dx).toFixed(3) + 'px', 'important')
          h.setAttribute(MARK, '')
        }
      }
      if (pick && !shifted.has(pick) && !jobs.has(pick)) jobs.set(pick, [dx, dy])
    }
    const walk = document.createTreeWalker(document.getElementById('root') || document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.nodeValue && n.nodeValue.trim() && n.parentElement && !n.parentElement.closest('svg, script, style') ? 1 : 2),
    })
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      range.selectNodeContents(n)
      const b = range.getClientRects()[0]
      if (b && b.width) consider(n.parentElement!, b.left, b.top, true)
    }
    document.querySelectorAll(BOXES).forEach((el) => {
      const b = el.getBoundingClientRect()
      if (b.width) consider(el, b.left, b.top, false)
    })
    if (!jobs.size) break
    // only the outermost job of a subtree in this pass; the next pass re-measures what is inside it
    jobs.forEach((_, e) => { for (let a = e.parentElement; a; a = a.parentElement) if (jobs.has(a as HTMLElement)) { jobs.delete(e); break } })
    jobs.forEach(([dx, dy], e) => {
      shifted.add(e)
      e.style.translate = `${+dx.toFixed(3)}px ${+dy.toFixed(3)}px`
      e.setAttribute(MARK, '')
    })
  }
  obs?.takeRecords()
  if (import.meta.env.DEV) (window as any).__ksnapMs = performance.now() - last
}

/** run soon, at most about five times a second */
export function scheduleSnap() {
  if (queued) return
  const wait = Math.max(0, 200 - (performance.now() - last))
  queued = window.setTimeout(() => requestAnimationFrame(snap), wait)
}

export function startPixelSnap() {
  if (obs) return
  obs = new MutationObserver((m) => { if (on() && m.some((r) => !(r.target instanceof Element && r.target.hasAttribute(MARK)))) scheduleSnap() })
  obs.observe(document.body, { subtree: true, childList: true, characterData: true })
  window.addEventListener('resize', scheduleSnap)
  window.addEventListener('hashchange', scheduleSnap)
  document.fonts?.ready.then(scheduleSnap)
  scheduleSnap()
}

// Zoom, pan and expand for figures (standalone diagrams and charts, and the
// ones a doc embeds). One CSS transform moves a layer holding both the drawing
// and its comment pins, so pins stay on their node or mark at any scale (they
// are counter-scaled through --pin-scale to keep their size), and every point
// a comment records stays a fraction of the layer's transformed box.
//
// Inline, the page keeps its scroll: only Ctrl/Cmd+wheel (and trackpad pinch,
// which browsers send as Ctrl+wheel) zooms. Expanded, the figure fills the
// window above the page but under the floating composer and popovers, the
// wheel pans and Escape closes it. A drag pans once zoomed; a drag never
// counts as a click, so it does not pick a comment target.

export interface View {
  readonly scale: number
  readonly x: number
  readonly y: number
}

export interface Box {
  /** The layer's untransformed size. */
  readonly width: number
  readonly height: number
  /** The layer's untransformed offset inside the viewport. */
  readonly left: number
  readonly top: number
  /** The viewport's size. */
  readonly viewWidth: number
  readonly viewHeight: number
}

export const MAX_SCALE = 8
const DRAG_THRESHOLD = 4

const clampAxis = (at: number, size: number, offset: number, view: number): number =>
  // `+ 0` turns -0 into 0.
  (size <= view ? (view - size) / 2 - offset : Math.min(-offset, Math.max(view - size - offset, at))) + 0

/** Keeps the content centred when it fits and edge to edge when it does not. */
export const clampView = (view: View, box: Box): View => ({
  scale: view.scale,
  x: clampAxis(view.x, box.width * view.scale, box.left, box.viewWidth),
  y: clampAxis(view.y, box.height * view.scale, box.top, box.viewHeight)
})

/** Scales to `scale` about `(px, py)` (viewport coordinates), keeping that spot under the pointer. */
export const zoomAt = (view: View, scale: number, px: number, py: number, box: Box, min: number): View => {
  const next = Math.min(MAX_SCALE, Math.max(min, scale))
  const k = next / view.scale
  // The spot in layer coordinates stays put: left + x' + k·(p − left − x) = p.
  const x = px - box.left - (px - box.left - view.x) * k
  const y = py - box.top - (py - box.top - view.y) * k
  return clampView({ scale: next, x, y }, box)
}

/** The scale that fits the whole layer in the viewport, with a margin. */
export const fitScale = (box: Box, margin = 32): number =>
  Math.max(0.1, Math.min(4, (box.viewWidth - margin) / box.width, (box.viewHeight - margin) / box.height))

/** A wheel delta as a zoom factor: pinch steps are small, mouse wheel notches are capped. */
export const wheelFactor = (deltaY: number, deltaMode: number): number => {
  const pixels = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY
  return Math.exp(-Math.max(-60, Math.min(60, pixels)) * 0.01)
}

export interface ZoomOptions {
  /** What expands to fill the window. */
  readonly host: HTMLElement
  /** Clips the layer and takes the gestures. */
  readonly viewport: HTMLElement
  /** Transformed: the drawing and its pins. */
  readonly layer: HTMLElement
  /** Where the zoom buttons go. */
  readonly controls: HTMLElement
  /** "diagram" or "chart", for labels. */
  readonly noun: string
  /** Called after the view moves, so a stale hover outline can be dropped. */
  readonly onChange?: () => void
}

export interface Zoom {
  readonly reset: () => void
  readonly dispose: () => void
}

const button = (text: string, label: string, className = "zoom-button"): HTMLButtonElement => {
  const element = document.createElement("button")
  element.type = "button"
  element.className = className
  element.textContent = text
  element.title = label
  element.setAttribute("aria-label", label)
  return element
}

export const makeZoom = (options: ZoomOptions): Zoom => {
  const { controls, host, layer, noun, viewport } = options
  let view: View = { scale: 1, x: 0, y: 0 }
  let expanded = false
  let lockedWidth = false

  viewport.classList.add("zoom-viewport")
  layer.classList.add("zoom-layer")
  viewport.tabIndex = 0
  viewport.setAttribute("aria-label", `${noun}: Ctrl or Cmd + scroll, or + and −, to zoom; drag or arrow keys to pan`)

  const out = button("−", "Zoom out")
  const zoomIn = button("+", "Zoom in")
  const fit = button("Fit", "Reset zoom")
  const expand = button("Expand", `Expand the ${noun}`, "zoom-button zoom-expand")
  expand.setAttribute("aria-pressed", "false")
  const group = document.createElement("span")
  group.className = "zoom-controls"
  group.setAttribute("role", "toolbar")
  group.setAttribute("aria-label", `Zoom the ${noun}`)
  group.append(out, zoomIn, fit, expand)
  controls.append(group)

  const box = (): Box => ({
    width: layer.offsetWidth || 1,
    height: layer.offsetHeight || 1,
    left: layer.offsetLeft,
    top: layer.offsetTop,
    viewWidth: viewport.clientWidth,
    viewHeight: viewport.clientHeight
  })
  const minScale = () => (expanded ? Math.min(1, fitScale(box())) / 2 : 1)
  const resting = (): View => (expanded ? clampView({ scale: fitScale(box()), x: 0, y: 0 }, box()) : { scale: 1, x: 0, y: 0 })

  const apply = (next: View) => {
    view = next
    const identity = next.scale === 1 && next.x === 0 && next.y === 0
    layer.style.transform = identity ? "" : `translate(${next.x}px, ${next.y}px) scale(${next.scale})`
    layer.style.setProperty("--pin-scale", String(1 / next.scale))
    viewport.classList.toggle("zoomed", expanded || next.scale > 1.001)
    out.disabled = next.scale <= minScale() + 1e-3
    zoomIn.disabled = next.scale >= MAX_SCALE - 1e-3
    options.onChange?.()
  }

  const zoomBy = (factor: number, px?: number, py?: number) => {
    const b = box()
    apply(zoomAt(view, view.scale * factor, px ?? b.viewWidth / 2, py ?? b.viewHeight / 2, b, minScale()))
  }
  const panBy = (dx: number, dy: number) => apply(clampView({ ...view, x: view.x + dx, y: view.y + dy }, box()))
  const reset = () => apply(resting())

  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && expanded) {
      // Leave Escape to an open composer or popover.
      if (event.target instanceof Element && event.target.closest(".float") !== null) return
      event.preventDefault()
      setExpanded(false)
    }
  }
  const setExpanded = (next: boolean) => {
    if (next === expanded) return
    if (next) {
      // The drawing keeps its inline width, so charts are not drawn again; the transform fits it to the window.
      if (layer.style.width === "") {
        layer.style.width = `${layer.offsetWidth}px`
        lockedWidth = true
      }
    } else if (lockedWidth) {
      layer.style.width = ""
      lockedWidth = false
    }
    expanded = next
    host.classList.toggle("zoom-expanded", next)
    expand.textContent = next ? "Close" : "Expand"
    expand.setAttribute("aria-pressed", String(next))
    expand.setAttribute("aria-label", next ? `Close the expanded ${noun}` : `Expand the ${noun}`)
    expand.title = expand.getAttribute("aria-label")!
    if (next) document.addEventListener("keydown", onKey)
    else document.removeEventListener("keydown", onKey)
    reset()
    if (next) viewport.focus({ preventScroll: true })
  }

  const onWheel = (event: WheelEvent) => {
    const zooming = event.ctrlKey || event.metaKey
    if (!zooming && !expanded) return
    event.preventDefault()
    const rect = viewport.getBoundingClientRect()
    if (zooming) zoomBy(wheelFactor(event.deltaY, event.deltaMode), event.clientX - rect.left, event.clientY - rect.top)
    else panBy(-event.deltaX, -event.deltaY)
  }

  // Pointers: one drags (once past the threshold), two pinch.
  const pointers = new Map<number, { x: number; y: number }>()
  let drag: { x: number; y: number; moved: boolean } | undefined
  let pinch: { distance: number } | undefined
  const swallowClick = () => {
    const stop = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
    }
    // Window capture runs before the doc's own capture listener, which picks targets.
    window.addEventListener("click", stop, { capture: true, once: true })
    setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0)
  }
  const spread = () => {
    const [a, b] = Array.from(pointers.values())
    return { distance: Math.hypot(a!.x - b!.x, a!.y - b!.y), x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }
  }
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest("button") !== null)) return
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointers.size === 2) {
      pinch = { distance: spread().distance }
      drag = undefined
    } else if (pointers.size === 1) {
      drag = { x: event.clientX, y: event.clientY, moved: false }
    }
  }
  const onPointerMove = (event: PointerEvent) => {
    if (!pointers.has(event.pointerId)) return
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pinch !== undefined && pointers.size === 2) {
      const now = spread()
      const rect = viewport.getBoundingClientRect()
      zoomBy(now.distance / pinch.distance, now.x - rect.left, now.y - rect.top)
      pinch.distance = now.distance
      return
    }
    if (drag === undefined || !viewport.classList.contains("zoomed")) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    if (!drag.moved) {
      drag.moved = true
      viewport.setPointerCapture(event.pointerId)
      viewport.classList.add("panning")
    }
    drag.x = event.clientX
    drag.y = event.clientY
    panBy(dx, dy)
  }
  const onPointerUp = (event: PointerEvent) => {
    if (!pointers.delete(event.pointerId)) return
    if (drag?.moved === true || pinch !== undefined) swallowClick()
    if (pointers.size < 2) pinch = undefined
    if (pointers.size === 0) {
      drag = undefined
      viewport.classList.remove("panning")
    }
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target !== viewport || event.altKey || event.ctrlKey || event.metaKey) return
    const step = 40
    const actions: Record<string, () => void> = {
      "+": () => zoomBy(1.25),
      "=": () => zoomBy(1.25),
      "-": () => zoomBy(0.8),
      "0": reset,
      ArrowLeft: () => panBy(step, 0),
      ArrowRight: () => panBy(-step, 0),
      ArrowUp: () => panBy(0, step),
      ArrowDown: () => panBy(0, -step)
    }
    const action = actions[event.key]
    // Arrows scroll the page unless the figure is zoomed.
    if (action === undefined || (event.key.startsWith("Arrow") && !viewport.classList.contains("zoomed"))) return
    event.preventDefault()
    action()
  }
  const onOut = () => zoomBy(0.8)
  const onIn = () => zoomBy(1.25)
  const onExpand = () => setExpanded(!expanded)
  const onResize = () => (expanded ? reset() : apply(clampView(view, box())))

  viewport.addEventListener("wheel", onWheel, { passive: false })
  viewport.addEventListener("pointerdown", onPointerDown)
  viewport.addEventListener("pointermove", onPointerMove)
  viewport.addEventListener("pointerup", onPointerUp)
  viewport.addEventListener("pointercancel", onPointerUp)
  viewport.addEventListener("keydown", onKeyDown)
  out.addEventListener("click", onOut)
  zoomIn.addEventListener("click", onIn)
  fit.addEventListener("click", reset)
  expand.addEventListener("click", onExpand)
  window.addEventListener("resize", onResize)
  apply(view)

  return {
    reset,
    dispose: () => {
      if (expanded) setExpanded(false)
      viewport.removeEventListener("wheel", onWheel)
      viewport.removeEventListener("pointerdown", onPointerDown)
      viewport.removeEventListener("pointermove", onPointerMove)
      viewport.removeEventListener("pointerup", onPointerUp)
      viewport.removeEventListener("pointercancel", onPointerUp)
      viewport.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("resize", onResize)
      document.removeEventListener("keydown", onKey)
      group.remove()
    }
  }
}

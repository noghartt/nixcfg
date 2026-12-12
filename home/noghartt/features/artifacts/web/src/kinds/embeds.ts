// The figures a doc embeds (docs/artifacts.md, Kinds): a ```mermaid block drawn
// by Pele and a ```vega-lite block drawn by vega-embed, each in place of its
// code at the content's full width, under a caption bar naming the kind with a
// "View source" toggle. The libraries load on demand; a block one of them
// cannot draw shows its message instead of a figure. Charts without a width of
// their own fill the column and are drawn again when it changes width, and
// with the app's theme when it changes. Each figure zooms, pans and expands
// (zoom.ts) from buttons in its caption bar; its pins move with it.
import type { ChartAnchor, DiagramAnchor, EmbedType } from "../../../shared/src/Anchors.ts"
import type { Mark } from "../domain/Selection.ts"
import { chartHit, type VegaItem } from "./chart.ts"
import { chartSpec } from "./chartSpec.ts"
import { diagramHit, diagramPin, drawDiagram, ELEMENT, loadPele, markDiagram } from "./diagram.ts"
import { normalize } from "./docElements.ts"
import { pinFor, pointIn } from "./figure.ts"
import { drawVegaLite } from "./vega.ts"
import { makeZoom } from "./zoom.ts"

/** The spot under the pointer inside a figure: the standalone kind's anchor, its label and its box. */
export interface EmbedHit {
  /** The same element or mark from one pointer move to the next. */
  readonly key: unknown
  readonly inner: DiagramAnchor | ChartAnchor
  readonly label: string
  readonly box: DOMRect
}

export interface Embed {
  readonly type: EmbedType
  readonly figure: HTMLElement
  /** A few words naming the figure, for a whole-block anchor: a chart's title, a diagram's first line. */
  readonly text: string
  /** Draws the figure; charts draw again for a new theme, diagrams follow it through CSS. */
  readonly draw: (dark: boolean) => Promise<void>
  readonly hit: (target: EventTarget | null, event: MouseEvent) => EmbedHit | undefined
  readonly paintPins: (marks: ReadonlyArray<{ readonly mark: Mark; readonly inner: DiagramAnchor | ChartAnchor }>, active: string | null) => void
  readonly dispose: () => void
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag)
  if (className !== undefined) element.className = className
  return element
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const titleText = (title: unknown): string =>
  typeof title === "string"
    ? title
    : Array.isArray(title)
    ? title.filter((line) => typeof line === "string").join(" ")
    : typeof title === "object" && title !== null && "text" in title
    ? titleText((title as { text: unknown }).text)
    : ""

/** A chart's title (or description), a diagram's first line (`flowchart LR`, `sequenceDiagram`). */
export const embedText = (type: EmbedType, source: string): string => {
  if (type === "mermaid") {
    const line = source.split("\n").map((text) => text.trim()).find((text) => text !== "" && text !== "---" && !text.startsWith("%%"))
    return normalize(line ?? "").slice(0, 300)
  }
  try {
    const spec = JSON.parse(source) as Record<string, unknown>
    const text = titleText(spec.title) || (typeof spec.description === "string" ? spec.description : "")
    return normalize(text).slice(0, 300)
  } catch {
    return ""
  }
}

/** The Vega scenegraph item an SVG element was drawn for (Vega binds it as `__data__`). */
const itemAt = (target: Element, root: Element): { item: VegaItem; element: Element } | undefined => {
  for (let node: Element | null = target; node !== null && node !== root; node = node.parentElement) {
    const item = (node as Element & { __data__?: VegaItem }).__data__
    if (item !== undefined && item !== null) return { item, element: node }
  }
  return undefined
}

/** Axes, legends and titles are the chart's furniture, not its data. */
const isDataMark = (item: VegaItem): boolean =>
  item.mark?.marktype !== "group" && !/^(axis|legend|title)/.test(item.mark?.role ?? "")

let sources = 0

/** Turns a placeholder `<figure>` into the embed's figure and returns its controller. */
export const buildEmbed = (figure: HTMLElement, type: EmbedType, source: string, onZoom: () => void = () => {}): Embed => {
  const chart = type === "vega-lite"
  const kindName = chart ? "Vega-Lite chart" : "Mermaid diagram"
  figure.className = chart ? "embed embed-chart" : "embed embed-diagram"
  figure.removeAttribute("data-embed-at")
  figure.dataset.embed = type
  figure.setAttribute("aria-label", kindName)

  const bar = make("figcaption", "embed-bar")
  const name = make("span", "embed-kind")
  name.textContent = kindName
  const toggle = make("button", "embed-toggle")
  toggle.type = "button"
  toggle.textContent = "View source"
  toggle.setAttribute("aria-expanded", "false")
  const code = make("pre", "embed-source")
  code.id = `embed-source-${++sources}`
  code.hidden = true
  const codeText = make("code")
  codeText.textContent = source
  code.append(codeText)
  toggle.setAttribute("aria-controls", code.id)
  const tools = make("span", "embed-tools")
  tools.append(toggle)
  bar.append(name, tools)
  const stage = make("div", "embed-stage")
  const canvas = make("div", "embed-canvas")
  const pins = make("div", "figure-pins")
  stage.append(canvas, pins)
  const viewport = make("div", "embed-viewport")
  viewport.append(stage)
  figure.replaceChildren(bar, viewport, code)
  const zoom = makeZoom({
    host: figure,
    viewport,
    layer: stage,
    controls: tools,
    noun: chart ? "chart" : "diagram",
    onChange: onZoom
  })

  const onToggle = () => {
    const open = code.hidden
    code.hidden = !open
    toggle.setAttribute("aria-expanded", String(open))
    toggle.textContent = open ? "Hide source" : "View source"
  }
  toggle.addEventListener("click", onToggle)

  let disposed = false
  const fail = (message: string) => {
    const box = make("div", "embed-error")
    box.textContent = message
    canvas.replaceChildren(box)
    figure.classList.add("embed-broken")
  }

  type Pinned = ReadonlyArray<{ readonly mark: Mark; readonly inner: DiagramAnchor | ChartAnchor }>
  let lastPins: { marks: Pinned; active: string | null } = { marks: [], active: null }
  // A diagram's pins follow their node, edge or group (and outline it); a chart's sit at their points.
  const paintPins = (marks: Pinned, active: string | null) => {
    lastPins = { marks, active }
    if (!chart) markDiagram(canvas, marks.map(({ inner, mark }) => ({ id: mark.id, anchor: inner as DiagramAnchor })), active)
    pins.replaceChildren(...marks.map(({ inner, mark }) => {
      const at = chart ? { point: inner.point, missing: false } : diagramPin(stage, canvas, inner as DiagramAnchor)
      return pinFor(mark, at.point, mark.id === active, at.missing)
    }))
  }

  let draw: (dark: boolean) => Promise<void>
  let stop = () => {}
  if (!chart) {
    let drawn = false
    draw = async () => {
      if (drawn) return
      drawn = true
      const pele = await loadPele()
      if (disposed) return
      try {
        drawDiagram(pele, canvas, source)
        // Pins painted before the drawing existed sat at their stored points: put them on their elements.
        paintPins(lastPins.marks, lastPins.active)
      } catch (error) {
        fail(`Pele cannot draw this diagram: ${messageOf(error)}`)
      }
    }
  } else {
    let spec: Record<string, unknown> | undefined
    let problem: string | undefined
    try {
      spec = chartSpec(source)
    } catch (error) {
      problem = `This chart's spec is not JSON: ${messageOf(error)}`
    }
    // A single view without a width of its own fills the column (Vega-Lite's "container" width).
    const fill = spec !== undefined && spec.width === undefined && ("mark" in spec || "layer" in spec)
    stage.classList.toggle("embed-stage-fill", fill)
    let finalize: (() => void) | undefined
    let generation = 0
    let width = 0
    let theme = false
    draw = async (dark) => {
      theme = dark
      if (spec === undefined) return fail(problem ?? "This chart has no spec")
      // Hidden (a closed pane): drawn once it has a width.
      if (fill && canvas.clientWidth === 0) return
      width = canvas.clientWidth
      const mine = ++generation
      // Drawn off to the side and swapped in, so a redraw never shows two charts or none.
      const target = make("div", "embed-drawing")
      canvas.append(target)
      try {
        const result = await drawVegaLite(target, fill ? { ...spec, width: "container" } : spec, dark)
        if (disposed || mine !== generation) {
          result.finalize()
          target.remove()
          return
        }
        finalize?.()
        finalize = result.finalize
        target.className = "embed-drawn"
        canvas.replaceChildren(target)
        figure.classList.remove("embed-broken")
      } catch (error) {
        target.remove()
        if (!disposed && mine === generation) fail(`vega-embed cannot draw this chart: ${messageOf(error)}`)
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = typeof ResizeObserver === "undefined" || !fill
      ? undefined
      : new ResizeObserver(() => {
        const now = canvas.clientWidth
        if (now === 0 || Math.abs(now - width) < 2) return
        clearTimeout(timer)
        timer = setTimeout(() => void draw(theme), width === 0 ? 0 : 200)
      })
    observer?.observe(canvas)
    stop = () => {
      clearTimeout(timer)
      observer?.disconnect()
      finalize?.()
    }
  }

  return {
    type,
    figure,
    text: embedText(type, source),
    draw: (dark) => draw(dark),
    hit: (target, event) => {
      if (!(target instanceof Element) || !canvas.contains(target)) return undefined
      const point = pointIn(stage.getBoundingClientRect(), event.clientX, event.clientY)
      if (!chart) {
        const element = target.closest(ELEMENT)
        if (element === null || !canvas.contains(element)) return undefined
        const { anchor, label } = diagramHit(canvas, element, point)
        return { key: element, inner: anchor, label, box: element.getBoundingClientRect() }
      }
      const found = itemAt(target, canvas)
      if (found === undefined || !isDataMark(found.item)) return undefined
      const hit = chartHit(found.item, point)
      return hit === undefined
        ? undefined
        : { key: found.item, inner: hit.anchor, label: hit.label, box: found.element.getBoundingClientRect() }
    },
    paintPins,
    dispose: () => {
      disposed = true
      toggle.removeEventListener("click", onToggle)
      zoom.dispose()
      stop()
    }
  }
}

// Shared by the figure kinds (diagram, chart): the figure's frame (the drawn
// canvas under a layer of numbered pins, one per comment at its point, both
// zoomed, panned and expanded together by zoom.ts), points as fractions of
// the figure, and the pins' clicks.
import type { Point } from "../../../shared/src/Anchors.ts"
import type { Rect } from "../float/Float.ts"
import { toContent } from "../float/place.ts"
import type { Mark, Target, ViewEvent } from "../domain/Selection.ts"
import { makeZoom } from "./zoom.ts"

/** The click's position as fractions of `box`, clamped to the figure. */
export const pointIn = (box: DOMRect, clientX: number, clientY: number): Point => {
  const clamp = (value: number) => Math.min(1, Math.max(0, Math.round(value * 1000) / 1000))
  return {
    x: clamp(box.width === 0 ? 0 : (clientX - box.left) / box.width),
    y: clamp(box.height === 0 ? 0 : (clientY - box.top) / box.height)
  }
}

export const percent = (fraction: number): string => `${Math.round(fraction * 100)}%`

const pointOf = (mark: Mark): Point | undefined => {
  const point = mark.anchor.point
  if (typeof point !== "object" || point === null || Array.isArray(point)) return undefined
  const { x, y } = point as { x?: unknown; y?: unknown }
  return typeof x === "number" && typeof y === "number" ? { x, y } : undefined
}

/** A comment's numbered pin at `point` (fractions of the pin layer), a button naming its thread. */
export const pinFor = (mark: Pick<Mark, "id" | "number">, point: Point, active: boolean): HTMLButtonElement => {
  const pin = document.createElement("button")
  pin.type = "button"
  pin.className = active ? "pin pin-active" : "pin"
  pin.textContent = String(mark.number)
  pin.dataset.markBadge = mark.id
  pin.setAttribute("aria-label", `Comment ${mark.number}`)
  pin.style.left = `${point.x * 100}%`
  pin.style.top = `${point.y * 100}%`
  return pin
}

export interface FigureFrame {
  readonly canvas: HTMLElement
  readonly pins: HTMLElement
  readonly scroller: () => Element
  /** Content-coordinate rect of a DOM rect, for floating elements. */
  readonly rectOf: (box: DOMRect) => Rect
  readonly paintPins: (marks: ReadonlyArray<Mark>, active: string | null) => void
  /** A pin click, or undefined. */
  readonly pinClick: (event: MouseEvent) => ViewEvent | undefined
  /** A point anchor at the click, when no element is under it. */
  readonly pointTarget: (event: MouseEvent, noun: string) => Target
  /** Back to the resting zoom (after a new drawing). */
  readonly resetZoom: () => void
  readonly dispose: () => void
}

/**
 * Builds the frame inside the mount's node: the zoom controls, and the
 * viewport around the layer that holds the canvas the kind draws into and
 * the pin layer. `onZoom` runs whenever the view moves.
 */
export const figureFrame = (node: HTMLElement, noun: string, onZoom: () => void): FigureFrame => {
  const canvas = document.createElement("div")
  canvas.className = "figure-canvas"
  const pins = document.createElement("div")
  pins.className = "figure-pins"
  const layer = document.createElement("div")
  layer.className = "figure-layer"
  layer.append(canvas, pins)
  const viewport = document.createElement("div")
  viewport.className = "figure-viewport"
  viewport.append(layer)
  const controls = document.createElement("div")
  controls.className = "figure-tools"
  node.replaceChildren(controls, viewport)
  const zoom = makeZoom({ host: node, viewport, layer, controls, noun, onChange: onZoom })
  const scroller = () => node.closest(".artifact-scroll") ?? node
  const rectOf = (box: DOMRect) => toContent(box, scroller())
  return {
    canvas,
    pins,
    scroller,
    rectOf,
    paintPins: (marks, active) => {
      pins.replaceChildren(...marks.flatMap((mark) => {
        const point = pointOf(mark)
        return point === undefined ? [] : [pinFor(mark, point, mark.id === active)]
      }))
    },
    pinClick: (event) => {
      const pin = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-mark-badge]") : null
      return pin === null
        ? undefined
        : { _tag: "ClickedMark", threadId: pin.dataset.markBadge!, rect: rectOf(pin.getBoundingClientRect()) }
    },
    pointTarget: (event, noun) => {
      const point = pointIn(canvas.getBoundingClientRect(), event.clientX, event.clientY)
      return {
        anchor: { point },
        label: `Point ${percent(point.x)}, ${percent(point.y)} of the ${noun}`,
        rect: rectOf(new DOMRect(event.clientX - 6, event.clientY - 6, 12, 12))
      }
    },
    resetZoom: zoom.reset,
    dispose: zoom.dispose
  }
}

// Where a floating element goes (selection toolbar, composer, hover label,
// thread popover): beside its anchor on the preferred side, flipped when that
// side has no room, shifted along the edge to stay inside the artifact panel
// when it fits there, and always clamped fully inside the viewport. Under
// 700 px the floating element is a bottom sheet instead (CSS), so no position.

export interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface Size {
  readonly width: number
  readonly height: number
}

export type Side = "top" | "bottom"

export interface PlaceInput {
  /** The anchor, in viewport coordinates. */
  readonly anchor: Rect
  readonly floating: Size
  readonly viewport: Size
  /** The artifact panel, in viewport coordinates: preferred when the floating element fits in it. */
  readonly boundary?: Rect | undefined
  readonly side?: Side | undefined
  /** Space between the anchor and the floating element. */
  readonly gap?: number | undefined
  /** Space kept from the viewport's (and the boundary's) edges. */
  readonly margin?: number | undefined
}

export interface Placement {
  readonly x: number
  readonly y: number
  readonly side: Side
}

export const SHEET_BELOW = 700

export const isSheet = (viewportWidth: number): boolean => viewportWidth < SHEET_BELOW

const clamp = (value: number, low: number, high: number): number => (high < low ? low : Math.min(Math.max(value, low), high))

interface Region {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/** The boundary cut to the viewport, when the floating element fits in it; else the viewport. */
const regionFor = (input: PlaceInput, margin: number): Region => {
  const view: Region = { left: 0, top: 0, right: input.viewport.width, bottom: input.viewport.height }
  const b = input.boundary
  if (b === undefined) return view
  const cut: Region = {
    left: Math.max(view.left, b.x),
    top: Math.max(view.top, b.y),
    right: Math.min(view.right, b.x + b.width),
    bottom: Math.min(view.bottom, b.y + b.height)
  }
  const fits = cut.right - cut.left >= input.floating.width + 2 * margin
  return fits ? { left: cut.left, top: view.top, right: cut.right, bottom: view.bottom } : view
}

export const place = (input: PlaceInput): Placement => {
  const gap = input.gap ?? 8
  const margin = input.margin ?? 8
  const { anchor, floating, viewport } = input
  const region = regionFor(input, margin)
  const above = anchor.y - region.top - margin
  const below = region.bottom - (anchor.y + anchor.height) - margin
  const need = floating.height + gap
  const preferred = input.side ?? "bottom"
  const other: Side = preferred === "top" ? "bottom" : "top"
  const room = (side: Side) => (side === "top" ? above : below)
  const side = room(preferred) >= need
    ? preferred
    : room(other) >= need
    ? other
    : room(preferred) >= room(other)
    ? preferred
    : other
  const y = side === "top" ? anchor.y - gap - floating.height : anchor.y + anchor.height + gap
  const centred = anchor.x + anchor.width / 2 - floating.width / 2
  const x = clamp(centred, region.left + margin, region.right - margin - floating.width)
  return {
    x: clamp(x, margin, viewport.width - margin - floating.width),
    y: clamp(y, margin, viewport.height - margin - floating.height),
    side
  }
}

/** A rect in the scroll container's content coordinates (so it scrolls with the content). */
export const toContent = (rect: DOMRect, container: Element): Rect => {
  const box = container.getBoundingClientRect()
  return {
    x: rect.left - box.left + container.scrollLeft,
    y: rect.top - box.top + container.scrollTop,
    width: rect.width,
    height: rect.height
  }
}

/** Back to viewport coordinates, for placing. */
export const toViewport = (rect: Rect, container: Element): Rect => {
  const box = container.getBoundingClientRect()
  return { x: box.left + rect.x - container.scrollLeft, y: box.top + rect.y - container.scrollTop, width: rect.width, height: rect.height }
}

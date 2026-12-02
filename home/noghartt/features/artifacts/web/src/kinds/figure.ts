// Shared by the figure kinds (diagram, chart): a click on the figure becomes a
// point anchor, and each comment is a numbered pin drawn over its point.
import type { View } from "@effect/ui"
import { Button } from "@effect/ui-kit"
import type { Html } from "@effect/ui/html"
import type { Point } from "../../../shared/src/Anchors.ts"
import type { Mark } from "../domain/Selection.ts"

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

/** The figure's frame: the kind's canvas (a mount) under the comment pins. */
export const Figure = <M>(
  h: Html.H<M>,
  canvas: View.Content<M>,
  marks: ReadonlyArray<Mark>,
  active: string | null,
  clickedPin: (threadId: string) => M
) =>
  h.div.class("figure").children(
    canvas,
    marks.flatMap((mark, index) => {
      const point = pointOf(mark)
      if (point === undefined) return []
      return [
        Button(h, { onPress: clickedPin(mark.id) })
          .key(mark.id)
          .class("pin", mark.id === active && "pin-active")
          .attr("aria-label", `Comment ${index + 1}`)
          .style({ left: `${point.x * 100}%`, top: `${point.y * 100}%` })
          .children(String(index + 1))
      ]
    })
  )

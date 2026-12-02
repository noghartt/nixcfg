// The one mount that positions floating elements (selection toolbar, comment
// composer, hover label, thread popover, hover outline). Anchors are kept in
// the artifact panel's content coordinates, so they follow its scroll; the
// element is `position: fixed` and re-placed on scroll, resize and its own
// size changes. Under 700 px it becomes a bottom sheet (`.sheet`, CSS).
import { Component, Mount } from "@effect/ui"
import { Effect, Schema, Stream } from "effect"
import { isSheet, place, type Rect as PlaceRect, toViewport } from "./place.ts"

export const Rect = Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number })
export type Rect = typeof Rect.Type

/** `top`/`bottom`: beside the anchor; `cover`: exactly over it (outlines). */
export const FloatSide = Schema.Literals(["top", "bottom", "cover"])
export type FloatSide = typeof FloatSide.Type

/** The artifact panel's scroll container. */
export const ARTIFACT_SCROLL = ".artifact-scroll"

export const Float = Mount.make(
  "Float",
  {
    args: {
      anchor: Rect,
      side: FloatSide,
      /** Whether this element becomes a bottom sheet on narrow screens. */
      sheet: Schema.Boolean
    }
  },
  (node: HTMLElement, args, changes) =>
    Effect.gen(function*() {
      let current = args
      const update = () => {
        const container = document.querySelector(ARTIFACT_SCROLL)
        const anchor: PlaceRect = container === null ? current.anchor : toViewport(current.anchor, container)
        if (current.side === "cover") {
          Object.assign(node.style, {
            left: `${anchor.x}px`,
            top: `${anchor.y}px`,
            width: `${anchor.width}px`,
            height: `${anchor.height}px`
          })
          return
        }
        const sheet = current.sheet && isSheet(window.innerWidth)
        node.classList.toggle("sheet", sheet)
        if (sheet) {
          node.style.left = ""
          node.style.top = ""
          return
        }
        const box = container?.getBoundingClientRect()
        const placed = place({
          anchor,
          floating: { width: node.offsetWidth, height: node.offsetHeight },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          boundary: box === undefined ? undefined : { x: box.left, y: box.top, width: box.width, height: box.height },
          side: current.side
        })
        node.style.left = `${placed.x}px`
        node.style.top = `${placed.y}px`
        node.dataset.side = placed.side
      }
      const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update)
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          window.addEventListener("resize", update)
          // Capture: the artifact panel scrolls on its own, and scroll does not bubble.
          document.addEventListener("scroll", update, true)
          observer?.observe(node)
        }),
        () =>
          Effect.sync(() => {
            window.removeEventListener("resize", update)
            document.removeEventListener("scroll", update, true)
            observer?.disconnect()
          })
      )
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          current = next
          update()
        }))
      return Component.noop
    })
)

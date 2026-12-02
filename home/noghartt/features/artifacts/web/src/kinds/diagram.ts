// `diagram`: Mermaid source drawn by Pele (loaded on demand) as themeable SVG;
// a click names the node under it, when there is one, and its point.
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import DOMPurify from "dompurify"
import { Effect, Queue, Schema, Stream } from "effect"
import type { DiagramAnchor } from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import type { Mark, ViewEvent } from "../domain/Selection.ts"
import { Figure, percent, pointIn } from "./figure.ts"

const loadPele = () => import("pele")

/** Pele escapes diagram text itself; DOMPurify (SVG profile) is the second fence. */
const sanitizeSvg = (svg: string): DocumentFragment =>
  DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true }, RETURN_DOM_FRAGMENT: true })

export const RenderDiagram = Mount.makeStream(
  "RenderDiagram",
  { args: { source: Schema.String } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<ViewEvent>(Effect.fnUntraced(function*(queue) {
      const pele = yield* Effect.promise(loadPele)
      const onClick = (event: MouseEvent) => {
        const svg = node.querySelector("svg")
        if (svg === null) return
        const point = pointIn(svg.getBoundingClientRect(), event.clientX, event.clientY)
        const target = event.target instanceof Element ? event.target.closest(".pele-node") : null
        const nodeId = target?.getAttribute("data-id") ?? undefined
        const label = target === null || target === undefined
          ? undefined
          : Array.from(target.querySelectorAll(".pele-label")).map((text) => text.textContent ?? "").join(" ").trim()
        const anchor: DiagramAnchor = {
          point,
          ...(nodeId === undefined ? {} : { nodeId }),
          ...(label === undefined || label === "" ? {} : { label })
        }
        const name = anchor.label ?? anchor.nodeId
        Queue.offerUnsafe(queue, {
          _tag: "Selected",
          selection: {
            anchor: anchor as unknown as Anchor,
            label: name === undefined ? `a point at ${percent(point.x)},${percent(point.y)}` : `the node '${name}'`,
            spot: { x: event.pageX, y: event.pageY }
          }
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => node.addEventListener("click", onClick)),
        () => Effect.sync(() => node.removeEventListener("click", onClick))
      )
      yield* Stream.runForEach(changes, ({ source }) =>
        Effect.sync(() => {
          try {
            node.replaceChildren(sanitizeSvg(pele.render(source, { responsive: true }).svg))
          } catch (error) {
            const message = document.createElement("p")
            message.className = "figure-error"
            message.textContent = `Pele cannot draw this diagram: ${error instanceof Error ? error.message : String(error)}`
            node.replaceChildren(message)
          }
        })).pipe(Effect.forkScoped)
    }))
)

export interface FigureProps {
  readonly source: string
  readonly marks: ReadonlyArray<Mark>
  readonly active: string | null
}

export const DiagramView = <M>(h: Html.H<M>, props: FigureProps, toMessage: (event: ViewEvent) => M) =>
  Figure(
    h,
    h.div
      .class("figure-canvas", "diagram")
      .attr("aria-label", "Diagram")
      .onMount(RenderDiagram({ source: props.source }).pipe(Mount.map(toMessage))),
    props.marks,
    props.active,
    (threadId) => toMessage({ _tag: "ClickedMark", threadId })
  )


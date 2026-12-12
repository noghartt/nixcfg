// `diagram`: Mermaid source drawn by Pele (loaded on demand) as themeable SVG.
// In comment mode the node, edge or cluster under the pointer is outlined and
// a click anchors to it (or to the point when nothing is under it).
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import DOMPurify from "dompurify"
import { Effect, Queue, Schema, Stream } from "effect"
import type { DiagramAnchor, Point } from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import { type KindViewProps, Mark, type Target, type ViewEvent } from "../domain/Selection.ts"
import { figureFrame } from "./figure.ts"
import { pointIn } from "./figure.ts"

let loading: Promise<typeof import("pele")> | undefined
export const loadPele = () => (loading ??= import("pele"))

/** Pele escapes diagram text itself; DOMPurify (SVG profile) is the second fence. */
export const sanitizeSvg = (svg: string): DocumentFragment =>
  DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true }, RETURN_DOM_FRAGMENT: true })

/** What comment mode picks in a drawn diagram. */
export const ELEMENT = ".pele-node, .pele-edge, .pele-edge-label, .pele-cluster"

const textOf = (element: Element | null | undefined, selector: string): string =>
  element === null || element === undefined
    ? ""
    : Array.from(element.querySelectorAll(selector)).map((text) => text.textContent ?? "").join(" ").trim()

/** An edge's ends from Pele's id (`L_<from>_<to>_<n>`), named by their nodes' labels. */
export const edgeEnds = (id: string, labels: ReadonlyMap<string, string>): string | undefined => {
  const rest = /^L_(.+)_\d+$/.exec(id)?.[1]
  if (rest === undefined) return undefined
  for (const [from, fromLabel] of labels) {
    if (!rest.startsWith(`${from}_`)) continue
    const to = labels.get(rest.slice(from.length + 1))
    if (to !== undefined) return `${fromLabel} → ${to}`
  }
  return undefined
}

const nouns = { node: "Node", edge: "Edge", cluster: "Group" } as const

/** What a thread card or the hover label calls a diagram anchor: `Node 'Auth'`, `Edge 'Web → Auth'`, `Group 'Backend'`. */
export const diagramLabel = (anchor: DiagramAnchor): string | undefined =>
  anchor.label === undefined ? undefined : `${nouns[anchor.element ?? "node"]} '${anchor.label}'`

/**
 * The anchor of a Pele node, edge (or its label) or cluster drawn in
 * `canvas`, at `point`, and its label: edges are named by their ends'
 * labels and their own text.
 */
export const diagramHit = (canvas: Element, element: Element, point: Point): { anchor: DiagramAnchor; label: string } => {
  const id = element.getAttribute("data-id") ?? undefined
  const labels = new Map(
    Array.from(canvas.querySelectorAll(".pele-node")).map((n) => [n.getAttribute("data-id") ?? "", textOf(n, ".pele-label")])
  )
  const at = (kind: "node" | "edge" | "cluster", name: string): { anchor: DiagramAnchor; label: string } => {
    const anchor: DiagramAnchor = {
      element: kind,
      point,
      ...(id === undefined ? {} : { nodeId: id }),
      ...(name === "" ? {} : { label: name })
    }
    return { anchor, label: `${nouns[kind]} '${name}'` }
  }
  if (element.matches(".pele-cluster")) return at("cluster", textOf(element, ".pele-cluster-label") || id || "")
  if (element.matches(".pele-edge, .pele-edge-label")) {
    const ends = id === undefined ? undefined : edgeEnds(id, labels)
    const text = id === undefined ? "" : textOf(canvas.querySelector(`.pele-edge-label[data-id="${CSS.escape(id)}"]`), "text")
    return at("edge", [ends, text === "" ? undefined : `(${text})`].filter((part) => part !== undefined).join(" ") || id || "")
  }
  return at("node", textOf(element, ".pele-label") || id || "")
}

export const RenderDiagram = Mount.makeStream(
  "RenderDiagram",
  { args: { source: Schema.String, marks: Schema.Array(Mark), active: Schema.NullOr(Schema.String), commentMode: Schema.Boolean } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<ViewEvent>(Effect.fnUntraced(function*(queue) {
      const send = (event: ViewEvent) => void Queue.offerUnsafe(queue, event)
      const pele = yield* Effect.promise(loadPele)
      let source: string | undefined
      let commentMode = false
      let hovered: Element | undefined
      // A moved view leaves the hover outline behind: drop it until the pointer moves again.
      const frame = figureFrame(node, "diagram", () => {
        if (hovered === undefined) return
        hovered = undefined
        send({ _tag: "Unhovered" })
      })

      const targetOf = (element: Element, event: MouseEvent): Target => {
        const svg = frame.canvas.querySelector("svg")
        const point = pointIn((svg ?? frame.canvas).getBoundingClientRect(), event.clientX, event.clientY)
        const { anchor, label } = diagramHit(frame.canvas, element, point)
        return { anchor: anchor as unknown as Anchor, label, rect: frame.rectOf(element.getBoundingClientRect()) }
      }
      const elementAt = (target: EventTarget | null): Element | undefined => {
        if (!(target instanceof Element) || !frame.canvas.contains(target)) return undefined
        return target.closest(ELEMENT) ?? undefined
      }
      const onPointerMove = (event: PointerEvent) => {
        if (!commentMode) return
        const element = elementAt(event.target)
        if (element === hovered) return
        hovered = element
        send(element === undefined ? { _tag: "Unhovered" } : { _tag: "Hovered", target: targetOf(element, event) })
      }
      const onPointerLeave = () => {
        if (!commentMode || hovered === undefined) return
        hovered = undefined
        send({ _tag: "Unhovered" })
      }
      const onClick = (event: MouseEvent) => {
        const pin = frame.pinClick(event)
        if (pin !== undefined) return send(pin)
        if (!commentMode || !(event.target instanceof Node) || !frame.canvas.contains(event.target)) return
        event.preventDefault()
        const element = elementAt(event.target)
        send({ _tag: "Picked", target: element === undefined ? frame.pointTarget(event, "diagram") : targetOf(element, event) })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          node.addEventListener("pointermove", onPointerMove)
          node.addEventListener("pointerleave", onPointerLeave)
          node.addEventListener("click", onClick)
        }),
        () =>
          Effect.sync(() => {
            node.removeEventListener("pointermove", onPointerMove)
            node.removeEventListener("pointerleave", onPointerLeave)
            node.removeEventListener("click", onClick)
            frame.dispose()
          })
      )
      yield* Stream.runForEach(changes, (args) =>
        Effect.sync(() => {
          if (args.source !== source) {
            source = args.source
            try {
              frame.canvas.replaceChildren(sanitizeSvg(pele.render(args.source, { responsive: true }).svg))
            } catch (error) {
              const message = document.createElement("p")
              message.className = "figure-error"
              message.textContent = `Pele cannot draw this diagram: ${error instanceof Error ? error.message : String(error)}`
              frame.canvas.replaceChildren(message)
            }
            frame.resetZoom()
          }
          if (commentMode !== args.commentMode) {
            commentMode = args.commentMode
            node.classList.toggle("comment-mode", commentMode)
            hovered = undefined
          }
          frame.paintPins(args.marks, args.active)
        })).pipe(Effect.forkScoped)
    }))
)

export const DiagramView = <M>(h: Html.H<M>, props: KindViewProps, toMessage: (event: ViewEvent) => M) =>
  h.div
    .class("figure", "diagram")
    .attr("aria-label", "Diagram")
    .onMount(
      RenderDiagram({ source: props.text, marks: props.marks, active: props.active, commentMode: props.commentMode })
        .pipe(Mount.map(toMessage))
    )

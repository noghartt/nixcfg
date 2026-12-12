// `diagram`: Mermaid source drawn by Pele (loaded on demand) as themeable SVG.
// In comment mode the node, edge or cluster under the pointer is outlined and
// a click anchors to it (or to the point when nothing is under it). Open
// comments outline their element, and their pins are placed on it again by
// its Pele id, so they follow it into a new version of the diagram.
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

/**
 * Draws `source` into `canvas`. Each edge gets a wide transparent copy of its
 * line on top, so a click a few pixels off the hairline still picks the edge
 * (not the group under it); nodes are drawn later, so they still win.
 */
export const drawDiagram = (pele: typeof import("pele"), canvas: HTMLElement, source: string): void => {
  canvas.replaceChildren(sanitizeSvg(pele.render(source, { responsive: true }).svg))
  for (const line of canvas.querySelectorAll(".pele-edge > path:not(.pele-marker)")) {
    const hit = line.cloneNode(false) as SVGPathElement
    hit.setAttribute("class", "pele-edge-hit")
    hit.setAttribute("aria-hidden", "true")
    line.parentElement!.append(hit)
  }
}

/** What comment mode picks in a drawn diagram. */
export const ELEMENT = ".pele-node, .pele-edge, .pele-edge-label, .pele-cluster"

const textOf = (element: Element | null | undefined, selector: string): string =>
  element === null || element === undefined
    ? ""
    : Array.from(element.querySelectorAll(selector)).map((text) => text.textContent ?? "").join(" ").trim()

/** An edge's ends' Mermaid ids from Pele's id (`L_<from>_<to>_<n>`), checked against the drawn nodes (ids may hold `_`). */
export const edgeIds = (id: string, nodes: Iterable<string>): readonly [string, string] | undefined => {
  const rest = /^L_(.+)_\d+$/.exec(id)?.[1]
  if (rest === undefined) return undefined
  const known = new Set(nodes)
  for (const from of known) {
    if (!rest.startsWith(`${from}_`)) continue
    const to = rest.slice(from.length + 1)
    if (known.has(to)) return [from, to]
  }
  return undefined
}

/** An edge's ends from Pele's id, named by their nodes' labels. */
export const edgeEnds = (id: string, labels: ReadonlyMap<string, string>): string | undefined => {
  const ends = edgeIds(id, labels.keys())
  return ends === undefined ? undefined : `${labels.get(ends[0])} → ${labels.get(ends[1])}`
}

const selectors = { node: ".pele-node", edge: ".pele-edge", cluster: ".pele-cluster" } as const

/**
 * The drawn element a diagram anchor points at, found again by its Pele id
 * (so a comment follows its node into a new version and across zoom): an
 * edge whose id changed (another edge added between the same ends) is found
 * by its ends. Undefined for a point anchor, or an element this drawing lacks.
 */
export const findDiagramElement = (canvas: ParentNode, anchor: Partial<DiagramAnchor>): Element | undefined => {
  if (anchor.nodeId === undefined) return undefined
  const kind = selectors[anchor.element ?? "node"]
  const found = canvas.querySelector(`${kind}[data-id="${CSS.escape(anchor.nodeId)}"]`)
  if (found !== null) return found
  if (anchor.element === "edge" && anchor.from !== undefined && anchor.to !== undefined) {
    return canvas.querySelector(`.pele-edge[data-id^="${CSS.escape(`L_${anchor.from}_${anchor.to}_`)}"]`) ?? undefined
  }
  return undefined
}

/**
 * Where a comment's pin goes, as fractions of `layer`: its own point while
 * that still lies on its element (the same drawing), else the element's
 * centre (the element moved in a new version). `missing`: the anchor names an
 * element this drawing no longer has, so the pin stays at its old point.
 */
export const diagramPin = (
  layer: Element,
  canvas: ParentNode,
  anchor: Partial<DiagramAnchor> & { readonly point: Point }
): { point: Point; missing: boolean } => {
  const element = findDiagramElement(canvas, anchor)
  if (element === undefined) return { point: anchor.point, missing: anchor.nodeId !== undefined }
  const base = layer.getBoundingClientRect()
  const box = element.getBoundingClientRect()
  if (base.width === 0 || base.height === 0 || box.width === 0) return { point: anchor.point, missing: false }
  const x = base.left + anchor.point.x * base.width
  const y = base.top + anchor.point.y * base.height
  const slack = 2
  const inBox = x >= box.left - slack && x <= box.right + slack && y >= box.top - slack && y <= box.bottom + slack
  // An edge's box is mostly empty: its point must be on the (wide) line itself.
  const hit = element.querySelector<SVGGeometryElement>(".pele-edge-hit")
  const ctm = hit?.getScreenCTM()
  const on = hit === null || hit === undefined || ctm === null || ctm === undefined || typeof hit.isPointInStroke !== "function"
    ? inBox
    : inBox && hit.isPointInStroke(new DOMPoint(x, y).matrixTransform(ctm.inverse()))
  if (on) return { point: anchor.point, missing: false }
  const spot = edgeMiddle(element) ?? { x: box.left + box.width / 2, y: box.top + box.height / 2 }
  return { point: pointIn(base, spot.x, spot.y), missing: false }
}

/** The middle of an edge's line, in viewport coordinates; undefined for anything else. */
const edgeMiddle = (element: Element): { x: number; y: number } | undefined => {
  const line = element.querySelector<SVGGeometryElement>(":scope > path:not(.pele-marker, .pele-edge-hit)")
  const ctm = line?.getScreenCTM()
  if (line === null || ctm === null || ctm === undefined || typeof line.getTotalLength !== "function") return undefined
  const middle = line.getPointAtLength(line.getTotalLength() / 2)
  const at = new DOMPoint(middle.x, middle.y).matrixTransform(ctm)
  return { x: at.x, y: at.y }
}

/** Outlines the elements open comments point at in the drawing, the active one strongest. */
export const markDiagram = (
  canvas: ParentNode,
  marks: ReadonlyArray<{ readonly id: string; readonly anchor: Partial<DiagramAnchor> }>,
  active: string | null
): void => {
  for (const element of canvas.querySelectorAll(".diagram-mark")) {
    element.classList.remove("diagram-mark", "diagram-mark-active")
  }
  for (const mark of marks) {
    const element = findDiagramElement(canvas, mark.anchor)
    if (element === undefined) continue
    element.classList.add("diagram-mark")
    if (mark.id === active) element.classList.add("diagram-mark-active")
  }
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
  const at = (
    kind: "node" | "edge" | "cluster",
    name: string,
    ends?: readonly [string, string]
  ): { anchor: DiagramAnchor; label: string } => {
    const anchor: DiagramAnchor = {
      element: kind,
      point,
      ...(id === undefined ? {} : { nodeId: id }),
      ...(name === "" ? {} : { label: name }),
      ...(ends === undefined ? {} : { from: ends[0], to: ends[1] })
    }
    return { anchor, label: `${nouns[kind]} '${name}'` }
  }
  if (element.matches(".pele-cluster")) return at("cluster", textOf(element, ".pele-cluster-label") || id || "")
  if (element.matches(".pele-edge, .pele-edge-label")) {
    const ends = id === undefined ? undefined : edgeEnds(id, labels)
    const text = id === undefined ? "" : textOf(canvas.querySelector(`.pele-edge-label[data-id="${CSS.escape(id)}"]`), "text")
    const name = [ends, text === "" ? undefined : `(${text})`].filter((part) => part !== undefined).join(" ") || id || ""
    return at("edge", name, id === undefined ? undefined : edgeIds(id, labels.keys()))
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
              drawDiagram(pele, frame.canvas, args.source)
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
          const anchors = args.marks.map((mark) => ({ id: mark.id, anchor: mark.anchor as Partial<DiagramAnchor> }))
          markDiagram(frame.canvas, anchors, args.active)
          frame.paintPins(args.marks, args.active, (point, mark) =>
            diagramPin(frame.layer, frame.canvas, { ...(mark.anchor as Partial<DiagramAnchor>), point }))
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

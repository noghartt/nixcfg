// `chart`: a Vega-Lite spec drawn by vega-embed (vega.ts). In comment mode the
// mark under the pointer is outlined and a click anchors to its point, datum
// and mark type. A doc's embedded charts name their marks the same way.
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Queue, Schema, Stream } from "effect"
import type { ChartAnchor, ChartMark, Point } from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import { type KindViewProps, Mark, type Target, type ViewEvent } from "../domain/Selection.ts"
import { chartSpec } from "./chartSpec.ts"
import { figureFrame, pointIn } from "./figure.ts"
import { drawVegaLite } from "./vega.ts"

type Datum = Record<string, string | number | boolean | null>

/** The mark's own plain fields, without Vega's internals or Vega-Lite's stack bounds. */
export const datumOf = (value: unknown): Datum | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const datum: Datum = {}
  const fields = Object.keys(value)
  const derived = (field: string) => {
    const base = /^(.+)_(start|end)$/.exec(field)?.[1]
    return base !== undefined && fields.includes(base)
  }
  for (const [field, entry] of Object.entries(value)) {
    if (field.startsWith("__") || field.startsWith("vg") || field.startsWith("Symbol(") || derived(field)) continue
    if (entry === null || ["string", "number", "boolean"].includes(typeof entry)) {
      datum[field] = entry as string | number | boolean | null
    } else if (entry instanceof Date) {
      datum[field] = entry.toISOString()
    }
  }
  return Object.keys(datum).length === 0 ? undefined : datum
}

const markNames: Record<string, ChartMark> = {
  rect: "bar",
  symbol: "point",
  line: "line",
  area: "area",
  arc: "slice",
  rule: "rule",
  text: "label",
  trail: "trail",
  image: "image"
}

const fieldsText = (datum: Datum): string =>
  Object.entries(datum).map(([field, value]) => `${field}=${String(value)}`).join(", ")

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** What a thread card or the hover label calls a chart anchor: `Bar month=Mar, revenue=120`. */
export const chartLabel = (anchor: Pick<ChartAnchor, "datum" | "mark">): string | undefined =>
  anchor.datum === undefined ? undefined : `${capital(anchor.mark ?? "mark")} ${fieldsText(anchor.datum)}`

/** A Vega scenegraph item, as vega-embed's events and its SVG elements' `__data__` carry it. */
export interface VegaItem {
  readonly datum?: unknown
  readonly mark?: { readonly marktype?: string; readonly role?: string }
}

/** The chart anchor of a mark at `point`, and its label; undefined for an item with no datum of its own. */
export const chartHit = (item: VegaItem, point: Point): { anchor: ChartAnchor; label: string } | undefined => {
  const datum = datumOf(item.datum)
  if (datum === undefined) return undefined
  const anchor: ChartAnchor = { point, datum, mark: markNames[item.mark?.marktype ?? ""] ?? "mark" }
  return { anchor, label: chartLabel(anchor)! }
}

export const RenderChart = Mount.makeStream(
  "RenderChart",
  {
    args: {
      spec: Schema.String,
      marks: Schema.Array(Mark),
      active: Schema.NullOr(Schema.String),
      commentMode: Schema.Boolean,
      /** The chosen theme (not the OS's): a change draws the chart again. */
      dark: Schema.Boolean
    }
  },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<ViewEvent>(Effect.fnUntraced(function*(queue) {
      const send = (event: ViewEvent) => void Queue.offerUnsafe(queue, event)
      let spec: string | undefined
      let dark: boolean | undefined
      let commentMode = false
      let finalize: (() => void) | undefined
      let hovered: unknown
      // A moved view leaves the hover outline behind: drop it until the pointer moves again.
      const frame = figureFrame(node, "chart", () => {
        if (hovered === undefined) return
        hovered = undefined
        send({ _tag: "Unhovered" })
      })

      const targetOf = (item: VegaItem, element: Element | null, event: MouseEvent): Target | undefined => {
        const hit = chartHit(item, pointIn(frame.canvas.getBoundingClientRect(), event.clientX, event.clientY))
        if (hit === undefined) return undefined
        const box = element?.getBoundingClientRect() ?? new DOMRect(event.clientX - 6, event.clientY - 6, 12, 12)
        return { anchor: hit.anchor as unknown as Anchor, label: hit.label, rect: frame.rectOf(box) }
      }
      const onClick = (event: MouseEvent) => {
        const pin = frame.pinClick(event)
        if (pin !== undefined) send(pin)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => node.addEventListener("click", onClick)),
        () =>
          Effect.sync(() => {
            node.removeEventListener("click", onClick)
            finalize?.()
            frame.dispose()
          })
      )
      const draw = (source: string, darkTheme: boolean) =>
        Effect.promise(async () => {
          finalize?.()
          finalize = undefined
          try {
            const result = await drawVegaLite(frame.canvas, chartSpec(source), darkTheme)
            finalize = result.finalize
            result.view.addEventListener("mouseover", (event, item) => {
              if (!commentMode) return
              const target = targetOf(item as VegaItem, (event as MouseEvent).target as Element | null, event as MouseEvent)
              if (target === undefined || item === hovered) return
              hovered = item
              send({ _tag: "Hovered", target })
            })
            result.view.addEventListener("mouseout", () => {
              if (!commentMode || hovered === undefined) return
              hovered = undefined
              send({ _tag: "Unhovered" })
            })
            result.view.addEventListener("click", (event, item) => {
              if (!commentMode) return
              const mouse = event as MouseEvent
              const target = item === null || item === undefined
                ? undefined
                : targetOf(item as VegaItem, mouse.target as Element | null, mouse)
              send({ _tag: "Picked", target: target ?? frame.pointTarget(mouse, "chart") })
            })
          } catch (error) {
            const message = document.createElement("p")
            message.className = "figure-error"
            message.textContent = `vega-embed cannot draw this chart: ${error instanceof Error ? error.message : String(error)}`
            frame.canvas.replaceChildren(message)
          }
        })
      yield* Stream.runForEach(changes, (args) =>
        Effect.gen(function*() {
          if (args.spec !== spec || args.dark !== dark) {
            const fresh = args.spec !== spec
            spec = args.spec
            dark = args.dark
            yield* draw(args.spec, args.dark)
            if (fresh) frame.resetZoom()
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

export const ChartView = <M>(h: Html.H<M>, props: KindViewProps, toMessage: (event: ViewEvent) => M) =>
  h.div
    .class("figure", "chart")
    .attr("aria-label", "Chart")
    .onMount(
      RenderChart({
        spec: props.text,
        marks: props.marks,
        active: props.active,
        commentMode: props.commentMode,
        dark: props.dark
      })
        .pipe(Mount.map(toMessage))
    )

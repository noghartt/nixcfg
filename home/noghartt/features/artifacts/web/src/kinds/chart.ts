// `chart`: a Vega-Lite spec drawn by vega-embed (loaded on demand, expressions
// run by vega-interpreter so the page needs no eval); a click anchors to its
// point and to the datum of the mark under it.
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Queue, Schema, Stream } from "effect"
import type { ChartAnchor } from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import type { ViewEvent } from "../domain/Selection.ts"
import { chartSpec, denyLoader } from "./chartSpec.ts"
import { Figure, percent, pointIn } from "./figure.ts"
import type { FigureProps } from "./diagram.ts"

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

const describe = (anchor: ChartAnchor): string =>
  anchor.datum === undefined
    ? `a point at ${percent(anchor.point.x)},${percent(anchor.point.y)}`
    : `the mark where ${Object.entries(anchor.datum).map(([field, value]) => `${field}=${String(value)}`).join(", ")}`

export const RenderChart = Mount.makeStream(
  "RenderChart",
  { args: { spec: Schema.String } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<ViewEvent>(Effect.fnUntraced(function*(queue) {
      const [{ default: embed }, { expressionInterpreter }] = yield* Effect.promise(() =>
        Promise.all([import("vega-embed"), import("vega-interpreter")])
      )
      let finalize: (() => void) | undefined
      yield* Effect.addFinalizer(() => Effect.sync(() => finalize?.()))
      yield* Stream.runForEach(changes, ({ spec }) =>
        Effect.promise(async () => {
          finalize?.()
          finalize = undefined
          try {
            const dark = globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches === true
            const result = await embed(node, chartSpec(spec), {
              // Forced, whatever the spec says: Vega-Lite only, no actions menu, no loading.
              mode: "vega-lite",
              loader: denyLoader,
              actions: false,
              renderer: "svg",
              ast: true,
              expr: expressionInterpreter,
              defaultStyle: false,
              tooltip: false,
              ...(dark ? { theme: "dark" as const } : {}),
              config: { background: "transparent" }
            })
            finalize = result.finalize
            result.view.addEventListener("click", (event, item) => {
              const mouse = event as MouseEvent
              const datum = datumOf((item as { datum?: unknown } | null | undefined)?.datum)
              const anchor: ChartAnchor = {
                point: pointIn(node.getBoundingClientRect(), mouse.clientX, mouse.clientY),
                ...(datum === undefined ? {} : { datum })
              }
              Queue.offerUnsafe(queue, {
                _tag: "Selected",
                selection: {
                  anchor: anchor as unknown as Anchor,
                  label: describe(anchor),
                  spot: { x: mouse.pageX, y: mouse.pageY }
                }
              })
            })
          } catch (error) {
            const message = document.createElement("p")
            message.className = "figure-error"
            message.textContent = `vega-embed cannot draw this chart: ${error instanceof Error ? error.message : String(error)}`
            node.replaceChildren(message)
          }
        })).pipe(Effect.forkScoped)
    }))
)

export const ChartView = <M>(h: Html.H<M>, props: FigureProps, toMessage: (event: ViewEvent) => M) =>
  Figure(
    h,
    h.div
      .class("figure-canvas", "chart")
      .attr("aria-label", "Chart")
      .onMount(RenderChart({ spec: props.source }).pipe(Mount.map(toMessage))),
    props.marks,
    props.active,
    (threadId) => toMessage({ _tag: "ClickedMark", threadId })
  )


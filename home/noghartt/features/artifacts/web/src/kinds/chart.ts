// `chart`: a Vega-Lite spec drawn by vega-embed (loaded on demand, expressions
// run by vega-interpreter so the page needs no eval). In comment mode the mark
// under the pointer is outlined and a click anchors to its point and datum.
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Queue, Schema, Stream } from "effect"
import type { ChartAnchor } from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import { type KindViewProps, Mark, type Target, type ViewEvent } from "../domain/Selection.ts"
import { chartSpec, denyLoader } from "./chartSpec.ts"
import { figureFrame, pointIn } from "./figure.ts"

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

const markNames: Record<string, string> = {
  rect: "Bar",
  symbol: "Point",
  line: "Line",
  area: "Area",
  arc: "Slice",
  rule: "Rule",
  text: "Label",
  trail: "Trail",
  image: "Image"
}

const fieldsText = (datum: Datum): string =>
  Object.entries(datum).map(([field, value]) => `${field}=${String(value)}`).join(", ")

interface VegaItem {
  readonly datum?: unknown
  readonly mark?: { readonly marktype?: string }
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
      const [{ default: embed }, { expressionInterpreter }] = yield* Effect.promise(() =>
        Promise.all([import("vega-embed"), import("vega-interpreter")])
      )
      const frame = figureFrame(node)
      let spec: string | undefined
      let dark: boolean | undefined
      let commentMode = false
      let finalize: (() => void) | undefined
      let hovered: unknown

      const targetOf = (item: VegaItem, element: Element | null, event: MouseEvent): Target | undefined => {
        const datum = datumOf(item.datum)
        if (datum === undefined) return undefined
        const anchor: ChartAnchor = { point: pointIn(frame.canvas.getBoundingClientRect(), event.clientX, event.clientY), datum }
        const noun = markNames[item.mark?.marktype ?? ""] ?? "Mark"
        const box = element?.getBoundingClientRect() ?? new DOMRect(event.clientX - 6, event.clientY - 6, 12, 12)
        return { anchor: anchor as unknown as Anchor, label: `${noun} ${fieldsText(datum)}`, rect: frame.rectOf(box) }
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
          })
      )
      const draw = (source: string, darkTheme: boolean) =>
        Effect.promise(async () => {
          finalize?.()
          finalize = undefined
          try {
            const result = await embed(frame.canvas, chartSpec(source), {
              // Forced, whatever the spec says: Vega-Lite only, no actions menu, no loading.
              mode: "vega-lite",
              loader: denyLoader,
              actions: false,
              renderer: "svg",
              ast: true,
              expr: expressionInterpreter,
              defaultStyle: false,
              tooltip: false,
              ...(darkTheme ? { theme: "dark" as const } : {}),
              config: { background: "transparent" }
            })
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
            spec = args.spec
            dark = args.dark
            yield* draw(args.spec, args.dark)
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

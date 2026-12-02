// The web half of the kind registry (the server half is server/src/kinds/):
// one view per kind, each a mount island fed the canonical file's text, and
// how each kind names its anchors on cards and chips.
import type { Html } from "@effect/ui/html"
import type { DiagramAnchor, DocAnchor } from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import type { KindViewProps, ViewEvent } from "../domain/Selection.ts"
import { ChartView } from "./chart.ts"
import { DiagramView } from "./diagram.ts"
import { DocView, docAnchorLabel } from "./doc.ts"
import { percent } from "./figure.ts"

export const KindView = <M>(h: Html.H<M>, kind: string, props: KindViewProps, toMessage: (event: ViewEvent) => M) => {
  switch (kind) {
    case "doc":
      return DocView(h, props, toMessage)
    case "diagram":
      return DiagramView(h, props, toMessage)
    case "chart":
      return ChartView(h, props, toMessage)
    default:
      return h.p.class("muted").children(`This UI has no view for ${kind} artifacts yet.`)
  }
}

const pointLabel = (anchor: Anchor): string | undefined => {
  const point = anchor.point as { x?: unknown; y?: unknown } | undefined
  return typeof point?.x === "number" && typeof point.y === "number" ? `point ${percent(point.x)}, ${percent(point.y)}` : undefined
}

/** How a thread card names its anchor: `› Intro · 'Revenue grows 40%'`, `Node 'Auth'`, `Bar month=Mar`. */
export const anchorLabel = (kind: string, anchor: Anchor | null, where: string | null): string => {
  if (anchor === null) return where ?? "comment"
  switch (kind) {
    case "doc":
      return typeof anchor.exact === "string" || anchor.type === "element"
        ? docAnchorLabel(anchor as unknown as DocAnchor)
        : where ?? "comment"
    case "diagram": {
      const diagram = anchor as unknown as DiagramAnchor
      const noun = { node: "Node", edge: "Edge", cluster: "Group" }[diagram.element ?? "node"]
      return diagram.label !== undefined ? `${noun} '${diagram.label}'` : pointLabel(anchor) ?? where ?? "comment"
    }
    case "chart": {
      const datum = anchor.datum
      return typeof datum === "object" && datum !== null && !Array.isArray(datum)
        ? `Mark ${Object.entries(datum).map(([field, value]) => `${field}=${String(value)}`).join(", ")}`
        : pointLabel(anchor) ?? where ?? "comment"
    }
    default:
      return where ?? "comment"
  }
}

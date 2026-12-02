// The web half of the kind registry (the server half is server/src/kinds/):
// one view per kind, each a mount island fed the canonical file's text.
import type { Html } from "@effect/ui/html"
import type { Mark, ViewEvent } from "../domain/Selection.ts"
import { ChartView } from "./chart.ts"
import { DiagramView } from "./diagram.ts"
import { DocView } from "./doc.ts"

export interface KindViewProps {
  readonly text: string
  readonly marks: ReadonlyArray<Mark>
  readonly active: string | null
}

export const KindView = <M>(h: Html.H<M>, kind: string, props: KindViewProps, toMessage: (event: ViewEvent) => M) => {
  switch (kind) {
    case "doc":
      return DocView(h, { markdown: props.text, marks: props.marks, active: props.active }, toMessage)
    case "diagram":
      return DiagramView(h, { source: props.text, marks: props.marks, active: props.active }, toMessage)
    case "chart":
      return ChartView(h, { source: props.text, marks: props.marks, active: props.active }, toMessage)
    default:
      return h.p.class("muted").children(`This UI has no view for ${kind} artifacts yet.`)
  }
}

/** Kinds where a click (not a text selection) makes the anchor. */
export const isFigure = (kind: string): boolean => kind === "diagram" || kind === "chart"

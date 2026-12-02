// Comment anchors, one Schema per kind (docs/artifacts.md, Kinds). The wire
// carries an anchor as an opaque JSON object; the artifact's kind says which of
// these decodes it, on the server (validate, describe) and in the browser
// (build from a selection or a click, draw as a highlight or a pin).
import { Schema } from "effect"

/** A point in the figure, as fractions of its width and height (0..1). */
export const Point = Schema.Struct({
  x: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  y: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
})
export type Point = typeof Point.Type

/** `doc`: a W3C TextQuote selector over the rendered text, plus the headings above it. */
export const DocAnchor = Schema.Struct({
  exact: Schema.String.check(Schema.isNonEmpty()),
  prefix: Schema.optionalKey(Schema.String),
  suffix: Schema.optionalKey(Schema.String),
  headingPath: Schema.optionalKey(Schema.Array(Schema.String))
})
export type DocAnchor = typeof DocAnchor.Type

/** `diagram`: the node under the click when Pele exposes one, and always the point. */
export const DiagramAnchor = Schema.Struct({
  nodeId: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  point: Point
})
export type DiagramAnchor = typeof DiagramAnchor.Type

export const DatumValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null])

/** `chart`: the clicked point, and the fields of the mark's datum when a mark was hit. */
export const ChartAnchor = Schema.Struct({
  point: Point,
  datum: Schema.optionalKey(Schema.Record(Schema.String, DatumValue))
})
export type ChartAnchor = typeof ChartAnchor.Type

export const anchorSchemas = {
  doc: DocAnchor,
  diagram: DiagramAnchor,
  chart: ChartAnchor
} as const

export type KindName = keyof typeof anchorSchemas
export const kindNames = Object.keys(anchorSchemas) as ReadonlyArray<KindName>
export const isKindName = (kind: string): kind is KindName => Object.hasOwn(anchorSchemas, kind)

/** The canonical file each Phase 0 kind reads and renders. */
export const canonicalFile: Record<KindName, string> = {
  doc: "index.md",
  diagram: "diagram.mmd",
  chart: "chart.vl.json"
}

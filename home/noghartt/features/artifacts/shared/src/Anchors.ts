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

/** What a diagram comment points at: a node (the default), an edge or a cluster (subgraph). */
export const DiagramElement = Schema.Literals(["node", "edge", "cluster"])

/**
 * `diagram`: the Pele element under the click when there is one (`nodeId` is
 * its Pele id, which is the Mermaid id of a node or subgraph and `L_<from>_<to>_<n>`
 * for an edge; `element` its type, `label` its text; an edge's `from` and `to`
 * are its ends' Mermaid ids), and always the point.
 */
export const DiagramAnchor = Schema.Struct({
  element: Schema.optionalKey(DiagramElement),
  nodeId: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
  point: Point
})
export type DiagramAnchor = typeof DiagramAnchor.Type

export const DatumValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null])

/** What a chart mark is, in words (Vega's mark type: `rect` is a bar, `symbol` a point, `arc` a slice). */
export const ChartMark = Schema.Literals(["bar", "point", "line", "area", "slice", "rule", "label", "trail", "image", "mark"])
export type ChartMark = typeof ChartMark.Type

/** `chart`: the clicked point, and the fields of the mark's datum (and what the mark is) when a mark was hit. */
export const ChartAnchor = Schema.Struct({
  point: Point,
  datum: Schema.optionalKey(Schema.Record(Schema.String, DatumValue)),
  mark: Schema.optionalKey(ChartMark)
})
export type ChartAnchor = typeof ChartAnchor.Type

/**
 * `doc`, a text selection: a W3C TextQuote selector over the rendered text, plus
 * the headings above it. Anchors stored before `type` existed have none and
 * decode as text.
 */
export const DocTextAnchor = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("text")),
  exact: Schema.String.check(Schema.isNonEmpty()),
  prefix: Schema.optionalKey(Schema.String),
  suffix: Schema.optionalKey(Schema.String),
  headingPath: Schema.optionalKey(Schema.Array(Schema.String))
})
export type DocTextAnchor = typeof DocTextAnchor.Type

/** What a commented block is, in words. */
export const ElementRole = Schema.Literals([
  "paragraph",
  "heading",
  "list item",
  "code block",
  "table",
  "table row",
  "table cell",
  "image",
  "quote",
  "diagram",
  "chart"
])
export type ElementRole = typeof ElementRole.Type

/**
 * `doc`, a whole block (comment mode): found again by the headings above it,
 * its tag and its text, then by `index`, the block's position among the
 * blocks of that tag under those headings. Table cells and rows also carry
 * their row (1-based, header row included) and, for cells, the column header.
 */
export const DocElementAnchor = Schema.Struct({
  type: Schema.Literal("element"),
  tag: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,9}$/)),
  role: ElementRole,
  text: Schema.String.check(Schema.isMaxLength(300)),
  headingPath: Schema.Array(Schema.String),
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  row: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  column: Schema.optionalKey(Schema.String),
  selector: Schema.optionalKey(Schema.String)
})
export type DocElementAnchor = typeof DocElementAnchor.Type

/** The blocks a doc draws instead of showing their code: fenced ```mermaid and ```vega-lite. */
export const EmbedType = Schema.Literals(["mermaid", "vega-lite"])
export type EmbedType = typeof EmbedType.Type

const embedPlace = {
  type: Schema.Literal("embed"),
  headingPath: Schema.Array(Schema.String),
  /** The embed's position among the embeds of its type under those headings. */
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
}

/**
 * `doc`, a spot inside an embedded block (comment mode): the block found
 * again by the headings above it, its type and `index`, and inside it the
 * anchor the standalone kind would make (a diagram's node, edge or group, a
 * chart's mark).
 */
export const DocEmbedAnchor = Schema.Union([
  Schema.Struct({ ...embedPlace, embed: Schema.Literal("mermaid"), inner: DiagramAnchor }),
  Schema.Struct({ ...embedPlace, embed: Schema.Literal("vega-lite"), inner: ChartAnchor })
])
export type DocEmbedAnchor = typeof DocEmbedAnchor.Type

export const DocAnchor = Schema.Union([DocElementAnchor, DocEmbedAnchor, DocTextAnchor])
export type DocAnchor = typeof DocAnchor.Type

export const isElementAnchor = (anchor: DocAnchor): anchor is DocElementAnchor => anchor.type === "element"
export const isEmbedAnchor = (anchor: DocAnchor): anchor is DocEmbedAnchor => anchor.type === "embed"
export const isTextAnchor = (anchor: DocAnchor): anchor is DocTextAnchor =>
  anchor.type === undefined || anchor.type === "text"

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

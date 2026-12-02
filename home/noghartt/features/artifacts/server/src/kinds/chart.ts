// `chart`: a Vega-Lite spec in chart.vl.json with inline data (Phase 0), drawn
// by vega-embed; comments anchor to the clicked point and the mark's datum.
import { canonicalFile, ChartAnchor } from "../../../shared/src/Anchors.ts"
import { clip, type Kind, percent, renameLone } from "./types.ts"

const canonical = canonicalFile.chart

const compositions = ["mark", "layer", "concat", "hconcat", "vconcat", "facet", "repeat", "spec"]

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * A data source the browser would have to fetch, anywhere in the spec (layers,
 * lookups, raw-Vega data arrays): Phase 0 renders inline data only. Inline rows
 * (`values`, `datasets`) are not searched, so a column named `url` is fine.
 */
export const findUrlData = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(findUrlData)
  if (!isObject(value)) return false
  for (const [key, child] of Object.entries(value)) {
    if (key === "values" || key === "datasets") continue
    if (key === "data") {
      const sources = Array.isArray(child) ? child : [child]
      if (sources.some((source) => isObject(source) && "url" in source)) return true
    }
    if (findUrlData(child)) return true
  }
  return false
}

const VEGA_LITE_SCHEMA = /^https:\/\/vega\.github\.io\/schema\/vega-lite\/v\d+(\.\d+)*(\.json)?$/

const formatValue = (value: unknown): string =>
  typeof value === "number" ? String(Math.round(value * 1000) / 1000) : String(value)

const datumText = (anchor: ChartAnchor): string =>
  Object.entries(anchor.datum ?? {})
    .filter(([field]) => !field.startsWith("__") && !field.startsWith("vg"))
    .map(([field, value]) => `${field}=${formatValue(value)}`)
    .join(", ")

/** `the bar where month=Mar, revenue=120` (`the mark` when the mark type is unknown), or `a point at 40%,62% of the chart`. */
export const describeChartAnchor = (anchor: ChartAnchor): string => {
  const fields = datumText(anchor)
  return fields === ""
    ? `a point at ${percent(anchor.point.x)},${percent(anchor.point.y)} of the chart`
    : `the ${anchor.mark ?? "mark"} where ${clip(fields, 120)}`
}

/** The same spot inside a doc's embedded chart: `the bar month=Mar, revenue=120`, or `a point at 40%,62%`. */
export const chartPhrase = (anchor: ChartAnchor): string => {
  const fields = datumText(anchor)
  return fields === ""
    ? `a point at ${percent(anchor.point.x)},${percent(anchor.point.y)}`
    : `the ${anchor.mark ?? "mark"} ${clip(fields, 120)}`
}

export const chartQuote = (anchor: ChartAnchor): string => clip(datumText(anchor), 300)

/**
 * Why `source` is not a chart this server draws, or undefined: JSON holding a
 * Vega-Lite spec (no raw Vega), inline data only, no embed options. `name`
 * names the source in the message (the file, or a doc's block).
 */
export const chartProblem = (source: string, name: string): string | undefined => {
  let spec: unknown
  try {
    spec = JSON.parse(source)
  } catch (error) {
    return `${name} is not JSON: ${error instanceof Error ? error.message : String(error)}`
  }
  if (!isObject(spec)) return `${name} must hold a Vega-Lite spec object`
  if (spec.$schema !== undefined && (typeof spec.$schema !== "string" || !VEGA_LITE_SCHEMA.test(spec.$schema))) {
    return `${name} is not Vega-Lite: $schema must be https://vega.github.io/schema/vega-lite/…`
  }
  if ("marks" in spec || "signals" in spec) return `${name} is a Vega spec, not a Vega-Lite one`
  if (isObject(spec.usermeta) && "embedOptions" in spec.usermeta) return `${name}: usermeta.embedOptions is not allowed`
  if (!compositions.some((key) => key in spec)) return `${name} has no mark, layer, concat, facet or repeat`
  if (findUrlData(spec)) return `${name}: charts take inline data (data.values) for now, not data.url`
  return undefined
}

export const chart: Kind<ChartAnchor> = {
  name: "chart",
  canonical,
  anchor: ChartAnchor,
  normalize: (files) => renameLone(files, canonical, [".json"]),
  validate: (files) => {
    const source = files[canonical]
    return source === undefined ? `a chart needs ${canonical} (or a single .json file)` : chartProblem(source, canonical)
  },
  read: (files) => {
    const source = files.get(canonical) ?? ""
    try {
      return JSON.stringify(JSON.parse(source), null, 2)
    } catch {
      return source
    }
  },
  describe: describeChartAnchor,
  quote: chartQuote
}

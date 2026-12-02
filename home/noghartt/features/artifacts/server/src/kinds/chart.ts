// `chart`: a Vega-Lite spec in chart.vl.json with inline data (Phase 0), drawn
// by vega-embed; comments anchor to the clicked point and the mark's datum.
import { canonicalFile, ChartAnchor } from "../../../shared/src/Anchors.ts"
import { clip, type Kind, percent, renameLone } from "./types.ts"

const canonical = canonicalFile.chart

const compositions = ["mark", "layer", "concat", "hconcat", "vconcat", "facet", "repeat", "spec"]

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** A data source the browser would have to fetch: Phase 0 renders inline data only. */
const findUrlData = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(findUrlData)
  if (!isObject(value)) return false
  if (isObject(value.data) && typeof value.data.url === "string") return true
  return Object.values(value).some(findUrlData)
}

const formatValue = (value: unknown): string =>
  typeof value === "number" ? String(Math.round(value * 1000) / 1000) : String(value)

const datumText = (anchor: ChartAnchor): string =>
  Object.entries(anchor.datum ?? {})
    .filter(([field]) => !field.startsWith("__") && !field.startsWith("vg"))
    .map(([field, value]) => `${field}=${formatValue(value)}`)
    .join(", ")

/** `the mark where month=Mar, revenue=120`, or `a point at 40%,62% of the chart`. */
export const describeChartAnchor = (anchor: ChartAnchor): string => {
  const fields = datumText(anchor)
  return fields === ""
    ? `a point at ${percent(anchor.point.x)},${percent(anchor.point.y)} of the chart`
    : `the mark where ${clip(fields, 120)}`
}

export const chart: Kind<ChartAnchor> = {
  name: "chart",
  canonical,
  anchor: ChartAnchor,
  normalize: (files) => renameLone(files, canonical, [".json"]),
  validate: (files) => {
    const source = files[canonical]
    if (source === undefined) return `a chart needs ${canonical} (or a single .json file)`
    let spec: unknown
    try {
      spec = JSON.parse(source)
    } catch (error) {
      return `${canonical} is not JSON: ${error instanceof Error ? error.message : String(error)}`
    }
    if (!isObject(spec)) return `${canonical} must hold a Vega-Lite spec object`
    if (!compositions.some((key) => key in spec)) return `${canonical} has no mark, layer, concat, facet or repeat`
    if (findUrlData(spec)) return "charts take inline data (data.values) for now, not data.url"
    return undefined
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
  quote: (anchor) => clip(datumText(anchor), 300)
}

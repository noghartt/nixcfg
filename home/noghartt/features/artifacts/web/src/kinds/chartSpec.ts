// What reaches vega-embed: the spec without `usermeta` (vega-embed would merge
// `usermeta.embedOptions` over ours: mode, loader, actions), and a loader that
// refuses everything, so a spec can never make the page fetch (the server
// rejects data URLs too; this is the second fence).
import type { Loader } from "vega"

export const chartSpec = (text: string): Record<string, unknown> => {
  const spec = JSON.parse(text) as unknown
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) throw new Error("the chart is not a spec object")
  const { usermeta: _usermeta, ...rest } = spec as Record<string, unknown>
  return rest
}

const refuse = (): Promise<never> => Promise.reject(new Error("charts load no external data"))

export const denyLoader = { options: {}, load: refuse, sanitize: refuse, http: refuse, file: refuse } as unknown as Loader

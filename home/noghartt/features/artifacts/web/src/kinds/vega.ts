// The one way a Vega-Lite spec is drawn, for chart artifacts and the charts a
// doc embeds: vega-embed and vega-interpreter loaded on demand (the page needs
// no eval), and the options forced whatever the spec says.
import type { Result } from "vega-embed"
import { denyLoader } from "./chartSpec.ts"

let loading: Promise<readonly [typeof import("vega-embed"), typeof import("vega-interpreter")]> | undefined
const loadVega = () => (loading ??= Promise.all([import("vega-embed"), import("vega-interpreter")]))

/** Draws `spec` into `element`; `dark` picks vega-embed's dark theme (the app's choice, not the OS's). */
export const drawVegaLite = async (element: HTMLElement, spec: Record<string, unknown>, dark: boolean): Promise<Result> => {
  const [{ default: embed }, { expressionInterpreter }] = await loadVega()
  return embed(element, spec, {
    // Vega-Lite only, no actions menu, no loading.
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
}

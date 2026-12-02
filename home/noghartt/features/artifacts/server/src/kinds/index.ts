// The kind registry: a kind is one module here and one view in web/src/kinds/.
import type { KindName } from "../../../shared/src/Anchors.ts"
import { chart } from "./chart.ts"
import { diagram } from "./diagram.ts"
import { doc } from "./doc.ts"
import type { Kind } from "./types.ts"

export type { Kind } from "./types.ts"

export const kinds: Record<KindName, Kind<any>> = { doc, diagram, chart }

export const getKind = (name: string): Kind<unknown> | undefined =>
  Object.hasOwn(kinds, name) ? kinds[name as KindName] : undefined

// What a kind contributes on the server (docs/artifacts.md, Kinds). The web side
// lives in web/src/kinds/; both share the anchor Schema from shared/Anchors.ts.
import type { Schema } from "effect"
import type { Files } from "../../../shared/src/Domain.ts"

export interface Kind<A = unknown> {
  readonly name: string
  /** The file the kind reads and renders; a version must contain it. */
  readonly canonical: string
  readonly anchor: Schema.Codec<A, unknown>
  /** Renames a lone file to the canonical name (a single `.md` published as a doc). */
  normalize(files: Files): Files
  /** Why the files are not a valid version of this kind, or undefined. */
  validate(files: Files): string | undefined
  /** The agent-facing projection of a version (`GET /read`). */
  read(files: ReadonlyMap<string, string>): string
  /** One line naming the anchored spot, for messages to the session. */
  describe(anchor: A): string
  /** The text at the anchor, for a delivery item's `quote` (at most 300 characters). */
  quote(anchor: A): string
}

/** Collapses whitespace and cuts at `max` characters with an ellipsis. */
export const clip = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

/** A lone file with one of `extensions` becomes `canonical`; anything else is kept. */
export const renameLone = (files: Files, canonical: string, extensions: ReadonlyArray<string>): Files => {
  const paths = Object.keys(files)
  const [only] = paths
  if (paths.length !== 1 || only === undefined || only === canonical) return files
  if (!extensions.some((extension) => only.toLowerCase().endsWith(extension))) return files
  return { [canonical]: files[only] ?? "" }
}

export const percent = (fraction: number): string => `${Math.round(fraction * 100)}%`

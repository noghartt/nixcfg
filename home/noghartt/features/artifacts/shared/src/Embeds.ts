// What a doc's Markdown asks for besides prose, read the same way by the
// server (validation) and the browser (rendering): the fenced blocks drawn as
// figures, and the frontmatter's layout.
import type { EmbedType } from "./Anchors.ts"

/**
 * The embed a fenced code block's info string asks for: its first word,
 * exactly `mermaid` or `vega-lite` (lower case). Any other fence stays code.
 */
export const embedOf = (info: string | undefined): EmbedType | undefined => {
  const word = (info ?? "").trim().split(/\s+/)[0]
  return word === "mermaid" || word === "vega-lite" ? word : undefined
}

/** A `---` block at the very top of the file. */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

export interface Frontmatter {
  /** `key: value` lines; anything else in the block is ignored. */
  readonly meta: Readonly<Record<string, string>>
  /** The Markdown after the frontmatter. */
  readonly body: string
  /** How many lines the frontmatter took (0 without one), to number the body's lines as the file's. */
  readonly lines: number
}

export const splitFrontmatter = (markdown: string): Frontmatter => {
  const match = FRONTMATTER.exec(markdown)
  if (match === null) return { meta: {}, body: markdown, lines: 0 }
  const meta: Record<string, string> = {}
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const pair = /^([A-Za-z][\w-]*)\s*:\s*(.*?)\s*$/.exec(line)
    if (pair !== null) meta[pair[1]!.toLowerCase()] = pair[2]!.replace(/^(["'])(.*)\1$/, "$2")
  }
  const consumed = match[0]
  return { meta, body: markdown.slice(consumed.length), lines: consumed.split("\n").length - (consumed.endsWith("\n") ? 1 : 0) }
}

export type DocLayout = "doc" | "dashboard"

/** `layout: dashboard` in the frontmatter: the doc is drawn as a grid of cards, one per H2 section. */
export const layoutOf = (meta: Readonly<Record<string, string>>): DocLayout =>
  meta.layout?.toLowerCase() === "dashboard" ? "dashboard" : "doc"

/** A heading that ends with `{.wide}` spans the dashboard's full row; the marker is not part of its title. */
export const WIDE_MARKER = /\s*\{\s*\.wide\s*\}\s*$/

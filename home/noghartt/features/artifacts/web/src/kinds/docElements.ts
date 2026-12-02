// Element anchors in a rendered doc, as pure functions over the document's
// blocks in order (headings included), so they are tested without a DOM: the
// heading path above each block, a block's index among its peers, the label
// shown while hovering, and re-anchoring a stored element after edits.
import type { DocElementAnchor, DocEmbedAnchor, ElementRole, EmbedType } from "../../../shared/src/Anchors.ts"

/** The blocks comment mode can pick, innermost first when nested (a cell before its row and table). */
export const BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table, tr, td, th, img"

export interface Block {
  readonly tag: string
  readonly text: string
  /** An embedded figure: which kind (its role is then `diagram` or `chart`). */
  readonly embed?: EmbedType | undefined
}

export interface BlockInfo extends Block {
  readonly headingPath: ReadonlyArray<string>
}

export const normalize = (text: string): string => text.replace(/\s+/g, " ").trim()

const headingLevel = (tag: string): number | undefined => {
  const match = /^h([1-6])$/.exec(tag)
  return match === null ? undefined : Number(match[1])
}

/** Each block with the headings above it; a heading's own path excludes itself. */
export const withPaths = (blocks: ReadonlyArray<Block>): Array<BlockInfo> => {
  const stack: Array<{ level: number; text: string }> = []
  return blocks.map((block) => {
    const level = headingLevel(block.tag)
    if (level !== undefined) while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop()
    const info = { ...block, headingPath: stack.map((heading) => heading.text) }
    if (level !== undefined) stack.push({ level, text: normalize(block.text) })
    return info
  })
}

const samePath = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((heading, index) => normalize(heading) === normalize(b[index] ?? ""))

/** The block's position among the blocks of its tag under the same headings. */
export const indexAmong = (blocks: ReadonlyArray<BlockInfo>, at: number): number => {
  const block = blocks[at]
  if (block === undefined) return 0
  let index = 0
  for (let i = 0; i < at; i++) {
    const other = blocks[i]!
    if (other.tag === block.tag && samePath(other.headingPath, block.headingPath)) index++
  }
  return index
}

export const roleOf = (tag: string, embed?: EmbedType): ElementRole => {
  if (embed !== undefined) return embed === "mermaid" ? "diagram" : "chart"
  if (headingLevel(tag) !== undefined) return "heading"
  switch (tag) {
    case "li":
      return "list item"
    case "pre":
      return "code block"
    case "table":
      return "table"
    case "tr":
      return "table row"
    case "td":
    case "th":
      return "table cell"
    case "img":
      return "image"
    case "blockquote":
      return "quote"
    default:
      return "paragraph"
  }
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** The chip shown while hovering: `Paragraph`, `List item`, `Row 3`, `Cell (row 3, 'Revenue')`. */
export const chipLabel = (anchor: Pick<DocElementAnchor, "role" | "row" | "column">): string => {
  if (anchor.role === "table row" && anchor.row !== undefined) return `Row ${anchor.row}`
  if (anchor.role === "table cell" && anchor.row !== undefined) {
    return anchor.column === undefined || anchor.column === ""
      ? `Cell (row ${anchor.row})`
      : `Cell (row ${anchor.row}, '${anchor.column}')`
  }
  return capital(anchor.role)
}

/** The element anchor for block `at`. */
export const elementAnchor = (
  blocks: ReadonlyArray<BlockInfo>,
  at: number,
  table: { readonly row?: number | undefined; readonly column?: string | undefined } = {}
): DocElementAnchor => {
  const block = blocks[at]!
  return {
    type: "element",
    tag: block.tag,
    role: roleOf(block.tag, block.embed),
    text: normalize(block.text).slice(0, 300),
    headingPath: block.headingPath.map(normalize),
    index: indexAmong(blocks, at),
    ...(table.row === undefined ? {} : { row: table.row }),
    ...(table.column === undefined || table.column === "" ? {} : { column: table.column })
  }
}

/**
 * Where an element anchor is now: the block of its tag under the same headings
 * with the same text (the one nearest its old index when several match), else
 * the same text anywhere (headings renamed), else the block at its index under
 * those headings.
 */
export const findElement = (blocks: ReadonlyArray<BlockInfo>, anchor: DocElementAnchor): number | undefined => {
  const peers = blocks.map((block, at) => ({ block, at })).filter(({ block }) => block.tag === anchor.tag)
  const sameText = (block: BlockInfo) => normalize(block.text).slice(0, 300) === normalize(anchor.text)
  const underHeading = peers.filter(({ block }) => samePath(block.headingPath, anchor.headingPath))
  const nearest = (pool: typeof peers) =>
    pool
      .map((entry) => ({ ...entry, distance: Math.abs(indexAmong(blocks, entry.at) - anchor.index) }))
      .sort((a, b) => a.distance - b.distance)[0]?.at
  return nearest(underHeading.filter(({ block }) => sameText(block))) ??
    nearest(peers.filter(({ block }) => sameText(block))) ??
    underHeading.find(({ at }) => indexAmong(blocks, at) === anchor.index)?.at
}

/** The embed's position among the embeds of its type under the same headings. */
export const embedIndex = (blocks: ReadonlyArray<BlockInfo>, at: number): number => {
  const block = blocks[at]
  if (block?.embed === undefined) return 0
  let index = 0
  for (let i = 0; i < at; i++) {
    const other = blocks[i]!
    if (other.embed === block.embed && samePath(other.headingPath, block.headingPath)) index++
  }
  return index
}

/** Where an embed anchor's figure is now: the embed of its type at its index under the same headings. */
export const findEmbed = (blocks: ReadonlyArray<BlockInfo>, anchor: Pick<DocEmbedAnchor, "embed" | "headingPath" | "index">): number | undefined => {
  const at = blocks.findIndex((block, i) =>
    block.embed === anchor.embed && samePath(block.headingPath, anchor.headingPath) && embedIndex(blocks, i) === anchor.index
  )
  return at < 0 ? undefined : at
}

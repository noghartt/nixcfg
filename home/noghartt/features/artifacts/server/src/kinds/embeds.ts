// The figures a doc embeds (docs/artifacts.md, Kinds): fenced ```mermaid and
// ```vega-lite blocks, found with the same Markdown lexer the browser renders
// with, so every block it draws is a block checked here.
import { Lexer, type Token, type Tokens } from "marked"
import type { EmbedType } from "../../../shared/src/Anchors.ts"
import { embedOf, splitFrontmatter } from "../../../shared/src/Embeds.ts"
import { chartProblem } from "./chart.ts"

export interface EmbedBlock {
  readonly type: EmbedType
  readonly source: string
  /** The file's line the block's fence opens on, when it could be told. */
  readonly line: number | undefined
}

const newlines = (text: string): number => text.split("\n").length - 1

/**
 * Every fenced or indented code block, with the line it starts on: each
 * token's raw text is the slice of its container's text it was read from, so
 * the newlines before it count its line (list items and quotes are read from
 * their own text, line for line).
 */
const codeBlocks = (tokens: ReadonlyArray<Token>, first: number, found: Array<{ token: Tokens.Code; line: number }>) => {
  let line = first
  for (const token of tokens) {
    if (token.type === "code") found.push({ token: token as Tokens.Code, line })
    else if (token.type === "blockquote") codeBlocks((token as Tokens.Blockquote).tokens, line, found)
    else if (token.type === "list") {
      let itemLine = line
      for (const item of (token as Tokens.List).items) {
        codeBlocks(item.tokens, itemLine, found)
        itemLine += newlines(item.raw)
      }
    }
    line += newlines(token.raw)
  }
  return found
}

/** A fence opening, after any quote markers, list markers and indentation. */
const FENCE = /^(?:[ \t]*(?:>[ \t]?|[-*+][ \t]+|\d{1,9}[.)][ \t]+))*[ \t]*(?:`{3,}|~{3,})(.*)$/

/** The embedded blocks of a doc's Markdown, in order. */
export const embedBlocks = (markdown: string): Array<EmbedBlock> => {
  const { body, lines } = splitFrontmatter(markdown)
  const source = body.replace(/\r\n|\r/g, "\n")
  const bodyLines = source.split("\n")
  return codeBlocks(new Lexer({ gfm: true }).lex(source), 1, []).flatMap(({ token, line }) => {
    const type = embedOf(token.lang)
    if (type === undefined) return []
    // The count is checked against the text: a line that does not open this fence is never named.
    const opening = FENCE.exec(bodyLines[line - 1] ?? "")
    const numbered = opening !== null && embedOf(opening[1]) === type
    return [{ type, source: token.text, line: numbered ? line + lines : undefined }]
  })
}

/**
 * Why a doc's embedded charts would not be drawn, or undefined: each
 * ```vega-lite block follows the chart kind's rules, and the message names the
 * block by its line. Mermaid blocks are not checked: the browser shows Pele's
 * error in place of a diagram it cannot draw.
 */
export const embedProblem = (markdown: string, file: string): string | undefined => {
  let ordinal = 0
  for (const block of embedBlocks(markdown)) {
    if (block.type !== "vega-lite") continue
    ordinal++
    const name = block.line === undefined
      ? `vega-lite block ${ordinal} of ${file}`
      : `the vega-lite block at line ${block.line} of ${file}`
    const problem = chartProblem(block.source, name)
    if (problem !== undefined) return problem
  }
  return undefined
}

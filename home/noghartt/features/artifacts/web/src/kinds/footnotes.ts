// GFM-style footnotes for docs, as a marked extension: `[^label]` refers to a
// `[^label]: text` definition, and each side links to the other. Unlike GFM,
// a definition renders where it is written rather than in a list at the end,
// so a reading list keeps its own grouping and headings. A definition runs on
// over the indented lines that follow it.
import type { MarkedExtension, Tokens } from "marked"

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

/** Fragment ids stay plain so DOMPurify keeps them and CSS.escape is never needed. */
const slug = (label: string): string => label.replace(/[^A-Za-z0-9_-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`)

export const footnoteId = (label: string): string => `fn-${slug(label)}`
export const footnoteRefId = (label: string, nth: number): string => `fnref-${slug(label)}-${nth}`

const definitionRule = /^\[\^([^\]\s]+)\]:[ \t]*([^\n]*(?:\n[ \t]+\S[^\n]*)*)(?:\n+|$)/
const definitionStart = /^\[\^[^\]\s]+\]:/m
const definitionLabels = /^\[\^([^\]\s]+)\]:/gm
const refRule = /^\[\^([^\]\s]+)\]/

interface FootnoteState {
  /** Labels with a definition in the document being rendered. */
  readonly defined: Set<string>
  /** How many references each label has had so far. */
  readonly refs: Map<string, number>
}

/** The extension for one Marked instance; definitions and reference counts reset on every parse. */
export const footnotes = (): MarkedExtension => {
  const state: FootnoteState = { defined: new Set(), refs: new Map() }
  return {
    // Each parse starts over; a dangling `[^x]` with no definition stays text.
    hooks: {
      preprocess: (markdown) => {
        state.defined.clear()
        state.refs.clear()
        for (const match of markdown.matchAll(definitionLabels)) state.defined.add(match[1]!)
        return markdown
      }
    },
    extensions: [
      {
        name: "footnoteDefinition",
        level: "block",
        start: (src) => src.match(definitionStart)?.index,
        tokenizer(src) {
          const match = definitionRule.exec(src)
          if (match === null) return undefined
          const text = match[2]!.replace(/\n[ \t]+/g, "\n").trimEnd()
          return {
            type: "footnoteDefinition",
            raw: match[0],
            label: match[1]!,
            text,
            tokens: this.lexer.inline(text)
          }
        },
        renderer(token) {
          const label = token.label as string
          const count = state.refs.get(label) ?? 0
          const backrefs = Array.from({ length: count }, (_, i) => {
            const n = i + 1
            return `<a class="footnote-backref" href="#${footnoteRefId(label, n)}" aria-label="Back to reference ${escapeHtml(label)}${count > 1 ? `-${n}` : ""}">↩${count > 1 ? `<sup>${n}</sup>` : ""}</a>`
          }).join(" ")
          const body = this.parser.parseInline(token.tokens ?? [])
          return `<div class="footnote" id="${footnoteId(label)}"><span class="footnote-label">[${escapeHtml(label)}]</span> ${body}${backrefs === "" ? "" : ` ${backrefs}`}</div>\n`
        }
      },
      {
        name: "footnoteRef",
        level: "inline",
        start: (src) => {
          const at = src.indexOf("[^")
          return at < 0 ? undefined : at
        },
        tokenizer(src) {
          const match = refRule.exec(src)
          if (match === null || !state.defined.has(match[1]!)) return undefined
          const label = match[1]!
          const nth = (state.refs.get(label) ?? 0) + 1
          state.refs.set(label, nth)
          return { type: "footnoteRef", raw: match[0], label, nth }
        },
        renderer(token) {
          const { label, nth } = token as Tokens.Generic & { label: string; nth: number }
          return `<sup class="footnote-ref"><a href="#${footnoteId(label)}" id="${footnoteRefId(label, nth)}">[${escapeHtml(label)}]</a></sup>`
        }
      }
    ]
  }
}

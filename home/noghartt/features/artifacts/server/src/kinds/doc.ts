// `doc`: Markdown in index.md, rendered in the browser. A comment anchors to a
// text selection (W3C TextQuote plus the headings above it) or, in comment
// mode, to a whole block: a paragraph, heading, list item, table, cell, code
// block, image or quote.
import {
  canonicalFile,
  DocAnchor,
  type DocElementAnchor,
  type DocTextAnchor,
  isElementAnchor
} from "../../../shared/src/Anchors.ts"
import { clip, type Kind, renameLone } from "./types.ts"

const canonical = canonicalFile.doc

const headingsOf = (path: ReadonlyArray<string> | undefined): Array<string> =>
  (path ?? []).map((heading) => clip(heading, 60)).filter((heading) => heading !== "")

/** `under the heading 'Plan › Intro', the text 'Revenue grows 40%'`. */
const describeText = (anchor: DocTextAnchor): string => {
  const text = clip(anchor.exact, 80)
  const quoted = text.length < anchor.exact.replace(/\s+/g, " ").trim().length
    ? `the text starting '${text}'`
    : `the text '${text}'`
  const headings = headingsOf(anchor.headingPath)
  return headings.length === 0 ? quoted : `under the heading '${headings.join(" › ")}', ${quoted}`
}

/**
 * `the list item under 'Q3 plan › Risks': 'Effect UI is a preview release.'`,
 * `the table cell (row 3, 'Revenue') under 'Q3 plan › Numbers': '120'`.
 */
const describeElement = (anchor: DocElementAnchor): string => {
  const where = anchor.role === "table cell" && anchor.row !== undefined
    ? ` (row ${anchor.row}${anchor.column === undefined || anchor.column === "" ? "" : `, '${clip(anchor.column, 40)}'`})`
    : anchor.role === "table row" && anchor.row !== undefined
    ? ` (row ${anchor.row})`
    : ""
  const headings = headingsOf(anchor.headingPath)
  const under = headings.length === 0 ? "" : ` under '${headings.join(" › ")}'`
  const text = clip(anchor.text, 80)
  return `the ${anchor.role}${where}${under}${text === "" ? "" : `: '${text}'`}`
}

export const describeDocAnchor = (anchor: DocAnchor): string =>
  isElementAnchor(anchor) ? describeElement(anchor) : describeText(anchor)

export const doc: Kind<DocAnchor> = {
  name: "doc",
  canonical,
  anchor: DocAnchor,
  normalize: (files) => renameLone(files, canonical, [".md", ".markdown"]),
  validate: (files) => (Object.hasOwn(files, canonical) ? undefined : `a doc needs ${canonical} (or a single .md file)`),
  read: (files) => files.get(canonical) ?? "",
  describe: describeDocAnchor,
  quote: (anchor) => clip(isElementAnchor(anchor) ? anchor.text : anchor.exact, 300)
}

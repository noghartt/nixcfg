// `doc`: Markdown in index.md, rendered in the browser; comments anchor to a text
// quote in the rendered text (W3C TextQuote) plus the headings above it.
import { canonicalFile, DocAnchor } from "../../../shared/src/Anchors.ts"
import { clip, type Kind, renameLone } from "./types.ts"

const canonical = canonicalFile.doc

/** `under the heading 'Plan › Intro', the text 'Revenue grows 40%'`. */
export const describeDocAnchor = (anchor: DocAnchor): string => {
  const text = clip(anchor.exact, 80)
  const quoted = text.length < anchor.exact.replace(/\s+/g, " ").trim().length
    ? `the text starting '${text}'`
    : `the text '${text}'`
  const headings = (anchor.headingPath ?? []).map((heading) => clip(heading, 60)).filter((heading) => heading !== "")
  return headings.length === 0 ? quoted : `under the heading '${headings.join(" › ")}', ${quoted}`
}

export const doc: Kind<DocAnchor> = {
  name: "doc",
  canonical,
  anchor: DocAnchor,
  normalize: (files) => renameLone(files, canonical, [".md", ".markdown"]),
  validate: (files) => (Object.hasOwn(files, canonical) ? undefined : `a doc needs ${canonical} (or a single .md file)`),
  read: (files) => files.get(canonical) ?? "",
  describe: describeDocAnchor,
  quote: (anchor) => clip(anchor.exact, 300)
}

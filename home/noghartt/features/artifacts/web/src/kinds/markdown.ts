// Markdown to sanitized HTML (marked + DOMPurify): GFM, raw HTML shown as
// text, links open elsewhere. Agent messages render prose only; a doc also
// turns its ```mermaid and ```vega-lite blocks into figure placeholders that
// its view draws (embeds.ts), links its footnotes both ways (footnotes.ts),
// and reads its frontmatter's layout.
import DOMPurify from "dompurify"
import { Marked } from "marked"
import type { EmbedType } from "../../../shared/src/Anchors.ts"
import { type DocLayout, embedOf, layoutOf, splitFrontmatter } from "../../../shared/src/Embeds.ts"
import { footnotes } from "./footnotes.ts"

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

// Raw HTML in an agent's Markdown shows as text, never as markup.
const marked = new Marked({ gfm: true, async: false, renderer: { html: ({ text }) => escapeHtml(text) } })

/** The embedded blocks of the doc being rendered; set only while a doc renders. */
let collecting: Array<EmbedSource> | undefined

const docMarked = new Marked({
  gfm: true,
  async: false,
  renderer: {
    html: ({ text }) => escapeHtml(text),
    // An embed becomes an empty figure naming its source by position; the source
    // itself never passes through the HTML (other fences render as code).
    code: ({ text, lang }) => {
      const type = embedOf(lang)
      if (type === undefined || collecting === undefined) return false
      collecting.push({ type, source: text })
      return `<figure class="embed" data-embed-at="${collecting.length - 1}"></figure>\n`
    }
  }
}).use(footnotes())

let hooked = false
const sanitize = (html: string): string => {
  if (!hooked) {
    hooked = true
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      // In-page links (footnotes) stay in the page; the doc view scrolls to them.
      if (node.tagName === "A" && node.getAttribute("href") !== null && !node.getAttribute("href")!.startsWith("#")) {
        node.setAttribute("target", "_blank")
        node.setAttribute("rel", "noopener noreferrer")
      }
    })
  }
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "button", "textarea", "select", "iframe"],
    FORBID_ATTR: ["style"]
  })
}

/** An agent's message: prose and code, no figures. */
export const renderMarkdown = (markdown: string): string => sanitize(marked.parse(splitFrontmatter(markdown).body) as string)

export interface EmbedSource {
  readonly type: EmbedType
  readonly source: string
}

export interface RenderedDoc {
  /** Sanitized HTML; each embed is `<figure class="embed" data-embed-at="i">` for `embeds[i]`. */
  readonly html: string
  readonly embeds: ReadonlyArray<EmbedSource>
  readonly layout: DocLayout
}

export const renderDocument = (markdown: string): RenderedDoc => {
  const { meta, body } = splitFrontmatter(markdown)
  const embeds: Array<EmbedSource> = []
  collecting = embeds
  try {
    return { html: sanitize(docMarked.parse(body) as string), embeds, layout: layoutOf(meta) }
  } finally {
    collecting = undefined
  }
}

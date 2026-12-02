// `doc`: Markdown rendered as an island (marked + DOMPurify, raw HTML shown as
// text), text selections turned into TextQuote anchors, and comment threads
// highlighted with the CSS Custom Highlight API where the browser has it.
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import DOMPurify from "dompurify"
import { Marked } from "marked"
import { Effect, Queue, Schema, Stream } from "effect"
import type { DocAnchor } from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import { Mark, type ViewEvent } from "../domain/Selection.ts"
import { findQuote, type Heading, quoteAnchor, shortQuote } from "./textQuote.ts"

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

const marked = new Marked({
  gfm: true,
  async: false,
  // Raw HTML in an agent's Markdown shows as text, never as markup.
  renderer: { html: ({ text }) => escapeHtml(text) }
})

let hooked = false
/** Markdown to sanitized HTML: GFM, no raw HTML, links open elsewhere. */
export const renderMarkdown = (markdown: string): string => {
  if (!hooked) {
    hooked = true
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A" && node.getAttribute("href") !== null) {
        node.setAttribute("target", "_blank")
        node.setAttribute("rel", "noopener noreferrer")
      }
    })
  }
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
  const html = marked.parse(body) as string
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "button", "textarea", "select", "iframe"],
    FORBID_ATTR: ["style"]
  })
}

/** Text offset of a DOM position within `root`'s text content. */
const offsetOf = (root: Node, container: Node, offset: number): number => {
  const range = document.createRange()
  range.setStart(root, 0)
  range.setEnd(container, offset)
  return range.toString().length
}

const headingsOf = (root: HTMLElement): Array<Heading> =>
  Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6")).map((heading) => ({
    level: Number(heading.tagName.slice(1)),
    text: heading.textContent ?? "",
    offset: offsetOf(root, heading, 0)
  }))

/** A DOM Range over `root`'s text content from `start` to `end`. */
const rangeAt = (root: Node, start: number, end: number): Range | undefined => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let position = 0
  let started = false
  for (let node = walker.nextNode() as Text | null; node !== null; node = walker.nextNode() as Text | null) {
    const length = node.data.length
    if (!started && start < position + length) {
      range.setStart(node, start - position)
      started = true
    }
    if (started && end <= position + length) {
      range.setEnd(node, end - position)
      return range
    }
    position += length
  }
  return undefined
}

const supportsHighlights = (): boolean =>
  typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function"

const caretOffset = (root: HTMLElement, x: number, y: number): number | undefined => {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  const position = doc.caretPositionFromPoint?.(x, y)
  if (position && root.contains(position.offsetNode)) return offsetOf(root, position.offsetNode, position.offset)
  const range = doc.caretRangeFromPoint?.(x, y)
  if (range && root.contains(range.startContainer)) return offsetOf(root, range.startContainer, range.startOffset)
  return undefined
}

const asDocAnchor = (anchor: Anchor): DocAnchor | undefined =>
  typeof anchor.exact === "string" ? (anchor as unknown as DocAnchor) : undefined

/**
 * Renders the Markdown into its element, reports selections and clicks on
 * highlighted comments, and keeps the highlights on the current marks.
 */
export const RenderDoc = Mount.makeStream(
  "RenderDoc",
  {
    args: {
      markdown: Schema.String,
      marks: Schema.Array(Mark),
      active: Schema.NullOr(Schema.String)
    }
  },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<ViewEvent>(Effect.fnUntraced(function*(queue) {
      const send = (event: ViewEvent) => void Queue.offerUnsafe(queue, event)
      let rendered: string | undefined
      let marks: ReadonlyArray<Mark> = []
      let active: string | null = null
      let spans: Array<{ id: string; start: number; end: number }> = []

      const highlight = () => {
        const text = node.textContent ?? ""
        spans = []
        for (const mark of marks) {
          const anchor = asDocAnchor(mark.anchor)
          const found = anchor === undefined ? undefined : findQuote(text, anchor)
          if (found !== undefined) spans.push({ id: mark.id, start: found[0], end: found[1] })
        }
        if (!supportsHighlights()) return
        const ranges = (filter: (id: string) => boolean) =>
          spans.filter((span) => filter(span.id)).flatMap((span) => rangeAt(node, span.start, span.end) ?? [])
        CSS.highlights.set("artifact-comment", new Highlight(...ranges((id) => id !== active)))
        CSS.highlights.set("artifact-comment-active", new Highlight(...ranges((id) => id === active)))
      }

      const selected = (): boolean => {
        const selection = document.getSelection()
        if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return false
        const range = selection.getRangeAt(0)
        if (!node.contains(range.commonAncestorContainer)) return false
        const text = node.textContent ?? ""
        const start = offsetOf(node, range.startContainer, range.startOffset)
        const end = offsetOf(node, range.endContainer, range.endOffset)
        const anchor = quoteAnchor(text, start, end, headingsOf(node))
        if (anchor === undefined) return false
        const box = range.getBoundingClientRect()
        send({
          _tag: "Selected",
          selection: {
            anchor: anchor as unknown as Anchor,
            label: `the text '${shortQuote(anchor.exact)}'`,
            spot: { x: box.left + window.scrollX, y: box.bottom + window.scrollY }
          }
        })
        return true
      }

      const onPointerUp = (event: PointerEvent) => {
        if (!(event.target instanceof Node) || !node.contains(event.target)) return
        if (selected()) return
        const offset = caretOffset(node, event.clientX, event.clientY)
        const hit = offset === undefined ? undefined : spans.find((span) => offset >= span.start && offset <= span.end)
        send(hit === undefined ? { _tag: "Cleared" } : { _tag: "ClickedMark", threadId: hit.id })
      }
      const onKeyUp = (event: KeyboardEvent) => {
        if (event.shiftKey) selected()
      }

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          document.addEventListener("pointerup", onPointerUp)
          document.addEventListener("keyup", onKeyUp)
        }),
        () =>
          Effect.sync(() => {
            document.removeEventListener("pointerup", onPointerUp)
            document.removeEventListener("keyup", onKeyUp)
            if (supportsHighlights()) {
              CSS.highlights.delete("artifact-comment")
              CSS.highlights.delete("artifact-comment-active")
            }
          })
      )
      yield* Stream.runForEach(changes, (args) =>
        Effect.sync(() => {
          if (args.markdown !== rendered) {
            rendered = args.markdown
            node.innerHTML = renderMarkdown(args.markdown)
          }
          marks = args.marks
          active = args.active
          highlight()
        })).pipe(Effect.forkScoped)
    }))
)

export interface DocViewProps {
  readonly markdown: string
  readonly marks: ReadonlyArray<Mark>
  readonly active: string | null
}

export const DocView = <M>(h: Html.H<M>, props: DocViewProps, toMessage: (event: ViewEvent) => M) =>
  h.article
    .class("doc")
    .attr("aria-label", "Document")
    .onMount(RenderDoc({ markdown: props.markdown, marks: props.marks, active: props.active }).pipe(Mount.map(toMessage)))

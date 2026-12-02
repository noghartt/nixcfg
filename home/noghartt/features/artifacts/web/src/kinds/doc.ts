// `doc`: Markdown rendered as an island (marked + DOMPurify, raw HTML shown as
// text). A text selection becomes a TextQuote anchor; in comment mode the block
// under the pointer is outlined and a click anchors to it. Commented text is
// highlighted with the CSS Custom Highlight API, commented blocks get a tinted
// outline, and every comment gets a numbered badge in the right margin.
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import DOMPurify from "dompurify"
import { Marked } from "marked"
import { Effect, Queue, Schema, Stream } from "effect"
import { type DocAnchor, type DocElementAnchor, isElementAnchor } from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import { toContent } from "../float/place.ts"
import { type KindViewProps, Mark, type Target, type ViewEvent } from "../domain/Selection.ts"
import { BLOCK_SELECTOR, chipLabel, elementAnchor, findElement, normalize, withPaths } from "./docElements.ts"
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
    text: normalize(heading.textContent ?? ""),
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

const lastHeading = (path: ReadonlyArray<string> | undefined): string =>
  path === undefined || path.length === 0 ? "" : `› ${path[path.length - 1]} · `

/** What a thread card and a quote chip call a doc anchor: `› Intro · 'Revenue grows 40%'`. */
export const docAnchorLabel = (anchor: DocAnchor): string =>
  isElementAnchor(anchor)
    ? `${lastHeading(anchor.headingPath)}${chipLabel(anchor)}${anchor.text === "" ? "" : ` '${shortQuote(anchor.text, 48)}'`}`
    : `${lastHeading(anchor.headingPath)}'${shortQuote(anchor.exact, 60)}'`

/** A table cell's or row's row number (1-based, header row included) and its column header. */
const tablePlace = (element: HTMLElement): { row?: number; column?: string } => {
  const row = element.closest("tr")
  const table = element.closest("table")
  if (row === null || table === null) return {}
  const number = Array.from(table.rows).indexOf(row) + 1
  if (element.tagName !== "TD" && element.tagName !== "TH") return { row: number }
  const header = table.rows[0]?.cells[(element as HTMLTableCellElement).cellIndex]
  return { row: number, column: normalize(header?.textContent ?? "") }
}

interface Resolved {
  readonly id: string
  readonly number: number
  readonly range?: Range
  readonly element?: HTMLElement
}

export const RenderDoc = Mount.makeStream(
  "RenderDoc",
  {
    args: {
      markdown: Schema.String,
      marks: Schema.Array(Mark),
      active: Schema.NullOr(Schema.String),
      commentMode: Schema.Boolean
    }
  },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<ViewEvent>(Effect.fnUntraced(function*(queue) {
      const send = (event: ViewEvent) => void Queue.offerUnsafe(queue, event)
      const body = document.createElement("div")
      body.className = "doc-body"
      const margin = document.createElement("div")
      margin.className = "doc-marks"
      margin.setAttribute("aria-label", "Comments on this document")
      node.replaceChildren(body, margin)
      const scroller = (): Element => node.closest(".artifact-scroll") ?? node
      let rendered: string | undefined
      let marks: ReadonlyArray<Mark> = []
      let active: string | null = null
      let commentMode = false
      let resolved: Array<Resolved> = []
      let hovered: HTMLElement | undefined

      const blocks = () => Array.from(body.querySelectorAll<HTMLElement>(BLOCK_SELECTOR))
      const infos = (elements: ReadonlyArray<HTMLElement>) =>
        withPaths(elements.map((element) => ({
          tag: element.tagName.toLowerCase(),
          text: element.tagName === "IMG" ? element.getAttribute("alt") ?? "" : element.textContent ?? ""
        })))

      const targetOf = (element: HTMLElement): Target => {
        const elements = blocks()
        const anchor = elementAnchor(infos(elements), elements.indexOf(element), tablePlace(element))
        const label = `${chipLabel(anchor)}`
        return { anchor: anchor as unknown as Anchor, label, rect: toContent(element.getBoundingClientRect(), scroller()) }
      }

      /** Where each mark is now, its highlight or outline, and its badge in the margin. */
      const paint = () => {
        const text = body.textContent ?? ""
        const elements = blocks()
        const blockInfos = infos(elements)
        for (const element of body.querySelectorAll("[data-mark-el]")) {
          element.removeAttribute("data-mark-el")
          element.classList.remove("mark-el", "mark-el-active")
        }
        resolved = []
        for (const mark of marks) {
          const anchor = mark.anchor as unknown as DocAnchor
          if (isElementAnchor(anchor)) {
            const at = findElement(blockInfos, anchor as DocElementAnchor)
            const element = at === undefined ? undefined : elements[at]
            if (element === undefined) continue
            element.setAttribute("data-mark-el", mark.id)
            element.classList.add("mark-el")
            if (mark.id === active) element.classList.add("mark-el-active")
            resolved.push({ id: mark.id, number: mark.number, element })
          } else if (typeof anchor.exact === "string") {
            const found = findQuote(text, anchor)
            const range = found === undefined ? undefined : rangeAt(body, found[0], found[1])
            if (range !== undefined) resolved.push({ id: mark.id, number: mark.number, range })
          }
        }
        if (supportsHighlights()) {
          const ranges = (keep: (id: string) => boolean) =>
            resolved.filter((entry) => entry.range !== undefined && keep(entry.id)).map((entry) => entry.range!)
          CSS.highlights.set("artifact-comment", new Highlight(...ranges((id) => id !== active)))
          CSS.highlights.set("artifact-comment-active", new Highlight(...ranges((id) => id === active)))
        }
        // Badges in the right margin, at their anchor's height, nudged down when they would overlap.
        const top = node.getBoundingClientRect().top
        let floor = -Infinity
        const badges = resolved
          .map((entry) => {
            const box = entry.range?.getBoundingClientRect() ?? entry.element!.getBoundingClientRect()
            return { entry, y: box.top - top }
          })
          .sort((a, b) => a.y - b.y)
          .map(({ entry, y }) => {
            const placed = Math.max(y, floor + 28)
            floor = placed
            const badge = document.createElement("button")
            badge.type = "button"
            badge.className = entry.id === active ? "mark-badge mark-badge-active" : "mark-badge"
            badge.textContent = String(entry.number)
            badge.dataset.markBadge = entry.id
            badge.setAttribute("aria-label", `Comment ${entry.number}`)
            badge.style.top = `${placed}px`
            return badge
          })
        margin.replaceChildren(...badges)
      }

      const textTarget = (): Target | undefined => {
        const selection = document.getSelection()
        if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return undefined
        const range = selection.getRangeAt(0)
        if (!body.contains(range.commonAncestorContainer)) return undefined
        const text = body.textContent ?? ""
        const start = offsetOf(body, range.startContainer, range.startOffset)
        const end = offsetOf(body, range.endContainer, range.endOffset)
        const anchor = quoteAnchor(text, start, end, headingsOf(body))
        if (anchor === undefined) return undefined
        return {
          anchor: anchor as unknown as Anchor,
          label: `'${shortQuote(anchor.exact)}'`,
          rect: toContent(range.getBoundingClientRect(), scroller())
        }
      }

      const blockAt = (target: EventTarget | null): HTMLElement | undefined => {
        if (!(target instanceof Element) || !body.contains(target)) return undefined
        const element = target.closest<HTMLElement>(BLOCK_SELECTOR)
        return element !== null && body.contains(element) ? element : undefined
      }

      const onPointerUp = (event: PointerEvent) => {
        if (commentMode || !(event.target instanceof Node) || !body.contains(event.target)) return
        const target = textTarget()
        send(target === undefined ? { _tag: "Cleared" } : { _tag: "Selected", target })
      }
      let settle: ReturnType<typeof setTimeout> | undefined
      // Touch selections settle after the finger lifts (handles): report once they stop changing.
      const onSelectionChange = () => {
        if (commentMode) return
        clearTimeout(settle)
        settle = setTimeout(() => {
          const target = textTarget()
          if (target !== undefined) send({ _tag: "Selected", target })
        }, 400)
      }
      const onPointerMove = (event: PointerEvent) => {
        if (!commentMode) return
        const element = blockAt(event.target)
        if (element === hovered) return
        hovered = element
        send(element === undefined ? { _tag: "Unhovered" } : { _tag: "Hovered", target: targetOf(element) })
      }
      const onPointerLeave = () => {
        if (!commentMode || hovered === undefined) return
        hovered = undefined
        send({ _tag: "Unhovered" })
      }
      const onClick = (event: MouseEvent) => {
        const badge = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-mark-badge]") : null
        if (badge !== null) {
          send({
            _tag: "ClickedMark",
            threadId: badge.dataset.markBadge!,
            rect: toContent(badge.getBoundingClientRect(), scroller())
          })
          return
        }
        if (!commentMode) return
        // In comment mode a click picks the block; links and the rest stay inert.
        event.preventDefault()
        event.stopPropagation()
        const element = blockAt(event.target)
        if (element !== undefined) send({ _tag: "Picked", target: targetOf(element) })
      }
      const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => paint())

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          document.addEventListener("pointerup", onPointerUp)
          document.addEventListener("selectionchange", onSelectionChange)
          node.addEventListener("pointermove", onPointerMove)
          node.addEventListener("pointerleave", onPointerLeave)
          node.addEventListener("click", onClick, true)
          observer?.observe(node)
        }),
        () =>
          Effect.sync(() => {
            document.removeEventListener("pointerup", onPointerUp)
            document.removeEventListener("selectionchange", onSelectionChange)
            node.removeEventListener("pointermove", onPointerMove)
            node.removeEventListener("pointerleave", onPointerLeave)
            node.removeEventListener("click", onClick, true)
            observer?.disconnect()
            clearTimeout(settle)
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
            body.innerHTML = renderMarkdown(args.markdown)
          }
          marks = args.marks
          active = args.active
          if (commentMode !== args.commentMode) {
            commentMode = args.commentMode
            node.classList.toggle("comment-mode", commentMode)
            hovered = undefined
          }
          paint()
        })).pipe(Effect.forkScoped)
    }))
)

export const DocView = <M>(h: Html.H<M>, props: KindViewProps, toMessage: (event: ViewEvent) => M) =>
  h.article
    .class("doc")
    .attr("aria-label", "Document")
    .onMount(
      RenderDoc({
        markdown: props.text,
        marks: props.marks,
        active: props.active,
        commentMode: props.commentMode
      }).pipe(Mount.map(toMessage))
    )

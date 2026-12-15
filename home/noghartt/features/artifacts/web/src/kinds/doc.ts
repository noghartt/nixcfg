// `doc`: Markdown rendered as an island (markdown.ts: marked + DOMPurify, raw
// HTML shown as text), its ```mermaid and ```vega-lite blocks drawn as
// figures (embeds.ts), laid out as a dashboard on request (dashboard.ts). A
// text selection becomes a TextQuote anchor over the prose (figures are not
// part of it); in comment mode the block under the pointer is outlined and a
// click anchors to it, and inside a figure the node, edge, group or chart mark
// under the pointer. Commented text is highlighted with the CSS Custom
// Highlight API, commented blocks get a tinted outline and a numbered badge in
// the right margin, and comments inside figures a numbered pin at their spot.
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Queue, Schema, Stream } from "effect"
import {
  type ChartAnchor,
  type DiagramAnchor,
  type DocAnchor,
  type DocElementAnchor,
  type DocEmbedAnchor,
  isElementAnchor,
  isEmbedAnchor
} from "../../../shared/src/Anchors.ts"
import type { Anchor } from "../../../shared/src/Domain.ts"
import { toContent } from "../float/place.ts"
import { type KindViewProps, Mark, type Target, type ViewEvent } from "../domain/Selection.ts"
import { chartLabel } from "./chart.ts"
import { layoutDashboard } from "./dashboard.ts"
import { diagramLabel } from "./diagram.ts"
import {
  BLOCK_SELECTOR,
  chipLabel,
  elementAnchor,
  embedIndex,
  findElement,
  findEmbed,
  normalize,
  withPaths
} from "./docElements.ts"
import { buildEmbed, type Embed, type EmbedHit } from "./embeds.ts"
import { renderDocument } from "./markdown.ts"
import { findQuote, type Heading, quoteAnchor, shortQuote } from "./textQuote.ts"

/** The prose's text nodes, in order: a figure's labels and source are not part of the text. */
const textNodes = (root: Node): Array<Text> => {
  const nodes: Array<Text> = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if ((node.parentElement?.closest(".embed") ?? null) === null) nodes.push(node as Text)
  }
  return nodes
}

const proseText = (root: Node): string => textNodes(root).map((node) => node.data).join("")

/** Text offset of a DOM position within `root`'s prose. */
const offsetOf = (root: Node, container: Node, offset: number): number => {
  const point = document.createRange()
  point.setStart(container, offset)
  let position = 0
  for (const node of textNodes(root)) {
    if (node === container) return position + Math.min(offset, node.data.length)
    // A text node starting at or after the point ends the count; one starting before it lies wholly before it.
    if (point.comparePoint(node, 0) >= 0) return position
    position += node.data.length
  }
  return position
}

const headingsOf = (root: HTMLElement): Array<Heading> =>
  Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6")).map((heading) => ({
    level: Number(heading.tagName.slice(1)),
    text: normalize(heading.textContent ?? ""),
    offset: offsetOf(root, heading, 0)
  }))

/** A DOM Range over `root`'s prose from `start` to `end`. */
const rangeAt = (root: Node, start: number, end: number): Range | undefined => {
  const range = document.createRange()
  let position = 0
  let started = false
  for (const node of textNodes(root)) {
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

/** What the hover label and a card call the spot inside a figure: `Node 'Auth'`, `Bar month=Mar, revenue=120`. */
const embedLabel = (anchor: DocEmbedAnchor): string =>
  (anchor.embed === "mermaid" ? diagramLabel(anchor.inner) : chartLabel(anchor.inner)) ??
    (anchor.embed === "mermaid" ? "Diagram" : "Chart")

/** What a thread card and a quote chip call a doc anchor: `› Intro · 'Revenue grows 40%'`, `› Flow · Node 'Auth'`. */
export const docAnchorLabel = (anchor: DocAnchor): string =>
  isElementAnchor(anchor)
    ? `${lastHeading(anchor.headingPath)}${chipLabel(anchor)}${anchor.text === "" ? "" : ` '${shortQuote(anchor.text, 48)}'`}`
    : isEmbedAnchor(anchor)
    ? `${lastHeading(anchor.headingPath)}${embedLabel(anchor)}`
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
      commentMode: Schema.Boolean,
      /** The chosen theme (not the OS's): embedded charts draw again when it changes. */
      dark: Schema.Boolean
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
      let dark: boolean | undefined
      let resolved: Array<Resolved> = []
      let hovered: unknown
      let embeds = new Map<Element, Embed>()

      /** The blocks comment mode picks, figures included as one block each (not what is inside them). */
      const blocks = () =>
        Array.from(body.querySelectorAll<HTMLElement>(`${BLOCK_SELECTOR}, figure.embed`)).filter((element) =>
          embeds.has(element) || element.closest(".embed") === null
        )
      const infos = (elements: ReadonlyArray<HTMLElement>) =>
        withPaths(elements.map((element) => {
          const embed = embeds.get(element)
          return embed !== undefined
            ? { tag: "figure", text: embed.text, embed: embed.type }
            : {
              tag: element.tagName.toLowerCase(),
              text: element.tagName === "IMG" ? element.getAttribute("alt") ?? "" : element.textContent ?? ""
            }
        }))

      const targetOf = (element: HTMLElement): Target => {
        const elements = blocks()
        const anchor = elementAnchor(infos(elements), elements.indexOf(element), tablePlace(element))
        const label = `${chipLabel(anchor)}`
        return { anchor: anchor as unknown as Anchor, label, rect: toContent(element.getBoundingClientRect(), scroller()) }
      }

      /** A spot inside a figure: the figure found by its headings, type and index, and the standalone kind's anchor. */
      const embedTarget = (figure: HTMLElement, embed: Embed, hit: EmbedHit): Target => {
        const elements = blocks()
        const blockInfos = infos(elements)
        const at = elements.indexOf(figure)
        const anchor = {
          type: "embed",
          embed: embed.type,
          headingPath: (blockInfos[at]?.headingPath ?? []).map(normalize),
          index: embedIndex(blockInfos, at),
          inner: hit.inner
        } as DocEmbedAnchor
        return { anchor: anchor as unknown as Anchor, label: hit.label, rect: toContent(hit.box, scroller()) }
      }

      /** What comment mode points at under `target`: a spot in a figure, a whole figure, or a block. */
      const pointedAt = (target: EventTarget | null, event: MouseEvent): { key: unknown; target: () => Target } | undefined => {
        if (!(target instanceof Element) || !body.contains(target)) return undefined
        const figure = target.closest<HTMLElement>("figure.embed")
        const embed = figure === null ? undefined : embeds.get(figure)
        if (figure !== null && embed !== undefined) {
          const hit = embed.hit(target, event)
          return hit === undefined
            ? { key: figure, target: () => targetOf(figure) }
            : { key: hit.key, target: () => embedTarget(figure, embed, hit) }
        }
        const element = blockAt(target)
        return element === undefined ? undefined : { key: element, target: () => targetOf(element) }
      }

      /** Where each mark is now, its highlight or outline, and its badge in the margin. */
      const paint = () => {
        const text = proseText(body)
        const elements = blocks()
        const blockInfos = infos(elements)
        for (const element of body.querySelectorAll("[data-mark-el]")) {
          element.removeAttribute("data-mark-el")
          element.classList.remove("mark-el", "mark-el-active")
        }
        resolved = []
        const pinned = new Map<Embed, Array<{ mark: Mark; inner: DiagramAnchor | ChartAnchor }>>()
        for (const mark of marks) {
          const anchor = mark.anchor as unknown as DocAnchor
          if (isEmbedAnchor(anchor)) {
            const at = findEmbed(blockInfos, anchor)
            const embed = at === undefined ? undefined : embeds.get(elements[at]!)
            if (embed !== undefined) pinned.set(embed, [...(pinned.get(embed) ?? []), { mark, inner: anchor.inner }])
          } else if (isElementAnchor(anchor)) {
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
        for (const embed of embeds.values()) embed.paintPins(pinned.get(embed) ?? [], active)
      }

      const textTarget = (): Target | undefined => {
        const selection = document.getSelection()
        if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return undefined
        const range = selection.getRangeAt(0)
        if (!body.contains(range.commonAncestorContainer)) return undefined
        const text = proseText(body)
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

      const blockAt = (target: Element): HTMLElement | undefined => {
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
        const pointed = pointedAt(event.target, event)
        if (pointed?.key === hovered) return
        hovered = pointed?.key
        send(pointed === undefined ? { _tag: "Unhovered" } : { _tag: "Hovered", target: pointed.target() })
      }
      const onPointerLeave = () => {
        if (!commentMode || hovered === undefined) return
        hovered = undefined
        send({ _tag: "Unhovered" })
      }
      // A zoomed or panned figure leaves the hover outline behind: drop it until the pointer moves again.
      const onZoom = onPointerLeave
      // A footnote link scrolls within the doc and flashes its target; the URL
      // hash is left alone, since the router owns the location.
      const followInPageLink = (event: MouseEvent) => {
        const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href^='#']") : null
        if (link === null || !body.contains(link)) return
        const id = link.getAttribute("href")!.slice(1)
        const target = /^[\w-]+$/.test(id) ? body.querySelector<HTMLElement>(`[id="${id}"]`) : null
        if (target === null) return
        event.preventDefault()
        target.scrollIntoView({ block: "center", behavior: "smooth" })
        target.classList.remove("footnote-flash")
        void target.offsetWidth
        target.classList.add("footnote-flash")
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
        if (!commentMode) {
          followInPageLink(event)
          return
        }
        // A figure's own buttons (source, zoom, expand) keep working in comment mode.
        if (event.target instanceof Element && event.target.closest(".embed-bar button") !== null) return
        // In comment mode a click picks the block; links and the rest stay inert.
        event.preventDefault()
        event.stopPropagation()
        const pointed = pointedAt(event.target, event)
        if (pointed !== undefined) send({ _tag: "Picked", target: pointed.target() })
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
            for (const embed of embeds.values()) embed.dispose()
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
            for (const embed of embeds.values()) embed.dispose()
            const doc = renderDocument(args.markdown)
            body.innerHTML = doc.html
            node.classList.toggle("dashboard", doc.layout === "dashboard")
            if (doc.layout === "dashboard") layoutDashboard(body)
            embeds = new Map(
              Array.from(body.querySelectorAll<HTMLElement>("figure[data-embed-at]")).flatMap((figure) => {
                const source = doc.embeds[Number(figure.dataset.embedAt)]
                return source === undefined ? [] : [[figure, buildEmbed(figure, source.type, source.source, onZoom)] as const]
              })
            )
            for (const embed of embeds.values()) void embed.draw(args.dark)
            dark = args.dark
            hovered = undefined
          } else if (args.dark !== dark) {
            dark = args.dark
            for (const embed of embeds.values()) void embed.draw(args.dark)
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
        commentMode: props.commentMode,
        dark: props.dark
      }).pipe(Mount.map(toMessage))
    )

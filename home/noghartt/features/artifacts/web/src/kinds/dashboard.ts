// `layout: dashboard`: the rendered doc regrouped as a header (the H1 and what
// comes before the first H2) over a grid of cards, one per H2 section. A
// section whose H2 ends with `{.wide}` spans the full row (the marker is
// removed from its title). The blocks keep their order, so anchors and
// heading paths are the same as in the plain layout.
import { WIDE_MARKER } from "../../../shared/src/Embeds.ts"

/** Removes a trailing `{.wide}` from the heading's text; whether there was one. */
const takeWide = (heading: Element): boolean => {
  const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT)
  let last: Text | undefined
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if ((node as Text).data.trim() !== "") last = node as Text
  }
  if (last === undefined || !WIDE_MARKER.test(last.data)) return false
  last.data = last.data.replace(WIDE_MARKER, "")
  return true
}

export const layoutDashboard = (body: HTMLElement): void => {
  const head = document.createElement("header")
  head.className = "dash-head"
  const grid = document.createElement("div")
  grid.className = "dash-grid"
  let card: HTMLElement | undefined
  for (const child of Array.from(body.childNodes)) {
    if (child instanceof Element && child.tagName === "H2") {
      card = document.createElement("section")
      card.className = takeWide(child) ? "dash-card dash-wide" : "dash-card"
      grid.append(card)
    }
    ;(card ?? head).append(child)
  }
  body.replaceChildren(...(head.textContent?.trim() === "" && head.children.length === 0 ? [] : [head]), grid)
}

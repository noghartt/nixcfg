// W3C TextQuote anchors over a rendered document's text content: built from
// a selection's offsets, and found again (re-anchored) after edits by the
// quote and its context.
import type { DocTextAnchor } from "../../../shared/src/Anchors.ts"

export const CONTEXT = 32

export interface Heading {
  readonly level: number
  readonly text: string
  readonly offset: number
}

/** The anchor for `text[start, end)`, with the headings above `start`. */
export const quoteAnchor = (
  text: string,
  start: number,
  end: number,
  headings: ReadonlyArray<Heading>
): DocTextAnchor | undefined => {
  const exact = text.slice(start, end)
  if (exact.trim() === "") return undefined
  const path: Array<Heading> = []
  for (const heading of headings) {
    if (heading.offset > start) break
    while (path.length > 0 && path[path.length - 1]!.level >= heading.level) path.pop()
    path.push(heading)
  }
  return {
    type: "text",
    exact,
    prefix: text.slice(Math.max(0, start - CONTEXT), start),
    suffix: text.slice(end, end + CONTEXT),
    ...(path.length === 0 ? {} : { headingPath: path.map((heading) => heading.text.trim()) })
  }
}

const commonSuffix = (a: string, b: string): number => {
  let n = 0
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++
  return n
}

const commonPrefix = (a: string, b: string): number => {
  let n = 0
  while (n < a.length && n < b.length && a[n] === b[n]) n++
  return n
}

/**
 * Where the anchor's quote is in `text` now: the occurrence of `exact` whose
 * surroundings best match the recorded prefix and suffix.
 */
export const findQuote = (text: string, anchor: DocTextAnchor): readonly [number, number] | undefined => {
  if (anchor.exact === "") return undefined
  let best: readonly [number, number] | undefined
  let bestScore = -1
  for (let at = text.indexOf(anchor.exact); at >= 0; at = text.indexOf(anchor.exact, at + 1)) {
    const end = at + anchor.exact.length
    const score = commonSuffix(text.slice(Math.max(0, at - CONTEXT), at), anchor.prefix ?? "") +
      commonPrefix(text.slice(end, end + CONTEXT), anchor.suffix ?? "")
    if (score > bestScore) {
      best = [at, end]
      bestScore = score
    }
  }
  return best
}

/** `the text 'Revenue grows 40%'`, for the chat's attached selection. */
export const shortQuote = (exact: string, max = 60): string => {
  const flat = exact.replace(/\s+/g, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

// What the human pointed at in a kind's view: the anchor the kind built, a
// one-line label for it, and where on the page to open the comment popover.
import { Schema } from "effect"
import { Anchor } from "../../../shared/src/Domain.ts"

export const Spot = Schema.Struct({ x: Schema.Number, y: Schema.Number })
export type Spot = typeof Spot.Type

export const Selection = Schema.Struct({
  anchor: Anchor,
  label: Schema.String,
  /** Page coordinates (scroll included) just below the selection or click. */
  spot: Spot
})
export type Selection = typeof Selection.Type

/** A thread drawn on the figure or the text: its id and its anchor. */
export const Mark = Schema.Struct({ id: Schema.String, anchor: Anchor })
export type Mark = typeof Mark.Type

/** What a kind's view reports: a new selection, none, or a click on a comment's mark. */
export type ViewEvent =
  | { readonly _tag: "Selected"; readonly selection: Selection }
  | { readonly _tag: "Cleared" }
  | { readonly _tag: "ClickedMark"; readonly threadId: string }

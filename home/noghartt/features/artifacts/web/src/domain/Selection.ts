// What the person points at in a kind's view, and what the view reports.
// Rects are in the artifact panel's content coordinates (they scroll with it);
// the Float mount turns them into viewport positions.
import { Schema } from "effect"
import { Anchor } from "../../../shared/src/Domain.ts"
import { Rect } from "../float/Float.ts"

/** A selection or an element: the kind's anchor, a short label for it, and where it is. */
export const Target = Schema.Struct({
  anchor: Anchor,
  /** For chips and cards: `'Revenue grows 40%'`, `List item`, `Node 'Auth'`, `Bar month=Mar`. */
  label: Schema.String,
  rect: Rect
})
export type Target = typeof Target.Type

/** A comment thread drawn on the artifact: its id, its number in the margin, and its anchor. */
export const Mark = Schema.Struct({ id: Schema.String, number: Schema.Number, anchor: Anchor })
export type Mark = typeof Mark.Type

/**
 * What a kind's view reports: a text selection (or none), the element under the
 * pointer in comment mode (or none), an element picked in comment mode, or a
 * click on a comment's marker.
 */
export type ViewEvent =
  | { readonly _tag: "Selected"; readonly target: Target }
  | { readonly _tag: "Cleared" }
  | { readonly _tag: "Hovered"; readonly target: Target }
  | { readonly _tag: "Unhovered" }
  | { readonly _tag: "Picked"; readonly target: Target }
  | { readonly _tag: "ClickedMark"; readonly threadId: string; readonly rect: Rect }

/** What a kind's view is given: the canonical file's text, the marks, and the mode. */
export interface KindViewProps {
  readonly text: string
  readonly marks: ReadonlyArray<Mark>
  /** The thread to show as active (picked, or hovered in the stream). */
  readonly active: string | null
  readonly commentMode: boolean
  /** The resolved colour theme, for what CSS cannot restyle (charts). */
  readonly dark: boolean
}

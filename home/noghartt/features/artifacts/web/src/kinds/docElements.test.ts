import { assert, describe, it } from "@effect/vitest"
import { chipLabel, elementAnchor, findElement, indexAmong, withPaths } from "./docElements.ts"

const doc = withPaths([
  { tag: "h1", text: "Q3 plan" },
  { tag: "h2", text: "Intro" },
  { tag: "p", text: "Revenue grows 40%." },
  { tag: "h2", text: "Risks" },
  { tag: "li", text: "Effect UI is a preview release." },
  { tag: "li", text: "The sheet engine needs a recalculation spike." },
  { tag: "h3", text: "Later" },
  { tag: "li", text: "Effect UI is a preview release." }
])

describe("element anchors in a doc", () => {
  it("knows the headings above each block, a heading excluding itself", () => {
    assert.deepStrictEqual(doc[0]!.headingPath, [])
    assert.deepStrictEqual(doc[1]!.headingPath, ["Q3 plan"])
    assert.deepStrictEqual(doc[5]!.headingPath, ["Q3 plan", "Risks"])
    assert.deepStrictEqual(doc[7]!.headingPath, ["Q3 plan", "Risks", "Later"])
    assert.strictEqual(indexAmong(doc, 5), 1)
    assert.strictEqual(indexAmong(doc, 7), 0)
  })

  it("builds the anchor of a block, with its table place", () => {
    assert.deepStrictEqual(elementAnchor(doc, 5), {
      type: "element",
      tag: "li",
      role: "list item",
      text: "The sheet engine needs a recalculation spike.",
      headingPath: ["Q3 plan", "Risks"],
      index: 1
    })
    const cell = elementAnchor(withPaths([{ tag: "td", text: "  $120k " }]), 0, { row: 4, column: "Revenue" })
    assert.deepStrictEqual({ text: cell.text, role: cell.role, row: cell.row, column: cell.column }, {
      text: "$120k",
      role: "table cell",
      row: 4,
      column: "Revenue"
    })
    assert.strictEqual(chipLabel(cell), "Cell (row 4, 'Revenue')")
    assert.strictEqual(chipLabel({ role: "table row", row: 2 }), "Row 2")
    assert.strictEqual(chipLabel({ role: "list item" }), "List item")
    assert.strictEqual(elementAnchor(withPaths([{ tag: "p", text: "x".repeat(400) }]), 0).text.length, 300)
  })

  it("finds the block again after edits: text under the same headings, then text anywhere, then index", () => {
    const anchor = elementAnchor(doc, 5)
    assert.strictEqual(findElement(doc, anchor), 5)
    // A new item above it: found by text, not index.
    const inserted = withPaths([
      ...doc.slice(0, 4).map(({ tag, text }) => ({ tag, text })),
      { tag: "li", text: "A new risk." },
      ...doc.slice(4).map(({ tag, text }) => ({ tag, text }))
    ])
    assert.strictEqual(inserted[findElement(inserted, anchor)!]!.text, "The sheet engine needs a recalculation spike.")
    // The heading renamed: the same text still finds it.
    const renamed = withPaths(doc.map(({ tag, text }) => ({ tag, text: text === "Risks" ? "Open risks" : text })))
    assert.strictEqual(findElement(renamed, anchor), 5)
    // The text edited: the block at the same index under the same headings.
    const edited = withPaths(doc.map(({ tag, text }) => ({ tag, text: text.startsWith("The sheet") ? "The sheet engine is done." : text })))
    assert.strictEqual(findElement(edited, anchor), 5)
    // Two blocks with the same text: the one under the same headings.
    assert.strictEqual(findElement(doc, elementAnchor(doc, 7)), 7)
    assert.isUndefined(findElement(withPaths([{ tag: "p", text: "nothing" }]), anchor))
  })
})

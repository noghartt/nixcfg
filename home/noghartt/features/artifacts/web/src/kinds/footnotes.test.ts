import { assert, describe, it } from "@effect/vitest"
import { renderDocument } from "./markdown.ts"

const parse = (markdown: string): HTMLElement => {
  const root = document.createElement("div")
  root.innerHTML = renderDocument(markdown).html
  return root
}

describe("footnotes in a doc", () => {
  it("links each reference to its definition and back", () => {
    const root = parse(
      [
        "Replit keeps chunks [^1][^2], and so does Fly [^1].",
        "",
        "## Reading list",
        "",
        "[^1]: Replit snapshots — 2026. https://example.com/a  ",
        "    primary · chunks plus a manifest",
        "[^2]: Fly SBD — 2026. https://example.com/b",
        "[^3]: Never cited."
      ].join("\n")
    )
    const refs = Array.from(root.querySelectorAll<HTMLAnchorElement>(".footnote-ref a"))
    assert.deepStrictEqual(
      refs.map((a) => [a.id, a.getAttribute("href"), a.textContent]),
      [
        ["fnref-1-1", "#fn-1", "[1]"],
        ["fnref-2-1", "#fn-2", "[2]"],
        ["fnref-1-2", "#fn-1", "[1]"]
      ]
    )

    const defs = Array.from(root.querySelectorAll<HTMLElement>(".footnote"))
    assert.deepStrictEqual(
      defs.map((d) => d.id),
      ["fn-1", "fn-2", "fn-3"]
    )
    // Definitions stay where they are written, under their heading.
    assert.strictEqual(defs[0]!.previousElementSibling?.tagName, "H2")
    assert.include(defs[0]!.textContent, "primary · chunks plus a manifest")
    assert.isNotNull(defs[0]!.querySelector("br"))
    assert.isNotNull(defs[0]!.querySelector("a[href='https://example.com/a']"))
    assert.deepStrictEqual(
      Array.from(defs[0]!.querySelectorAll(".footnote-backref")).map((a) => a.getAttribute("href")),
      ["#fnref-1-1", "#fnref-1-2"]
    )
    assert.strictEqual(defs[2]!.querySelectorAll(".footnote-backref").length, 0)
  })

  it("leaves a reference without a definition as text", () => {
    const root = parse("A dangling [^9] stays.")
    assert.strictEqual(root.querySelectorAll(".footnote-ref").length, 0)
    assert.include(root.textContent, "[^9]")
  })

  it("starts over on every render", () => {
    parse("x [^1]\n\n[^1]: a")
    const root = parse("y [^1]\n\n[^1]: b")
    assert.strictEqual(root.querySelector(".footnote-ref a")?.id, "fnref-1-1")
  })
})

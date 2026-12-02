// @vitest-environment happy-dom
// A doc's figures and dashboard layout, drawn for real (Pele, vega-embed) in a
// DOM: the Markdown pipeline, the dashboard grid, the error box, and comment
// mode pointing inside a figure.
import { UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { vi } from "vitest"
import type { DocEmbedAnchor } from "../../../shared/src/Anchors.ts"
import { Mark, type ViewEvent } from "../domain/Selection.ts"
import { layoutDashboard } from "./dashboard.ts"
import { DocView } from "./doc.ts"
import { embedIndex, findEmbed, withPaths } from "./docElements.ts"
import { embedText } from "./embeds.ts"
import { renderDocument, renderMarkdown } from "./markdown.ts"

// happy-dom is not DOM enough for DOMPurify (it drops the first element's tag
// and an SVG's root, and keeps scripts), so markup passes through here: what
// is under test is the pipeline around it. Raw HTML never reaches it as markup
// (marked escapes it), and the browser runs the real sanitizer.
vi.mock("dompurify", () => ({
  default: {
    addHook: () => {},
    sanitize: (dirty: string, options?: { readonly RETURN_DOM_FRAGMENT?: boolean }) => {
      if (options?.RETURN_DOM_FRAGMENT !== true) return dirty
      const template = document.createElement("template")
      template.innerHTML = dirty
      return template.content
    }
  }
}))

const flowchart = "flowchart LR\n  web[Web] --> auth[Auth service]\n  auth --> db[(Postgres)]"
const bars = JSON.stringify({
  title: "Revenue",
  data: { values: [{ month: "Jan", revenue: 80 }, { month: "Mar", revenue: 120 }] },
  mark: "bar",
  encoding: { x: { field: "month", type: "ordinal" }, y: { field: "revenue", type: "quantitative" } },
  width: 200,
  height: 120
})
const fence = (info: string, body: string) => `\`\`\`${info}\n${body}\n\`\`\``

const dashboard = [
  "---",
  "layout: dashboard",
  "---",
  "# Ops",
  "",
  "**151** accounts.",
  "",
  "## Revenue {.wide}",
  "",
  fence("vega-lite", bars),
  "",
  "## Architecture",
  "",
  fence("mermaid", flowchart),
  "",
  "## Broken",
  "",
  fence("mermaid", "flowchart LR\n  A -->"),
  "",
  "## Code",
  "",
  fence("ts", "const a = 1"),
  "",
  "<script>alert(1)</script>"
].join("\n")

describe("doc embeds: Markdown", () => {
  it("```mermaid and ```vega-lite become figure placeholders; other fences and raw HTML stay text", () => {
    const doc = renderDocument(dashboard)
    assert.strictEqual(doc.layout, "dashboard")
    assert.deepStrictEqual(doc.embeds.map((embed) => embed.type), ["vega-lite", "mermaid", "mermaid"])
    assert.strictEqual(doc.embeds[1]!.source, flowchart)
    const html = document.createElement("div")
    html.innerHTML = doc.html
    assert.deepStrictEqual(
      Array.from(html.querySelectorAll("figure.embed")).map((figure) => figure.getAttribute("data-embed-at")),
      ["0", "1", "2"]
    )
    assert.strictEqual(html.querySelectorAll("figure.embed *").length, 0)
    assert.strictEqual(html.querySelector("pre code")?.textContent, "const a = 1\n")
    assert.isNull(html.querySelector("script"))
    assert.include(html.textContent, "<script>alert(1)</script>")
    assert.strictEqual(renderDocument("# Plain\n\n```Mermaid\nx\n```\n").embeds.length, 0)
    assert.strictEqual(renderDocument("# Plain").layout, "doc")
    // An agent's message keeps its code: no figures in the conversation.
    assert.notInclude(renderMarkdown(fence("mermaid", flowchart)), "figure")
  })

  it("a figure's few words: a chart's title, a diagram's first line", () => {
    assert.strictEqual(embedText("vega-lite", bars), "Revenue")
    assert.strictEqual(embedText("vega-lite", JSON.stringify({ title: { text: ["Q3", "revenue"] }, mark: "bar" })), "Q3 revenue")
    assert.strictEqual(embedText("vega-lite", "{"), "")
    assert.strictEqual(embedText("mermaid", "%% a comment\n\nsequenceDiagram\n  A->>B: hi"), "sequenceDiagram")
  })

  it("an embed is found again by its headings, its type and its index", () => {
    const blocks = withPaths([
      { tag: "h1", text: "Ops" },
      { tag: "figure", text: "", embed: "mermaid" },
      { tag: "h2", text: "Flow" },
      { tag: "figure", text: "", embed: "vega-lite" },
      { tag: "figure", text: "", embed: "mermaid" },
      { tag: "figure", text: "", embed: "mermaid" }
    ])
    assert.deepStrictEqual([1, 3, 4, 5].map((at) => embedIndex(blocks, at)), [0, 0, 0, 1])
    const anchor = (headingPath: Array<string>, index: number, embed: "mermaid" | "vega-lite" = "mermaid") => ({ embed, headingPath, index })
    assert.strictEqual(findEmbed(blocks, anchor(["Ops", "Flow"], 1)), 5)
    assert.strictEqual(findEmbed(blocks, anchor(["Ops"], 0)), 1)
    assert.strictEqual(findEmbed(blocks, anchor(["Ops", "Flow"], 0, "vega-lite")), 3)
    assert.isUndefined(findEmbed(blocks, anchor(["Ops", "Flow"], 2)))
    assert.isUndefined(findEmbed(blocks, anchor(["Ops", "Gone"], 0)))
  })
})

describe("doc embeds: dashboard layout", () => {
  it("the H1 and its text head the page; each H2 section is a card; {.wide} spans the row", () => {
    const body = document.createElement("div")
    body.innerHTML = renderDocument(dashboard).html
    layoutDashboard(body)
    const [head, grid] = Array.from(body.children)
    assert.isTrue(head!.matches("header.dash-head"))
    assert.isTrue(grid!.matches("div.dash-grid"))
    assert.strictEqual(head?.querySelector("h1")?.textContent, "Ops")
    assert.include(head?.textContent, "151 accounts.")
    const cards = Array.from(grid!.children)
    assert.isTrue(cards.every((card) => card.matches("section.dash-card")))
    assert.deepStrictEqual(cards.map((card) => card.querySelector("h2")?.textContent), ["Revenue", "Architecture", "Broken", "Code"])
    assert.deepStrictEqual(cards.map((card) => card.classList.contains("dash-wide")), [true, false, false, false])
    assert.isNotNull(cards[1]!.querySelector("figure.embed"))
  })
})

// A host for the real view: what it reports is kept as `tag label anchor` lines.
const Saw = UiSchema.TaggedEnum({ Saw: { line: Schema.String } })
const reported = (event: ViewEvent): string =>
  "target" in event ? `${event._tag} ${event.target.label} ${JSON.stringify(event.target.anchor)}` : event._tag
const Harness = Html.component({
  name: "DocHarness",
  props: Schema.Struct({ markdown: Schema.String, commentMode: Schema.Boolean, dark: Schema.Boolean, marks: Schema.Array(Mark) }),
  model: Schema.Struct({ seen: Schema.Array(Schema.String) }),
  message: Saw
}).make({
  init: () => ({ seen: [] }),
  update: { Saw: ($, { line }) => $.evolve({ seen: [...$.model.seen, line] }) },
  view: (h) =>
    DocView(
      h,
      { text: h.props.markdown, marks: h.props.marks, active: null, commentMode: h.props.commentMode, dark: h.props.dark },
      (event) => Saw.Saw({ line: reported(event) })
    )
})

const waitFor = (check: () => boolean, what: string) =>
  Effect.gen(function*() {
    for (let i = 0; i < 200; i++) {
      if (check()) return
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 25)))
    }
    assert.fail(`timed out waiting for ${what}`)
  })

const point = (target: Element, type: "pointermove" | "click") =>
  target.dispatchEvent(
    type === "click"
      ? new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })
      : new PointerEvent("pointermove", { bubbles: true, clientX: 5, clientY: 5 })
  )

describe("doc embeds: the view", () => {
  it.live("draws the figures, shows a broken one's error, toggles the source, and points inside them in comment mode", () =>
    Effect.scoped(Effect.gen(function*() {
      const container = document.createElement("div")
      document.body.replaceChildren(container)
      const mark: Mark = {
        id: "th_1",
        number: 1,
        anchor: {
          type: "embed",
          embed: "mermaid",
          headingPath: ["Ops", "Architecture"],
          index: 0,
          inner: { element: "node", nodeId: "auth", label: "Auth service", point: { x: 0.5, y: 0.25 } }
        }
      }
      const props = { markdown: dashboard, commentMode: false, dark: false, marks: [mark] }
      const root = yield* BrowserHost.mountEffect(Harness, props, container)
      yield* waitFor(() => container.querySelector(".embed-diagram svg") !== null, "the diagram")
      yield* waitFor(() => container.querySelector(".embed-broken .embed-error") !== null, "the error box")
      yield* waitFor(() => container.querySelector(".embed-chart svg .mark-rect path") !== null, "the chart's bars")

      // The dashboard grid, with figures in place of the fences.
      assert.isTrue(container.querySelector("article.doc")!.classList.contains("dashboard"))
      assert.strictEqual(container.querySelectorAll(".dash-card").length, 4)
      const [chart, diagram, broken] = Array.from(container.querySelectorAll<HTMLElement>("figure.embed"))
      assert.deepStrictEqual([chart, diagram, broken].map((figure) => figure!.dataset.embed), ["vega-lite", "mermaid", "mermaid"])
      assert.strictEqual(diagram!.querySelector(".embed-kind")?.textContent, "Mermaid diagram")
      assert.strictEqual(chart!.querySelector(".embed-kind")?.textContent, "Vega-Lite chart")
      assert.isNotNull(diagram!.querySelector(`.pele-node[data-id="auth"]`))
      assert.match(broken!.querySelector(".embed-error")!.textContent!, /^Pele cannot draw this diagram: Parse error on line 2/)
      // The comment on the node is a pin in the figure, not a badge in the margin.
      assert.deepStrictEqual(
        Array.from(diagram!.querySelectorAll<HTMLElement>(".figure-pins .pin")).map((pin) => [pin.textContent, pin.style.left, pin.style.top]),
        [["1", "50%", "25%"]]
      )
      assert.strictEqual(container.querySelectorAll(".doc-marks .mark-badge").length, 0)

      // View source shows the block's code.
      const toggle = diagram!.querySelector<HTMLButtonElement>(".embed-toggle")!
      const source = diagram!.querySelector<HTMLElement>(".embed-source")!
      assert.isTrue(source.hidden)
      toggle.click()
      assert.isFalse(source.hidden)
      assert.strictEqual(toggle.getAttribute("aria-expanded"), "true")
      assert.strictEqual(source.textContent, flowchart)
      toggle.click()
      assert.isTrue(source.hidden)

      // Comment mode: a node, the figure's caption, then a chart mark.
      root.setProps({ ...props, commentMode: true })
      yield* waitFor(() => container.querySelector("article.doc")!.classList.contains("comment-mode"), "comment mode")
      point(diagram!.querySelector(`.pele-node[data-id="auth"] .pele-label`)!, "pointermove")
      point(diagram!.querySelector(".embed-kind")!, "pointermove")
      point(diagram!.querySelector(`.pele-node[data-id="auth"]`)!, "click")
      // A chart mark (Vega binds each SVG element to its scenegraph item); an axis label is not one.
      point(chart!.querySelector(".embed-canvas svg .role-axis-label text")!, "pointermove")
      point(chart!.querySelectorAll(".embed-canvas svg .mark-rect path")[1]!, "pointermove")
      yield* waitFor(() => (root.model()?.seen.length ?? 0) >= 5, "five reports")
      const [node, figure, picked, axis, hovered] = root.model()!.seen
      const embedOf = (line: string) => JSON.parse(line.slice(line.indexOf("{"))) as DocEmbedAnchor
      assert.match(node!, /^Hovered Node 'Auth service' /)
      assert.deepStrictEqual(
        { ...embedOf(node!), inner: { ...embedOf(node!).inner, point: undefined } },
        {
          type: "embed",
          embed: "mermaid",
          headingPath: ["Ops", "Architecture"],
          index: 0,
          inner: { element: "node", nodeId: "auth", label: "Auth service", point: undefined }
        }
      )
      assert.match(figure!, /^Hovered Diagram \{"type":"element","tag":"figure","role":"diagram","text":"flowchart LR","headingPath":\["Ops","Architecture"\],"index":0\}$/)
      assert.match(picked!, /^Picked Node 'Auth service' \{"type":"embed","embed":"mermaid"/)
      // Off the marks the figure is the block: the axis label gives the whole chart.
      assert.match(axis!, /^Hovered Chart \{"type":"element","tag":"figure","role":"chart","text":"Revenue","headingPath":\["Ops","Revenue"\],"index":0\}$/)
      assert.match(hovered!, /^Hovered Bar month=Mar, revenue=120 \{"type":"embed","embed":"vega-lite","headingPath":\["Ops","Revenue"\],"index":0,"inner":\{"point":/)
      assert.include(hovered!, `"datum":{"month":"Mar","revenue":120},"mark":"bar"}}`)

      // The theme: the chart is drawn again (vega-embed's dark theme), the diagram is left to CSS.
      const before = chart!.querySelector(".embed-canvas svg")
      const diagramSvg = diagram!.querySelector(".pele-node")
      root.setProps({ ...props, commentMode: true, dark: true })
      yield* waitFor(() => chart!.querySelector(".embed-canvas svg") !== before && chart!.querySelector(".embed-canvas svg") !== null, "the chart drawn again")
      assert.strictEqual(diagram!.querySelector(".pele-node"), diagramSvg)
      assert.strictEqual(chart!.querySelectorAll(".embed-canvas > *").length, 1)
    })))
})

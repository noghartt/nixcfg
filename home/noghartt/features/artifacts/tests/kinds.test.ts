import { chmodSync, mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { ensureToken } from "../server/src/Config.ts"
import { describeChartAnchor } from "../server/src/kinds/chart.ts"
import { Exit, Schema } from "effect"
import { DocAnchor } from "../shared/src/Anchors.ts"
import { describeDiagramAnchor } from "../server/src/kinds/diagram.ts"
import { describeDocAnchor, doc } from "../server/src/kinds/doc.ts"
import { embedBlocks, embedProblem } from "../server/src/kinds/embeds.ts"
import { embedOf, layoutOf, splitFrontmatter } from "../shared/src/Embeds.ts"
import { sessionLabel, shortSessionId } from "../shared/src/Labels.ts"

describe("describeAnchor", () => {
  it("doc: the heading path and the quoted text", () => {
    assert.strictEqual(
      describeDocAnchor({ exact: "Revenue grows 40%", headingPath: ["Intro"] }),
      "under the heading 'Intro', the text 'Revenue grows 40%'"
    )
    assert.strictEqual(
      describeDocAnchor({ exact: "Revenue\n  grows", headingPath: ["Plan", "Intro"] }),
      "under the heading 'Plan › Intro', the text 'Revenue grows'"
    )
    assert.strictEqual(describeDocAnchor({ exact: "no headings" }), "the text 'no headings'")
    const long = "word ".repeat(40)
    const described = describeDocAnchor({ exact: long })
    assert.match(described, /^the text starting 'word word/)
    assert.isBelow(described.length, 110)
    assert.match(described, /…'$/)
    assert.strictEqual(doc.quote({ exact: "x".repeat(500) }).length, 300)
  })

  it("doc elements: the role, where it is and its text", () => {
    assert.strictEqual(
      describeDocAnchor({
        type: "element",
        tag: "li",
        role: "list item",
        text: "Effect UI is a preview release.",
        headingPath: ["Q3 plan", "Risks"],
        index: 0
      }),
      "the list item under 'Q3 plan › Risks': 'Effect UI is a preview release.'"
    )
    assert.strictEqual(
      describeDocAnchor({
        type: "element",
        tag: "td",
        role: "table cell",
        text: "120",
        headingPath: ["Q3 plan", "Numbers"],
        index: 8,
        row: 3,
        column: "Revenue"
      }),
      "the table cell (row 3, 'Revenue') under 'Q3 plan › Numbers': '120'"
    )
    assert.strictEqual(
      describeDocAnchor({ type: "element", tag: "tr", role: "table row", text: "Mar 120", headingPath: [], index: 2, row: 4 }),
      "the table row (row 4): 'Mar 120'"
    )
    assert.strictEqual(
      describeDocAnchor({ type: "element", tag: "img", role: "image", text: "", headingPath: ["Intro"], index: 0 }),
      "the image under 'Intro'"
    )
    assert.strictEqual(doc.quote({ type: "element", tag: "p", role: "paragraph", text: "Hello.", headingPath: [], index: 0 }), "Hello.")
  })

  it("doc anchors decode as text when they have no type (stored before elements existed)", () => {
    const decode = Schema.decodeUnknownExit(DocAnchor)
    const legacy = decode({ exact: "Revenue grows 40%", headingPath: ["Intro"] })
    assert.isTrue(Exit.isSuccess(legacy))
    assert.strictEqual(describeDocAnchor((legacy as Exit.Success<DocAnchor>).value), "under the heading 'Intro', the text 'Revenue grows 40%'")
    assert.isTrue(Exit.isSuccess(decode({ type: "text", exact: "x" })))
    assert.isTrue(Exit.isSuccess(decode({ type: "element", tag: "p", role: "paragraph", text: "x", headingPath: [], index: 0 })))
    assert.isTrue(Exit.isFailure(decode({ type: "element", tag: "p", role: "sidebar", text: "x", headingPath: [], index: 0 })))
    assert.isTrue(Exit.isFailure(decode({ type: "element", tag: "p", role: "paragraph", text: "x".repeat(301), headingPath: [], index: 0 })))
    assert.isTrue(Exit.isFailure(decode({ type: "element", exact: "x" })))
    assert.isTrue(Exit.isFailure(decode({ exact: "" })))
  })

  it("doc embeds: the spot inside the figure, the figure and the headings above it", () => {
    assert.strictEqual(
      describeDocAnchor({
        type: "embed",
        embed: "mermaid",
        headingPath: ["Q3 plan", "Architecture"],
        index: 0,
        inner: { element: "node", nodeId: "auth", label: "Auth service", point: { x: 0.5, y: 0.4 } }
      }),
      "the node 'Auth service' (id auth) in the diagram under 'Q3 plan › Architecture'"
    )
    assert.strictEqual(
      describeDocAnchor({
        type: "embed",
        embed: "vega-lite",
        headingPath: ["Q3 plan", "Numbers"],
        index: 1,
        inner: { point: { x: 0.8, y: 0.2 }, mark: "bar", datum: { month: "Mar", revenue: 120 } }
      }),
      "the bar month=Mar, revenue=120 in the chart under 'Q3 plan › Numbers'"
    )
    assert.strictEqual(
      describeDocAnchor({ type: "embed", embed: "vega-lite", headingPath: [], index: 0, inner: { point: { x: 0.25, y: 0.5 } } }),
      "a point at 25%,50% in the chart"
    )
    assert.strictEqual(
      describeDocAnchor({ type: "element", tag: "figure", role: "diagram", text: "", headingPath: ["Plan", "Flow"], index: 0 }),
      "the diagram under 'Plan › Flow'"
    )
    assert.strictEqual(
      doc.quote({ type: "embed", embed: "vega-lite", headingPath: [], index: 0, inner: { point: { x: 0, y: 0 }, datum: { month: "Mar" } } }),
      "month=Mar"
    )
    assert.strictEqual(
      doc.quote({ type: "embed", embed: "mermaid", headingPath: [], index: 0, inner: { label: "Auth service", point: { x: 0, y: 0 } } }),
      "Auth service"
    )
  })

  it("doc embed anchors decode by embed type; the inner anchor is the standalone kind's", () => {
    const decode = Schema.decodeUnknownExit(DocAnchor)
    const node = { element: "node", label: "Auth", point: { x: 0.1, y: 0.2 } }
    assert.isTrue(Exit.isSuccess(decode({ type: "embed", embed: "mermaid", headingPath: ["A"], index: 0, inner: node })))
    const mark = { point: { x: 0.1, y: 0.2 }, mark: "bar", datum: { month: "Mar", revenue: 120 } }
    assert.isTrue(Exit.isSuccess(decode({ type: "embed", embed: "vega-lite", headingPath: [], index: 2, inner: mark })))
    assert.isTrue(Exit.isFailure(decode({ type: "embed", embed: "vega", headingPath: [], index: 0, inner: mark })))
    assert.isTrue(Exit.isFailure(decode({ type: "embed", embed: "vega-lite", headingPath: [], index: -1, inner: mark })))
    assert.isTrue(Exit.isFailure(decode({ type: "embed", embed: "vega-lite", headingPath: [], index: 0, inner: { ...mark, mark: "blob" } })))
    assert.isTrue(Exit.isFailure(decode({ type: "embed", embed: "mermaid", headingPath: [], index: 0, inner: { label: "x" } })))
    assert.isTrue(Exit.isFailure(decode({ type: "embed", embed: "mermaid", headingPath: [], index: 0 })))
    assert.isTrue(Exit.isSuccess(decode({ type: "element", tag: "figure", role: "chart", text: "", headingPath: [], index: 0 })))
  })

  it("doc embeds: fences, frontmatter and the blocks the lexer finds, numbered by line", () => {
    assert.strictEqual(embedOf("mermaid"), "mermaid")
    assert.strictEqual(embedOf("vega-lite {.wide}"), "vega-lite")
    assert.strictEqual(embedOf("Mermaid"), undefined)
    assert.strictEqual(embedOf("vegalite"), undefined)
    assert.strictEqual(embedOf(undefined), undefined)
    const front = splitFrontmatter("---\ntitle: Ops\nlayout: Dashboard\n---\n# Ops\n")
    assert.deepStrictEqual(front.meta, { title: "Ops", layout: "Dashboard" })
    assert.strictEqual(front.body, "# Ops\n")
    assert.strictEqual(front.lines, 4)
    assert.strictEqual(layoutOf(front.meta), "dashboard")
    assert.strictEqual(layoutOf(splitFrontmatter("# No frontmatter").meta), "doc")
    const markdown = [
      "---",
      "layout: dashboard",
      "---",
      "# Ops",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "````markdown",
      "```vega-lite",
      "not a block: inside a fence",
      "```",
      "````",
      "",
      "- in a list",
      "",
      "  ```vega-lite",
      "  {\"mark\": \"bar\"}",
      "  ```",
      "",
      "> ```vega-lite",
      "> {\"mark\": \"line\"}",
      "> ```"
    ].join("\n")
    assert.deepStrictEqual(embedBlocks(markdown), [
      { type: "mermaid", source: "flowchart LR\n  A --> B", line: 6 },
      { type: "vega-lite", source: "{\"mark\": \"bar\"}", line: 19 },
      { type: "vega-lite", source: "{\"mark\": \"line\"}", line: 23 }
    ])
    assert.isUndefined(embedProblem(markdown, "index.md"))
    assert.strictEqual(
      embedProblem("# A\n\n```vega-lite\n{\"mark\": \"bar\", \"data\": {\"url\": \"/x.csv\"}}\n```\n", "index.md"),
      "the vega-lite block at line 3 of index.md: charts take inline data (data.values) for now, not data.url"
    )
    // An indented code block is code, not a figure; the list item's fence is the block, at its own line.
    assert.match(
      embedProblem("    ```vega-lite\n\n- x\n\n   ```vega-lite\n   {\n   ```\n", "index.md") ?? "",
      /^the vega-lite block at line 5 of index\.md is not JSON: /
    )
    // A paragraph running into the fence, CRLF line ends: still the fence's own line.
    assert.deepStrictEqual(
      embedBlocks("# T\r\ntext\r\n```vega-lite\r\n{}\r\n```\r\n").map((block) => block.line),
      [3]
    )
  })

  it("diagram: the node with its Mermaid id, or a point", () => {
    assert.strictEqual(describeDiagramAnchor({ label: "Auth service", nodeId: "A", point: { x: 0.1, y: 0.2 } }), "the node 'Auth service' (id A)")
    assert.strictEqual(describeDiagramAnchor({ nodeId: "A", point: { x: 0.1, y: 0.2 } }), "the node 'A'")
    assert.strictEqual(describeDiagramAnchor({ point: { x: 0.4, y: 0.62 } }), "a point at 40%,62% of the diagram")
    assert.strictEqual(
      describeDiagramAnchor({ element: "edge", nodeId: "L_C_A_0", label: "Web → Auth service (login)", point: { x: 0, y: 0 } }),
      "the edge 'Web → Auth service (login)' (id L_C_A_0)"
    )
    assert.strictEqual(
      describeDiagramAnchor({ element: "edge", nodeId: "L_C_A_0", label: "Web → Auth", from: "C", to: "A", point: { x: 0, y: 0 } }),
      "the edge 'Web → Auth' (C --> A)"
    )
    assert.strictEqual(describeDiagramAnchor({ element: "cluster", nodeId: "Backend", label: "Backend", point: { x: 0, y: 0 } }), "the group 'Backend'")
  })

  it("chart: the mark's datum, or a point", () => {
    assert.strictEqual(
      describeChartAnchor({ point: { x: 0, y: 0 }, datum: { month: "Mar", revenue: 120 } }),
      "the mark where month=Mar, revenue=120"
    )
    assert.strictEqual(
      describeChartAnchor({ point: { x: 0, y: 0 }, mark: "bar", datum: { month: "Mar", revenue: 120 } }),
      "the bar where month=Mar, revenue=120"
    )
    assert.strictEqual(describeChartAnchor({ point: { x: 0.25, y: 0.5 } }), "a point at 25%,50% of the chart")
  })
})

describe("agent token", () => {
  it("is written 0600, and an existing one is made 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "artifacts-token-"))
    const { file, token } = ensureToken(dir)
    assert.strictEqual(statSync(file).mode & 0o777, 0o600)
    chmodSync(file, 0o644)
    assert.strictEqual(ensureToken(dir).token, token)
    assert.strictEqual(statSync(file).mode & 0o777, 0o600)
  })
})

describe("session labels", () => {
  it("uses the name, else the short id after the timestamp and the host", () => {
    assert.strictEqual(sessionLabel({ sessionName: "fix-login", sessionId: "1796-abc", host: "mellon" }), "fix-login")
    assert.strictEqual(
      sessionLabel({ sessionName: "  ", sessionId: "1796171406415-e88ff038-2dbe-4d9e", host: "palantir" }),
      "e88ff038@palantir"
    )
    assert.strictEqual(shortSessionId("session-1"), "session-")
    assert.strictEqual(shortSessionId("abcdef0123456"), "abcdef01")
  })
})

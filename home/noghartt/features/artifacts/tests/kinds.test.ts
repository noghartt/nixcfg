import { chmodSync, mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { ensureToken } from "../server/src/Config.ts"
import { describeChartAnchor } from "../server/src/kinds/chart.ts"
import { describeDiagramAnchor } from "../server/src/kinds/diagram.ts"
import { describeDocAnchor, doc } from "../server/src/kinds/doc.ts"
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

  it("diagram: the node, or a point", () => {
    assert.strictEqual(describeDiagramAnchor({ label: "Auth service", nodeId: "A", point: { x: 0.1, y: 0.2 } }), "the node 'Auth service'")
    assert.strictEqual(describeDiagramAnchor({ nodeId: "A", point: { x: 0.1, y: 0.2 } }), "the node 'A'")
    assert.strictEqual(describeDiagramAnchor({ point: { x: 0.4, y: 0.62 } }), "a point at 40%,62% of the diagram")
  })

  it("chart: the mark's datum, or a point", () => {
    assert.strictEqual(
      describeChartAnchor({ point: { x: 0, y: 0 }, datum: { month: "Mar", revenue: 120 } }),
      "the mark where month=Mar, revenue=120"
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

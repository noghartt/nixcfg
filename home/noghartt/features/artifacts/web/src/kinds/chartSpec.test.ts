import { assert, describe, it } from "@effect/vitest"
import { chartSpec, denyLoader } from "./chartSpec.ts"

describe("chart specs", () => {
  it("drops usermeta (vega-embed would merge its embedOptions over ours)", () => {
    const spec = chartSpec(JSON.stringify({ mark: "bar", usermeta: { embedOptions: { mode: "vega", actions: true } } }))
    assert.deepStrictEqual(spec, { mark: "bar" })
    assert.throws(() => chartSpec("[]"))
  })

  it("the loader refuses every load", async () => {
    for (const call of [() => denyLoader.load("/api/agents"), () => denyLoader.sanitize("/api/agents", { context: "dataflow", response: "json" })]) {
      let refused = false
      await call().catch(() => {
        refused = true
      })
      assert.isTrue(refused)
    }
  })
})

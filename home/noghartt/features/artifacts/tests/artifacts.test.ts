import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { startServer } from "./support.ts"

const promise = <A>(f: () => Promise<A>) => Effect.promise(f)

const doc = "# Q3 plan\n\nRevenue grows 40%.\n"

describe("artifacts", () => {
  it.live("publish, get, read and the raw file", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const created = yield* promise(() =>
        server.agent("POST", "/api/artifacts", { kind: "doc", title: "Q3 plan", files: { "plan.md": doc } })
      )
      assert.strictEqual(created.status, 201)
      const { artifact, version, url } = created.json
      assert.strictEqual(version, 1)
      assert.match(artifact.id, /^ar_/)
      assert.strictEqual(artifact.slug, "q3-plan")
      assert.strictEqual(artifact.head, 1)
      assert.strictEqual(artifact.link, null)
      assert.strictEqual(artifact.createdBy, "agent")
      assert.strictEqual(url, `${server.origin}/a/q3-plan`)

      const got = yield* promise(() => server.human("GET", "/api/artifacts/q3-plan"))
      assert.strictEqual(got.status, 200)
      assert.strictEqual(got.json.version, 1)
      assert.strictEqual(got.json.link, null)
      assert.deepStrictEqual(got.json.files.map((file: { path: string }) => file.path), ["index.md"])
      assert.strictEqual(got.json.files[0].mediaType, "text/markdown; charset=utf-8")
      assert.strictEqual(got.json.files[0].size, Buffer.byteLength(doc))
      assert.match(got.json.files[0].sha256, /^[0-9a-f]{64}$/)
      assert.deepStrictEqual((yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}`))).json.artifact, got.json.artifact)

      const read = yield* promise(() => server.agent("GET", `/api/artifacts/${artifact.id}/read`))
      assert.deepStrictEqual(read.json, { version: 1, text: doc })

      const raw = yield* promise(() => server.human("GET", "/api/artifacts/q3-plan/versions/1/files/index.md"))
      assert.strictEqual(raw.status, 200)
      assert.strictEqual(raw.text, doc)
      assert.strictEqual(raw.headers.get("content-type"), "text/markdown; charset=utf-8")
      assert.match(raw.headers.get("content-security-policy") ?? "", /sandbox/)
      assert.strictEqual(raw.headers.get("x-content-type-options"), "nosniff")
      assert.strictEqual((yield* promise(() => server.human("GET", "/api/artifacts/q3-plan/versions/1/files/nope.md"))).status, 404)
      assert.strictEqual((yield* promise(() => server.human("GET", "/api/artifacts/q3-plan/versions/2/files/index.md"))).status, 404)
      assert.strictEqual((yield* promise(() => server.human("GET", "/api/artifacts/missing"))).status, 404)

      const list = yield* promise(() => server.human("GET", "/api/artifacts"))
      assert.deepStrictEqual(list.json.artifacts.map((entry: { slug: string }) => entry.slug), ["q3-plan"])
    }))

  it.live("new versions compare-and-swap on the head", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      yield* promise(() => server.agent("POST", "/api/artifacts", { kind: "doc", title: "Plan", files: { "index.md": doc } }))
      const v2 = yield* promise(() =>
        server.agent("POST", "/api/artifacts/plan/versions", { baseVersion: 1, files: { "index.md": "# v2\n" }, message: "shorter" })
      )
      assert.strictEqual(v2.status, 201)
      assert.deepStrictEqual(v2.json, { version: 2 })
      const stale = yield* promise(() =>
        server.agent("POST", "/api/artifacts/plan/versions", { baseVersion: 1, files: { "index.md": "# lost\n" } })
      )
      assert.strictEqual(stale.status, 409)
      assert.strictEqual(stale.json.head, 2)
      assert.isString(stale.json.error)
      const versions = yield* promise(() => server.human("GET", "/api/artifacts/plan/versions"))
      assert.deepStrictEqual(
        versions.json.versions.map((version: { number: number; message: string | null }) => [version.number, version.message]),
        [[2, "shorter"], [1, null]]
      )
      const old = yield* promise(() => server.human("GET", "/api/artifacts/plan/read?version=1"))
      assert.deepStrictEqual(old.json, { version: 1, text: doc })
      const head = yield* promise(() => server.human("GET", "/api/artifacts/plan"))
      assert.strictEqual(head.json.artifact.head, 2)
      const atOne = yield* promise(() => server.human("GET", "/api/artifacts/plan?version=1"))
      assert.strictEqual(atOne.json.version, 1)
    }))

  it.live("slugs: generated unique, given ones validated and never reused", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const publish = (body: object) => promise(() => server.agent("POST", "/api/artifacts", body))
      const files = { "index.md": doc }
      assert.strictEqual((yield* publish({ kind: "doc", title: "Plan", files })).json.artifact.slug, "plan")
      assert.strictEqual((yield* publish({ kind: "doc", title: "Plan", files })).json.artifact.slug, "plan-2")
      assert.strictEqual((yield* publish({ kind: "doc", title: "x", slug: "plan", files })).status, 409)
      assert.strictEqual((yield* publish({ kind: "doc", title: "x", slug: "Bad Slug", files })).status, 400)
      assert.strictEqual((yield* publish({ kind: "doc", title: "x", slug: "ok-slug", files })).json.artifact.slug, "ok-slug")
    }))

  it.live("kinds validate their files", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const publish = (body: object) => promise(() => server.agent("POST", "/api/artifacts", body))
      assert.strictEqual((yield* publish({ kind: "sheet", title: "x", files: { "a.md": "x" } })).status, 400)
      assert.strictEqual((yield* publish({ kind: "doc", title: "x", files: { "a.txt": "x" } })).status, 400)
      assert.strictEqual((yield* publish({ kind: "doc", title: "x", files: { "../etc.md": "x" } })).status, 400)
      assert.strictEqual((yield* publish({ kind: "doc", title: "x", files: {} })).status, 400)
      const diagram = yield* publish({ kind: "diagram", title: "Flow", files: { "flow.mmd": "flowchart LR\n  A --> B\n" } })
      assert.strictEqual(diagram.status, 201)
      const files = yield* promise(() => server.human("GET", `/api/artifacts/${diagram.json.artifact.id}`))
      assert.deepStrictEqual(files.json.files.map((file: { path: string }) => file.path), ["diagram.mmd"])
      const spec = { data: { values: [{ month: "Jan", revenue: 100 }] }, mark: "bar", encoding: {} }
      const chart = yield* publish({ kind: "chart", title: "Revenue", files: { "revenue.json": JSON.stringify(spec) } })
      assert.strictEqual(chart.status, 201)
      const read = yield* promise(() => server.agent("GET", `/api/artifacts/${chart.json.artifact.id}/read`))
      assert.deepStrictEqual(JSON.parse(read.json.text), spec)
      const remote = { data: { url: "https://example.com/data.csv" }, mark: "bar" }
      assert.strictEqual((yield* publish({ kind: "chart", title: "x", files: { "chart.vl.json": JSON.stringify(remote) } })).status, 400)
      assert.strictEqual((yield* publish({ kind: "chart", title: "x", files: { "chart.vl.json": "{" } })).status, 400)
      const publishChart = (body: object) => publish({ kind: "chart", title: "x", files: { "chart.vl.json": JSON.stringify(body) } })
      // A raw Vega spec, data URLs anywhere (layers, lookups, data arrays), embed options: all refused.
      const rejected = [
        { $schema: "https://vega.github.io/schema/vega/v6.json", layer: [], data: [{ name: "x", url: "/api/agents" }] },
        { layer: [], data: [{ name: "x", url: "/api/agents" }] },
        { marks: [], layer: [] },
        { layer: [{ data: { url: "/api/agents" }, mark: "bar" }] },
        { mark: "bar", transform: [{ lookup: "id", from: { data: { url: "/x.csv" }, key: "id" } }] },
        { mark: "bar", usermeta: { embedOptions: { mode: "vega", actions: true, config: "/api/agents" } } },
        { $schema: "https://evil.example/schema/vega-lite/v6.json", mark: "bar" }
      ]
      for (const spec of rejected) assert.strictEqual((yield* publishChart(spec)).status, 400, JSON.stringify(spec))
      const fine = { $schema: "https://vega.github.io/schema/vega-lite/v6.json", data: { values: [{ url: "a column" }] }, mark: "bar" }
      assert.strictEqual((yield* publishChart(fine)).status, 201)
      // A doc's ```vega-lite blocks follow the chart kind's rules; the error names the block's line.
      const publishDoc = (markdown: string) => publish({ kind: "doc", title: "Dashboard", files: { "index.md": markdown } })
      const withChart = (spec: string) => `---\nlayout: dashboard\n---\n# Ops\n\n## Flow\n\n\`\`\`mermaid\nflowchart LR\n  A -->\n\`\`\`\n\n## Numbers {.wide}\n\n\`\`\`vega-lite\n${spec}\n\`\`\`\n`
      const good = yield* publishDoc(withChart(JSON.stringify(fine)))
      assert.strictEqual(good.status, 201)
      const doc = yield* promise(() => server.agent("GET", `/api/artifacts/${good.json.artifact.id}/read`))
      assert.include(doc.json.text, "```vega-lite\n{")
      assert.include(doc.json.text, "```mermaid\nflowchart LR")
      const refusals: Array<[string, RegExp]> = [
        [JSON.stringify(remote), /^the vega-lite block at line 15 of index\.md: charts take inline data/],
        [JSON.stringify({ mark: "bar", usermeta: { embedOptions: { mode: "vega" } } }), /^the vega-lite block at line 15 of index\.md: usermeta\.embedOptions is not allowed$/],
        ["{ mark: bar", /^the vega-lite block at line 15 of index\.md is not JSON: /],
        [JSON.stringify({ $schema: "https://vega.github.io/schema/vega/v6.json", mark: "bar" }), /line 15 of index\.md is not Vega-Lite/]
      ]
      for (const [spec, message] of refusals) {
        const refused = yield* publishDoc(withChart(spec))
        assert.strictEqual(refused.status, 400, spec)
        assert.match(refused.json.error, message)
      }
    }))

  it.live("link and relink; queued work follows the artifact", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const register = (sessionId: string) =>
        promise(() => server.agent("POST", "/api/agents", { host: "palantir", sessionId, sessionName: sessionId, cwd: "/w" }))
      const a = (yield* register("a")).json.agentId
      const b = (yield* register("b")).json.agentId
      yield* promise(() => server.agent("POST", "/api/artifacts", { kind: "doc", title: "Plan", files: { "index.md": doc } }))
      const linked = yield* promise(() => server.human("PUT", "/api/artifacts/plan/link", { agentId: a, conversation: 3 }))
      assert.strictEqual(linked.status, 200)
      assert.strictEqual(linked.json.link.agentId, a)
      assert.strictEqual(linked.json.link.conversation, 3)
      assert.strictEqual(linked.json.link.agent.sessionName, "a")
      const chat = yield* promise(() => server.human("POST", "/api/artifacts/plan/chat", { body: "hi" }))
      assert.strictEqual(chat.json.delivery.conversation, 3)
      yield* promise(() => server.human("PUT", "/api/artifacts/plan/link", { agentId: b, conversation: null }))
      const claimed = yield* promise(() => server.agent("POST", `/api/agents/${b}/claims`, {}))
      assert.strictEqual(claimed.json.delivery.id, chat.json.delivery.id)
      assert.strictEqual(claimed.json.delivery.agentId, b)
      assert.strictEqual(claimed.json.delivery.conversation, null)
      // The same session, another conversation: the queued payload follows too.
      const second = yield* promise(() => server.human("POST", "/api/artifacts/plan/chat", { body: "again" }))
      yield* promise(() => server.human("PUT", "/api/artifacts/plan/link", { agentId: b, conversation: 7 }))
      yield* promise(() => server.agent("POST", `/api/deliveries/${chat.json.delivery.id}/delivered`, {}))
      const next = yield* promise(() => server.agent("POST", `/api/agents/${b}/claims`, {}))
      assert.strictEqual(next.json.delivery.id, second.json.delivery.id)
      assert.strictEqual(next.json.delivery.conversation, 7)
      const unlinked = yield* promise(() => server.human("PUT", "/api/artifacts/plan/link", { agentId: null }))
      assert.strictEqual(unlinked.json.link, null)
      assert.strictEqual((yield* promise(() => server.human("PUT", "/api/artifacts/plan/link", { agentId: "ag_nope" }))).status, 400)
    }))
})

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { requestWithHost, startServer } from "./support.ts"

const promise = <A>(f: () => Promise<A>) => Effect.promise(f)

const webDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "artifacts-web-"))
  mkdirSync(join(dir, "assets"))
  writeFileSync(join(dir, "index.html"), "<!doctype html><div id=app></div><script type=module src=/assets/app.js></script>")
  writeFileSync(join(dir, "assets", "app.js"), "console.log(1)")
  return dir
}

describe("auth and serving", () => {
  it.live("the Host header must name the server (DNS rebinding)", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const host = new URL(server.origin).host
      assert.strictEqual(yield* promise(() => requestWithHost(server.origin, "/api/artifacts", host)), 200)
      assert.strictEqual(yield* promise(() => requestWithHost(server.origin, "/api/artifacts", "evil.example:80")), 403)
      assert.strictEqual(yield* promise(() => requestWithHost(server.origin, "/", "evil.example")), 403)
    }))

  it.live("human writes need JSON from the server's own origin (CSRF)", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const body = JSON.stringify({ kind: "doc", title: "x", files: { "index.md": "# x\n" } })
      const foreign = yield* promise(() =>
        server.raw("POST", "/api/artifacts", { body, headers: { "content-type": "application/json", origin: "http://evil.example" } })
      )
      assert.strictEqual(foreign.status, 403)
      assert.isString(foreign.json.error)
      const noOrigin = yield* promise(() => server.raw("POST", "/api/artifacts", { body, headers: { "content-type": "application/json" } }))
      assert.strictEqual(noOrigin.status, 403)
      const form = yield* promise(() =>
        server.raw("POST", "/api/artifacts", { body, headers: { "content-type": "text/plain", origin: server.origin } })
      )
      assert.strictEqual(form.status, 403)
      const ok = yield* promise(() =>
        server.raw("POST", "/api/artifacts", { body, headers: { "content-type": "application/json", origin: server.origin } })
      )
      assert.strictEqual(ok.status, 201)
      assert.strictEqual(ok.json.artifact.createdBy, "owner")
    }))

  it.live("the tailnet login names the human", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const created = yield* promise(() =>
        server.human("POST", "/api/artifacts", { kind: "doc", title: "x", files: { "index.md": "# x\n" } }, {
          "tailscale-user-login": "someone@github"
        })
      )
      assert.strictEqual(created.json.artifact.createdBy, "someone@github")
    }))

  it.live("agents' endpoints need the bearer token; a wrong one is 401", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const register = { host: "h", sessionId: "s", cwd: "/" }
      assert.strictEqual((yield* promise(() => server.human("POST", "/api/agents", register))).status, 401)
      const wrong = yield* promise(() =>
        server.raw("POST", "/api/agents", {
          body: JSON.stringify(register),
          headers: { authorization: "Bearer nope", "content-type": "application/json" }
        })
      )
      assert.strictEqual(wrong.status, 401)
      assert.strictEqual((yield* promise(() => server.agent("POST", "/api/agents", register))).status, 200)
      assert.strictEqual((yield* promise(() => server.raw("GET", "/api/nothing"))).status, 404)
    }))

  it.live("UI pages get a strict CSP; / and /a/:slug fall back to the app", () =>
    Effect.gen(function*() {
      const server = yield* startServer({ webDir: webDir() })
      for (const path of ["/", "/a/q3-plan"]) {
        const page = yield* promise(() => server.raw("GET", path))
        assert.strictEqual(page.status, 200)
        assert.match(page.text, /id=app/)
        const csp = page.headers.get("content-security-policy") ?? ""
        assert.include(csp, "default-src 'self'")
        assert.include(csp, "frame-ancestors 'none'")
        assert.include(csp, "script-src 'self';")
        assert.notInclude(csp, "unsafe-eval")
      }
      const asset = yield* promise(() => server.raw("GET", "/assets/app.js"))
      assert.strictEqual(asset.status, 200)
      assert.strictEqual(asset.headers.get("content-type"), "text/javascript; charset=utf-8")
      assert.strictEqual((yield* promise(() => server.raw("GET", "/assets/missing.js"))).status, 404)
      assert.strictEqual((yield* promise(() => server.raw("GET", "/assets/..%2f..%2fetc%2fpasswd"))).status, 404)
      assert.strictEqual((yield* promise(() => server.raw("GET", "/elsewhere"))).status, 404)
    }))
})

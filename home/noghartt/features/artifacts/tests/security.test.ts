import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"
import { checkServerOptions, makeSettings } from "../server/src/Config.ts"
import { ArtifactsServer, isTailscaleLogin, safeNext, serverLayer } from "../server/src/Http.ts"
import { cookieOf, nodeRequest, openEvents, requestWithHost, startServer } from "./support.ts"

const promise = <A>(f: () => Promise<A>) => Effect.promise(f)

const webDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "artifacts-web-"))
  mkdirSync(join(dir, "assets"))
  writeFileSync(join(dir, "index.html"), "<!doctype html><div id=app></div><script type=module src=/assets/app.js></script>")
  writeFileSync(join(dir, "assets", "app.js"), "console.log(1)")
  return dir
}

const doc = { kind: "doc", title: "x", files: { "index.md": "# x\n" } }

describe("browser sign-in", () => {
  it.live("a person needs a session: the right Origin alone is 401, GETs and SSE included", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      yield* promise(() => server.agent("POST", "/api/artifacts", doc))
      const body = JSON.stringify({ body: "hello" })
      const forged = yield* promise(() =>
        server.raw("POST", "/api/artifacts/x/chat", { body, headers: { "content-type": "application/json", origin: server.origin } })
      )
      assert.strictEqual(forged.status, 401)
      assert.strictEqual(forged.json._tag, "Unauthorized")
      assert.strictEqual((yield* promise(() => server.raw("GET", "/api/artifacts"))).status, 401)
      assert.strictEqual((yield* promise(() => server.raw("GET", "/api/artifacts/x/threads"))).status, 401)
      const stolen = yield* promise(() => server.raw("GET", "/api/artifacts", { headers: { cookie: "artifacts_session=guess" } }))
      assert.strictEqual(stolen.status, 401)
      const stream = yield* promise(() => openEvents(server.origin, "/api/events", ""))
      stream.close()
      assert.strictEqual(stream.status, 401)
      const signed = yield* promise(() => openEvents(server.origin, "/api/events", server.cookie))
      yield* Effect.addFinalizer(() => Effect.sync(signed.close))
      assert.strictEqual(signed.status, 200)
      assert.strictEqual((yield* promise(() => server.human("POST", "/api/artifacts/x/chat", { body: "hello" }))).status, 201)
    }))

  it.live("a login code works once, within 2 minutes, and sets a strict HttpOnly cookie", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      assert.strictEqual((yield* promise(() => server.human("POST", "/api/login-codes", {}))).status, 401)
      const minted = yield* promise(() => server.agent("POST", "/api/login-codes", { next: "/a/q3-plan" }))
      assert.strictEqual(minted.status, 201)
      assert.strictEqual(minted.json.url, `${server.origin}/login?code=${minted.json.code}&next=%2Fa%2Fq3-plan`)
      const landed = yield* promise(() => server.raw("GET", new URL(minted.json.url).pathname + new URL(minted.json.url).search))
      assert.strictEqual(landed.status, 303)
      assert.strictEqual(landed.headers.get("location"), "/a/q3-plan")
      const setCookie = landed.headers.get("set-cookie") ?? ""
      assert.match(setCookie, /^artifacts_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000$/)
      const again = yield* promise(() => server.raw("GET", `/login?code=${minted.json.code}`))
      assert.strictEqual(again.status, 401)
      assert.isNull(again.headers.get("set-cookie"))
      const late = yield* promise(() => server.agent("POST", "/api/login-codes"))
      server.clock.advance(121_000)
      assert.strictEqual((yield* promise(() => server.raw("GET", `/login?code=${late.json.code}`))).status, 401)
      assert.strictEqual((yield* promise(() => server.raw("GET", "/login?code=made-up"))).status, 401)
      const fresh = cookieOf(landed)
      assert.strictEqual((yield* promise(() => server.raw("GET", "/api/artifacts", { headers: { cookie: fresh } }))).status, 200)
      server.clock.advance(31 * 24 * 60 * 60_000)
      assert.strictEqual((yield* promise(() => server.raw("GET", "/api/artifacts", { headers: { cookie: fresh } }))).status, 401)
    }))

  it.live("login never redirects off the server", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      for (const next of ["//evil.example/x", "https://evil.example/", "/\\evil.example", "javascript:alert(1)", "a/b"]) {
        const code = (yield* promise(() => server.agent("POST", "/api/login-codes", {}))).json.code
        const landed = yield* promise(() => server.raw("GET", `/login?code=${code}&next=${encodeURIComponent(next)}`))
        assert.strictEqual(landed.status, 303, next)
        assert.strictEqual(landed.headers.get("location"), "/", next)
      }
      assert.strictEqual(safeNext("/a/x?version=2", server.origin), "/a/x?version=2")
      const minted = yield* promise(() => server.agent("POST", "/api/login-codes", { next: "https://evil.example/" }))
      assert.strictEqual(minted.json.url, `${server.origin}/login?code=${minted.json.code}`)
    }))
})

describe("auth and serving", () => {
  it.live("the Host header must name the server (DNS rebinding)", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const host = new URL(server.origin).host
      assert.strictEqual(yield* promise(() => requestWithHost(server.origin, "/api/artifacts", host, server.cookie)), 200)
      assert.strictEqual(yield* promise(() => requestWithHost(server.origin, "/api/artifacts", "evil.example:80", server.cookie)), 403)
      assert.strictEqual(yield* promise(() => requestWithHost(server.origin, "/", "evil.example")), 403)
    }))

  it.live("a signed-in browser's writes need JSON from the server's own origin (CSRF)", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const body = JSON.stringify(doc)
      const cookie = server.cookie
      const foreign = yield* promise(() =>
        server.raw("POST", "/api/artifacts", { body, headers: { cookie, "content-type": "application/json", origin: "http://evil.example" } })
      )
      assert.strictEqual(foreign.status, 403)
      assert.isString(foreign.json.error)
      const noOrigin = yield* promise(() => server.raw("POST", "/api/artifacts", { body, headers: { cookie, "content-type": "application/json" } }))
      assert.strictEqual(noOrigin.status, 403)
      const form = yield* promise(() =>
        server.raw("POST", "/api/artifacts", { body, headers: { cookie, "content-type": "text/plain", origin: server.origin } })
      )
      assert.strictEqual(form.status, 403)
      const ok = yield* promise(() => server.human("POST", "/api/artifacts", doc))
      assert.strictEqual(ok.status, 201)
      assert.strictEqual(ok.json.artifact.createdBy, "owner")
    }))

  it.live("Tailscale-User-Login is ignored unless the server trusts tailscale serve", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const created = yield* promise(() => server.human("POST", "/api/artifacts", doc, { "tailscale-user-login": "agent:evil" }))
      assert.strictEqual(created.json.artifact.createdBy, "owner")
      const other = yield* promise(() => server.human("POST", "/api/artifacts", doc, { "tailscale-user-login": "someone@github" }))
      assert.strictEqual(other.json.artifact.createdBy, "owner")
    }))

  it.live("behind tailscale serve (--trust-tailscale) a valid login names the person", () =>
    Effect.gen(function*() {
      const origin = "https://mellon.example.ts.net"
      const stateDir = mkdtempSync(join(tmpdir(), "artifacts-test-"))
      const context = yield* Layer.build(serverLayer({ stateDir, port: 0, origin, trustTailscale: true })).pipe(Effect.orDie)
      const server = Context.get(context, ArtifactsServer)
      const bound = new URL(yield* server.signInUrl("/"))
      assert.strictEqual(bound.origin, origin)
      // Requests arrive on loopback with the tailnet Host, as tailscale serve forwards them.
      const target = server.listening
      const headers = { host: "mellon.example.ts.net" }
      const landed = yield* promise(() => nodeRequest(target, { path: bound.pathname + bound.search, headers }))
      assert.strictEqual(landed.status, 303)
      const setCookie = String(landed.headers["set-cookie"] ?? "")
      assert.match(setCookie, /; Secure$/)
      const cookie = setCookie.split(";")[0]!
      const post = (login: string) =>
        promise(() =>
          nodeRequest(target, {
            method: "POST",
            path: "/api/artifacts",
            headers: { ...headers, cookie, origin, "content-type": "application/json", "tailscale-user-login": login },
            body: JSON.stringify(doc)
          })
        )
      assert.strictEqual(JSON.parse((yield* post("someone@github")).text).artifact.createdBy, "someone@github")
      assert.strictEqual(JSON.parse((yield* post("agent:evil@x")).text).artifact.createdBy, "owner")
      assert.strictEqual(JSON.parse((yield* post("not a login")).text).artifact.createdBy, "owner")
    }))

  it("refuses binds beyond loopback and tailscale trust without tailscale serve", () => {
    assert.match(checkServerOptions({ host: "0.0.0.0" }) ?? "", /--unsafe-bind/)
    assert.isUndefined(checkServerOptions({ host: "0.0.0.0", unsafeBind: true }))
    assert.isUndefined(checkServerOptions({ host: "127.0.0.1" }))
    assert.isUndefined(checkServerOptions({ host: "::1" }))
    assert.match(checkServerOptions({ trustTailscale: true }) ?? "", /https origin/)
    assert.match(
      checkServerOptions({ host: "0.0.0.0", unsafeBind: true, trustTailscale: true, origin: "https://x.ts.net" }) ?? "",
      /loopback/
    )
    assert.isUndefined(checkServerOptions({ trustTailscale: true, origin: "https://x.ts.net" }))
    assert.throws(() => makeSettings({ host: "192.168.1.2", stateDir: mkdtempSync(join(tmpdir(), "artifacts-test-")) }))
    assert.isTrue(isTailscaleLogin("alice@example.com"))
    assert.isFalse(isTailscaleLogin("Agent@example.com"))
    assert.isFalse(isTailscaleLogin("owner"))
  })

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

describe("limits", () => {
  it.live("bodies over 10 MiB are 413; texts for the model over 32 KiB are 400", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const huge = { kind: "doc", title: "big", files: { "index.md": "x".repeat(11 * 1024 * 1024) } }
      assert.strictEqual((yield* promise(() => server.agent("POST", "/api/artifacts", huge))).status, 413)
      assert.strictEqual((yield* promise(() => server.human("POST", "/api/artifacts", huge))).status, 413)
      yield* promise(() => server.agent("POST", "/api/artifacts", doc))
      const long = "y".repeat(33 * 1024)
      const chat = yield* promise(() => server.human("POST", "/api/artifacts/x/chat", { body: long }))
      assert.strictEqual(chat.status, 400)
      assert.match(chat.json.error, /32 KiB/)
      const thread = yield* promise(() => server.human("POST", "/api/artifacts/x/threads", { anchor: { exact: "x" }, body: long }))
      assert.strictEqual(thread.status, 400)
      const ok = yield* promise(() => server.human("POST", "/api/artifacts/x/threads", { anchor: { exact: "x" }, body: "fine" }))
      const reply = yield* promise(() => server.human("POST", `/api/threads/${ok.json.thread.id}/messages`, { body: long }))
      assert.strictEqual(reply.status, 400)
    }))

  it.live("the files of a version are at most 10 MiB, whatever the body limit", () =>
    Effect.gen(function*() {
      const server = yield* startServer({ maxBodyBytes: 32 * 1024 * 1024 })
      const big = { kind: "doc", title: "big", files: { "index.md": "x".repeat(10 * 1024 * 1024 + 1) } }
      const reply = yield* promise(() => server.agent("POST", "/api/artifacts", big))
      assert.strictEqual(reply.status, 400)
      assert.match(reply.json.error, /10 MiB/)
    }))

  it.live("event streams are capped (503 beyond)", () =>
    Effect.gen(function*() {
      const server = yield* startServer({ maxStreams: 1 })
      const first = yield* promise(() => openEvents(server.origin, "/api/events", server.cookie))
      yield* Effect.addFinalizer(() => Effect.sync(first.close))
      yield* promise(() => first.next("ready"))
      const second = yield* promise(() => openEvents(server.origin, "/api/events", server.cookie))
      second.close()
      assert.strictEqual(second.status, 503)
    }))
})

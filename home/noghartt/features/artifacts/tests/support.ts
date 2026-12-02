// A real server on a free port with a temporary state directory, a clock the
// test moves by hand (leases, online), and plain HTTP helpers that set exactly
// the headers a browser or the bridge would.
import { mkdtempSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context, Effect, Layer, type Scope } from "effect"
import { ArtifactsServer, serverLayer } from "../server/src/Http.ts"

export interface Clock {
  readonly now: () => number
  readonly advance: (ms: number) => void
}

/** Real time plus whatever the test has skipped ahead. */
export const makeClock = (): Clock => {
  let offset = 0
  return { now: () => Date.now() + offset, advance: (ms) => void (offset += ms) }
}

export interface TestServer {
  readonly origin: string
  readonly token: string
  readonly stateDir: string
  readonly clock: Clock
  /** A bearer request, as the bridge or the CLI sends it. */
  readonly agent: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Reply>
  /** A request from the signed-in browser: its session cookie, and the UI's own Origin. */
  readonly human: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Reply>
  /** The signed-in browser's `Cookie` header. */
  readonly cookie: string
  /** Signs a new browser in the way `artifacts open` does: mint a code (bearer), redeem it at /login. */
  readonly signIn: () => Promise<string>
  readonly raw: (method: string, path: string, init?: { body?: string; headers?: Record<string, string> }) => Promise<Reply>
}

export interface Reply {
  readonly status: number
  readonly headers: Headers
  readonly text: string
  readonly json: any
}

const toReply = async (response: Response): Promise<Reply> => {
  const text = await response.text()
  let json: unknown = undefined
  try {
    json = text === "" ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

export interface StartOptions {
  readonly stateDir?: string
  readonly clock?: Clock
  readonly leaseMs?: number
  readonly webDir?: string
  readonly maxBodyBytes?: number
  readonly maxStreams?: number
}

/** The `name=value` of a response's Set-Cookie header. */
export const cookieOf = (reply: Reply): string => (reply.headers.get("set-cookie") ?? "").split(";")[0] ?? ""

/** Starts a server for the current scope; it stops when the scope closes. */
export const startServer = (options: StartOptions = {}): Effect.Effect<TestServer, never, Scope.Scope> =>
  Effect.gen(function*() {
    const stateDir = options.stateDir ?? mkdtempSync(join(tmpdir(), "artifacts-test-"))
    const clock = options.clock ?? makeClock()
    const context = yield* Layer.build(
      serverLayer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        now: clock.now,
        leaseMs: options.leaseMs ?? 120_000,
        sweepMs: 50,
        webDir: options.webDir,
        maxBodyBytes: options.maxBodyBytes,
        maxStreams: options.maxStreams
      })
    ).pipe(Effect.orDie)
    const server = Context.get(context, ArtifactsServer)
    const origin = server.origin
    const raw: TestServer["raw"] = (method, path, init = {}) =>
      fetch(`${origin}${path}`, {
        method,
        redirect: "manual",
        headers: init.headers ?? {},
        ...(init.body === undefined ? {} : { body: init.body })
      }).then(toReply)
    const withBody = (body: unknown, headers: Record<string, string>) =>
      body === undefined ? { headers } : { headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }
    const agent: TestServer["agent"] = (method, path, body, headers = {}) =>
      raw(method, path, withBody(body, { authorization: `Bearer ${server.token}`, ...headers }))
    const signIn = async () => {
      const minted = await agent("POST", "/api/login-codes", {})
      const landed = await raw("GET", `/login?code=${encodeURIComponent(minted.json.code)}`)
      if (landed.status !== 303) throw new Error(`sign-in failed: ${landed.status} ${landed.text}`)
      return cookieOf(landed)
    }
    const cookie = yield* Effect.promise(signIn)
    return {
      origin,
      token: server.token,
      stateDir,
      clock,
      raw,
      agent,
      cookie,
      signIn,
      human: (method, path, body, headers = {}) => raw(method, path, withBody(body, { origin, cookie, ...headers }))
    }
  })

/** A request with headers of our choosing, Host included (fetch always sends the real Host). */
export const nodeRequest = (
  address: string,
  init: { method?: string; path: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; headers: Record<string, string | Array<string> | undefined>; text: string }> =>
  new Promise((resolve, reject) => {
    const url = new URL(init.path, address)
    const req = httpRequest(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: init.method ?? "GET", headers: init.headers ?? {} },
      (res) => {
        let text = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => (text += chunk))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }))
      }
    )
    req.on("error", reject)
    req.end(init.body)
  })

export const requestWithHost = (origin: string, path: string, host: string, cookie = ""): Promise<number> =>
  nodeRequest(origin, { path, headers: { host, ...(cookie === "" ? {} : { cookie }) } }).then((reply) => reply.status)

export interface SseEvent {
  readonly event: string
  readonly data: string
}

/** Reads an SSE stream; `next(name)` waits for the next event of that name. */
export const openEvents = async (origin: string, path: string, cookie: string) => {
  const controller = new AbortController()
  const response = await fetch(`${origin}${path}`, { signal: controller.signal, headers: { cookie } })
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""
  const pending: Array<SseEvent> = []
  const pull = async (): Promise<void> => {
    const { value, done } = await reader.read()
    if (done) throw new Error("the event stream ended")
    buffer += value
    let end: number
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      let event = "message"
      const data: Array<string> = []
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim()
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
      }
      if (data.length > 0) pending.push({ event, data: data.join("\n") })
    }
  }
  const next = async (name: string, timeoutMs = 5000): Promise<SseEvent> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const index = pending.findIndex((event) => event.event === name)
      if (index >= 0) return pending.splice(index, 1)[0]!
      await Promise.race([pull(), new Promise((resolve) => setTimeout(resolve, deadline - Date.now()))])
    }
    throw new Error(`no '${name}' event within ${timeoutMs} ms`)
  }
  return { status: response.status, headers: response.headers, next, close: () => controller.abort() }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Registers an agent and publishes a doc linked to it, as the bridge's `publish` does. */
export const linkedDoc = async (server: TestServer, options: { sessionId?: string; slug?: string } = {}) => {
  const registered = await server.agent("POST", "/api/agents", {
    host: "palantir",
    sessionId: options.sessionId ?? "session-1",
    sessionName: "fix-login",
    cwd: "/work",
    harness: "pi-durable"
  })
  const agentId = registered.json.agentId as string
  const published = await server.agent("POST", "/api/artifacts", {
    kind: "doc",
    title: "Q3 plan",
    ...(options.slug === undefined ? {} : { slug: options.slug }),
    files: { "index.md": "# Q3 plan\n\n## Intro\n\nRevenue grows 40% this quarter.\n" },
    link: { agentId, conversation: null }
  }, { "x-artifacts-agent": agentId })
  return { agentId, artifact: published.json.artifact as { id: string; slug: string; url: string } }
}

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
  /** A browser request from the UI's own origin. */
  readonly human: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Reply>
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
}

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
        webDir: options.webDir
      })
    ).pipe(Effect.orDie)
    const server = Context.get(context, ArtifactsServer)
    const origin = server.origin
    const raw: TestServer["raw"] = (method, path, init = {}) =>
      fetch(`${origin}${path}`, {
        method,
        headers: init.headers ?? {},
        ...(init.body === undefined ? {} : { body: init.body })
      }).then(toReply)
    const withBody = (body: unknown, headers: Record<string, string>) =>
      body === undefined ? { headers } : { headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }
    return {
      origin,
      token: server.token,
      stateDir,
      clock,
      raw,
      agent: (method, path, body, headers = {}) =>
        raw(method, path, withBody(body, { authorization: `Bearer ${server.token}`, ...headers })),
      human: (method, path, body, headers = {}) => raw(method, path, withBody(body, { origin, ...headers }))
    }
  })

/** A request with a Host header of our choosing (fetch always sends the real one). */
export const requestWithHost = (origin: string, path: string, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const url = new URL(path, origin)
    const req = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname, headers: { host } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on("error", reject)
    req.end()
  })

export interface SseEvent {
  readonly event: string
  readonly data: string
}

/** Reads an SSE stream; `next(name)` waits for the next event of that name. */
export const openEvents = async (origin: string, path: string) => {
  const controller = new AbortController()
  const response = await fetch(`${origin}${path}`, { signal: controller.signal })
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

// The server: Protocol v0's HttpApi handlers, the auth middleware, the Host
// guard on every route, and the built web UI. `serverLayer` is what
// `artifacts serve` launches and what the tests build on a free port.
import { timingSafeEqual } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, normalize, sep } from "node:path"
// Deep import: the package index loads NodeRedis, which needs the redis peer.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { ByteSize, Context, Effect, Layer, PubSub, Schema, Stream } from "effect"
import { HttpIncomingMessage, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, HttpApiMiddleware } from "effect/http-api"
import {
  Api,
  Auth,
  BadRequest,
  type Caller,
  CurrentCaller,
  Forbidden,
  NotFound,
  SchemaErrors,
  TooManyStreams,
  Unauthorized
} from "../../shared/src/Api.ts"
import { Activity } from "../../shared/src/Domain.ts"
import { Claims } from "./Claims.ts"
import { layerConfig, ServerConfig, type ServerOptions, SESSION_MS } from "./Config.ts"
import { Events, type ServerEvent } from "./Events.ts"
import { Store } from "./Store.ts"

const sameToken = (given: string, token: string): boolean => {
  const left = Buffer.from(given)
  const right = Buffer.from(token)
  return left.length === right.length && timingSafeEqual(left, right)
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"])

export const SESSION_COOKIE = "artifacts_session"

/** A Tailscale login as Serve sets it (`user@example.com`, `user@github`); never one that reads as an agent. */
export const isTailscaleLogin = (login: string): boolean =>
  /^[^\s@"'<>`\\]{1,64}@[A-Za-z0-9.-]{1,253}$/.test(login) && !/^agent/i.test(login)

const AuthLive = Layer.effect(
  Auth,
  Effect.gen(function*() {
    const config = yield* ServerConfig
    const store = yield* Store
    return Auth.of((httpEffect) =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest
        const authorization = request.headers["authorization"]
        let caller: Caller
        if (authorization !== undefined) {
          const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization)
          if (match?.[1] === undefined || !sameToken(match[1], config.token)) {
            return yield* new Unauthorized({ error: "invalid bearer token" })
          }
          const agentId = request.headers["x-artifacts-agent"]?.trim()
          caller = { _tag: "Agent", agentId: agentId === "" ? undefined : agentId }
        } else {
          // A person: only a browser holding a session made from a login code (`artifacts open`).
          const secret = request.cookies[SESSION_COOKIE]
          const session = secret === undefined ? undefined : store.sessionLogin(secret)
          if (session === undefined) {
            return yield* new Unauthorized({ error: "not signed in: run `artifacts open` to sign in" })
          }
          if (MUTATING.has(request.method)) {
            const contentType = request.headers["content-type"] ?? ""
            if (!/^application\/json\s*(;|$)/i.test(contentType)) {
              return yield* new Forbidden({ error: "writes need Content-Type: application/json" })
            }
            if (request.headers["origin"] !== config.origin()) {
              return yield* new Forbidden({ error: "writes need the server's own Origin" })
            }
          }
          // Behind tailscale serve (and only when told so), the tailnet names the person.
          const tailnet = config.trustTailscale ? request.headers["tailscale-user-login"]?.trim() : undefined
          caller = { _tag: "Human", login: tailnet !== undefined && isTailscaleLogin(tailnet) ? tailnet : session }
        }
        return yield* Effect.provideService(httpEffect, CurrentCaller, caller)
      })
    )
  })
)

/** A request that does not decode is the caller's mistake (400); a response that does not encode stays a 500. */
const SchemaErrorsLive = HttpApiMiddleware.layerSchemaErrorTransform(
  SchemaErrors,
  (error) =>
    error.kind === "Body" || error.kind === "ResponseHeaders"
      ? Effect.fail(error)
      : Effect.fail(new BadRequest({ error: `invalid ${error.kind.toLowerCase()}: ${error.cause.message}` }))
)

/**
 * A bridge's body that may be absent: `claims` and `failed` accept no body, or
 * one sent without a JSON content type, as `{}`.
 */
const lenientBody = <A>(schema: Schema.Codec<A, unknown>, request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function*() {
    const text = yield* Effect.mapError(request.text, () => new BadRequest({ error: "unreadable body" }))
    if (text.trim() === "") return yield* Schema.decodeUnknownEffect(schema)({}).pipe(Effect.orDie)
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return yield* new BadRequest({ error: "the body is not JSON" })
    }
    return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
      Effect.mapError((error) => new BadRequest({ error: `invalid payload: ${error.message}` }))
    )
  })

const ClaimBody = Schema.Struct({ activity: Schema.optionalKey(Activity) })
const FailedBody = Schema.Struct({ reason: Schema.optionalKey(Schema.String) })
const LoginCodeBody = Schema.Struct({ next: Schema.optionalKey(Schema.String) })

/** Where `/login` may send the browser: a path on this server, never another site. */
export const safeNext = (next: string | null | undefined, origin: string): string => {
  if (next === null || next === undefined || !/^\/(?![/\\])/.test(next) || /[\s\u0000-\u001f]/.test(next)) return "/"
  try {
    return new URL(next, origin).origin === new URL(origin).origin ? next : "/"
  } catch {
    return "/"
  }
}

const loginUrl = (origin: string, code: string, next: string): string =>
  `${origin}/login?code=${encodeURIComponent(code)}${next === "/" ? "" : `&next=${encodeURIComponent(next)}`}`

/** Agents' endpoints need the bearer token. */
const requireAgent = Effect.gen(function*() {
  const caller = yield* CurrentCaller
  if (caller._tag !== "Agent") return yield* new Unauthorized({ error: "this endpoint needs the agent bearer token" })
  return caller
})

const AgentsLive = HttpApiBuilder.group(
  Api,
  "agents",
  Effect.fn(function*(handlers) {
    const store = yield* Store
    const claims = yield* Claims
    return handlers
      .handle("register", ({ payload }) =>
        Effect.gen(function*() {
          yield* requireAgent
          return { agentId: yield* store.registerAgent(payload) }
        }))
      .handleRaw("claim", ({ params, query, request }) =>
        Effect.gen(function*() {
          yield* requireAgent
          const body = yield* lenientBody(ClaimBody, request)
          const delivery = yield* claims.claim(params.id, { wait: query.wait, activity: body.activity })
          return delivery === undefined ? undefined : { delivery }
        }))
      .handle("remove", ({ params }) =>
        Effect.gen(function*() {
          yield* requireAgent
          yield* store.removeAgent(params.id)
          yield* claims.end(params.id)
        }))
      .handle("list", () => Effect.map(store.listAgents, (agents) => ({ agents })))
  })
)

const SignInLive = HttpApiBuilder.group(
  Api,
  "signIn",
  Effect.fn(function*(handlers) {
    const store = yield* Store
    const config = yield* ServerConfig
    return handlers.handleRaw("createLoginCode", ({ request }) =>
      Effect.gen(function*() {
        yield* requireAgent
        const body = yield* lenientBody(LoginCodeBody, request)
        const code = yield* store.createLoginCode
        return { code, url: loginUrl(config.origin(), code, safeNext(body.next, config.origin())) }
      }))
  })
)

const DeliveriesLive = HttpApiBuilder.group(
  Api,
  "deliveries",
  Effect.fn(function*(handlers) {
    const store = yield* Store
    return handlers
      .handle("delivered", ({ params }) => Effect.andThen(requireAgent, store.delivered(params.id)))
      .handleRaw("failed", ({ params, request }) =>
        Effect.gen(function*() {
          yield* requireAgent
          const body = yield* lenientBody(FailedBody, request)
          yield* store.failed(params.id, body.reason)
        }))
  })
)

const ArtifactsLive = HttpApiBuilder.group(
  Api,
  "artifacts",
  Effect.fn(function*(handlers) {
    const store = yield* Store
    return handlers
      .handle("list", () => Effect.map(store.listArtifacts, (artifacts) => ({ artifacts })))
      .handle("create", ({ payload }) =>
        Effect.gen(function*() {
          return yield* store.createArtifact(payload, yield* CurrentCaller)
        }))
      .handle("get", ({ params, query }) => store.getArtifact(params.id, query.version))
      .handle("createVersion", ({ params, payload }) =>
        Effect.gen(function*() {
          return { version: yield* store.createVersion(params.id, payload, yield* CurrentCaller) }
        }))
      .handle("listVersions", ({ params }) => Effect.map(store.listVersions(params.id), (versions) => ({ versions })))
      .handle("file", ({ params }) =>
        Effect.map(store.readFile(params.id, params.n, params["*"]), ({ body, mediaType }) =>
          HttpServerResponse.uint8Array(body, {
            contentType: mediaType,
            headers: {
              "x-content-type-options": "nosniff",
              // Agent-written files: never run as a page on the UI's origin.
              "content-security-policy": "default-src 'none'; sandbox",
              "cache-control": "no-store"
            }
          })))
      .handle("read", ({ params, query }) => store.read(params.id, query.version))
      .handle("link", ({ params, payload }) =>
        Effect.map(
          store.setLink(params.id, payload.agentId, payload.conversation ?? null),
          (link) => ({ link })
        ))
  })
)

const ThreadsLive = HttpApiBuilder.group(
  Api,
  "threads",
  Effect.fn(function*(handlers) {
    const store = yield* Store
    return handlers
      .handle("list", ({ params }) => Effect.map(store.listThreads(params.id), (threads) => ({ threads })))
      .handle("create", ({ params, payload }) =>
        Effect.gen(function*() {
          return { thread: yield* store.createThread(params.id, payload, yield* CurrentCaller) }
        }))
      .handle("reply", ({ params, payload }) =>
        Effect.gen(function*() {
          return { message: yield* store.reply(params.id, payload.body, yield* CurrentCaller) }
        }))
      .handle("update", ({ params, payload }) =>
        Effect.map(store.setThreadState(params.id, payload.state), (thread) => ({ thread })))
  })
)

const ChatLive = HttpApiBuilder.group(
  Api,
  "chat",
  Effect.fn(function*(handlers) {
    const store = yield* Store
    return handlers
      .handle("send", ({ params, payload }) =>
        Effect.gen(function*() {
          return { delivery: yield* store.send(params.id, payload, yield* CurrentCaller) }
        }))
      .handle("chat", ({ params, payload }) =>
        Effect.gen(function*() {
          return yield* store.chat(params.id, payload, yield* CurrentCaller)
        }))
  })
)

/** The bus as SSE: a `ready` event once subscribed, then the matching events. */
const eventStream = (
  bus: Events["Service"],
  streams: { count: number },
  keep: (event: ServerEvent) => boolean
) =>
  Stream.unwrap(Effect.gen(function*() {
    yield* Effect.acquireRelease(
      Effect.sync(() => void streams.count++),
      () => Effect.sync(() => void streams.count--)
    )
    const subscription = yield* PubSub.subscribe(bus.events)
    return Stream.concat(
      Stream.make({ event: "ready", data: "{}" }),
      Stream.fromSubscription(subscription).pipe(
        Stream.filter(keep),
        Stream.map((event) => ({ event: event.event, data: JSON.stringify(event.data) }))
      )
    )
  }))

const EventsLive = HttpApiBuilder.group(
  Api,
  "events",
  Effect.fn(function*(handlers) {
    const store = yield* Store
    const bus = yield* Events
    const config = yield* ServerConfig
    const streams = { count: 0 }
    const room = Effect.suspend(() =>
      streams.count >= config.maxStreams
        ? Effect.fail(new TooManyStreams({ error: `at most ${config.maxStreams} event streams at once` }))
        : Effect.void
    )
    return handlers
      .handle("artifact", ({ params }) =>
        Effect.gen(function*() {
          const artifactId = store.artifactExists(params.id)
          if (artifactId === undefined) return yield* new NotFound({ error: `no artifact ${params.id}` })
          yield* room
          return eventStream(bus, streams, (event) => event.scope === "artifact" && event.artifactId === artifactId)
        }))
      .handle("global", () =>
        Effect.as(room, eventStream(bus, streams, (event) => event.scope === "global")))
  })
)

// ------------------------------------------------------------------- web

/** UI pages: scripts and styles only from this origin, no framing. */
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // Inline style attributes: Pele's SVG themes itself with them, and Effect UI's
  // router announcer is styled inline. Scripts stay same-origin only.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ")

const pageHeaders = {
  "content-security-policy": PAGE_CSP,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  // no-store also keeps the page out of the back-forward cache, where it would hold its
  // event streams open (and browsers allow six connections per server).
  "cache-control": "no-store"
}

const assetTypes: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8"
}

const WebLive = Layer.unwrap(Effect.gen(function*() {
  const config = yield* ServerConfig
  const store = yield* Store
  const webDir = config.webDir
  /** Redeems a login code once: sets the session cookie and goes on to `next` (a local path). */
  const login = Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    const url = new URL(request.url, config.origin())
    const code = url.searchParams.get("code") ?? ""
    const secret = code === "" ? undefined : yield* store.redeemLoginCode(code)
    if (secret === undefined) {
      return HttpServerResponse.text(
        "This sign-in link was used already or has expired. Run `artifacts open` for a new one.\n",
        { status: 401, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } }
      )
    }
    const cookie = [
      `${SESSION_COOKIE}=${secret}`,
      "HttpOnly",
      "SameSite=Strict",
      "Path=/",
      `Max-Age=${Math.floor(SESSION_MS / 1000)}`,
      ...(config.origin().startsWith("https://") ? ["Secure"] : [])
    ].join("; ")
    return HttpServerResponse.redirect(safeNext(url.searchParams.get("next"), config.origin()), {
      status: 303,
      headers: { "set-cookie": cookie, "cache-control": "no-store", "referrer-policy": "no-referrer" }
    })
  })
  const page = Effect.sync(() => {
    const index = webDir === undefined ? undefined : join(webDir, "index.html")
    if (index === undefined || !existsSync(index)) {
      return HttpServerResponse.text("The artifacts web UI is not built (ARTIFACTS_WEB_DIR is unset).\n", {
        status: 503
      })
    }
    return HttpServerResponse.uint8Array(readFileSync(index), {
      contentType: "text/html; charset=utf-8",
      headers: pageHeaders
    })
  })
  /** A built file under the web directory, never outside it. */
  const asset = Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    const pathname = decodeURIComponent(new URL(request.url, "http://x").pathname)
    if (webDir === undefined) return HttpServerResponse.text("not found\n", { status: 404 })
    const file = normalize(join(webDir, pathname))
    const inside = file.startsWith(normalize(webDir) + sep)
    if (!inside || !existsSync(file) || !statSync(file).isFile() || file.endsWith(`${sep}index.html`)) {
      return HttpServerResponse.text("not found\n", { status: 404 })
    }
    return HttpServerResponse.uint8Array(readFileSync(file), {
      contentType: assetTypes[extname(file)] ?? "application/octet-stream",
      headers: {
        "x-content-type-options": "nosniff",
        "cache-control": pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache"
      }
    })
  })
  const apiNotFound = Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "no such endpoint" }, { status: 404 }))
  return HttpRouter.addAll([
    HttpRouter.route("GET", "/", page),
    HttpRouter.route("GET", "/a/:slug", page),
    HttpRouter.route("GET", "/login", login),
    HttpRouter.route("*", "/api/*", apiNotFound),
    HttpRouter.route("GET", "/*", asset)
  ])
}))

/** DNS-rebinding guard: every request names this server's host, or gets 403. */
const HostGuard = HttpRouter.middleware(
  Effect.gen(function*() {
    const config = yield* ServerConfig
    return (httpEffect) =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest
        const expected = new URL(config.origin()).host.toLowerCase()
        if ((request.headers["host"] ?? "").toLowerCase() !== expected) {
          return HttpServerResponse.jsonUnsafe({ error: `Host must be ${expected}` }, { status: 403 })
        }
        // Bodies are capped (10 MiB): at once by Content-Length, else while reading.
        if (Number(request.headers["content-length"] ?? 0) > config.maxBodyBytes) {
          return HttpServerResponse.jsonUnsafe(
            { error: `the body is larger than ${config.maxBodyBytes} bytes` },
            { status: 413 }
          )
        }
        const response = yield* Effect.provideService(
          httpEffect,
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(config.maxBodyBytes)
        )
        return request.url.startsWith("/api/") && response.headers["cache-control"] === undefined
          ? HttpServerResponse.setHeader(response, "cache-control", "no-store")
          : response
      })
  }),
  { global: true }
)

/** Requeues expired leases and notices agents gone silent, every `sweepMs`. */
const SweepLive = Layer.effectDiscard(Effect.gen(function*() {
  const config = yield* ServerConfig
  const store = yield* Store
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.sleep(config.sweepMs).pipe(
        Effect.andThen(Effect.all([store.requeueExpired, store.sweepAgents, store.sweepSignIns])),
        // One bad sweep must not stop the next ones.
        Effect.catchCause((cause) => Effect.logError("artifacts: sweep failed", cause))
      )
    )
  )
}))

const ApiLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([AgentsLive, SignInLive, DeliveriesLive, ArtifactsLive, ThreadsLive, ChatLive, EventsLive]),
  Layer.provide([AuthLive, SchemaErrorsLive])
)

/** What a running server tells its starter (the CLI, the tests). */
export class ArtifactsServer extends Context.Service<ArtifactsServer, {
  readonly origin: string
  readonly token: string
  readonly tokenFile: string
  readonly stateDir: string
  /** Where it listens (`http://127.0.0.1:7420`), which differs from `origin` behind tailscale serve. */
  readonly listening: string
  /** A fresh one-time sign-in URL (2 minutes) that lands on `next`. */
  readonly signInUrl: (next?: string) => Effect.Effect<string>
}>()("artifacts/ArtifactsServer") {}

const AnnounceLive = Layer.effect(
  ArtifactsServer,
  Effect.gen(function*() {
    const config = yield* ServerConfig
    const store = yield* Store
    const server = yield* HttpServer.HttpServer
    const bound = HttpServer.formatAddress(server.address)
    if (bound.startsWith("http://")) config.setOrigin(bound)
    return ArtifactsServer.of({
      origin: config.origin(),
      token: config.token,
      tokenFile: config.tokenFile,
      stateDir: config.stateDir,
      listening: bound,
      signInUrl: (next = "/") =>
        Effect.map(store.createLoginCode, (code) => loginUrl(config.origin(), code, safeNext(next, config.origin())))
    })
  })
)

export const serverLayer = (options: ServerOptions) => {
  const ConfigLive = layerConfig(options)
  const Services = Layer.mergeAll(Claims.layer.pipe(Layer.provideMerge(Store.layer))).pipe(
    Layer.provideMerge(Events.layer),
    Layer.provideMerge(ConfigLive)
  )
  const HttpLive = HttpRouter.serve(Layer.mergeAll(ApiLive, WebLive, HostGuard), {
    disableLogger: true,
    disableListenLog: true
  })
  return Layer.mergeAll(HttpLive, AnnounceLive, SweepLive).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: options.port ?? 7420, host: options.host ?? "127.0.0.1" })),
    Layer.provideMerge(Services)
  )
}

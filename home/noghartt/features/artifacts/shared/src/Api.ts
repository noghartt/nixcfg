// Protocol v0 (docs/artifacts.md) as one HttpApi: the server implements it
// (server/src/Http.ts) and the web UI calls it through HttpApiClient. Paths,
// status codes and bodies follow the doc's tables; errors are JSON objects with
// an `error` message (plus `_tag`, and `head` on a version conflict).
import { Context, Schema } from "effect"
import { Sse } from "effect/encoding"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema } from "effect/http-api"
import {
  Activity,
  Agent,
  Anchor,
  Artifact,
  ChatContext,
  Delivery,
  FileInfo,
  Files,
  Link,
  LinkInput,
  Message,
  Thread,
  ThreadState,
  VersionInfo
} from "./Domain.ts"

export class BadRequest extends Schema.TaggedError<BadRequest>()("BadRequest", { error: Schema.String }, {
  httpApiStatus: 400
}) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", { error: Schema.String }, {
  httpApiStatus: 401
}) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", { error: Schema.String }, {
  httpApiStatus: 403
}) {}

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { error: Schema.String }, {
  httpApiStatus: 404
}) {}

export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", { error: Schema.String }, {
  httpApiStatus: 409
}) {}

/** `503`: the server already holds as many event streams as it allows. */
export class TooManyStreams extends Schema.TaggedError<TooManyStreams>()("TooManyStreams", { error: Schema.String }, {
  httpApiStatus: 503
}) {}

/** `409 {head}`: the version was not published on the current head. */
export class VersionConflict extends Schema.TaggedError<VersionConflict>()("VersionConflict", {
  error: Schema.String,
  head: Schema.Number
}, { httpApiStatus: 409 }) {}

/** Who is calling: an agent holding the bearer token, or a human trusted by origin. */
export type Caller =
  | { readonly _tag: "Agent"; readonly agentId: string | undefined }
  | { readonly _tag: "Human"; readonly login: string }

export class CurrentCaller extends Context.Service<CurrentCaller, Caller>()("artifacts/CurrentCaller") {}

/**
 * Auth for every endpoint (Protocol v0, Auth): a valid bearer token makes the
 * caller an agent; otherwise the caller is the human, who needs a browser
 * session cookie, and mutating requests must also be JSON from the server's
 * own origin. The Host check runs before this, for every route.
 */
export class Auth extends HttpApiMiddleware.Service<Auth, { provides: CurrentCaller }>()("artifacts/Auth", {
  error: [Unauthorized, Forbidden]
}) {}

/** Maps request decoding failures to `400 {error}`. */
export class SchemaErrors extends HttpApiMiddleware.Service<SchemaErrors>()("artifacts/SchemaErrors", {
  error: BadRequest
}) {}

const idParam = { id: Schema.String }

/** An SSE stream of `{event, data}` with a `: keepalive` comment every 15 s. */
export const EventStream = HttpApiSchema.StreamSse({ events: Sse.EventEncoded, keepAlive: "15 seconds" })

export class AgentsGroup extends HttpApiGroup.make("agents").add(
  HttpApiEndpoint.post("register", "/api/agents", {
    payload: Schema.Struct({
      host: Schema.String,
      sessionId: Schema.String,
      sessionName: Schema.optionalKey(Schema.NullOr(Schema.String)),
      cwd: Schema.optionalKey(Schema.NullOr(Schema.String)),
      harness: Schema.optionalKey(Schema.NullOr(Schema.String))
    }),
    success: Schema.Struct({ agentId: Schema.String }),
    error: [Unauthorized, BadRequest]
  }),
  HttpApiEndpoint.post("claim", "/api/agents/:id/claims", {
    params: idParam,
    query: { wait: Schema.optionalKey(Schema.NumberFromString) },
    payload: Schema.Struct({ activity: Schema.optionalKey(Activity) }),
    success: [Schema.Struct({ delivery: Delivery }), HttpApiSchema.NoContent],
    error: [Unauthorized, NotFound]
  }),
  HttpApiEndpoint.delete("remove", "/api/agents/:id", {
    params: idParam,
    success: HttpApiSchema.NoContent,
    error: [Unauthorized, NotFound]
  }),
  HttpApiEndpoint.get("list", "/api/agents", {
    success: Schema.Struct({ agents: Schema.Array(Agent) })
  })
) {}

/** Browser sign-in: an agent (bearer) mints a one-time code; `GET /login?code=` redeems it. */
export class SignInGroup extends HttpApiGroup.make("signIn").add(
  HttpApiEndpoint.post("createLoginCode", "/api/login-codes", {
    payload: Schema.Struct({ next: Schema.optionalKey(Schema.String) }),
    success: Schema.Struct({ code: Schema.String, url: Schema.String }).pipe(HttpApiSchema.status(201)),
    error: Unauthorized
  })
) {}

export class DeliveriesGroup extends HttpApiGroup.make("deliveries").add(
  HttpApiEndpoint.post("delivered", "/api/deliveries/:id/delivered", {
    params: idParam,
    success: HttpApiSchema.NoContent,
    error: [Unauthorized, NotFound]
  }),
  HttpApiEndpoint.post("failed", "/api/deliveries/:id/failed", {
    params: idParam,
    payload: Schema.Struct({ reason: Schema.optionalKey(Schema.String) }),
    success: HttpApiSchema.NoContent,
    error: [Unauthorized, NotFound]
  })
) {}

export class ArtifactsGroup extends HttpApiGroup.make("artifacts").add(
  HttpApiEndpoint.get("list", "/api/artifacts", {
    success: Schema.Struct({ artifacts: Schema.Array(Artifact) })
  }),
  HttpApiEndpoint.post("create", "/api/artifacts", {
    payload: Schema.Struct({
      kind: Schema.String,
      title: Schema.String,
      slug: Schema.optionalKey(Schema.String),
      files: Files,
      link: Schema.optionalKey(Schema.NullOr(LinkInput))
    }),
    success: Schema.Struct({ artifact: Artifact, version: Schema.Number, url: Schema.String }).pipe(
      HttpApiSchema.status(201)
    ),
    error: [BadRequest, NotFound, Conflict]
  }),
  HttpApiEndpoint.get("get", "/api/artifacts/:id", {
    params: idParam,
    // Not in the doc's table: `?version=n` shows an older version's files (the UI's version selector).
    query: { version: Schema.optionalKey(Schema.NumberFromString) },
    success: Schema.Struct({
      artifact: Artifact,
      version: Schema.Number,
      files: Schema.Array(FileInfo),
      link: Schema.NullOr(Link)
    }),
    error: NotFound
  }),
  HttpApiEndpoint.post("createVersion", "/api/artifacts/:id/versions", {
    params: idParam,
    payload: Schema.Struct({
      baseVersion: Schema.Number,
      files: Files,
      message: Schema.optionalKey(Schema.NullOr(Schema.String))
    }),
    success: Schema.Struct({ version: Schema.Number }).pipe(HttpApiSchema.status(201)),
    error: [BadRequest, NotFound, VersionConflict]
  }),
  HttpApiEndpoint.get("listVersions", "/api/artifacts/:id/versions", {
    params: idParam,
    success: Schema.Struct({ versions: Schema.Array(VersionInfo) }),
    error: NotFound
  }),
  HttpApiEndpoint.get("file", "/api/artifacts/:id/versions/:n/files/*", {
    params: { id: Schema.String, n: Schema.NumberFromString, "*": Schema.String },
    success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/plain" })),
    error: NotFound
  }),
  HttpApiEndpoint.get("read", "/api/artifacts/:id/read", {
    params: idParam,
    query: { version: Schema.optionalKey(Schema.NumberFromString) },
    success: Schema.Struct({ version: Schema.Number, text: Schema.String }),
    error: NotFound
  }),
  HttpApiEndpoint.put("link", "/api/artifacts/:id/link", {
    params: idParam,
    payload: Schema.Struct({
      agentId: Schema.NullOr(Schema.String),
      conversation: Schema.optionalKey(Schema.NullOr(Schema.Number))
    }),
    success: Schema.Struct({ link: Schema.NullOr(Link) }),
    error: [NotFound, BadRequest]
  })
) {}

export class ThreadsGroup extends HttpApiGroup.make("threads").add(
  HttpApiEndpoint.get("list", "/api/artifacts/:id/threads", {
    params: idParam,
    success: Schema.Struct({ threads: Schema.Array(Thread) }),
    error: NotFound
  }),
  HttpApiEndpoint.post("create", "/api/artifacts/:id/threads", {
    params: idParam,
    payload: Schema.Struct({
      version: Schema.optionalKey(Schema.Number),
      anchor: Anchor,
      body: Schema.String,
      send: Schema.optionalKey(Schema.Boolean)
    }),
    success: Schema.Struct({ thread: Thread }).pipe(HttpApiSchema.status(201)),
    error: [BadRequest, NotFound]
  }),
  HttpApiEndpoint.post("reply", "/api/threads/:id/messages", {
    params: idParam,
    payload: Schema.Struct({ body: Schema.String }),
    success: Schema.Struct({ message: Message }).pipe(HttpApiSchema.status(201)),
    error: [BadRequest, NotFound]
  }),
  HttpApiEndpoint.patch("update", "/api/threads/:id", {
    params: idParam,
    payload: Schema.Struct({ state: ThreadState }),
    success: Schema.Struct({ thread: Thread }),
    error: [BadRequest, NotFound]
  })
) {}

export class ChatGroup extends HttpApiGroup.make("chat").add(
  HttpApiEndpoint.post("send", "/api/artifacts/:id/send", {
    params: idParam,
    payload: Schema.Struct({
      threadIds: Schema.Array(Schema.String),
      note: Schema.optionalKey(Schema.NullOr(Schema.String)),
      steer: Schema.optionalKey(Schema.Boolean)
    }),
    success: Schema.Struct({ delivery: Delivery }).pipe(HttpApiSchema.status(201)),
    error: [BadRequest, Forbidden, NotFound, Conflict]
  }),
  HttpApiEndpoint.post("chat", "/api/artifacts/:id/chat", {
    params: idParam,
    payload: Schema.Struct({
      body: Schema.String,
      steer: Schema.optionalKey(Schema.Boolean),
      context: Schema.optionalKey(Schema.NullOr(ChatContext))
    }),
    success: Schema.Struct({ message: Message, delivery: Schema.optionalKey(Delivery) }).pipe(
      HttpApiSchema.status(201)
    ),
    error: [BadRequest, NotFound]
  })
) {}

export class EventsGroup extends HttpApiGroup.make("events").add(
  HttpApiEndpoint.get("artifact", "/api/artifacts/:id/events", {
    params: idParam,
    success: EventStream,
    error: [NotFound, TooManyStreams]
  }),
  HttpApiEndpoint.get("global", "/api/events", {
    success: EventStream,
    error: TooManyStreams
  })
) {}

export class Api extends HttpApi.make("artifacts")
  .add(AgentsGroup)
  .add(SignInGroup)
  .add(DeliveriesGroup)
  .add(ArtifactsGroup)
  .add(ThreadsGroup)
  .add(ChatGroup)
  .add(EventsGroup)
  .middleware(SchemaErrors)
  .middleware(Auth)
{}

// Protocol v0's shapes (docs/artifacts.md, Protocol v0). The server encodes every
// response through these Schemas and the web client decodes them, so the wire
// format lives here once. Times are ISO strings and versions plain numbers.
import { Schema } from "effect"

export const Activity = Schema.Literals(["working", "idle"])
export type Activity = typeof Activity.Type

export const DeliveryState = Schema.Literals(["queued", "leased", "delivered", "failed"])
export type DeliveryState = typeof DeliveryState.Type

export const ThreadKind = Schema.Literals(["comment", "chat"])
export const ThreadState = Schema.Literals(["open", "resolved"])
export type ThreadState = typeof ThreadState.Type

/** Kind-specific anchor: validated by the artifact's kind (see Anchors.ts), opaque here. */
export const Anchor = Schema.Record(Schema.String, Schema.Json)
export type Anchor = typeof Anchor.Type

/** A file body by path, as text; Phase 0 kinds are all text. */
export const Files = Schema.Record(Schema.String, Schema.String)
export type Files = typeof Files.Type

export const LinkAgent = Schema.Struct({
  sessionName: Schema.NullOr(Schema.String),
  sessionId: Schema.String,
  host: Schema.String,
  online: Schema.Boolean,
  activity: Schema.NullOr(Activity)
})
export type LinkAgent = typeof LinkAgent.Type

export const Link = Schema.Struct({
  agentId: Schema.String,
  conversation: Schema.NullOr(Schema.Number),
  agent: Schema.NullOr(LinkAgent)
})
export type Link = typeof Link.Type

export const LinkInput = Schema.Struct({
  agentId: Schema.String,
  conversation: Schema.optionalKey(Schema.NullOr(Schema.Number))
})
export type LinkInput = typeof LinkInput.Type

export const Artifact = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
  head: Schema.Number,
  createdBy: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  url: Schema.String,
  link: Schema.NullOr(Link),
  /** Open comment threads, for lists. */
  openComments: Schema.Number
})
export type Artifact = typeof Artifact.Type

export const FileInfo = Schema.Struct({
  path: Schema.String,
  mediaType: Schema.String,
  size: Schema.Number,
  sha256: Schema.String
})
export type FileInfo = typeof FileInfo.Type

export const VersionInfo = Schema.Struct({
  number: Schema.Number,
  author: Schema.String,
  message: Schema.NullOr(Schema.String),
  createdAt: Schema.String
})
export type VersionInfo = typeof VersionInfo.Type

export const Agent = Schema.Struct({
  id: Schema.String,
  host: Schema.String,
  sessionId: Schema.String,
  sessionName: Schema.NullOr(Schema.String),
  cwd: Schema.NullOr(Schema.String),
  harness: Schema.NullOr(Schema.String),
  lastSeen: Schema.NullOr(Schema.String),
  online: Schema.Boolean,
  activity: Schema.NullOr(Activity)
})
export type Agent = typeof Agent.Type

/** Where a thread's or a chat message's last delivery stands; null when never sent. */
export const DeliveryRef = Schema.Struct({
  id: Schema.String,
  state: DeliveryState,
  reason: Schema.optionalKey(Schema.String),
  at: Schema.String
})
export type DeliveryRef = typeof DeliveryRef.Type

/** What the human had selected when chatting: the version and a kind anchor. */
export const ChatContext = Schema.Struct({
  version: Schema.optionalKey(Schema.Number),
  anchor: Schema.optionalKey(Anchor)
})
export type ChatContext = typeof ChatContext.Type

export const Message = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  at: Schema.String,
  context: Schema.optionalKey(ChatContext),
  delivery: Schema.optionalKey(Schema.NullOr(DeliveryRef))
})
export type Message = typeof Message.Type

export const Thread = Schema.Struct({
  id: Schema.String,
  kind: ThreadKind,
  version: Schema.NullOr(Schema.Number),
  anchor: Schema.NullOr(Anchor),
  where: Schema.NullOr(Schema.String),
  state: ThreadState,
  delivery: Schema.NullOr(DeliveryRef),
  createdAt: Schema.String,
  messages: Schema.Array(Message)
})
export type Thread = typeof Thread.Type

export const CommentItem = Schema.Struct({
  type: Schema.Literal("comment"),
  threadId: Schema.String,
  version: Schema.Number,
  where: Schema.String,
  quote: Schema.String,
  body: Schema.String,
  author: Schema.String
})
export type CommentItem = typeof CommentItem.Type

export const ChatItem = Schema.Struct({
  type: Schema.Literal("chat"),
  messageId: Schema.String,
  body: Schema.String,
  author: Schema.String,
  where: Schema.optionalKey(Schema.String),
  quote: Schema.optionalKey(Schema.String)
})
export type ChatItem = typeof ChatItem.Type

export const DeliveryItem = Schema.Union([CommentItem, ChatItem])
export type DeliveryItem = typeof DeliveryItem.Type

export const DeliveryArtifact = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  version: Schema.Number,
  url: Schema.String
})

/** What the bridge claims: everything it needs to render one message into the session. */
export const Delivery = Schema.Struct({
  id: Schema.String,
  agentId: Schema.String,
  conversation: Schema.NullOr(Schema.Number),
  steer: Schema.Boolean,
  createdAt: Schema.String,
  artifact: DeliveryArtifact,
  note: Schema.optionalKey(Schema.String),
  items: Schema.Array(DeliveryItem)
})
export type Delivery = typeof Delivery.Type

/** The `delivery` SSE event: a delivery changed state; refetch the threads it names. */
export const DeliveryUpdate = Schema.Struct({
  id: Schema.String,
  state: DeliveryState,
  reason: Schema.optionalKey(Schema.String),
  threadIds: Schema.Array(Schema.String),
  messageIds: Schema.Array(Schema.String)
})
export type DeliveryUpdate = typeof DeliveryUpdate.Type

export const ArtifactEventName = Schema.Literals(["version", "thread", "message", "agent", "delivery"])
export const GlobalEventName = Schema.Literals(["artifact", "agent"])

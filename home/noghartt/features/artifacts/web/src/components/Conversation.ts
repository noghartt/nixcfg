// The conversation column's stream, Claude-style and chronological: the
// owner's messages as bubbles, the agent's as flowing prose, and comment
// threads as cards (anchor, comment, replies, delivery, resolve). Filter chips
// narrow it to comments, open or resolved ones; a bar sends comments not sent.
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@effect/ui-kit"
import { Effect, Layer, Schema } from "effect"
import { type Message, Thread } from "../../../shared/src/Domain.ts"
import { ApiClient, reasonOf } from "../api/ApiClient.ts"
import { anchorLabel } from "../kinds/index.ts"
import { DeliveryBadge } from "./DeliveryBadge.ts"
import { Prose } from "./Prose.ts"

export const isAgent = (author: string): boolean => author.startsWith("agent:") || author === "agent"

/** A human message not delivered yet (never sent, or sent and failed). */
const unsent = (message: Message) =>
  !isAgent(message.author) && (message.delivery === null || message.delivery?.state === "failed")

/** Open comment threads holding something the session has not received. */
export const unsentThreads = (threads: ReadonlyArray<Thread>): ReadonlyArray<Thread> =>
  threads.filter((thread) => thread.kind === "comment" && thread.state === "open" && thread.messages.some(unsent))

export const StreamFilter = Schema.Literals(["all", "comments", "open", "resolved"])
export type StreamFilter = typeof StreamFilter.Type

const filterNames: Record<StreamFilter, string> = { all: "All", comments: "Comments", open: "Open", resolved: "Resolved" }

/** The stream's items in time order: chat messages and comment threads, as the filter allows. */
export const streamItems = (
  threads: ReadonlyArray<Thread>,
  filter: StreamFilter
): Array<{ readonly at: string; readonly message?: Message; readonly thread?: Thread }> => {
  const chat = threads.find((thread) => thread.kind === "chat")
  const comments = threads.filter((thread) =>
    thread.kind === "comment" && (filter === "all" || filter === "comments" || thread.state === filter)
  )
  return [
    ...(filter === "all" ? (chat?.messages ?? []).map((message) => ({ at: message.at, message })) : []),
    ...comments.map((thread) => ({ at: thread.createdAt, thread }))
  ].sort((a, b) => a.at.localeCompare(b.at))
}

const time = (at: string): string => {
  const date = new Date(at)
  const today = new Date().toDateString() === date.toDateString()
  return today
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

export const ConversationMessage = UiSchema.TaggedEnum({
  ClickedFilter: { filter: StreamFilter },
  ClickedCard: { threadId: Schema.String },
  EnteredCard: { threadId: Schema.String },
  LeftCard: {},
  UpdatedReply: { threadId: Schema.String, body: Schema.String },
  ToggledReplySend: { threadId: Schema.String, checked: Schema.Boolean },
  SubmittedReply: { threadId: Schema.String },
  ClickedResolve: { threadId: Schema.String },
  ClickedReopen: { threadId: Schema.String },
  UpdatedNote: { note: Schema.String },
  SubmittedSend: {},
  SucceededPostReply: { threadId: Schema.String },
  SucceededSendThreads: {},
  SucceededUpdateThread: {},
  Failed: { reason: Schema.String }
})

export const ConversationEvents = UiSchema.TaggedEnum({
  /** The card's anchor was clicked: show it in the artifact. */
  Revealed: { threadId: Schema.String },
  /** The pointer is over a card (or none): highlight its anchor. */
  Hovered: { threadId: Schema.NullOr(Schema.String) }
})

export class PostReply extends Command.Service<PostReply>()("artifacts/PostReply", {
  args: { artifactId: Schema.String, threadId: Schema.String, body: Schema.String, send: Schema.Boolean },
  success: ConversationMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ artifactId, body, send, threadId }) =>
      api.threads.reply({ params: { id: threadId }, payload: { body } }).pipe(
        Effect.andThen(() =>
          send ? api.chat.send({ params: { id: artifactId }, payload: { threadIds: [threadId] } }) : Effect.void
        ),
        Effect.match({
          onSuccess: () => ConversationMessage.SucceededPostReply({ threadId }),
          onFailure: (error) => ConversationMessage.Failed({ reason: reasonOf(error) })
        })
      )
  }))
}

export class UpdateThread extends Command.Service<UpdateThread>()("artifacts/UpdateThread", {
  args: { threadId: Schema.String, state: Schema.Literals(["open", "resolved"]) },
  success: ConversationMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ state, threadId }) =>
      api.threads.update({ params: { id: threadId }, payload: { state } }).pipe(
        Effect.match({
          onSuccess: () => ConversationMessage.SucceededUpdateThread(),
          onFailure: (error) => ConversationMessage.Failed({ reason: reasonOf(error) })
        })
      )
  }))
}

export class SendThreads extends Command.Service<SendThreads>()("artifacts/SendThreads", {
  args: { artifactId: Schema.String, threadIds: Schema.Array(Schema.String), note: Schema.String },
  success: ConversationMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ artifactId, note, threadIds }) =>
      api.chat.send({
        params: { id: artifactId },
        payload: { threadIds, ...(note.trim() === "" ? {} : { note: note.trim() }) }
      }).pipe(
        Effect.match({
          onSuccess: () => ConversationMessage.SucceededSendThreads(),
          onFailure: (error) => ConversationMessage.Failed({ reason: reasonOf(error) })
        })
      )
  }))
}

const ConversationModel = Schema.Struct({
  filter: StreamFilter,
  replies: Schema.Record(Schema.String, Schema.String),
  replySend: Schema.Record(Schema.String, Schema.Boolean),
  note: Schema.String,
  notice: Schema.NullOr(Schema.String)
})
type ConversationModel = typeof ConversationModel.Type

const ConversationDef = Html.component({
  name: "Conversation",
  props: Schema.Struct({
    artifactId: Schema.String,
    kind: Schema.String,
    threads: Schema.Array(Thread),
    /** Each comment thread's number, as on the artifact's markers. */
    numbers: Schema.Record(Schema.String, Schema.Number),
    linked: Schema.Boolean,
    active: Schema.NullOr(Schema.String)
  }),
  model: ConversationModel,
  message: ConversationMessage,
  events: ConversationEvents
})

const messageView = ConversationDef.fragment((h, message: Message) =>
  isAgent(message.author)
    ? h.li.key(message.id).class("msg", "msg-agent").children(
      h.div.class("msg-meta").children(h.span.class("author").children(message.author.replace(/^agent:/, "")), ` · ${time(message.at)}`),
      Prose(h, message.body)
    )
    : h.li.key(message.id).class("msg", "msg-owner").children(
      h.div.class("bubble").children(
        message.context?.anchor !== undefined && h.div.class("bubble-quote").children("about the selection"),
        h.p.class("bubble-body").children(message.body)
      ),
      h.div.class("msg-meta").children(`${time(message.at)} `, DeliveryBadge(h, message.delivery))
    )
)

export const threadCard = ConversationDef.fragment((h, thread: Thread, model: ConversationModel) => {
  const reply = model.replies[thread.id] ?? ""
  const sendReply = (model.replySend[thread.id] ?? h.props.linked) && h.props.linked
  const number = h.props.numbers[thread.id]
  return h.li
    .key(thread.id)
    .class("card", thread.id === h.props.active && "card-active", thread.state === "resolved" && "card-resolved")
    .attr("data-thread", thread.id)
    .on("pointerenter", ConversationMessage.EnteredCard({ threadId: thread.id }))
    .on("pointerleave", ConversationMessage.LeftCard())
    .children(
      Button(h, { onPress: ConversationMessage.ClickedCard({ threadId: thread.id }) })
        .class("card-anchor")
        .attr("title", "Show it in the artifact")
        .children(
          number === undefined ? null : h.span.class("card-number").children(String(number)),
          h.span.class("card-label").children(anchorLabel(h.props.kind, thread.anchor, thread.where))
        ),
      h.ol.class("card-messages").children(
        thread.messages.map((message) =>
          h.li.key(message.id).class("card-message", isAgent(message.author) ? "from-agent" : "from-owner").children(
            h.div.class("msg-meta").children(
              h.span.class("author").children(isAgent(message.author) ? message.author.replace(/^agent:/, "") : message.author),
              ` · ${time(message.at)} `,
              DeliveryBadge(h, message.delivery)
            ),
            isAgent(message.author) ? Prose(h, message.body) : h.p.class("card-body").children(message.body)
          )
        )
      ),
      thread.delivery?.state === "failed" &&
        h.p.class("alert").attr("role", "alert").children(`Not delivered: ${thread.delivery.reason ?? "the session could not take it"}`),
      h.form.class("card-reply").on("submit", ConversationMessage.SubmittedReply({ threadId: thread.id })).children(
        h.textarea
          .attr("aria-label", "Reply")
          .attr("rows", "1")
          .attr("placeholder", "Reply…")
          .value(reply)
          .on("input", ({ value }) => ConversationMessage.UpdatedReply({ threadId: thread.id, body: value })),
        h.div.class("row").children(
          h.label.class("check").children(
            h.input
              .attr("type", "checkbox")
              .checked(sendReply)
              .disabled(!h.props.linked)
              .on("change", ({ checked }) => ConversationMessage.ToggledReplySend({ threadId: thread.id, checked })),
            "send to agent"
          ),
          thread.state === "open"
            ? Button(h, { onPress: ConversationMessage.ClickedResolve({ threadId: thread.id }) }).class("quiet").children("Resolve")
            : Button(h, { onPress: ConversationMessage.ClickedReopen({ threadId: thread.id }) }).class("quiet").children("Reopen"),
          h.button.attr("type", "submit").class("primary", "small").disabled(reply.trim() === "").children("Reply")
        )
      )
    )
})

export const ConversationNoDeps = ConversationDef.make({
  init: () => ({ filter: "all" as const, replies: {}, replySend: {}, note: "", notice: null }),
  update: {
    ClickedFilter: ($, { filter }) => $.evolve({ filter }),
    ClickedCard: ($, { threadId }) => $.emit(ConversationEvents.Revealed({ threadId })),
    EnteredCard: ($, { threadId }) => $.emit(ConversationEvents.Hovered({ threadId })),
    LeftCard: ($) => $.emit(ConversationEvents.Hovered({ threadId: null })),
    UpdatedReply: ($, { body, threadId }) => $.evolve({ replies: (replies) => ({ ...replies, [threadId]: body }) }),
    ToggledReplySend: ($, { checked, threadId }) =>
      $.evolve({ replySend: (replySend) => ({ ...replySend, [threadId]: checked }) }),
    SubmittedReply: ($, { threadId }) => {
      const body = ($.model.replies[threadId] ?? "").trim()
      if (body === "") return $.model
      const send = ($.model.replySend[threadId] ?? $.props.linked) && $.props.linked
      return $.evolve({ notice: null }).run(PostReply.make({ artifactId: $.props.artifactId, threadId, body, send }))
    },
    ClickedResolve: ($, { threadId }) => $.run(UpdateThread.make({ threadId, state: "resolved" })),
    ClickedReopen: ($, { threadId }) => $.run(UpdateThread.make({ threadId, state: "open" })),
    UpdatedNote: ($, { note }) => $.evolve({ note }),
    SubmittedSend: ($) => {
      const threadIds = unsentThreads($.props.threads).map((thread) => thread.id)
      if (threadIds.length === 0 || !$.props.linked) return $.model
      return $.evolve({ notice: null }).run(SendThreads.make({ artifactId: $.props.artifactId, threadIds, note: $.model.note }))
    },
    SucceededPostReply: ($, { threadId }) => $.evolve({ replies: (replies) => ({ ...replies, [threadId]: "" }) }),
    SucceededSendThreads: ($) => $.evolve({ note: "", notice: null }),
    SucceededUpdateThread: ($) => $.evolve({ notice: null }),
    Failed: ($, { reason }) => $.evolve({ notice: reason })
  },
  view: (h, model) => {
    const items = streamItems(h.props.threads, model.filter)
    const pending = unsentThreads(h.props.threads).length
    return h.section.class("conversation").attr("aria-label", "Conversation").children(
      h.div.class("chips").attr("role", "group").attr("aria-label", "Show").children(
        (["all", "comments", "open", "resolved"] as const).map((filter) =>
          Button(h, { onPress: ConversationMessage.ClickedFilter({ filter }) })
            .key(filter)
            .class("chip")
            .attr("aria-pressed", filter === model.filter ? "true" : "false")
            .children(filterNames[filter])
        )
      ),
      model.notice !== null && h.p.class("alert").attr("role", "alert").children(model.notice),
      items.length === 0
        ? h.p.class("muted", "stream-empty").children(
          model.filter === "all"
            ? h.props.linked
              ? "Ask the session about this artifact. To comment, select text or turn on Comment (c) and click an element."
              : "Messages and comments wait here until a session links this artifact."
            : "Nothing here yet."
        )
        : h.ol.class("stream").attr("aria-live", "polite").children(
          items.map((item) =>
            item.thread !== undefined ? threadCard(h, item.thread, model) : messageView(h, item.message!)
          )
        ),
      pending > 0 &&
        h.form.class("send-bar").on("submit", ConversationMessage.SubmittedSend()).children(
          h.span.class("send-bar-count").children(`${pending} comment${pending === 1 ? "" : "s"} not sent`),
          h.input
            .attr("type", "text")
            .attr("aria-label", "Note to the agent")
            .attr("placeholder", h.props.linked ? "Note (optional)" : "Link a session to send")
            .value(model.note)
            .disabled(!h.props.linked)
            .on("input", ({ value }) => ConversationMessage.UpdatedNote({ note: value })),
          h.button
            .attr("type", "submit")
            .class("primary", "small")
            .disabled(!h.props.linked || h.isRunning(SendThreads))
            .children(`Send ${pending}`)
        )
    )
  }
})

export const Conversation = ConversationNoDeps.pipe(
  Component.provide([
    PostReply.layer.pipe(Layer.provide(ApiClient.layer)),
    UpdateThread.layer.pipe(Layer.provide(ApiClient.layer)),
    SendThreads.layer.pipe(Layer.provide(ApiClient.layer))
  ])
)

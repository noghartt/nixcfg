// The comment threads beside the artifact: open or resolved, replies, resolve
// and reopen, where each stands on its way to the session, and "Send N
// comments" for the open ones not sent yet.
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@effect/ui-kit"
import { Effect, Layer, Schema } from "effect"
import { type Message, Thread } from "../../../shared/src/Domain.ts"
import { ApiClient, reasonOf } from "../api/ApiClient.ts"
import { DeliveryBadge } from "./DeliveryBadge.ts"

const isAgent = (author: string) => author.startsWith("agent:") || author === "agent"

/** A human message not delivered yet (never sent, or sent and failed). */
const unsent = (message: Message) =>
  !isAgent(message.author) && (message.delivery === null || message.delivery?.state === "failed")

/** Open comment threads holding something the session has not received. */
export const unsentThreads = (threads: ReadonlyArray<Thread>): ReadonlyArray<Thread> =>
  threads.filter((thread) => thread.kind === "comment" && thread.state === "open" && thread.messages.some(unsent))

export const CommentsPanelMessage = UiSchema.TaggedEnum({
  ClickedFilter: { filter: Schema.Literals(["open", "resolved"]) },
  ClickedThread: { threadId: Schema.String },
  UpdatedReply: { threadId: Schema.String, body: Schema.String },
  ToggledReplySend: { threadId: Schema.String, checked: Schema.Boolean },
  SubmittedReply: { threadId: Schema.String },
  ClickedResolve: { threadId: Schema.String },
  ClickedReopen: { threadId: Schema.String },
  UpdatedNote: { note: Schema.String },
  ClickedSend: {},
  SucceededPostReply: { threadId: Schema.String },
  SucceededSendThreads: {},
  SucceededUpdateThread: {},
  Failed: { reason: Schema.String }
})

export const CommentsPanelEvents = UiSchema.TaggedEnum({
  Focused: { threadId: Schema.String }
})

export class PostReply extends Command.Service<PostReply>()("artifacts/PostReply", {
  args: { artifactId: Schema.String, threadId: Schema.String, body: Schema.String, send: Schema.Boolean },
  success: CommentsPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ artifactId, body, send, threadId }) =>
      api.threads.reply({ params: { id: threadId }, payload: { body } }).pipe(
        Effect.andThen(() =>
          send ? api.chat.send({ params: { id: artifactId }, payload: { threadIds: [threadId] } }) : Effect.void
        ),
        Effect.match({
          onSuccess: () => CommentsPanelMessage.SucceededPostReply({ threadId }),
          onFailure: (error) => CommentsPanelMessage.Failed({ reason: reasonOf(error) })
        })
      )
  }))
}

export class UpdateThread extends Command.Service<UpdateThread>()("artifacts/UpdateThread", {
  args: { threadId: Schema.String, state: Schema.Literals(["open", "resolved"]) },
  success: CommentsPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ state, threadId }) =>
      api.threads.update({ params: { id: threadId }, payload: { state } }).pipe(
        Effect.match({
          onSuccess: () => CommentsPanelMessage.SucceededUpdateThread(),
          onFailure: (error) => CommentsPanelMessage.Failed({ reason: reasonOf(error) })
        })
      )
  }))
}

export class SendThreads extends Command.Service<SendThreads>()("artifacts/SendThreads", {
  args: { artifactId: Schema.String, threadIds: Schema.Array(Schema.String), note: Schema.String },
  success: CommentsPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ artifactId, note, threadIds }) =>
      api.chat.send({
        params: { id: artifactId },
        payload: { threadIds, ...(note.trim() === "" ? {} : { note: note.trim() }) }
      }).pipe(
        Effect.match({
          onSuccess: () => CommentsPanelMessage.SucceededSendThreads(),
          onFailure: (error) => CommentsPanelMessage.Failed({ reason: reasonOf(error) })
        })
      )
  }))
}

const CommentsPanelModel = Schema.Struct({
  filter: Schema.Literals(["open", "resolved"]),
  replies: Schema.Record(Schema.String, Schema.String),
  replySend: Schema.Record(Schema.String, Schema.Boolean),
  note: Schema.String,
  notice: Schema.NullOr(Schema.String)
})
type CommentsPanelModel = typeof CommentsPanelModel.Type

const CommentsPanelDef = Html.component({
  name: "CommentsPanel",
  props: Schema.Struct({
    artifactId: Schema.String,
    threads: Schema.Array(Thread),
    linked: Schema.Boolean,
    active: Schema.NullOr(Schema.String)
  }),
  model: CommentsPanelModel,
  message: CommentsPanelMessage,
  events: CommentsPanelEvents
})

const threadView = CommentsPanelDef.fragment((h, thread: Thread, model: CommentsPanelModel) => {
  const reply = model.replies[thread.id] ?? ""
  const sendReply = model.replySend[thread.id] ?? h.props.linked
  return h.li
    .key(thread.id)
    .class("thread", thread.id === h.props.active && "thread-active", thread.state === "resolved" && "thread-resolved")
    .children(
      Button(h, { onPress: CommentsPanelMessage.ClickedThread({ threadId: thread.id }) })
        .class("thread-where")
        .children(thread.where ?? "comment", thread.version === null ? null : h.span.class("muted").children(` · v${thread.version}`)),
      h.ol.class("messages").children(
        thread.messages.map((message) =>
          h.li.key(message.id).class("message", isAgent(message.author) ? "from-agent" : "from-human").children(
            h.div.class("message-head").children(
              h.span.class("author").children(message.author),
              DeliveryBadge(h, message.delivery)
            ),
            h.p.class("message-body").children(message.body)
          )
        )
      ),
      thread.delivery !== null && thread.delivery.state === "failed" &&
        h.p.class("alert").attr("role", "alert").children(`Not delivered: ${thread.delivery.reason ?? "the session could not take it"}`),
      h.form
        .class("reply")
        .on("submit", CommentsPanelMessage.SubmittedReply({ threadId: thread.id }))
        .children(
          h.textarea
            .attr("aria-label", "Reply")
            .attr("rows", "2")
            .attr("placeholder", "Reply…")
            .value(reply)
            .on("input", ({ value }) => CommentsPanelMessage.UpdatedReply({ threadId: thread.id, body: value })),
          h.div.class("row").children(
            h.label.class("check").children(
              h.input
                .attr("type", "checkbox")
                .checked(sendReply && h.props.linked)
                .disabled(!h.props.linked)
                .on("change", ({ checked }) => CommentsPanelMessage.ToggledReplySend({ threadId: thread.id, checked })),
              "send to agent"
            ),
            h.button.attr("type", "submit").disabled(reply.trim() === "").children("Reply"),
            thread.state === "open"
              ? Button(h, { onPress: CommentsPanelMessage.ClickedResolve({ threadId: thread.id }) }).children("Resolve")
              : Button(h, { onPress: CommentsPanelMessage.ClickedReopen({ threadId: thread.id }) }).children("Reopen")
          )
        )
    )
})

export const CommentsPanelNoDeps = CommentsPanelDef.make({
  init: () => ({ filter: "open" as const, replies: {}, replySend: {}, note: "", notice: null }),
  update: {
    ClickedFilter: ($, { filter }) => $.evolve({ filter }),
    ClickedThread: ($, { threadId }) => $.emit(CommentsPanelEvents.Focused({ threadId })),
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
    ClickedSend: ($) => {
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
    const comments = h.props.threads.filter((thread) => thread.kind === "comment")
    const shown = comments.filter((thread) => thread.state === model.filter)
    const pending = unsentThreads(h.props.threads).length
    return h.section.class("panel", "comments").attr("aria-label", "Comments").children(
      h.div.class("panel-head").children(
        h.h2("Comments"),
        h.div.class("segmented").attr("role", "group").attr("aria-label", "Show").children(
          (["open", "resolved"] as const).map((filter) =>
            Button(h, { onPress: CommentsPanelMessage.ClickedFilter({ filter }) })
              .key(filter)
              .attr("aria-pressed", filter === model.filter ? "true" : "false")
              .children(`${filter} (${comments.filter((thread) => thread.state === filter).length})`)
          )
        )
      ),
      pending > 0 &&
        h.form.class("send-batch").on("submit", CommentsPanelMessage.ClickedSend()).children(
          h.input
            .attr("type", "text")
            .attr("aria-label", "Note to the agent")
            .attr("placeholder", h.props.linked ? "Optional note to the agent" : "Link a session to send")
            .value(model.note)
            .disabled(!h.props.linked)
            .on("input", ({ value }) => CommentsPanelMessage.UpdatedNote({ note: value })),
          h.button
            .attr("type", "submit")
            .disabled(!h.props.linked || h.isRunning(SendThreads))
            .children(`Send ${pending} comment${pending === 1 ? "" : "s"}`)
        ),
      model.notice !== null && h.p.class("alert").attr("role", "alert").children(model.notice),
      shown.length === 0
        ? h.p.class("muted").children(
          model.filter === "open" ? "No open comments. Select text or click the figure to add one." : "Nothing resolved yet."
        )
        : h.ol.class("threads").children(shown.map((thread) => threadView(h, thread, model)))
    )
  }
})

export const CommentsPanel = CommentsPanelNoDeps.pipe(
  Component.provide([
    PostReply.layer.pipe(Layer.provide(ApiClient.layer)),
    UpdateThread.layer.pipe(Layer.provide(ApiClient.layer)),
    SendThreads.layer.pipe(Layer.provide(ApiClient.layer))
  ])
)

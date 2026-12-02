// Chat with the linked session about this artifact: messages from the owner
// and the agent, an "interrupt" toggle (delivered as steer), and the current
// selection attached as context.
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Layer, Schema } from "effect"
import { ChatContext, Thread } from "../../../shared/src/Domain.ts"
import { ApiClient, reasonOf } from "../api/ApiClient.ts"
import { Selection } from "../domain/Selection.ts"
import { DeliveryBadge } from "./DeliveryBadge.ts"

export const ChatPanelMessage = UiSchema.TaggedEnum({
  UpdatedBody: { body: Schema.String },
  ToggledSteer: { checked: Schema.Boolean },
  ToggledAttach: { checked: Schema.Boolean },
  SubmittedChat: {},
  PressedKey: { key: Schema.String, shift: Schema.Boolean },
  SucceededPostChat: {},
  FailedPostChat: { reason: Schema.String }
})

export class PostChat extends Command.Service<PostChat>()("artifacts/PostChat", {
  args: {
    artifactId: Schema.String,
    body: Schema.String,
    steer: Schema.Boolean,
    context: Schema.NullOr(ChatContext)
  },
  success: ChatPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ artifactId, body, context, steer }) =>
      api.chat.chat({
        params: { id: artifactId },
        payload: { body, steer, ...(context === null ? {} : { context }) }
      }).pipe(
        Effect.match({
          onSuccess: () => ChatPanelMessage.SucceededPostChat(),
          onFailure: (error) => ChatPanelMessage.FailedPostChat({ reason: reasonOf(error) })
        })
      )
  }))
}

const ChatPanelDef = Html.component({
  name: "ChatPanel",
  props: Schema.Struct({
    artifactId: Schema.String,
    thread: Schema.NullOr(Thread),
    selection: Schema.NullOr(Selection),
    version: Schema.Number,
    linked: Schema.Boolean
  }),
  model: Schema.Struct({
    body: Schema.String,
    steer: Schema.Boolean,
    attach: Schema.Boolean,
    notice: Schema.NullOr(Schema.String)
  }),
  message: ChatPanelMessage
})

const submit = ChatPanelDef.update(($) => {
  const body = $.model.body.trim()
  if (body === "") return $.model
  const selection = $.model.attach ? $.props.selection : null
  const context = selection === null ? null : { version: $.props.version, anchor: selection.anchor }
  return $.evolve({ notice: null }).run(
    PostChat.make({ artifactId: $.props.artifactId, body, steer: $.model.steer, context })
  )
})

export const ChatPanelNoDeps = ChatPanelDef.make({
  init: () => ({ body: "", steer: false, attach: true, notice: null }),
  update: {
    UpdatedBody: ($, { body }) => $.evolve({ body }),
    ToggledSteer: ($, { checked }) => $.evolve({ steer: checked }),
    ToggledAttach: ($, { checked }) => $.evolve({ attach: checked }),
    SubmittedChat: submit,
    PressedKey: ($, { key, shift }) => (key === "Enter" && !shift ? $.combine(submit) : $.model),
    SucceededPostChat: ($) => $.evolve({ body: "", steer: false }),
    FailedPostChat: ($, { reason }) => $.evolve({ notice: reason })
  },
  view: (h, model) => {
    const messages = h.props.thread?.messages ?? []
    return h.section.class("panel", "chat").attr("aria-label", "Chat").children(
      h.div.class("panel-head").children(h.h2("Chat")),
      messages.length === 0
        ? h.p.class("muted").children(
          h.props.linked ? "Ask the session about this artifact." : "Messages wait here until a session links this artifact."
        )
        : h.ol.class("messages", "chat-log").attr("aria-live", "polite").children(
          messages.map((message) =>
            h.li
              .key(message.id)
              .class("message", message.author.startsWith("agent") ? "from-agent" : "from-human")
              .children(
                h.div.class("message-head").children(
                  h.span.class("author").children(message.author),
                  DeliveryBadge(h, message.delivery)
                ),
                message.context?.anchor !== undefined && h.p.class("context").children("about the selection"),
                h.p.class("message-body").children(message.body)
              )
          )
        ),
      model.notice !== null && h.p.class("alert").attr("role", "alert").children(model.notice),
      h.form.class("chat-input").on("submit", ChatPanelMessage.SubmittedChat()).children(
        h.textarea
          .attr("aria-label", "Message")
          .attr("rows", "3")
          .attr("placeholder", "Message the session (Enter sends, Shift+Enter breaks the line)")
          .value(model.body)
          .on("input", ({ value }) => ChatPanelMessage.UpdatedBody({ body: value }))
          .on("keydown", ({ key, shift }) =>
            key === "Enter" && !shift ? ChatPanelMessage.PressedKey({ key, shift }) : undefined, { preventDefault: true }),
        h.props.selection !== null &&
          h.label.class("check").children(
            h.input
              .attr("type", "checkbox")
              .checked(model.attach)
              .on("change", ({ checked }) => ChatPanelMessage.ToggledAttach({ checked })),
            `attach ${h.props.selection.label}`
          ),
        h.div.class("row").children(
          h.label.class("check").attr("title", "Deliver as a steer: the session takes it at once, even mid-run").children(
            h.input
              .attr("type", "checkbox")
              .checked(model.steer)
              .on("change", ({ checked }) => ChatPanelMessage.ToggledSteer({ checked })),
            "interrupt"
          ),
          h.button
            .attr("type", "submit")
            .disabled(model.body.trim() === "" || h.isRunning(PostChat))
            .children(h.isRunning(PostChat) ? "Sending…" : "Send")
        )
      )
    )
  }
})

export const ChatPanel = ChatPanelNoDeps.pipe(
  Component.provide(PostChat.layer.pipe(Layer.provide(ApiClient.layer)))
)

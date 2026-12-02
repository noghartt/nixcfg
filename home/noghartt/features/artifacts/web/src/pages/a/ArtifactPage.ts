// `/a/:slug`: one artifact, rendered by its kind, with its version, its
// session link, the comment popover, and the comments and chat panels. All of
// it follows the artifact's SSE stream through the ArtifactState query.
import { Command, Component, Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@effect/ui-kit"
import { Cause, Effect, Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { canonicalFile, isKindName } from "../../../../shared/src/Anchors.ts"
import { Anchor, type Thread } from "../../../../shared/src/Domain.ts"
import { ApiClient, reasonOf } from "../../api/ApiClient.ts"
import { ChatPanel } from "../../components/ChatPanel.ts"
import { CommentsPanel } from "../../components/CommentsPanel.ts"
import { LinkPill } from "../../components/LinkPill.ts"
import { SignIn } from "../../components/SignIn.ts"
import { Selection, type ViewEvent } from "../../domain/Selection.ts"
import { isFigure, KindView } from "../../kinds/index.ts"
import { ArtifactState, type ArtifactView, FileText } from "../../queries/Artifacts.ts"

export const ArtifactPageMessage = UiSchema.TaggedEnum({
  SelectedVersion: { value: Schema.String },
  SelectedAnchor: { selection: Selection },
  ClearedSelection: {},
  ClickedMark: { threadId: Schema.String },
  ClickedComment: {},
  UpdatedComment: { body: Schema.String },
  ToggledSendNow: { checked: Schema.Boolean },
  SubmittedComment: {},
  ClickedCancelComment: {},
  SucceededCreateThread: { threadId: Schema.String },
  FailedCreateThread: { reason: Schema.String },
  FocusedThread: { threadId: Schema.String },
  ClickedDismissNotice: {}
})

export class CreateThread extends Command.Service<CreateThread>()("artifacts/CreateThread", {
  args: {
    artifactId: Schema.String,
    version: Schema.Number,
    anchor: Anchor,
    body: Schema.String,
    send: Schema.Boolean
  },
  success: ArtifactPageMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ anchor, artifactId, body, send, version }) =>
      api.threads.create({ params: { id: artifactId }, payload: { version, anchor, body, send } }).pipe(
        Effect.match({
          onSuccess: ({ thread }) => ArtifactPageMessage.SucceededCreateThread({ threadId: thread.id }),
          onFailure: (error) => ArtifactPageMessage.FailedCreateThread({ reason: reasonOf(error) })
        })
      )
  }))
}

const Composer = Schema.Struct({ selection: Selection, body: Schema.String, sendNow: Schema.Boolean })

const ArtifactPageModel = Schema.Struct({
  /** The version shown; null follows the head. */
  version: Schema.NullOr(Schema.Number),
  selection: Schema.NullOr(Selection),
  composer: Schema.NullOr(Composer),
  active: Schema.NullOr(Schema.String),
  notice: Schema.NullOr(Schema.String)
})
type ArtifactPageModel = typeof ArtifactPageModel.Type

const shownVersion = (model: ArtifactPageModel, state: ArtifactView): number => model.version ?? state.artifact.head

const fromView = (event: ViewEvent) => {
  switch (event._tag) {
    case "Selected":
      return ArtifactPageMessage.SelectedAnchor({ selection: event.selection })
    case "Cleared":
      return ArtifactPageMessage.ClearedSelection()
    case "ClickedMark":
      return ArtifactPageMessage.ClickedMark({ threadId: event.threadId })
  }
}

const ArtifactPageDef = Html.component({
  name: "ArtifactPage",
  props: Schema.Struct({ slug: Schema.String }),
  model: ArtifactPageModel,
  message: ArtifactPageMessage,
  queries: {
    state: { query: ArtifactState, args: ({ props }) => ({ slug: props.slug }) },
    file: {
      query: FileText,
      args: ({ model, queries }) => {
        if (!AsyncResult.isSuccess(queries.state)) return undefined
        const { artifact } = queries.state.value
        if (!isKindName(artifact.kind)) return undefined
        return { id: artifact.id, version: shownVersion(model, queries.state.value), path: canonicalFile[artifact.kind] }
      }
    }
  }
})

const popover = ArtifactPageDef.fragment((h, model: ArtifactPageModel, linked: boolean) => {
  if (model.composer !== null) {
    const { body, selection, sendNow } = model.composer
    return h.form
      .class("popover", "composer")
      .attr("aria-label", "New comment")
      .style({ left: `${selection.spot.x}px`, top: `${selection.spot.y + 6}px` })
      .on("submit", ArtifactPageMessage.SubmittedComment())
      .children(
        h.p.class("muted").children(`On ${selection.label}`),
        h.textarea
          .attr("aria-label", "Comment")
          .attr("rows", "3")
          .attr("placeholder", "Comment…")
          .value(body)
          .on("input", ({ value }) => ArtifactPageMessage.UpdatedComment({ body: value })),
        h.div.class("row").children(
          h.label.class("check").children(
            h.input
              .attr("type", "checkbox")
              .checked(sendNow && linked)
              .disabled(!linked)
              .on("change", ({ checked }) => ArtifactPageMessage.ToggledSendNow({ checked })),
            "send to agent now"
          ),
          Button(h, { onPress: ArtifactPageMessage.ClickedCancelComment() }).children("Cancel"),
          h.button.attr("type", "submit").disabled(body.trim() === "" || h.isRunning(CreateThread)).children("Comment")
        )
      )
  }
  if (model.selection === null) return null
  const { spot } = model.selection
  return h.div
    .class("popover", "comment-button")
    .style({ left: `${spot.x}px`, top: `${spot.y + 6}px` })
    .children(Button(h, { onPress: ArtifactPageMessage.ClickedComment() }).children("Comment"))
})

const header = ArtifactPageDef.fragment((h, model: ArtifactPageModel, state: ArtifactView) => {
  const shown = shownVersion(model, state)
  return h.header.class("artifact-head").children(
    h.div.class("title-row").children(
      h.h1(state.artifact.title),
      LinkPill(h, state.link)
    ),
    h.div.class("meta").children(
      h.span.class("kind").children(state.artifact.kind),
      h.label.class("version").children(
        "version ",
        h.select
          .attr("aria-label", "Version")
          .on("change", ({ value }) => ArtifactPageMessage.SelectedVersion({ value }))
          .children(
            state.versions.map((version) =>
              h.option
                .key(String(version.number))
                .attr("value", version.number === state.artifact.head ? "head" : String(version.number))
                .selected(version.number === shown && (model.version !== null || version.number === state.artifact.head))
                .children(
                  `v${version.number}${version.number === state.artifact.head ? " (latest)" : ""}${
                    version.message === null ? "" : ` · ${version.message}`
                  }`
                )
            )
          )
      ),
      h.span.class("muted").children(`by ${state.artifact.createdBy}`),
      model.version !== null && model.version !== state.artifact.head &&
        h.span.class("badge", "badge-old").children(`showing v${model.version}; latest is v${state.artifact.head}`)
    )
  )
})

const body = ArtifactPageDef.fragment((h, model: ArtifactPageModel, state: ArtifactView) => {
  const comments = state.threads.filter((thread) => thread.kind === "comment")
  const marks = comments
    .filter((thread): thread is Thread & { anchor: NonNullable<Thread["anchor"]> } =>
      thread.state === "open" && thread.anchor !== null
    )
    .map((thread) => ({ id: thread.id, anchor: thread.anchor }))
  const linked = state.link !== null
  const chat = state.threads.find((thread) => thread.kind === "chat") ?? null
  return h.div.class("artifact").children(
    header(h, model, state),
    model.notice !== null &&
      h.div.class("alert", "notice").attr("role", "alert").children(
        model.notice,
        Button(h, { onPress: ArtifactPageMessage.ClickedDismissNotice() }).children("Dismiss")
      ),
    h.div.class("artifact-body").children(
      h.section.class("artifact-main").children(
        isFigure(state.artifact.kind) && h.p.class("hint", "muted").children("Click the figure to comment on a spot."),
        AsyncResult.match(h.queries.file, {
          onInitial: () => h.p.class("muted").children("Loading…"),
          onFailure: (failure) =>
            h.p.class("alert").children(`Cannot load this version: ${
              Option.getOrElse(Cause.findErrorOption(failure.cause), () => "unknown error")
            }`),
          onSuccess: ({ value }) =>
            KindView(h, state.artifact.kind, { text: value, marks, active: model.active }, fromView)
        })
      ),
      h.aside.class("artifact-side").children(
        CommentsPanel(h, {
          props: { artifactId: state.artifact.id, threads: comments, linked, active: model.active },
          onEmit: { Focused: ({ threadId }) => ArtifactPageMessage.FocusedThread({ threadId }) }
        }),
        ChatPanel(h, {
          props: {
            artifactId: state.artifact.id,
            thread: chat,
            selection: model.selection,
            version: shownVersion(model, state),
            linked
          }
        })
      )
    ),
    popover(h, model, linked)
  )
})

export const ArtifactPageNoDeps = ArtifactPageDef.make({
  init: () => ({ version: null, selection: null, composer: null, active: null, notice: null }),
  update: {
    SelectedVersion: ($, { value }) => {
      const version = value === "head" ? null : Number(value)
      return $.evolve({ version: Number.isInteger(version) ? version : null, selection: null, composer: null })
    },
    SelectedAnchor: ($, { selection }) => $.evolve({ selection }),
    ClearedSelection: ($) => ($.model.composer === null ? $.evolve({ selection: null }) : $.model),
    ClickedMark: ($, { threadId }) => $.evolve({ active: threadId }),
    ClickedComment: ($) =>
      $.model.selection === null
        ? $.model
        : $.evolve({ composer: { selection: $.model.selection, body: "", sendNow: false } }),
    UpdatedComment: ($, { body }) =>
      $.evolve({ composer: (composer) => (composer === null ? null : { ...composer, body }) }),
    ToggledSendNow: ($, { checked }) =>
      $.evolve({ composer: (composer) => (composer === null ? null : { ...composer, sendNow: checked }) }),
    SubmittedComment: ($) => {
      const composer = $.model.composer
      const state = $.queries.state
      if (composer === null || composer.body.trim() === "" || !AsyncResult.isSuccess(state)) return $.model
      return $.evolve({ notice: null }).run(
        CreateThread.make({
          artifactId: state.value.artifact.id,
          version: shownVersion($.model, state.value),
          anchor: composer.selection.anchor,
          body: composer.body.trim(),
          send: composer.sendNow && state.value.link !== null
        })
      )
    },
    ClickedCancelComment: ($) => $.evolve({ composer: null }),
    SucceededCreateThread: ($, { threadId }) => $.evolve({ composer: null, selection: null, active: threadId }),
    FailedCreateThread: ($, { reason }) => $.evolve({ notice: reason }),
    FocusedThread: ($, { threadId }) => $.evolve({ active: threadId }),
    ClickedDismissNotice: ($) => $.evolve({ notice: null })
  },
  head: ({ props, queries }) => [
    Head.title(AsyncResult.isSuccess(queries.state) ? queries.state.value.artifact.title : props.slug)
  ],
  view: (h, model) =>
    AsyncResult.match(h.queries.state, {
      onInitial: () => h.p.class("muted").children("Loading…"),
      onFailure: (failure) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(failure.cause))
        if (error?.unauthorized === true) return SignIn(h, h.props.slug)
        return h.section.class("empty").children(
          h.h1(error?.notFound === true ? "No such artifact" : "Cannot load this artifact"),
          h.p.class("muted").children(error?.reason ?? "unknown error")
        )
      },
      onSuccess: ({ value }) => body(h, model, value)
    })
})

export const ArtifactPage = ArtifactPageNoDeps.pipe(
  Component.provide([
    ArtifactState.layer.pipe(Layer.provide(ApiClient.layer)),
    FileText.layer,
    CreateThread.layer.pipe(Layer.provide(ApiClient.layer))
  ])
)

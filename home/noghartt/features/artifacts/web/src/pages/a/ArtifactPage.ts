// `/a/:slug`, Claude-style: a conversation column (resizable, collapsible)
// beside the artifact panel on wide screens, a slide-over drawer on medium ones, and one
// pane at a time ("Chat | Artifact") on phones. The artifact panel shows the
// kind's view with its comment markers; a text selection gets a floating
// toolbar (Comment, Ask), comment mode lets a click pick a whole element, and
// one floating-position utility keeps the toolbar, composer, hover label and
// thread popover inside the viewport (bottom sheets on phones).
import { Command, Component, Head, Mount, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "@effect/ui/html"
import { Button } from "@effect/ui-kit"
import { Cause, Effect, Layer, Option, Queue, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { canonicalFile, isKindName } from "../../../../shared/src/Anchors.ts"
import { Anchor, type Thread } from "../../../../shared/src/Domain.ts"
import { ApiClient, reasonOf } from "../../api/ApiClient.ts"
import { Conversation, isAgent } from "../../components/Conversation.ts"
import { Icon } from "../../components/Icons.ts"
import { LinkPill } from "../../components/LinkPill.ts"
import { Prose } from "../../components/Prose.ts"
import { SignIn } from "../../components/SignIn.ts"
import { type Mark, Target, type ViewEvent } from "../../domain/Selection.ts"
import { Float, Rect } from "../../float/Float.ts"
import { anchorLabel, KindView } from "../../kinds/index.ts"
import { ArtifactState, type ArtifactView, FileText, fileUrl } from "../../queries/Artifacts.ts"
import { Theme } from "../../theme.ts"

export const Layout = Schema.Literals(["wide", "medium", "narrow"])
export type Layout = typeof Layout.Type

export const Pane = Schema.Literals(["chat", "artifact"])

/** A selection attached to the next chat message (Claude's quote-reply); one at a time, as Protocol v0's chat context holds one anchor. */
export const Quote = Schema.Struct({ anchor: Anchor, label: Schema.String, version: Schema.Number })
export type Quote = typeof Quote.Type

export const ArtifactPageMessage = UiSchema.TaggedEnum({
  MeasuredLayout: { layout: Layout },
  ClickedPane: { pane: Pane },
  ClickedSidebar: {},
  PressedSidebarKey: {},
  RestoredSidebar: { collapsed: Schema.Boolean },
  ClickedCloseDrawer: {},
  ClickedCommentMode: {},
  PressedCommentKey: {},
  PressedEscape: {},
  SelectedText: { target: Target },
  ClearedSelection: {},
  HoveredElement: { target: Target },
  UnhoveredElement: {},
  PickedElement: { target: Target },
  ClickedMarker: { threadId: Schema.String, rect: Rect },
  ClickedCommentSelection: {},
  ClickedAskSelection: {},
  UpdatedComment: { body: Schema.String },
  ToggledSendNow: { checked: Schema.Boolean },
  SubmittedComment: {},
  ClickedCancelComment: {},
  SucceededCreateThread: { threadId: Schema.String },
  FailedCreateThread: { reason: Schema.String },
  ClickedClosePopover: {},
  ClickedReplyInConversation: { threadId: Schema.String },
  RevealedThread: { threadId: Schema.String },
  HoveredThread: { threadId: Schema.NullOr(Schema.String) },
  UpdatedChat: { body: Schema.String },
  PressedChatEnter: {},
  ClickedInterrupt: {},
  SubmittedChat: {},
  ClickedRemoveQuote: {},
  SucceededPostChat: {},
  FailedPostChat: { reason: Schema.String },
  ClickedPreviousVersion: {},
  ClickedNextVersion: {},
  ClickedLatestVersion: {},
  ClickedCopyLink: {},
  CompletedCopyLink: { copied: Schema.Boolean },
  ExpiredToast: {},
  CompletedFocus: {},
  ChangedState: {},
  ClickedDismissNotice: {}
})
export type ArtifactPageMessage = typeof ArtifactPageMessage.Type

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

export class PostChat extends Command.Service<PostChat>()("artifacts/PostChat", {
  args: {
    artifactId: Schema.String,
    body: Schema.String,
    steer: Schema.Boolean,
    quote: Schema.NullOr(Quote)
  },
  success: ArtifactPageMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ artifactId, body, quote, steer }) =>
      api.chat.chat({
        params: { id: artifactId },
        payload: { body, steer, ...(quote === null ? {} : { context: { version: quote.version, anchor: quote.anchor } }) }
      }).pipe(
        Effect.match({
          onSuccess: () => ArtifactPageMessage.SucceededPostChat(),
          onFailure: (error) => ArtifactPageMessage.FailedPostChat({ reason: reasonOf(error) })
        })
      )
  }))
}

const afterPaint = (work: () => void) =>
  Effect.promise(() =>
    new Promise<void>((resolve) =>
      // Two frames: a pane switch or a drawer change from the same update is drawn first.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          work()
          resolve()
        })
      )
    )
  )

const flash = (node: Element | null) => {
  if (node === null) return
  node.classList.remove("flash")
  void (node as HTMLElement).offsetWidth
  node.classList.add("flash")
}

/** Scrolls the artifact to a thread's marker and flashes it, and its element for element anchors. */
export const RevealAnchor = Command.make("RevealAnchor", { args: { threadId: Schema.String } }, ({ threadId }) =>
  afterPaint(() => {
    const id = CSS.escape(threadId)
    const badge = document.querySelector(`[data-mark-badge="${id}"]`)
    const element = document.querySelector(`[data-mark-el="${id}"]`)
    ;(element ?? badge)?.scrollIntoView({ block: "center", behavior: "smooth" })
    flash(badge)
    flash(element)
  }).pipe(Effect.as(Component.noop)))

/** Scrolls the conversation to a thread's card and flashes it. */
export const RevealCard = Command.make("RevealCard", { args: { threadId: Schema.String } }, ({ threadId }) =>
  afterPaint(() => {
    const card = document.querySelector(`[data-thread="${CSS.escape(threadId)}"]`)
    card?.scrollIntoView({ block: "nearest", behavior: "smooth" })
    flash(card)
  }).pipe(Effect.as(Component.noop)))

export const CopyLink = Command.make("CopyLink", { args: { url: Schema.String } }, ({ url }) =>
  Effect.promise(() => navigator.clipboard.writeText(url).then(() => true, () => false)).pipe(
    Effect.map((copied) => ArtifactPageMessage.CompletedCopyLink({ copied }))
  ))

export const ChatInput = Html.ref("ChatInput", "textarea")
export const CommentInput = Html.ref("CommentInput", "textarea")

/** Focus the comment composer, or the chat composer (after Ask). */
export const FocusComment = HtmlCommand.focus(CommentInput, () => ArtifactPageMessage.CompletedFocus())
export const FocusChat = HtmlCommand.focus(ChatInput, () => ArtifactPageMessage.CompletedFocus())

/** Reports the window's breakpoint: wide (≥1100 px), medium (≥700 px) or narrow (phones). */
export const WatchLayout = Mount.makeStream("WatchLayout", {}, (_node: HTMLElement) =>
  Stream.callback<Layout>(Effect.fnUntraced(function*(queue) {
    const wide = window.matchMedia("(min-width: 1100px)")
    const medium = window.matchMedia("(min-width: 700px)")
    const report = () => void Queue.offerUnsafe(queue, wide.matches ? "wide" : medium.matches ? "medium" : "narrow")
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        wide.addEventListener("change", report)
        medium.addEventListener("change", report)
        report()
      }),
      () =>
        Effect.sync(() => {
          wide.removeEventListener("change", report)
          medium.removeEventListener("change", report)
        })
    )
  })))

const CHAT_WIDTH = "artifacts.chatWidth"
const CHAT_COLLAPSED = "artifacts.chatCollapsed"

/** Remembers whether the conversation column is collapsed (wide screens), next to its width. */
export const SaveSidebar = Command.make("SaveSidebar", { args: { collapsed: Schema.Boolean } }, ({ collapsed }) =>
  Effect.sync(() => {
    try {
      localStorage.setItem(CHAT_COLLAPSED, collapsed ? "1" : "0")
    } catch {
      // private mode: the choice just isn't remembered
    }
  }).pipe(Effect.as(Component.noop)))

/** Reads the remembered collapsed state once the page is drawn. */
export const RestoreSidebar = Mount.make("RestoreSidebar", {}, (_node: HTMLElement) =>
  Effect.sync(() => {
    try {
      return globalThis.localStorage?.getItem(CHAT_COLLAPSED) === "1"
    } catch {
      return false
    }
  }))

/** The drag handle between the conversation and the artifact: sets `--chat-w`, remembered in localStorage. */
export const ResizeColumn = Mount.make("ResizeColumn", {}, (handle: HTMLElement) =>
  Effect.gen(function*() {
    const root = handle.closest<HTMLElement>(".workspace")
    let width = 420
    const apply = (next: number) => {
      width = Math.round(Math.min(Math.max(next, 320), Math.max(320, Math.min(640, window.innerWidth - 480))))
      root?.style.setProperty("--chat-w", `${width}px`)
      handle.setAttribute("aria-valuenow", String(width))
    }
    const save = () => {
      try {
        localStorage.setItem(CHAT_WIDTH, String(width))
      } catch {
        // private mode: the width just isn't remembered
      }
    }
    const saved = Number(globalThis.localStorage?.getItem(CHAT_WIDTH))
    if (Number.isFinite(saved) && saved > 0) apply(saved)
    let dragging = false
    const down = (event: PointerEvent) => {
      dragging = true
      handle.setPointerCapture?.(event.pointerId)
      event.preventDefault()
    }
    const move = (event: PointerEvent) => {
      if (dragging && root !== null) apply(event.clientX - root.getBoundingClientRect().left)
    }
    const up = () => {
      if (!dragging) return
      dragging = false
      save()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
      event.preventDefault()
      apply(width + (event.key === "ArrowRight" ? 24 : -24))
      save()
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        handle.addEventListener("pointerdown", down)
        handle.addEventListener("pointermove", move)
        handle.addEventListener("pointerup", up)
        handle.addEventListener("pointercancel", up)
        handle.addEventListener("keydown", key)
      }),
      () =>
        Effect.sync(() => {
          handle.removeEventListener("pointerdown", down)
          handle.removeEventListener("pointermove", move)
          handle.removeEventListener("pointerup", up)
          handle.removeEventListener("pointercancel", up)
          handle.removeEventListener("keydown", key)
        })
    )
    return yield* Effect.as(Effect.never, Component.noop)
  }))

const Composer = Schema.Struct({ target: Target, body: Schema.String, sendNow: Schema.Boolean })

const ArtifactPageModel = Schema.Struct({
  /** The version shown; null follows the head. */
  version: Schema.NullOr(Schema.Number),
  layout: Layout,
  /** Phones show one pane at a time. */
  pane: Pane,
  /** Medium screens show the conversation as a drawer. */
  drawer: Schema.Boolean,
  /** Wide screens can collapse the conversation column (remembered in localStorage). */
  collapsed: Schema.Boolean,
  commentMode: Schema.Boolean,
  /** The text selection the toolbar floats over. */
  selection: Schema.NullOr(Target),
  /** The element under the pointer in comment mode. */
  hover: Schema.NullOr(Target),
  composer: Schema.NullOr(Composer),
  popover: Schema.NullOr(Schema.Struct({ threadId: Schema.String, rect: Rect })),
  /** The thread picked (marker, card, new comment). */
  active: Schema.NullOr(Schema.String),
  /** The thread whose card the pointer is over. */
  hot: Schema.NullOr(Schema.String),
  quote: Schema.NullOr(Quote),
  chat: Schema.String,
  steer: Schema.Boolean,
  /** How many agent messages the person has seen (the unread badge). */
  seen: Schema.NullOr(Schema.Number),
  notice: Schema.NullOr(Schema.String),
  toast: Schema.NullOr(Schema.String)
})
export type ArtifactPageModel = typeof ArtifactPageModel.Type

const shownVersion = (model: ArtifactPageModel, state: ArtifactView): number => model.version ?? state.artifact.head

/** Comment threads numbered by creation, as on the markers and the cards. */
export const numbersOf = (threads: ReadonlyArray<Thread>): Record<string, number> =>
  Object.fromEntries(
    threads
      .filter((thread) => thread.kind === "comment")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((thread, index) => [thread.id, index + 1])
  )

const marksOf = (threads: ReadonlyArray<Thread>, numbers: Record<string, number>): Array<Mark> =>
  threads.flatMap((thread) =>
    thread.kind === "comment" && thread.state === "open" && thread.anchor !== null
      ? [{ id: thread.id, number: numbers[thread.id] ?? 0, anchor: thread.anchor }]
      : []
  )

const agentCount = (threads: ReadonlyArray<Thread>): number =>
  threads.reduce((count, thread) => count + thread.messages.filter((message) => isAgent(message.author)).length, 0)

const chatVisible = (model: ArtifactPageModel): boolean =>
  (model.layout === "wide" && !model.collapsed) || (model.layout === "medium" && model.drawer) || (model.layout === "narrow" && model.pane === "chat")

const fromView = (event: ViewEvent): ArtifactPageMessage => {
  switch (event._tag) {
    case "Selected":
      return ArtifactPageMessage.SelectedText({ target: event.target })
    case "Cleared":
      return ArtifactPageMessage.ClearedSelection()
    case "Hovered":
      return ArtifactPageMessage.HoveredElement({ target: event.target })
    case "Unhovered":
      return ArtifactPageMessage.UnhoveredElement()
    case "Picked":
      return ArtifactPageMessage.PickedElement({ target: event.target })
    case "ClickedMark":
      return ArtifactPageMessage.ClickedMarker({ threadId: event.threadId, rect: event.rect })
  }
}

const ArtifactPageDef = Html.component({
  name: "ArtifactPage",
  /** `theme`: the resolved colour theme, from the app's preference (charts draw with it). */
  props: Schema.Struct({ slug: Schema.String, theme: Theme }),
  model: ArtifactPageModel,
  message: ArtifactPageMessage,
  queries: {
    state: {
      query: ArtifactState,
      args: ({ props }) => ({ slug: props.slug }),
      onChange: (result) => (AsyncResult.isSuccess(result) ? ArtifactPageMessage.ChangedState() : undefined)
    },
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

// ------------------------------------------------------------------ view

const versionSwitcher = ArtifactPageDef.fragment((h, model: ArtifactPageModel, state: ArtifactView) => {
  const shown = shownVersion(model, state)
  const head = state.artifact.head
  const version = state.versions.find((entry) => entry.number === shown)
  return h.div.class("versions").attr("role", "group").attr("aria-label", "Version").children(
    Button(h, { onPress: ArtifactPageMessage.ClickedPreviousVersion(), props: { disabled: shown <= 1 } })
      .class("icon-button")
      .attr("aria-label", "Previous version")
      .children(Icon(h, "left")),
    Button(h, { onPress: ArtifactPageMessage.ClickedLatestVersion(), props: { disabled: shown === head } })
      .class("version-label")
      .attr("title", version?.message ?? (shown === head ? "The latest version" : "Show the latest version"))
      .children(`v${shown} of ${head}`),
    Button(h, { onPress: ArtifactPageMessage.ClickedNextVersion(), props: { disabled: shown >= head } })
      .class("icon-button")
      .attr("aria-label", "Next version")
      .children(Icon(h, "right"))
  )
})

const unreadOf = (model: ArtifactPageModel, state: ArtifactView): number =>
  model.seen === null ? 0 : Math.max(0, agentCount(state.threads) - model.seen)

const panelHead = ArtifactPageDef.fragment((h, model: ArtifactPageModel, state: ArtifactView) => {
  const { artifact } = state
  const shown = shownVersion(model, state)
  const unread = unreadOf(model, state)
  const file = isKindName(artifact.kind) ? canonicalFile[artifact.kind] : undefined
  return h.header.class("panel-head").children(
    h.div.class("panel-title").children(
      sidebarToggle(h, model, unread),
      h.h1(artifact.title),
      h.span.class("kind-badge").children(artifact.kind)
    ),
    h.div.class("panel-tools").children(
      versionSwitcher(h, model, state),
      LinkPill(h, state.link),
      h.div.class("panel-actions").children(
        Button(h, { onPress: ArtifactPageMessage.ClickedCopyLink() })
          .class("icon-button")
          .attr("aria-label", "Copy link")
          .attr("title", "Copy link")
          .children(Icon(h, "link")),
        file !== undefined &&
          h.a
            .class("icon-button")
            .attr("href", fileUrl(artifact.id, shown, file))
            .attr("download", file)
            .attr("aria-label", `Download ${file}`)
            .attr("title", `Download ${file}`)
            .children(Icon(h, "download")),
        Button(h, { onPress: ArtifactPageMessage.ClickedCommentMode() })
          .class("mode-button", model.commentMode && "on")
          .attr("aria-pressed", model.commentMode ? "true" : "false")
          .attr("title", model.commentMode ? "Leave comment mode (Esc)" : "Comment on an element (c)")
          .children(Icon(h, "comment"), h.span.class("mode-label").children(model.commentMode ? "Commenting" : "Comment")),
      )
    )
  )
})

/** Whether the conversation is out of sight: collapsed (wide) or a closed drawer (medium). */
const conversationHidden = (model: ArtifactPageModel): boolean =>
  model.layout === "medium" ? !model.drawer : model.layout === "wide" ? model.collapsed : model.pane !== "chat"

/** Shows or hides the conversation: the column on wide screens, the drawer on medium ones. */
const sidebarToggle = ArtifactPageDef.fragment((h, model: ArtifactPageModel, unread: number) => {
  const hidden = conversationHidden(model)
  const verb = hidden ? "Show" : "Hide"
  return Button(h, { onPress: ArtifactPageMessage.ClickedSidebar() })
    .class("icon-button", "sidebar-button")
    .attr("aria-expanded", hidden ? "false" : "true")
    .attr("aria-controls", "conversation")
    .attr("aria-label", `${verb} conversation${unread > 0 ? `, ${unread} unread` : ""}`)
    .attr("title", `${verb} conversation ([)`)
    .children(Icon(h, "sidebar"), unread > 0 && h.span.class("unread").children(String(unread)))
})

const chatComposer = ArtifactPageDef.fragment((h, model: ArtifactPageModel) =>
  h.form.class("composer").on("submit", ArtifactPageMessage.SubmittedChat()).children(
    model.quote !== null &&
      h.div.class("quote-chips").children(
        h.span.class("quote-chip").children(
          Icon(h, "quote"),
          h.span.class("quote-text").children(model.quote.label),
          Button(h, { onPress: ArtifactPageMessage.ClickedRemoveQuote() })
            .class("chip-remove")
            .attr("aria-label", "Remove the quote")
            .children(Icon(h, "close"))
        )
      ),
    h.textarea
      .ref(ChatInput)
      .attr("aria-label", "Message")
      .attr("rows", "2")
      .attr("placeholder", "Message the session…")
      .value(model.chat)
      .on("input", ({ value }) => ArtifactPageMessage.UpdatedChat({ body: value }))
      .on("keydown", ({ key, shift }) => (key === "Enter" && !shift ? ArtifactPageMessage.PressedChatEnter() : undefined), {
        preventDefault: true
      }),
    h.div.class("composer-row").children(
      Button(h, { onPress: ArtifactPageMessage.ClickedInterrupt() })
        .class("icon-button", "interrupt", model.steer && "on")
        .attr("aria-pressed", model.steer ? "true" : "false")
        .attr("aria-label", "Interrupt")
        .attr("title", "Interrupt: deliver at once, even while the session is working")
        .children(Icon(h, "bolt")),
      h.span.class("composer-hint").children("Enter to send · Shift+Enter for a new line"),
      h.button
        .attr("type", "submit")
        .class("send")
        .attr("aria-label", "Send")
        .disabled(model.chat.trim() === "" || h.isRunning(PostChat))
        .children(Icon(h, "send"))
    )
  ))

const floating = ArtifactPageDef.fragment((h, model: ArtifactPageModel, state: ArtifactView, numbers: Record<string, number>) => {
  const linked = state.link !== null
  if (model.composer !== null) {
    const { body, sendNow, target } = model.composer
    return h.form
      .key("composer")
      .class("float", "composer-pop")
      .attr("aria-label", "New comment")
      .onMount(Float({ anchor: target.rect, side: "bottom", sheet: true }))
      .on("submit", ArtifactPageMessage.SubmittedComment())
      .children(
        h.div.class("pop-head").children(
          h.span.class("pop-title").children("Comment on ", h.strong(target.label)),
          Button(h, { onPress: ArtifactPageMessage.ClickedCancelComment() })
            .class("icon-button")
            .attr("aria-label", "Cancel")
            .children(Icon(h, "close"))
        ),
        h.textarea
          .ref(CommentInput)
          .attr("aria-label", "Comment")
          .attr("rows", "3")
          .attr("placeholder", "Add a comment…")
          .value(body)
          .on("input", ({ value }) => ArtifactPageMessage.UpdatedComment({ body: value })),
        h.div.class("row").children(
          h.label.class("check").children(
            h.input
              .attr("type", "checkbox")
              .checked(sendNow && linked)
              .disabled(!linked)
              .on("change", ({ checked }) => ArtifactPageMessage.ToggledSendNow({ checked })),
            linked ? "send to agent now" : "not linked: kept here"
          ),
          h.button.attr("type", "submit").class("primary").disabled(body.trim() === "" || h.isRunning(CreateThread)).children(
            "Comment"
          )
        )
      )
  }
  if (model.popover !== null) {
    const thread = state.threads.find((entry) => entry.id === model.popover!.threadId)
    if (thread !== undefined) {
      return h.div
        .key("popover")
        .class("float", "thread-pop")
        .attr("role", "dialog")
        .attr("aria-label", "Comment thread")
        .onMount(Float({ anchor: model.popover.rect, side: "bottom", sheet: true }))
        .children(
          h.div.class("pop-head").children(
            h.span.class("pop-title").children(
              h.span.class("card-number").children(String(numbers[thread.id] ?? "")),
              anchorLabel(state.artifact.kind, thread.anchor, thread.where)
            ),
            Button(h, { onPress: ArtifactPageMessage.ClickedClosePopover() })
              .class("icon-button")
              .attr("aria-label", "Close")
              .children(Icon(h, "close"))
          ),
          h.ol.class("card-messages").children(
            thread.messages.map((message) =>
              h.li.key(message.id).class("card-message", isAgent(message.author) ? "from-agent" : "from-owner").children(
                h.div.class("msg-meta").children(message.author.replace(/^agent:/, "")),
                isAgent(message.author) ? Prose(h, message.body) : h.p.class("card-body").children(message.body)
              )
            )
          ),
          h.div.class("row").children(
            Button(h, { onPress: ArtifactPageMessage.ClickedReplyInConversation({ threadId: thread.id }) })
              .class("primary")
              .children("Reply in the conversation")
          )
        )
    }
  }
  if (model.commentMode && model.hover !== null) {
    return [
      h.div.key("outline").class("float", "hover-outline").attr("aria-hidden", "true").onMount(
        Float({ anchor: model.hover.rect, side: "cover", sheet: false })
      ),
      h.div.key("label").class("float", "hover-label").attr("role", "status").onMount(
        Float({ anchor: model.hover.rect, side: "top", sheet: false })
      ).children(model.hover.label)
    ]
  }
  if (!model.commentMode && model.selection !== null) {
    return h.div
      .key("toolbar")
      .class("float", "toolbar")
      .attr("role", "toolbar")
      .attr("aria-label", "Selection")
      .onMount(Float({ anchor: model.selection.rect, side: "top", sheet: true }))
      .children(
        Button(h, { onPress: ArtifactPageMessage.ClickedCommentSelection() }).children(Icon(h, "comment"), "Comment"),
        Button(h, { onPress: ArtifactPageMessage.ClickedAskSelection() }).children(Icon(h, "quote"), "Ask")
      )
  }
  return null
})

const workspace = ArtifactPageDef.fragment((h, model: ArtifactPageModel, state: ArtifactView) => {
  const numbers = numbersOf(state.threads)
  const marks = marksOf(state.threads, numbers)
  const linked = state.link !== null
  const unread = unreadOf(model, state)
  return h.div
    .class(
      "workspace",
      `layout-${model.layout}`,
      `pane-${model.pane}`,
      model.drawer && "drawer-open",
      model.collapsed && "sidebar-collapsed",
      model.commentMode && "commenting"
    )
    .onMount(WatchLayout().pipe(Mount.map((layout) => ArtifactPageMessage.MeasuredLayout({ layout }))))
    .children(
      h.div.class("pane-toggle").attr("role", "tablist").attr("aria-label", "Show").children(
        Button(h, { onPress: ArtifactPageMessage.ClickedPane({ pane: "chat" }) })
          .attr("role", "tab")
          .attr("aria-selected", model.pane === "chat" ? "true" : "false")
          .children("Chat", unread > 0 && h.span.class("unread").children(String(unread))),
        Button(h, { onPress: ArtifactPageMessage.ClickedPane({ pane: "artifact" }) })
          .attr("role", "tab")
          .attr("aria-selected", model.pane === "artifact" ? "true" : "false")
          .children("Artifact")
      ),
      h.aside
        .class("chat-column")
        .attr("id", "conversation")
        .attr("aria-label", "Conversation")
        .onMount(RestoreSidebar().pipe(Mount.map((collapsed) => ArtifactPageMessage.RestoredSidebar({ collapsed }))))
        .children(
        h.div.class("chat-head").children(
          h.h2("Conversation"),
          Button(h, { onPress: ArtifactPageMessage.ClickedCloseDrawer() })
            .class("icon-button", "drawer-close")
            .attr("aria-label", "Close the conversation")
            .children(Icon(h, "close"))
        ),
        Conversation(h, {
          props: {
            artifactId: state.artifact.id,
            kind: state.artifact.kind,
            threads: state.threads,
            numbers,
            linked,
            active: model.active
          },
          onEmit: {
            Revealed: ({ threadId }) => ArtifactPageMessage.RevealedThread({ threadId }),
            Hovered: ({ threadId }) => ArtifactPageMessage.HoveredThread({ threadId })
          }
        }),
        chatComposer(h, model)
      ),
      h.div
        .class("resize-handle")
        .attr("role", "separator")
        .attr("aria-orientation", "vertical")
        .attr("aria-label", "Resize the conversation")
        .attr("tabindex", "0")
        .onMount(ResizeColumn()),
      h.section.class("artifact-panel").attr("aria-label", state.artifact.title).children(
        panelHead(h, model, state),
        model.notice !== null &&
          h.div.class("notice").attr("role", "alert").children(
            h.span(model.notice),
            Button(h, { onPress: ArtifactPageMessage.ClickedDismissNotice() }).class("quiet").children("Dismiss")
          ),
        model.commentMode &&
          h.p.class("mode-hint").children("Comment mode: click an element to comment on it. Esc leaves."),
        h.div.class("artifact-scroll").children(
          h.div.class("artifact-content").children(
            AsyncResult.match(h.queries.file, {
              onInitial: () => h.p.class("muted").children("Loading…"),
              onFailure: (failure) =>
                h.p.class("alert").children(`Cannot load this version: ${
                  Option.getOrElse(Cause.findErrorOption(failure.cause), () => "unknown error")
                }`),
              onSuccess: ({ value }) =>
                KindView(h, state.artifact.kind, {
                  text: value,
                  marks,
                  active: model.hot ?? model.active,
                  commentMode: model.commentMode,
                  dark: h.props.theme === "dark"
                }, fromView)
            })
          )
        )
      ),
      floating(h, model, state, numbers),
      model.toast !== null && h.div.class("toast").attr("role", "status").children(model.toast)
    )
})

// ---------------------------------------------------------------- update

const closeFloats = { selection: null, hover: null, composer: null, popover: null } as const

const withState = (
  $: { readonly queries: { readonly state: AsyncResult.AsyncResult<ArtifactView, unknown> } }
): ArtifactView | undefined => (AsyncResult.isSuccess($.queries.state) ? $.queries.state.value : undefined)

const markSeen = (model: ArtifactPageModel, state: ArtifactView | undefined): number | null =>
  state === undefined ? model.seen : agentCount(state.threads)

const toVersion = (state: ArtifactView | undefined, version: number): number | null =>
  state === undefined || version >= state.artifact.head ? null : Math.max(1, version)

/**
 * Shows or hides the conversation for the layout: the column (wide, remembered),
 * the drawer (medium), or the Chat pane (narrow).
 */
const toggleSidebar = ArtifactPageDef.update(($) => {
  const seenNow = markSeen($.model, withState($))
  switch ($.model.layout) {
    case "wide": {
      const collapsed = !$.model.collapsed
      return $.evolve({ collapsed, seen: collapsed ? $.model.seen : seenNow }).run(SaveSidebar.make({ collapsed }))
    }
    case "medium":
      return $.evolve({ drawer: !$.model.drawer, seen: $.model.drawer ? $.model.seen : seenNow })
    case "narrow": {
      const pane = $.model.pane === "chat" ? "artifact" as const : "chat" as const
      return $.evolve({ pane, ...closeFloats, seen: pane === "chat" ? seenNow : $.model.seen })
    }
  }
})

export const ArtifactPageNoDeps = ArtifactPageDef.make({
  init: () => ({
    version: null,
    layout: "wide" as const,
    pane: "artifact" as const,
    drawer: false,
    collapsed: false,
    commentMode: false,
    selection: null,
    hover: null,
    composer: null,
    popover: null,
    active: null,
    hot: null,
    quote: null,
    chat: "",
    steer: false,
    seen: null,
    notice: null,
    toast: null
  }),
  update: {
    MeasuredLayout: ($, { layout }) => $.evolve({ layout, drawer: (drawer) => layout === "medium" && drawer }),
    ClickedPane: ($, { pane }) =>
      $.evolve({ pane, ...closeFloats, seen: pane === "chat" ? markSeen($.model, withState($)) : $.model.seen }),
    ClickedSidebar: toggleSidebar,
    PressedSidebarKey: toggleSidebar,
    RestoredSidebar: ($, { collapsed }) => $.evolve({ collapsed }),
    ClickedCloseDrawer: ($) => $.evolve({ drawer: false }),
    ClickedCommentMode: ($) =>
      $.evolve({ commentMode: !$.model.commentMode, ...closeFloats, pane: $.model.commentMode ? $.model.pane : "artifact" }),
    PressedCommentKey: ($) =>
      $.evolve({ commentMode: !$.model.commentMode, ...closeFloats, pane: $.model.commentMode ? $.model.pane : "artifact" }),
    PressedEscape: ($) =>
      $.model.composer !== null
        ? $.evolve({ composer: null })
        : $.model.popover !== null
        ? $.evolve({ popover: null })
        : $.model.commentMode
        ? $.evolve({ commentMode: false, hover: null })
        : $.evolve({ selection: null }),
    SelectedText: ($, { target }) => $.evolve({ selection: target, popover: null }),
    ClearedSelection: ($) => $.evolve({ selection: null }),
    HoveredElement: ($, { target }) => $.evolve({ hover: target }),
    UnhoveredElement: ($) => $.evolve({ hover: null }),
    PickedElement: ($, { target }) =>
      $.evolve({ composer: { target, body: "", sendNow: false }, hover: null, popover: null }).run(FocusComment),
    ClickedMarker: ($, { rect, threadId }) =>
      $.evolve({ popover: { threadId, rect }, active: threadId, selection: null, composer: null }),
    ClickedCommentSelection: ($) =>
      $.model.selection === null
        ? $.model
        : $.evolve({ composer: { target: $.model.selection, body: "", sendNow: false }, selection: null }).run(FocusComment),
    ClickedAskSelection: ($) => {
      const selection = $.model.selection
      const state = withState($)
      if (selection === null || state === undefined) return $.model
      return $.evolve({
        quote: { anchor: selection.anchor, label: selection.label, version: shownVersion($.model, state) },
        selection: null,
        pane: "chat",
        drawer: $.model.layout === "medium" ? true : $.model.drawer,
        ...reopened($)
      }).run(...saveReopened($), FocusChat)
    },
    UpdatedComment: ($, { body }) =>
      $.evolve({ composer: (composer) => (composer === null ? null : { ...composer, body }) }),
    ToggledSendNow: ($, { checked }) =>
      $.evolve({ composer: (composer) => (composer === null ? null : { ...composer, sendNow: checked }) }),
    SubmittedComment: ($) => {
      const composer = $.model.composer
      const state = withState($)
      if (composer === null || composer.body.trim() === "" || state === undefined) return $.model
      return $.evolve({ notice: null }).run(
        CreateThread.make({
          artifactId: state.artifact.id,
          version: shownVersion($.model, state),
          anchor: composer.target.anchor,
          body: composer.body.trim(),
          send: composer.sendNow && state.link !== null
        })
      )
    },
    ClickedCancelComment: ($) => $.evolve({ composer: null }),
    SucceededCreateThread: ($, { threadId }) => $.evolve({ composer: null, selection: null, active: threadId }),
    FailedCreateThread: ($, { reason }) => $.evolve({ notice: reason }),
    ClickedClosePopover: ($) => $.evolve({ popover: null }),
    ClickedReplyInConversation: ($, { threadId }) =>
      $.evolve({
        popover: null,
        active: threadId,
        pane: "chat",
        drawer: $.model.layout === "medium" ? true : $.model.drawer,
        ...reopened($)
      }).run(...saveReopened($), RevealCard.make({ threadId })),
    RevealedThread: ($, { threadId }) =>
      $.evolve({ active: threadId, pane: "artifact", drawer: false, ...closeFloats }).run(RevealAnchor.make({ threadId })),
    HoveredThread: ($, { threadId }) => $.evolve({ hot: threadId }),
    UpdatedChat: ($, { body }) => $.evolve({ chat: body }),
    PressedChatEnter: ($) => $.evolve({}).run(...submitChat($)),
    ClickedInterrupt: ($) => $.evolve({ steer: !$.model.steer }),
    SubmittedChat: ($) => $.evolve({}).run(...submitChat($)),
    ClickedRemoveQuote: ($) => $.evolve({ quote: null }),
    SucceededPostChat: ($) => $.evolve({ chat: "", steer: false, quote: null }),
    FailedPostChat: ($, { reason }) => $.evolve({ notice: reason }),
    ClickedPreviousVersion: ($) => {
      const state = withState($)
      return state === undefined ? $.model : $.evolve({ version: toVersion(state, shownVersion($.model, state) - 1), ...closeFloats })
    },
    ClickedNextVersion: ($) => {
      const state = withState($)
      return state === undefined ? $.model : $.evolve({ version: toVersion(state, shownVersion($.model, state) + 1), ...closeFloats })
    },
    ClickedLatestVersion: ($) => $.evolve({ version: null, ...closeFloats }),
    ClickedCopyLink: ($) => {
      const state = withState($)
      return state === undefined ? $.model : $.run(CopyLink.make({ url: state.artifact.url }))
    },
    CompletedCopyLink: ($, { copied }) => $.evolve({ toast: copied ? "Link copied" : "Could not copy the link" }),
    ExpiredToast: ($) => $.evolve({ toast: null }),
    CompletedFocus: ($) => $.model,
    ChangedState: ($) =>
      chatVisible($.model) || $.model.seen === null ? $.evolve({ seen: markSeen($.model, withState($)) }) : $.model,
    ClickedDismissNotice: ($) => $.evolve({ notice: null })
  },
  subscriptions: ({ model }) => [
    HtmlSubscription.shortcuts([
      { key: "c", message: ArtifactPageMessage.PressedCommentKey() },
      { key: "[", message: ArtifactPageMessage.PressedSidebarKey() },
      { key: "Escape", message: ArtifactPageMessage.PressedEscape(), whileTyping: true }
    ]),
    model.toast !== null &&
    Subscription.make(
      "toast",
      model.toast,
      () => Stream.fromEffect(Effect.as(Effect.sleep("2500 millis"), ArtifactPageMessage.ExpiredToast()))
    )
  ],
  head: ({ props, queries }) => [
    Head.title(AsyncResult.isSuccess(queries.state) ? queries.state.value.artifact.title : props.slug)
  ],
  view: (h, model) =>
    AsyncResult.match(h.queries.state, {
      onInitial: () => h.p.class("muted", "page-loading").children("Loading…"),
      onFailure: (failure) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(failure.cause))
        if (error?.unauthorized === true) return SignIn(h, h.props.slug)
        return h.section.class("empty").children(
          h.h1(error?.notFound === true ? "No such artifact" : "Cannot load this artifact"),
          h.p.class("muted").children(error?.reason ?? "unknown error")
        )
      },
      onSuccess: ({ value }) => workspace(h, model, value)
    })
})

/** An action that needs the conversation opens a collapsed column (and remembers that). */
function reopened($: { readonly model: ArtifactPageModel; readonly queries: { readonly state: AsyncResult.AsyncResult<ArtifactView, unknown> } }) {
  return $.model.layout === "wide" && $.model.collapsed
    ? { collapsed: false, seen: markSeen($.model, withState($)) }
    : {}
}

function saveReopened($: { readonly model: ArtifactPageModel }) {
  return $.model.layout === "wide" && $.model.collapsed ? [SaveSidebar.make({ collapsed: false })] as const : [] as const
}

/** The chat message to send: the draft, the interrupt toggle and the quote, or nothing. */
function submitChat(
  $: {
    readonly model: ArtifactPageModel
    readonly queries: { readonly state: AsyncResult.AsyncResult<ArtifactView, unknown> }
  }
) {
  const body = $.model.chat.trim()
  const state = withState($)
  if (body === "" || state === undefined) return [] as const
  return [PostChat.make({ artifactId: state.artifact.id, body, steer: $.model.steer, quote: $.model.quote })] as const
}

export const ArtifactPage = ArtifactPageNoDeps.pipe(
  Component.provide([
    ArtifactState.layer.pipe(Layer.provide(ApiClient.layer)),
    FileText.layer,
    CreateThread.layer.pipe(Layer.provide(ApiClient.layer)),
    PostChat.layer.pipe(Layer.provide(ApiClient.layer))
  ])
)

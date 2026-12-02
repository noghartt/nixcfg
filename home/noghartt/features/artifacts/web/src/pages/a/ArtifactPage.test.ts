// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Component } from "@effect/ui"
import { Effect } from "effect"
import type { Artifact, Thread } from "../../../../shared/src/Domain.ts"
import type { Target } from "../../domain/Selection.ts"
import { Float } from "../../float/Float.ts"
import { RenderChart } from "../../kinds/chart.ts"
import { RenderDoc } from "../../kinds/doc.ts"
import type { ArtifactView } from "../../queries/Artifacts.ts"
import {
  ArtifactPageMessage,
  ArtifactPageNoDeps,
  CreateThread,
  FocusChat,
  FocusComment,
  PostChat,
  ResizeColumn,
  RestoreSidebar,
  RevealCard,
  SaveSidebar,
  WatchLayout
} from "./ArtifactPage.ts"

const at = "2026-01-01T00:00:00.000Z"

const artifact: Artifact = {
  id: "ar_1",
  slug: "q3-plan",
  kind: "doc",
  title: "Q3 plan",
  project: null,
  head: 2,
  createdBy: "agent:q3",
  createdAt: at,
  updatedAt: at,
  url: "http://127.0.0.1:7420/a/q3-plan",
  link: null,
  openComments: 0
}

const chat: Thread = {
  id: "th_chat",
  kind: "chat",
  version: null,
  anchor: null,
  where: null,
  state: "open",
  delivery: null,
  createdAt: at,
  messages: []
}

const view: ArtifactView = {
  artifact,
  link: { agentId: "ag_1", conversation: null, agent: { sessionName: "q3", sessionId: "s", host: "palantir", online: true, activity: "idle" } },
  versions: [
    { number: 2, author: "agent:q3", message: null, createdAt: at },
    { number: 1, author: "agent:q3", message: null, createdAt: at }
  ],
  threads: [chat]
}

const markdown = "# Q3 plan\n\n- Effect UI is a preview release.\n"

const selection: Target = {
  anchor: { type: "text", exact: "Revenue grows 40%", prefix: "", suffix: "", headingPath: ["Q3 plan", "Intro"] },
  label: "'Revenue grows 40%'",
  rect: { x: 120, y: 300, width: 140, height: 22 }
}

const listItem: Target = {
  anchor: {
    type: "element",
    tag: "li",
    role: "list item",
    text: "Effect UI is a preview release.",
    headingPath: ["Q3 plan"],
    index: 0
  },
  label: "List item",
  rect: { x: 40, y: 120, width: 600, height: 26 }
}

const doc = (commentMode: boolean) => RenderDoc({ markdown, marks: [], active: null, commentMode, dark: false })

/** The page loaded on the head version, its mounts acknowledged. */
const loaded = Effect.gen(function*() {
  const s = yield* HtmlScene.make(ArtifactPageNoDeps, { slug: "q3-plan", theme: "light" })
  s.loaded("state", view)
    .loaded("file", markdown)
    .mounted(WatchLayout, "wide")
    .mounted(RestoreSidebar, false)
    .expectMount(ResizeColumn())
    .expectMount(doc(false))
  return s
})

describe("ArtifactPage", () => {
  it.effect("scene: a text selection shows the toolbar; Comment opens the composer on it", () =>
    Effect.gen(function*() {
      const s = yield* loaded
      const toolbar = HtmlLocator.role("toolbar", { name: "Selection" })
      s.mounted(RenderDoc, { _tag: "Selected", target: selection })
        .expect(toolbar).toExist()
        .expectMount(Float({ anchor: selection.rect, side: "top", sheet: true }))
        .click(Locator.inside(toolbar, HtmlLocator.role("button", { name: "Comment" })))
        .expectExact(FocusComment)
        .resolve(FocusComment, { found: true })
        .expect(toolbar).toBeAbsent()
        .expect(HtmlLocator.role("form", { name: "New comment" })).toExist()
        .expectMount(Float({ anchor: selection.rect, side: "bottom", sheet: true }))
        .type(HtmlLocator.role("textbox", { name: "Comment" }), "source?")
        .submit(HtmlLocator.role("textbox", { name: "Comment" }))
        .expectExact(CreateThread.make({ artifactId: "ar_1", version: 2, anchor: selection.anchor, body: "source?", send: false }))
        .resolve(CreateThread, ArtifactPageMessage.SucceededCreateThread({ threadId: "th_1" }))
        .expect(HtmlLocator.role("form", { name: "New comment" })).toBeAbsent()
    }))

  it.effect("scene: comment mode labels the element under the pointer; a click opens the composer there", () =>
    Effect.gen(function*() {
      const s = yield* loaded
      s.click(HtmlLocator.role("button", { name: "Comment" }))
        .expect(HtmlLocator.role("button", { name: "Commenting" })).toHaveAttributes({ "aria-pressed": "true" })
        .expectMount(doc(true))
        .mounted(RenderDoc, { _tag: "Hovered", target: listItem })
        .expect(HtmlLocator.role("status")).toHaveText("List item")
        .expectMount(Float({ anchor: listItem.rect, side: "cover", sheet: false }))
        .expectMount(Float({ anchor: listItem.rect, side: "top", sheet: false }))
        .mounted(RenderDoc, { _tag: "Picked", target: listItem })
        .expectExact(FocusComment)
        .resolve(FocusComment, { found: true })
        .expect(HtmlLocator.role("status")).toBeAbsent()
        .expect(Locator.text("List item")).toExist()
        .expectMount(Float({ anchor: listItem.rect, side: "bottom", sheet: true }))
    }))

  it.effect("story: Ask puts the selection in a quote chip on the chat; sending carries it as context", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan", theme: "light" })
      s.loaded("state", view)
        .loaded("file", markdown)
        .send(ArtifactPageMessage.MeasuredLayout({ layout: "narrow" }))
        .send(ArtifactPageMessage.SelectedText({ target: selection }))
        .send(ArtifactPageMessage.ClickedAskSelection())
        .expectExact(FocusChat)
        .resolve(FocusChat, { found: true })
      assert.deepStrictEqual(s.model.quote, { anchor: selection.anchor, label: selection.label, version: 2 })
      assert.strictEqual(s.model.pane, "chat")
      assert.strictEqual(s.model.selection, null)
      s.send(ArtifactPageMessage.UpdatedChat({ body: "why 40?" }))
        .send(ArtifactPageMessage.ClickedInterrupt())
        .send(ArtifactPageMessage.PressedChatEnter())
        .expectExact(PostChat.make({ artifactId: "ar_1", body: "why 40?", steer: true, quote: s.model.quote }))
        .resolve(PostChat, ArtifactPageMessage.SucceededPostChat())
      assert.deepStrictEqual([s.model.chat, s.model.steer, s.model.quote], ["", false, null])
    }))

  it.effect("story: the quote chip can be removed; Escape closes floats, then comment mode", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan", theme: "light" })
      s.loaded("state", view)
        .loaded("file", markdown)
        .send(ArtifactPageMessage.SelectedText({ target: selection }))
        .send(ArtifactPageMessage.ClickedAskSelection())
        .resolve(FocusChat, { found: true })
        .send(ArtifactPageMessage.ClickedRemoveQuote())
      assert.strictEqual(s.model.quote, null)
      s.send(ArtifactPageMessage.PressedCommentKey())
      assert.isTrue(s.model.commentMode)
      s.send(ArtifactPageMessage.PickedElement({ target: listItem }))
        .resolve(FocusComment, { found: true })
        .send(ArtifactPageMessage.PressedEscape())
      assert.strictEqual(s.model.composer, null)
      assert.isTrue(s.model.commentMode)
      s.send(ArtifactPageMessage.PressedEscape())
      assert.isFalse(s.model.commentMode)
    }))

  it.effect("story: the conversation column collapses and opens again, remembered; [ does the same", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan", theme: "light" })
      s.loaded("state", view).loaded("file", markdown)
      assert.isFalse(s.model.collapsed)
      s.send(ArtifactPageMessage.ClickedSidebar())
        .expectExact(SaveSidebar.make({ collapsed: true }))
        .resolve(SaveSidebar, Component.noop)
      assert.isTrue(s.model.collapsed)
      s.send(ArtifactPageMessage.PressedSidebarKey())
        .expectExact(SaveSidebar.make({ collapsed: false }))
        .resolve(SaveSidebar, Component.noop)
      assert.isFalse(s.model.collapsed)
      // A reload restores what was remembered, without saving it again.
      s.send(ArtifactPageMessage.RestoredSidebar({ collapsed: true })).expectNone()
      assert.isTrue(s.model.collapsed)
      // On medium screens the same button drives the drawer, and nothing is saved.
      s.send(ArtifactPageMessage.MeasuredLayout({ layout: "medium" }))
        .send(ArtifactPageMessage.ClickedSidebar())
        .expectNone()
      assert.isTrue(s.model.drawer)
      assert.isTrue(s.model.collapsed)
    }))

  it.effect("story: Ask and Reply in the conversation open a collapsed column; a new agent message does not", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan", theme: "light" })
      s.loaded("state", view)
        .loaded("file", markdown)
        .send(ArtifactPageMessage.RestoredSidebar({ collapsed: true }))
      // The agent answers while the column is collapsed: it stays collapsed, the toggle counts it.
      const answered: ArtifactView = {
        ...view,
        threads: [{ ...chat, messages: [{ id: "ms_9", author: "agent:q3", body: "done", at }] }]
      }
      s.loaded("state", answered)
      assert.isTrue(s.model.collapsed)
      assert.strictEqual(s.model.seen, 0)
      s.send(ArtifactPageMessage.SelectedText({ target: selection }))
        .send(ArtifactPageMessage.ClickedAskSelection())
        .expectExact(SaveSidebar.make({ collapsed: false }), FocusChat)
        .resolve(SaveSidebar, Component.noop)
        .resolve(FocusChat, { found: true })
      assert.isFalse(s.model.collapsed)
      assert.strictEqual(s.model.seen, 1)
      s.send(ArtifactPageMessage.ClickedSidebar()).resolve(SaveSidebar, Component.noop)
      assert.isTrue(s.model.collapsed)
      s.send(ArtifactPageMessage.ClickedMarker({ threadId: "th_1", rect: selection.rect }))
        .send(ArtifactPageMessage.ClickedReplyInConversation({ threadId: "th_1" }))
        .expectExact(SaveSidebar.make({ collapsed: false }), RevealCard.make({ threadId: "th_1" }))
        .resolve(SaveSidebar, Component.noop)
        .resolve(RevealCard, Component.noop)
      assert.isFalse(s.model.collapsed)
    }))

  it.effect("scene: a chart is drawn again when the theme changes", () =>
    Effect.gen(function*() {
      const spec = JSON.stringify({ data: { values: [{ month: "Mar", revenue: 120 }] }, mark: "bar" })
      const chart: ArtifactView = { ...view, artifact: { ...artifact, kind: "chart", slug: "revenue" } }
      const drawn = (dark: boolean) => RenderChart({ spec, marks: [], active: null, commentMode: false, dark })
      const s = yield* HtmlScene.make(ArtifactPageNoDeps, { slug: "revenue", theme: "light" })
      s.loaded("state", chart)
        .loaded("file", spec)
        .mounted(WatchLayout, "wide")
        .mounted(RestoreSidebar, false)
        .expectMount(ResizeColumn())
        .expectMount(drawn(false))
        .props({ slug: "revenue", theme: "dark" })
        .expectMount(drawn(true))
        .props({ slug: "revenue", theme: "light" })
        .expectMount(drawn(false))
    }))

  it.effect("scene: in a doc's figures, comment mode labels a chart mark and a diagram node; a pick comments on the node", () =>
    Effect.gen(function*() {
      const dashboard = "---\nlayout: dashboard\n---\n# Ops\n\n## Numbers\n\n```vega-lite\n{}\n```\n\n## Architecture\n\n```mermaid\nflowchart LR\n  auth[Auth service]\n```\n"
      const drawn = (commentMode: boolean, dark: boolean) =>
        RenderDoc({ markdown: dashboard, marks: [], active: null, commentMode, dark })
      const bar: Target = {
        anchor: {
          type: "embed",
          embed: "vega-lite",
          headingPath: ["Ops", "Numbers"],
          index: 0,
          inner: { point: { x: 0.8, y: 0.3 }, mark: "bar", datum: { month: "Mar", revenue: 120 } }
        },
        label: "Bar month=Mar, revenue=120",
        rect: { x: 300, y: 200, width: 40, height: 120 }
      }
      const node: Target = {
        anchor: {
          type: "embed",
          embed: "mermaid",
          headingPath: ["Ops", "Architecture"],
          index: 0,
          inner: { element: "node", nodeId: "auth", label: "Auth service", point: { x: 0.5, y: 0.5 } }
        },
        label: "Node 'Auth service'",
        rect: { x: 80, y: 500, width: 120, height: 40 }
      }
      const s = yield* HtmlScene.make(ArtifactPageNoDeps, { slug: "q3-plan", theme: "light" })
      s.loaded("state", view)
        .loaded("file", dashboard)
        .mounted(WatchLayout, "wide")
        .mounted(RestoreSidebar, false)
        .expectMount(ResizeColumn())
        .expectMount(drawn(false, false))
        // The figures follow the app's theme: the doc's mount gets it.
        .props({ slug: "q3-plan", theme: "dark" })
        .expectMount(drawn(false, true))
        .click(HtmlLocator.role("button", { name: "Comment" }))
        .expectMount(drawn(true, true))
        .mounted(RenderDoc, { _tag: "Hovered", target: bar })
        .expect(HtmlLocator.role("status")).toHaveText("Bar month=Mar, revenue=120")
        .expectMount(Float({ anchor: bar.rect, side: "cover", sheet: false }))
        .expectMount(Float({ anchor: bar.rect, side: "top", sheet: false }))
        .mounted(RenderDoc, { _tag: "Hovered", target: node })
        .expect(HtmlLocator.role("status")).toHaveText("Node 'Auth service'")
        .expectMount(Float({ anchor: node.rect, side: "cover", sheet: false }))
        .expectMount(Float({ anchor: node.rect, side: "top", sheet: false }))
        .mounted(RenderDoc, { _tag: "Picked", target: node })
        .expectExact(FocusComment)
        .resolve(FocusComment, { found: true })
        .expect(Locator.text("Node 'Auth service'")).toExist()
        .expectMount(Float({ anchor: node.rect, side: "bottom", sheet: true }))
        .type(HtmlLocator.role("textbox", { name: "Comment" }), "shared DB?")
        .submit(HtmlLocator.role("textbox", { name: "Comment" }))
        .expectExact(CreateThread.make({ artifactId: "ar_1", version: 2, anchor: node.anchor, body: "shared DB?", send: false }))
        .resolve(CreateThread, ArtifactPageMessage.SucceededCreateThread({ threadId: "th_1" }))
        .expect(HtmlLocator.role("form", { name: "New comment" })).toBeAbsent()
    }))

  it.effect("story: versions step back and forward, and the latest follows the head", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan", theme: "light" })
      s.loaded("state", view).loaded("file", markdown).send(ArtifactPageMessage.ClickedPreviousVersion())
      assert.strictEqual(s.model.version, 1)
      s.loaded("file", "# v1\n").send(ArtifactPageMessage.ClickedNextVersion())
      assert.strictEqual(s.model.version, null)
      s.loaded("file", markdown)
    }))
})

// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { Artifact, Thread } from "../../../../shared/src/Domain.ts"
import type { Target } from "../../domain/Selection.ts"
import { Float } from "../../float/Float.ts"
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

const doc = (commentMode: boolean) => RenderDoc({ markdown, marks: [], active: null, commentMode })

/** The page loaded on the head version, its mounts acknowledged. */
const loaded = Effect.gen(function*() {
  const s = yield* HtmlScene.make(ArtifactPageNoDeps, { slug: "q3-plan" })
  s.loaded("state", view)
    .loaded("file", markdown)
    .mounted(WatchLayout, "wide")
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
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan" })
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
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan" })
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

  it.effect("story: versions step back and forward, and the latest follows the head", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan" })
      s.loaded("state", view).loaded("file", markdown).send(ArtifactPageMessage.ClickedPreviousVersion())
      assert.strictEqual(s.model.version, 1)
      s.loaded("file", "# v1\n").send(ArtifactPageMessage.ClickedNextVersion())
      assert.strictEqual(s.model.version, null)
      s.loaded("file", markdown)
    }))
})

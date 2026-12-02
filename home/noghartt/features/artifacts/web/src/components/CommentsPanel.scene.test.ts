// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { Thread } from "../../../shared/src/Domain.ts"
import { CommentsPanelEvents, CommentsPanelMessage, CommentsPanelNoDeps, SendThreads } from "./CommentsPanel.ts"

const at = "2026-01-01T00:00:00.000Z"
const thread = (id: string, delivery: Thread["delivery"], body: string): Thread => ({
  id,
  kind: "comment",
  version: 1,
  anchor: { exact: body },
  where: `the text '${body}'`,
  state: "open",
  delivery,
  createdAt: at,
  messages: [{ id: `ms_${id}`, author: "owner", body, at, delivery }]
})

const unsent = thread("th_1", null, "source?")
const delivered = thread("th_2", { id: "dl_1", state: "delivered", at }, "which quarter?")

describe("CommentsPanel", () => {
  it.effect("scene: sends the unsent open comments with a note", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(CommentsPanelNoDeps, {
        artifactId: "ar_1",
        threads: [unsent, delivered],
        linked: true,
        active: null
      })
      s.expect(Locator.text("not sent")).toExist()
        .expect(Locator.text("delivered")).toExist()
        .type(HtmlLocator.role("textbox", { name: "Note to the agent" }), "first pass")
        .click(HtmlLocator.role("button", { name: "Send 1 comment" }))
        .expectExact(SendThreads.make({ artifactId: "ar_1", threadIds: ["th_1"], note: "first pass" }))
        .resolve(SendThreads, CommentsPanelMessage.SucceededSendThreads())
        .expect(HtmlLocator.role("textbox", { name: "Note to the agent" })).toHaveValue("")
    }))

  it.effect("scene: clicking a thread focuses it in the page", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(CommentsPanelNoDeps, {
        artifactId: "ar_1",
        threads: [delivered],
        linked: false,
        active: null
      })
      s.expect(HtmlLocator.role("button", { name: /Send/ })).toBeAbsent()
        .click(HtmlLocator.role("button", { name: /which quarter/ }))
        .emitted(CommentsPanelEvents.Focused({ threadId: "th_2" }))
    }))
})

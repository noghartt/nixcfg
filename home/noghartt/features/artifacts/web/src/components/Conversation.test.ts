// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { Thread } from "../../../shared/src/Domain.ts"
import { ConversationEvents, ConversationNoDeps, streamItems } from "./Conversation.ts"
import { RenderProse } from "./Prose.ts"

const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`

const chat: Thread = {
  id: "th_chat",
  kind: "chat",
  version: null,
  anchor: null,
  where: null,
  state: "open",
  delivery: null,
  createdAt: at(0),
  messages: [
    { id: "ms_1", author: "owner", body: "Tighten the intro?", at: at(1), delivery: { id: "dl_1", state: "delivered", at: at(1) } },
    { id: "ms_2", author: "agent:q3", body: "Done in **v2**.", at: at(4) }
  ]
}

const comment = (id: string, minute: number, state: "open" | "resolved", body: string): Thread => ({
  id,
  kind: "comment",
  version: 1,
  anchor: { type: "text", exact: body, headingPath: ["Q3 plan", "Intro"] },
  where: null,
  state,
  delivery: null,
  createdAt: at(minute),
  messages: [{ id: `ms_${id}`, author: "owner", body: `${body}?`, at: at(minute), delivery: null }]
})

const open = comment("th_open", 2, "open", "Revenue grows 40%")
const resolved = comment("th_done", 3, "resolved", "churn")
const threads = [chat, open, resolved]

describe("Conversation", () => {
  it("interleaves chat and comment cards by time, per filter", () => {
    const ids = (filter: Parameters<typeof streamItems>[1]) =>
      streamItems(threads, filter).map((item) => item.message?.id ?? item.thread!.id)
    assert.deepStrictEqual(ids("all"), ["ms_1", "th_open", "th_done", "ms_2"])
    assert.deepStrictEqual(ids("comments"), ["th_open", "th_done"])
    assert.deepStrictEqual(ids("open"), ["th_open"])
    assert.deepStrictEqual(ids("resolved"), ["th_done"])
  })

  it.effect("scene: the filter chips narrow the stream; a card's anchor reveals it in the artifact", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(ConversationNoDeps, {
        artifactId: "ar_1",
        kind: "doc",
        threads,
        numbers: { th_open: 1, th_done: 2 },
        linked: true,
        active: null
      })
      const card = (label: RegExp) => HtmlLocator.role("button", { name: label })
      s.expectMount(RenderProse({ markdown: "Done in **v2**." }))
        .expect(Locator.text("Tighten the intro?")).toExist()
        .expect(card(/Revenue grows 40%/)).toExist()
        .expect(card(/churn/)).toExist()
        .expect(HtmlLocator.role("button", { name: "All" })).toHaveAttributes({ "aria-pressed": "true" })
        .click(HtmlLocator.role("button", { name: "Open" }))
        .expect(HtmlLocator.role("button", { name: "Open" })).toHaveAttributes({ "aria-pressed": "true" })
        .expect(Locator.text("Tighten the intro?")).toBeAbsent()
        .expect(card(/churn/)).toBeAbsent()
        .expect(card(/Revenue grows 40%/)).toExist()
        .click(HtmlLocator.role("button", { name: "Resolved" }))
        .expect(card(/Revenue grows 40%/)).toBeAbsent()
        .expect(card(/churn/)).toExist()
        .click(HtmlLocator.role("button", { name: "Comments" }))
        .expect(card(/Revenue grows 40%/)).toExist()
        .expect(card(/churn/)).toExist()
        .click(card(/Revenue grows 40%/))
        .emitted(ConversationEvents.Revealed({ threadId: "th_open" }))
        .expect(Locator.text("1 comment not sent")).toExist()
    }))
})

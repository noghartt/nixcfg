// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { ChatPanelMessage, ChatPanelNoDeps, PostChat } from "./ChatPanel.ts"

const message = HtmlLocator.role("textbox", { name: "Message" })
const anchor = { exact: "Revenue grows 40%" }

describe("ChatPanel", () => {
  it.effect("scene: sends the message as a steer with the selection attached", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(ChatPanelNoDeps, {
        artifactId: "ar_1",
        thread: null,
        selection: { anchor, label: "the text 'Revenue grows 40%'", spot: { x: 0, y: 0 } },
        version: 3,
        linked: true
      })
      s.expect(HtmlLocator.role("checkbox", { name: "attach the text 'Revenue grows 40%'" })).toBeChecked()
        .type(message, "make this bigger")
        .click(HtmlLocator.role("checkbox", { name: "interrupt" }))
        .click(HtmlLocator.role("button", { name: "Send" }))
        .expectExact(PostChat.make({ artifactId: "ar_1", body: "make this bigger", steer: true, context: { version: 3, anchor } }))
        .resolve(PostChat, ChatPanelMessage.SucceededPostChat())
        .expect(message).toHaveValue("")
        .expect(HtmlLocator.role("checkbox", { name: "interrupt" })).toBeChecked(false)
    }))

  it.effect("scene: without the attachment the context is left out", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(ChatPanelNoDeps, {
        artifactId: "ar_1",
        thread: null,
        selection: { anchor, label: "the text 'Revenue grows 40%'", spot: { x: 0, y: 0 } },
        version: 1,
        linked: true
      })
      s.click(HtmlLocator.role("checkbox", { name: "attach the text 'Revenue grows 40%'" }))
        .type(message, "hello")
        .click(HtmlLocator.role("button", { name: "Send" }))
        .expectExact(PostChat.make({ artifactId: "ar_1", body: "hello", steer: false, context: null }))
        .resolve(PostChat, ChatPanelMessage.FailedPostChat({ reason: "the server is down" }))
        .expect(HtmlLocator.role("alert")).toHaveText("the server is down")
        .expect(message).toHaveValue("hello")
    }))
})

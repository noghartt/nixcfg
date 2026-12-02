import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { linkedDoc, openEvents, startServer } from "./support.ts"

const promise = <A>(f: () => Promise<A>) => Effect.promise(f)

describe("events", () => {
  it.live("the artifact stream sends message, thread, delivery and agent events", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const events = yield* promise(() => openEvents(server.origin, `/api/artifacts/${artifact.id}/events`, server.cookie))
      yield* Effect.addFinalizer(() => Effect.sync(events.close))
      assert.strictEqual(events.status, 200)
      assert.match(events.headers.get("content-type") ?? "", /^text\/event-stream/)
      yield* promise(() => events.next("ready"))

      const chat = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "hello" }))
      const message = JSON.parse((yield* promise(() => events.next("message"))).data)
      assert.strictEqual(message.message.id, chat.json.message.id)
      assert.strictEqual(message.message.body, "hello")
      const queued = JSON.parse((yield* promise(() => events.next("delivery"))).data)
      assert.deepStrictEqual(queued.delivery, {
        id: chat.json.delivery.id,
        state: "queued",
        threadIds: [message.threadId],
        messageIds: [chat.json.message.id]
      })

      yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, { activity: "working" }))
      assert.strictEqual(JSON.parse((yield* promise(() => events.next("delivery"))).data).delivery.state, "leased")
      assert.strictEqual(JSON.parse((yield* promise(() => events.next("agent"))).data).link.agent.activity, "working")

      yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/threads`, { anchor: { exact: "Revenue" }, body: "?" })
      )
      assert.strictEqual(JSON.parse((yield* promise(() => events.next("thread"))).data).thread.kind, "comment")

      yield* promise(() =>
        server.agent("POST", `/api/artifacts/${artifact.id}/versions`, { baseVersion: 1, files: { "index.md": "# v2\n" } })
      )
      assert.strictEqual(JSON.parse((yield* promise(() => events.next("version"))).data).version.number, 2)
    }))

  it.live("the global stream sends artifact events", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const events = yield* promise(() => openEvents(server.origin, "/api/events", server.cookie))
      yield* Effect.addFinalizer(() => Effect.sync(events.close))
      yield* promise(() => events.next("ready"))
      yield* promise(() => server.agent("POST", "/api/artifacts", { kind: "doc", title: "News", files: { "index.md": "# n\n" } }))
      assert.strictEqual(JSON.parse((yield* promise(() => events.next("artifact"))).data).artifact.slug, "news")
      assert.strictEqual((yield* promise(() => server.human("GET", "/api/artifacts/missing/events"))).status, 404)
    }))
})

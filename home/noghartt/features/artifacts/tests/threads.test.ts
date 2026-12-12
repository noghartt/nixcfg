import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { linkedDoc, startServer } from "./support.ts"

const promise = <A>(f: () => Promise<A>) => Effect.promise(f)

const anchor = (exact: string) => ({ exact, prefix: "", suffix: "", headingPath: ["Q3 plan", "Intro"] })

describe("threads, send and chat", () => {
  it.live("human chat queues a delivery with the selection; agent chat only posts", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const human = yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/chat`, {
          body: "make this bigger",
          steer: true,
          context: { version: 1, anchor: anchor("Revenue grows 40%") }
        })
      )
      assert.strictEqual(human.status, 201)
      assert.strictEqual(human.json.message.author, "owner")
      assert.strictEqual(human.json.message.delivery.state, "queued")
      assert.deepStrictEqual(human.json.message.context, { version: 1, anchor: anchor("Revenue grows 40%") })
      assert.strictEqual(human.json.delivery.steer, true)
      assert.deepStrictEqual(human.json.delivery.items, [{
        type: "chat",
        messageId: human.json.message.id,
        body: "make this bigger",
        author: "owner",
        where: "selection: under the heading 'Q3 plan › Intro', the text 'Revenue grows 40%'",
        quote: "Revenue grows 40%"
      }])
      const agent = yield* promise(() => server.agent("POST", `/api/artifacts/${artifact.id}/chat`, { body: "done" }))
      assert.strictEqual(agent.status, 201)
      assert.isUndefined(agent.json.delivery)
      assert.notProperty(agent.json.message, "delivery")
      const first = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      yield* promise(() => server.agent("POST", `/api/deliveries/${first.json.delivery.id}/delivered`, {}))
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))).status, 204)
      const threads = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}/threads`))
      const chat = threads.json.threads.filter((thread: { kind: string }) => thread.kind === "chat")
      assert.strictEqual(chat.length, 1)
      assert.deepStrictEqual(chat[0].messages.map((message: { body: string }) => message.body), ["make this bigger", "done"])
    }))

  it.live("chat on an unlinked artifact posts without a delivery", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      yield* promise(() => server.agent("POST", "/api/artifacts", { kind: "doc", title: "Solo", files: { "index.md": "# x\n" } }))
      const reply = yield* promise(() => server.human("POST", "/api/artifacts/solo/chat", { body: "anyone?" }))
      assert.strictEqual(reply.status, 201)
      assert.isUndefined(reply.json.delivery)
      assert.strictEqual(reply.json.message.delivery, null)
    }))

  it.live("comments: create, send a batch with a note, reply, resolve", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const create = (exact: string, body: string) =>
        promise(() =>
          server.human("POST", `/api/artifacts/${artifact.id}/threads`, { version: 1, anchor: anchor(exact), body })
        )
      const one = yield* create("Revenue grows 40%", "source?")
      const two = yield* create("this quarter", "which quarter?")
      assert.strictEqual(one.status, 201)
      const thread = one.json.thread
      assert.match(thread.id, /^th_/)
      assert.strictEqual(thread.kind, "comment")
      assert.strictEqual(thread.version, 1)
      assert.strictEqual(thread.state, "open")
      assert.strictEqual(thread.where, "under the heading 'Q3 plan › Intro', the text 'Revenue grows 40%'")
      assert.strictEqual(thread.delivery, null)
      assert.deepStrictEqual(thread.messages.map((message: { author: string; body: string }) => [message.author, message.body]), [["owner", "source?"]])
      assert.strictEqual(thread.messages[0].delivery, null)
      // Nothing was sent yet.
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))).status, 204)

      const sent = yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/send`, {
          threadIds: [thread.id, two.json.thread.id],
          note: "two questions on the plan"
        })
      )
      assert.strictEqual(sent.status, 201)
      const delivery = sent.json.delivery
      assert.strictEqual(delivery.note, "two questions on the plan")
      assert.deepStrictEqual(delivery.items, [
        {
          type: "comment",
          threadId: thread.id,
          version: 1,
          where: "under the heading 'Q3 plan › Intro', the text 'Revenue grows 40%'",
          quote: "Revenue grows 40%",
          body: "source?",
          author: "owner"
        },
        {
          type: "comment",
          threadId: two.json.thread.id,
          version: 1,
          where: "under the heading 'Q3 plan › Intro', the text 'this quarter'",
          quote: "this quarter",
          body: "which quarter?",
          author: "owner"
        }
      ])
      const claimed = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      assert.deepStrictEqual(claimed.json.delivery, delivery)

      const reply = yield* promise(() => server.agent("POST", `/api/threads/${thread.id}/messages`, { body: "the Q2 report" }))
      assert.strictEqual(reply.status, 201)
      assert.strictEqual(reply.json.message.author, "agent:fix-login")
      const resolved = yield* promise(() => server.agent("PATCH", `/api/threads/${thread.id}`, { state: "resolved" }))
      assert.strictEqual(resolved.status, 200)
      assert.strictEqual(resolved.json.thread.state, "resolved")
      assert.strictEqual(resolved.json.thread.messages.length, 2)
      const reopened = yield* promise(() => server.human("PATCH", `/api/threads/${thread.id}`, { state: "open" }))
      assert.strictEqual(reopened.json.thread.state, "open")
      // A human reply makes the thread unsent again; the next send carries only that reply.
      yield* promise(() => server.human("POST", `/api/threads/${thread.id}/messages`, { body: "link it please" }))
      const again = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/send`, { threadIds: [thread.id] }))
      assert.strictEqual(again.json.delivery.items[0].body, "link it please")
      assert.notProperty(again.json.delivery, "note")
    }))

  it.live("send is for people, and does not send a thread that is already on its way", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const thread = (yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/threads`, { anchor: anchor("Revenue grows 40%"), body: "source?" })
      )).json.thread
      const byAgent = yield* promise(() => server.agent("POST", `/api/artifacts/${artifact.id}/send`, { threadIds: [thread.id] }))
      assert.strictEqual(byAgent.status, 403)
      const first = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/send`, { threadIds: [thread.id] }))
      assert.strictEqual(first.status, 201)
      const twice = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/send`, { threadIds: [thread.id] }))
      assert.strictEqual(twice.status, 400)
      assert.match(twice.json.error, /already on their way/)
      // A reply since is new: only the reply goes.
      yield* promise(() => server.human("POST", `/api/threads/${thread.id}/messages`, { body: "and the date?" }))
      const reply = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/send`, { threadIds: [thread.id] }))
      assert.strictEqual(reply.status, 201)
      assert.strictEqual(reply.json.delivery.items[0].body, "and the date?")
      // Once delivered, sending it again is an explicit re-send.
      for (const id of [first.json.delivery.id, reply.json.delivery.id]) {
        yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
        yield* promise(() => server.agent("POST", `/api/deliveries/${id}/delivered`, {}))
      }
      const resend = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/send`, { threadIds: [thread.id] }))
      assert.strictEqual(resend.status, 201)
      assert.strictEqual(resend.json.delivery.items[0].body, "and the date?")
    }))

  it.live("send without a link is 409; bad thread ids and anchors are 400", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      yield* promise(() => server.agent("POST", "/api/artifacts", { kind: "doc", title: "Solo", files: { "index.md": "# x\n" } }))
      const thread = yield* promise(() =>
        server.human("POST", "/api/artifacts/solo/threads", { anchor: anchor("x"), body: "hm", send: true })
      )
      assert.strictEqual(thread.status, 201)
      assert.strictEqual(thread.json.thread.delivery, null)
      const send = yield* promise(() => server.human("POST", "/api/artifacts/solo/send", { threadIds: [thread.json.thread.id] }))
      assert.strictEqual(send.status, 409)
      assert.isString(send.json.error)
      assert.strictEqual((yield* promise(() => server.human("POST", "/api/artifacts/solo/send", { threadIds: ["th_nope"] }))).status, 400)
      const badAnchor = yield* promise(() => server.human("POST", "/api/artifacts/solo/threads", { anchor: { point: { x: 0.5, y: 0.5 } }, body: "x" }))
      assert.strictEqual(badAnchor.status, 400)
      const badVersion = yield* promise(() => server.human("POST", "/api/artifacts/solo/threads", { version: 9, anchor: anchor("x"), body: "x" }))
      assert.strictEqual(badVersion.status, 400)
      const empty = yield* promise(() => server.human("POST", "/api/artifacts/solo/threads", { anchor: anchor("x"), body: "  " }))
      assert.strictEqual(empty.status, 400)
    }))

  it.live("doc element anchors (comment mode) reach the session described; legacy text anchors still work", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const element = {
        type: "element",
        tag: "td",
        role: "table cell",
        text: "$120k",
        headingPath: ["Q3 plan", "Numbers"],
        index: 7,
        row: 4,
        column: "Revenue"
      }
      const created = yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/threads`, { anchor: element, body: "Is March final?", send: true })
      )
      assert.strictEqual(created.status, 201)
      assert.deepStrictEqual(created.json.thread.anchor, element)
      assert.strictEqual(created.json.thread.where, "the table cell (row 4, 'Revenue') under 'Q3 plan › Numbers': '$120k'")
      const claimed = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      assert.deepInclude(claimed.json.delivery.items[0], {
        where: "the table cell (row 4, 'Revenue') under 'Q3 plan › Numbers': '$120k'",
        quote: "$120k"
      })
      const legacy = yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/threads`, { anchor: { exact: "Revenue grows 40%" }, body: "?" })
      )
      assert.strictEqual(legacy.json.thread.where, "the text 'Revenue grows 40%'")
      const bad = yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/threads`, { anchor: { ...element, role: "sidebar" }, body: "?" })
      )
      assert.strictEqual(bad.status, 400)
      const list = yield* promise(() => server.human("GET", "/api/artifacts"))
      assert.strictEqual(list.json.artifacts[0].openComments, 2)
    }))

  it.live("diagram and chart anchors are described for the session", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      yield* promise(() =>
        server.agent("POST", "/api/artifacts", { kind: "diagram", title: "Flow", files: { "diagram.mmd": "flowchart LR\n A-->B\n" } })
      )
      const node = yield* promise(() =>
        server.human("POST", "/api/artifacts/flow/threads", {
          anchor: { nodeId: "A", label: "Auth service", point: { x: 0.4, y: 0.62 } },
          body: "split this"
        })
      )
      assert.strictEqual(node.json.thread.where, "the node 'Auth service' (id A)")
      const spec = { data: { values: [{ month: "Mar", revenue: 120 }] }, mark: "bar" }
      yield* promise(() =>
        server.agent("POST", "/api/artifacts", { kind: "chart", title: "Revenue", files: { "chart.vl.json": JSON.stringify(spec) } })
      )
      const mark = yield* promise(() =>
        server.human("POST", "/api/artifacts/revenue/threads", {
          anchor: { point: { x: 0.2, y: 0.3 }, datum: { month: "Mar", revenue: 120 } },
          body: "too high"
        })
      )
      assert.strictEqual(mark.json.thread.where, "the mark where month=Mar, revenue=120")
      const outside = yield* promise(() =>
        server.human("POST", "/api/artifacts/revenue/threads", { anchor: { point: { x: 1.5, y: 0 } }, body: "x" })
      )
      assert.strictEqual(outside.status, 400)
    }))
})

// The pi-durable bridge's side of Protocol v0, over real HTTP: register, claim
// long-polls, acks, redelivery after a restart, and authorship. pi-durable
// cannot import this package, so this test is what holds the two together.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { linkedDoc, makeClock, sleep, startServer } from "./support.ts"

const promise = <A>(f: () => Promise<A>) => Effect.promise(f)

describe("bridge contract", () => {
  it.live("register upserts on host + sessionId", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const body = { host: "palantir", sessionId: "s-1", sessionName: "one", cwd: "/a", harness: "pi-durable" }
      const first = yield* promise(() => server.agent("POST", "/api/agents", body))
      assert.strictEqual(first.status, 200)
      assert.match(first.json.agentId, /^ag_/)
      const again = yield* promise(() => server.agent("POST", "/api/agents", { ...body, sessionName: "renamed" }))
      assert.strictEqual(again.json.agentId, first.json.agentId)
      const other = yield* promise(() => server.agent("POST", "/api/agents", { ...body, host: "mellon" }))
      assert.notStrictEqual(other.json.agentId, first.json.agentId)
      const list = yield* promise(() => server.agent("GET", "/api/agents"))
      const agent = list.json.agents.find((entry: { id: string }) => entry.id === first.json.agentId)
      assert.strictEqual(agent.sessionName, "renamed")
      assert.strictEqual(agent.online, true)
    }))

  it.live("a waiting claim wakes as soon as a delivery is queued", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const started = Date.now()
      const claim = server.agent("POST", `/api/agents/${agentId}/claims?wait=20`, { activity: "idle" })
      yield* promise(() => sleep(200))
      const chat = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "make the intro shorter" }))
      assert.strictEqual(chat.status, 201)
      const claimed = yield* promise(() => claim)
      assert.strictEqual(claimed.status, 200)
      assert.isBelow(Date.now() - started, 5000)
      const delivery = claimed.json.delivery
      assert.strictEqual(delivery.id, chat.json.delivery.id)
      assert.strictEqual(delivery.agentId, agentId)
      assert.strictEqual(delivery.conversation, null)
      assert.strictEqual(delivery.steer, false)
      assert.deepStrictEqual(delivery.artifact, {
        id: artifact.id,
        slug: artifact.slug,
        kind: "doc",
        title: "Q3 plan",
        version: 1,
        url: `${server.origin}/a/${artifact.slug}`
      })
      assert.deepStrictEqual(delivery.items, [
        { type: "chat", messageId: chat.json.message.id, body: "make the intro shorter", author: "owner" }
      ])
    }))

  it.live("a claim with nothing queued answers 204 after wait; without wait at once", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId } = yield* promise(() => linkedDoc(server))
      const started = Date.now()
      const waited = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims?wait=1`, {}))
      assert.strictEqual(waited.status, 204)
      assert.isAtLeast(Date.now() - started, 900)
      const immediate = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`))
      assert.strictEqual(immediate.status, 204)
    }))

  it.live("an unknown agent gets 404, so the bridge registers again", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const reply = yield* promise(() => server.agent("POST", "/api/agents/ag_missing/claims?wait=0", {}))
      assert.strictEqual(reply.status, 404)
    }))

  it.live("a restarted bridge gets its leased delivery again; an expired lease requeues", () =>
    Effect.gen(function*() {
      const clock = makeClock()
      const server = yield* startServer({ clock })
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const queued = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "hi" }))
      const first = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims?wait=0`, {}))
      assert.strictEqual(first.json.delivery.id, queued.json.delivery.id)
      // The process died before acking; the new one registers (same session) and claims.
      const again = yield* promise(() =>
        server.agent("POST", "/api/agents", { host: "palantir", sessionId: "session-1", sessionName: "fix-login", cwd: "/work" })
      )
      assert.strictEqual(again.json.agentId, agentId)
      const resumed = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims?wait=0`))
      assert.strictEqual(resumed.json.delivery.id, queued.json.delivery.id)
      let threads = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}/threads`))
      assert.strictEqual(threads.json.threads[0].delivery.state, "leased")
      // Nobody claims for longer than the lease: it goes back to the queue, then out again.
      clock.advance(121_000)
      threads = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}/threads`))
      assert.strictEqual(threads.json.threads[0].delivery.state, "queued")
      const reclaimed = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims?wait=0`, {}))
      assert.strictEqual(reclaimed.json.delivery.id, queued.json.delivery.id)
    }))

  it.live("one lease per agent: the next delivery waits for the ack; FIFO", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const a = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "first" }))
      const b = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "second" }))
      const one = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      assert.strictEqual(one.json.delivery.id, a.json.delivery.id)
      const still = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      assert.strictEqual(still.json.delivery.id, a.json.delivery.id)
      const acked = yield* promise(() => server.agent("POST", `/api/deliveries/${a.json.delivery.id}/delivered`, {}))
      assert.strictEqual(acked.status, 204)
      const two = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      assert.strictEqual(two.json.delivery.id, b.json.delivery.id)
    }))

  it.live("a newer claim ends an older waiting one with 204", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId } = yield* promise(() => linkedDoc(server))
      const older = server.agent("POST", `/api/agents/${agentId}/claims?wait=20`, {})
      yield* promise(() => sleep(200))
      const newer = server.agent("POST", `/api/agents/${agentId}/claims?wait=1`, {})
      const ended = yield* promise(() => older)
      assert.strictEqual(ended.status, 204)
      assert.strictEqual((yield* promise(() => newer)).status, 204)
    }))

  it.live("delivered is idempotent and shows on the thread", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const chat = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "hello" }))
      const id = chat.json.delivery.id
      yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/deliveries/${id}/delivered`, {}))).status, 204)
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/deliveries/${id}/delivered`))).status, 204)
      const threads = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}/threads`))
      const chatThread = threads.json.threads.find((thread: { kind: string }) => thread.kind === "chat")
      assert.strictEqual(chatThread.delivery.state, "delivered")
      assert.strictEqual(chatThread.messages[0].delivery.state, "delivered")
      const after = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      assert.strictEqual(after.status, 204)
      assert.strictEqual((yield* promise(() => server.agent("POST", "/api/deliveries/dl_missing/delivered", {}))).status, 404)
    }))

  it.live("failed returns the items to the human with the reason", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const thread = yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/threads`, {
          version: 1,
          anchor: { exact: "Revenue grows 40%", prefix: "", suffix: " this quarter.", headingPath: ["Q3 plan", "Intro"] },
          body: "source?",
          send: true
        })
      )
      assert.strictEqual(thread.status, 201)
      assert.strictEqual(thread.json.thread.delivery.state, "queued")
      const claimed = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      const id = claimed.json.delivery.id
      const failed = yield* promise(() => server.raw("POST", `/api/deliveries/${id}/failed`, {
        body: JSON.stringify({ reason: "session closed" }),
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }
      }))
      assert.strictEqual(failed.status, 204)
      const threads = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}/threads`))
      const comment = threads.json.threads.find((entry: { id: string }) => entry.id === thread.json.thread.id)
      assert.deepStrictEqual(
        { state: comment.delivery.state, reason: comment.delivery.reason },
        { state: "failed", reason: "session closed" }
      )
      assert.strictEqual(comment.messages[0].delivery.state, "failed")
      // A failed delivery is not claimed again; sending the thread again queues a new one.
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))).status, 204)
      const resent = yield* promise(() =>
        server.human("POST", `/api/artifacts/${artifact.id}/send`, { threadIds: [thread.json.thread.id] })
      )
      assert.strictEqual(resent.status, 201)
      assert.strictEqual(resent.json.delivery.items[0].body, "source?")
    }))

  it.live("DELETE marks the agent offline", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      assert.strictEqual((yield* promise(() => server.agent("DELETE", `/api/agents/${agentId}`))).status, 204)
      const got = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.slug}`))
      assert.deepStrictEqual(got.json.link.agent, {
        sessionName: "fix-login",
        sessionId: "session-1",
        host: "palantir",
        online: false,
        activity: null
      })
    }))

  it.live("claims report activity and keep the agent online", () =>
    Effect.gen(function*() {
      const clock = makeClock()
      const server = yield* startServer({ clock })
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, { activity: "working" }))
      let got = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.slug}`))
      assert.deepStrictEqual(got.json.link.agent, {
        sessionName: "fix-login",
        sessionId: "session-1",
        host: "palantir",
        online: true,
        activity: "working"
      })
      clock.advance(61_000)
      got = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.slug}`))
      assert.strictEqual(got.json.link.agent.online, false)
    }))

  it.live("X-Artifacts-Agent names the author; without it the linked agent is", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const other = yield* promise(() =>
        server.agent("POST", "/api/agents", { host: "mellon", sessionId: "s-9", sessionName: "reviewer", cwd: "/w" })
      )
      const named = yield* promise(() =>
        server.agent("POST", `/api/artifacts/${artifact.id}/chat`, { body: "on it" }, { "x-artifacts-agent": other.json.agentId })
      )
      assert.strictEqual(named.status, 201)
      assert.strictEqual(named.json.message.author, "agent:reviewer")
      assert.isUndefined(named.json.delivery)
      const fallback = yield* promise(() => server.agent("POST", `/api/artifacts/${artifact.id}/chat`, { body: "done" }))
      assert.strictEqual(fallback.json.message.author, "agent:fix-login")
      const created = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}`))
      assert.strictEqual(created.json.artifact.createdBy, "agent:fix-login")
      // An agent's chat only posts: nothing is queued for the session.
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))).status, 204)
    }))

  it.live("an unnamed session is named by its short id and host until it gets a name", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const sessionId = "1796171406415-e88ff038-2dbe-4d9e-96cd-1e78f4bb186c"
      const register = (sessionName: string | null) =>
        promise(() => server.agent("POST", "/api/agents", { host: "palantir", sessionId, sessionName, cwd: "/w" }))
      const agentId = (yield* register(null)).json.agentId
      assert.strictEqual((yield* register("")).json.agentId, agentId)
      const published = yield* promise(() =>
        server.agent("POST", "/api/artifacts", {
          kind: "doc",
          title: "Notes",
          files: { "index.md": "# n\n" },
          link: { agentId, conversation: null }
        }, { "x-artifacts-agent": agentId })
      )
      assert.strictEqual(published.json.artifact.createdBy, "agent:e88ff038@palantir")
      assert.deepInclude(published.json.artifact.link.agent, { sessionName: null, sessionId, host: "palantir" })
      // /name re-registers with the name; an empty name later does not erase it.
      yield* register("fix-login")
      yield* register("")
      const chat = yield* promise(() => server.agent("POST", "/api/artifacts/notes/chat", { body: "hi" }))
      assert.strictEqual(chat.json.message.author, "agent:fix-login")
    }))

  it.live("a relink during a lease: the expired lease goes to the new session, a late ack is harmless", () =>
    Effect.gen(function*() {
      const clock = makeClock()
      const server = yield* startServer({ clock })
      const { agentId: a, artifact } = yield* promise(() => linkedDoc(server))
      const b = (yield* promise(() =>
        server.agent("POST", "/api/agents", { host: "mellon", sessionId: "s-b", sessionName: "other", cwd: "/w" })
      )).json.agentId
      const chat = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "hi" }))
      const leased = yield* promise(() => server.agent("POST", `/api/agents/${a}/claims`, {}))
      assert.strictEqual(leased.json.delivery.id, chat.json.delivery.id)
      yield* promise(() => server.human("PUT", `/api/artifacts/${artifact.id}/link`, { agentId: b, conversation: 4 }))
      clock.advance(121_000)
      const moved = yield* promise(() => server.agent("POST", `/api/agents/${b}/claims`, {}))
      assert.strictEqual(moved.json.delivery.id, chat.json.delivery.id)
      assert.strictEqual(moved.json.delivery.agentId, b)
      assert.strictEqual(moved.json.delivery.conversation, 4)
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/agents/${a}/claims`, {}))).status, 204)
      // A's ack arrives late: it still counts, and B's ack after it is idempotent.
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/deliveries/${chat.json.delivery.id}/delivered`, {}))).status, 204)
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/deliveries/${chat.json.delivery.id}/delivered`, {}))).status, 204)
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/agents/${b}/claims`, {}))).status, 204)
    }))

  it.live("a delivery never acknowledged in 5 leases fails", () =>
    Effect.gen(function*() {
      const clock = makeClock()
      const server = yield* startServer({ clock })
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const chat = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "hi" }))
      for (let lease = 1; lease <= 5; lease++) {
        const claimed = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
        assert.strictEqual(claimed.json.delivery.id, chat.json.delivery.id, `lease ${lease}`)
        clock.advance(121_000)
      }
      assert.strictEqual((yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))).status, 204)
      const threads = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}/threads`))
      const chatThread = threads.json.threads.find((thread: { kind: string }) => thread.kind === "chat")
      assert.deepStrictEqual(
        { state: chatThread.delivery.state, reason: chatThread.delivery.reason },
        { state: "failed", reason: "not acknowledged after 5 leases" }
      )
    }))

  it.live("DELETE ends the agent's waiting claim", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId } = yield* promise(() => linkedDoc(server))
      const started = Date.now()
      const waiting = server.agent("POST", `/api/agents/${agentId}/claims?wait=20`, {})
      yield* promise(() => sleep(200))
      assert.strictEqual((yield* promise(() => server.agent("DELETE", `/api/agents/${agentId}`))).status, 204)
      assert.strictEqual((yield* promise(() => waiting)).status, 204)
      assert.isBelow(Date.now() - started, 5000)
    }))

  it.live("delivered after failed switches the delivery to delivered", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const { agentId, artifact } = yield* promise(() => linkedDoc(server))
      const chat = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "hi" }))
      yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      yield* promise(() => server.agent("POST", `/api/deliveries/${chat.json.delivery.id}/failed`, { reason: "busy" }))
      yield* promise(() => server.agent("POST", `/api/deliveries/${chat.json.delivery.id}/delivered`))
      const threads = yield* promise(() => server.human("GET", `/api/artifacts/${artifact.id}/threads`))
      const chatThread = threads.json.threads.find((thread: { kind: string }) => thread.kind === "chat")
      assert.strictEqual(chatThread.delivery.state, "delivered")
      assert.notProperty(chatThread.delivery, "reason")
    }))

  it.live("queued deliveries survive a server restart", () =>
    Effect.gen(function*() {
      const { stateDir, agentId, deliveryId } = yield* Effect.scoped(Effect.gen(function*() {
        const server = yield* startServer()
        const { agentId, artifact } = yield* promise(() => linkedDoc(server))
        const chat = yield* promise(() => server.human("POST", `/api/artifacts/${artifact.id}/chat`, { body: "still there?" }))
        return { stateDir: server.stateDir, agentId, deliveryId: chat.json.delivery.id as string }
      }))
      const server = yield* startServer({ stateDir })
      const claimed = yield* promise(() => server.agent("POST", `/api/agents/${agentId}/claims`, {}))
      assert.strictEqual(claimed.json.delivery.id, deliveryId)
    }))
})

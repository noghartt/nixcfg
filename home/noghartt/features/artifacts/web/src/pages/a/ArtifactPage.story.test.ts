// @vitest-environment happy-dom
import { Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { Artifact } from "../../../../shared/src/Domain.ts"
import type { Selection } from "../../domain/Selection.ts"
import type { ArtifactView } from "../../queries/Artifacts.ts"
import { ArtifactPageMessage, ArtifactPageNoDeps, CreateThread } from "./ArtifactPage.ts"

const artifact: Artifact = {
  id: "ar_1",
  slug: "q3-plan",
  kind: "doc",
  title: "Q3 plan",
  project: null,
  head: 2,
  createdBy: "agent:fix-login",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  url: "http://127.0.0.1:7420/a/q3-plan",
  link: null
}

const view: ArtifactView = {
  artifact,
  link: { agentId: "ag_1", conversation: null, agent: { sessionName: "fix-login", sessionId: "1796171406415-e88ff038-2dbe", host: "palantir", online: true, activity: "idle" } },
  versions: [
    { number: 2, author: "agent:fix-login", message: null, createdAt: "2026-01-01T00:00:00.000Z" },
    { number: 1, author: "agent:fix-login", message: null, createdAt: "2026-01-01T00:00:00.000Z" }
  ],
  threads: []
}

const selection: Selection = {
  anchor: { exact: "Revenue grows 40%", prefix: "Intro", suffix: " this quarter.", headingPath: ["Q3 plan", "Intro"] },
  label: "the text 'Revenue grows 40%'",
  spot: { x: 120, y: 340 }
}

describe("ArtifactPage", () => {
  it.effect("story: a selection becomes a comment sent at once, on the version shown", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan" })
      s.loaded("state", view)
        .loaded("file", "# Q3 plan\n")
        .send(ArtifactPageMessage.SelectedVersion({ value: "1" }))
        // Another version is another file.
        .loaded("file", "# Q3 plan, first draft\n")
        .send(ArtifactPageMessage.SelectedAnchor({ selection }))
        .send(ArtifactPageMessage.ClickedComment())
      assert.deepStrictEqual(s.model.composer, { selection, body: "", sendNow: false })
      s.send(ArtifactPageMessage.UpdatedComment({ body: "  source?  " }))
        .send(ArtifactPageMessage.ToggledSendNow({ checked: true }))
        .send(ArtifactPageMessage.SubmittedComment())
        .expectExact(CreateThread)
      assert.deepStrictEqual(s.pending[0]!.command.args, {
        artifactId: "ar_1",
        version: 1,
        anchor: selection.anchor,
        body: "source?",
        send: true
      })
      s.resolve(CreateThread, ArtifactPageMessage.SucceededCreateThread({ threadId: "th_1" }))
      assert.strictEqual(s.model.composer, null)
      assert.strictEqual(s.model.selection, null)
      assert.strictEqual(s.model.active, "th_1")
    }))

  it.effect("story: an empty comment is not sent; a failure is shown and the draft kept", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(ArtifactPageNoDeps, { slug: "q3-plan" })
      s.loaded("state", { ...view, link: null })
        .loaded("file", "# Q3 plan\n")
        .send(ArtifactPageMessage.SelectedAnchor({ selection }))
        .send(ArtifactPageMessage.ClickedComment())
        .send(ArtifactPageMessage.SubmittedComment())
      assert.deepStrictEqual(s.pending, [])
      s.send(ArtifactPageMessage.UpdatedComment({ body: "hm" }))
        .send(ArtifactPageMessage.ToggledSendNow({ checked: true }))
        .send(ArtifactPageMessage.SubmittedComment())
        .expectExact(CreateThread)
      // Not linked: nothing to send to, so the thread waits.
      const args = s.pending[0]!.command.args as { send: boolean; version: number }
      assert.strictEqual(args.send, false)
      assert.strictEqual(args.version, 2)
      s.resolve(CreateThread, ArtifactPageMessage.FailedCreateThread({ reason: "offline" }))
      assert.strictEqual(s.model.notice, "offline")
      assert.strictEqual(s.model.composer?.body, "hm")
    }))
})

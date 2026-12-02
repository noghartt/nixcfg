import { spawn } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { startServer } from "./support.ts"

const cli = fileURLToPath(new URL("../server/src/cli.ts", import.meta.url))

const run = (args: ReadonlyArray<string>, env: Record<string, string>) =>
  Effect.promise(() =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"]
      })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (chunk) => (stdout += chunk))
      child.stderr.on("data", (chunk) => (stderr += chunk))
      child.on("close", (code) => resolve({ code, stdout, stderr }))
    })
  )

describe("artifacts CLI", () => {
  it.live("--help prints the usage", () =>
    Effect.gen(function*() {
      const help = yield* run(["--help"], {})
      assert.strictEqual(help.code, 0)
      assert.match(help.stdout, /^usage: artifacts/)
      const unknown = yield* run(["frobnicate"], {})
      assert.strictEqual(unknown.code, 2)
    }))

  it.live("publish prints the URL first, then publishes a new version under --slug", () =>
    Effect.gen(function*() {
      const server = yield* startServer()
      const dir = mkdtempSync(join(tmpdir(), "artifacts-cli-"))
      const file = join(dir, "notes.md")
      writeFileSync(file, "# Launch notes\n\nShip it.\n")
      const env = {
        ARTIFACTS_URL: server.origin,
        ARTIFACTS_TOKEN_FILE: join(server.stateDir, "agent-token"),
        XDG_CONFIG_HOME: dir
      }
      const first = yield* run(["publish", file], env)
      assert.strictEqual(first.code, 0, first.stderr)
      const [url, summary] = first.stdout.trim().split("\n")
      assert.strictEqual(url, `${server.origin}/a/launch-notes`)
      assert.match(summary ?? "", /^launch-notes \(ar_\w+\) version 1$/)
      writeFileSync(file, "# Launch notes\n\nShipped.\n")
      const second = yield* run(["publish", file, "--slug", "launch-notes", "--json"], env)
      assert.strictEqual(second.code, 0, second.stderr)
      assert.deepInclude(JSON.parse(second.stdout), { slug: "launch-notes", version: 2 })
      const read = yield* Effect.promise(() => server.agent("GET", "/api/artifacts/launch-notes/read"))
      assert.strictEqual(read.json.text, "# Launch notes\n\nShipped.\n")
      const token = yield* run(["token"], env)
      assert.strictEqual(token.stdout.trim(), env.ARTIFACTS_TOKEN_FILE)
      // `open` mints a one-time sign-in link (no browser here: SSH_CONNECTION keeps it from launching one).
      const opened = yield* run(["open", "launch-notes"], { ...env, SSH_CONNECTION: "test" })
      assert.strictEqual(opened.code, 0, opened.stderr)
      const link = new URL(opened.stdout.trim())
      assert.strictEqual(link.origin, server.origin)
      assert.strictEqual(link.pathname, "/login")
      assert.strictEqual(link.searchParams.get("next"), "/a/launch-notes")
      const landed = yield* Effect.promise(() => server.raw("GET", link.pathname + link.search))
      assert.strictEqual(landed.status, 303)
      assert.strictEqual(landed.headers.get("location"), "/a/launch-notes")
      const missing = yield* run(["publish", file], { ...env, ARTIFACTS_TOKEN_FILE: join(dir, "none") })
      assert.strictEqual(missing.code, 1)
      assert.match(missing.stderr, /no agent token/)
    }))
})

// `artifacts`: run the server, publish a file or directory, find the agent
// token, open an artifact in the browser (docs/artifacts.md, Implementation).
import { spawn } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Effect } from "effect"
import { checkServerOptions, DEFAULT_PORT, type ServerOptions } from "./Config.ts"
import { clientConfig, readToken } from "./client.ts"
import { ArtifactsServer, serverLayer } from "./Http.ts"

const USAGE = `usage: artifacts <command> [options]

  serve [--host 127.0.0.1] [--port ${DEFAULT_PORT}] [--origin URL] [--trust-tailscale] [--unsafe-bind]
                         run the server (state in $ARTIFACTS_STATE_DIR, default ~/.local/state/artifacts);
                         prints a one-time sign-in URL for the browser
  publish <file|dir> [--kind doc|diagram|chart] [--title T] [--slug S] [--json]
                         publish a new artifact, or a new version of --slug when it exists;
                         prints the artifact's URL first
  token                  print the agent token file's path
  open [slug]            sign this machine's browser in (one-time link) and open an artifact, or the list

client: ARTIFACTS_URL, ARTIFACTS_TOKEN_FILE or ~/.config/artifacts/client.json {"url", "tokenFile"}`

class UsageError extends Error {}

const fail = (message: string): never => {
  process.stderr.write(`artifacts: ${message}\n`)
  process.exit(1)
}

/** The files to publish: one file, or every non-hidden file under a directory. */
const collectFiles = (target: string): Record<string, string> => {
  const info = statSync(target)
  if (info.isFile()) return { [basename(target)]: readFileSync(target, "utf8") }
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) files[relative(target, path).split("\\").join("/")] = readFileSync(path, "utf8")
    }
  }
  walk(target)
  return files
}

const inferKind = (files: Record<string, string>): string => {
  const paths = Object.keys(files)
  if (paths.includes("diagram.mmd") || (paths.length === 1 && /\.(mmd|mermaid)$/i.test(paths[0] ?? ""))) {
    return "diagram"
  }
  if (paths.includes("chart.vl.json") || (paths.length === 1 && /\.json$/i.test(paths[0] ?? ""))) return "chart"
  return "doc"
}

const inferTitle = (target: string, files: Record<string, string>): string => {
  for (const text of Object.values(files)) {
    const heading = /^#\s+(.+?)\s*#*\s*$/m.exec(text)?.[1]
    if (heading !== undefined) return heading
    try {
      const spec = JSON.parse(text) as { title?: unknown; description?: unknown }
      const title = typeof spec.title === "string" ? spec.title : (spec.title as { text?: unknown })?.text
      if (typeof title === "string" && title.trim() !== "") return title
    } catch {
      // not a chart spec
    }
  }
  const name = basename(resolve(target))
  return name.replace(/(\.vl)?\.[^.]+$/, "") || name
}

const request = async (url: string, token: string, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }).catch((error: unknown) => {
    throw new Error(`cannot reach ${url}: ${error instanceof Error ? error.message : String(error)}`)
  })
  const text = await response.text()
  const json = text === "" ? {} : JSON.parse(text) as Record<string, unknown>
  return { status: response.status, json }
}

const publish = async (args: ReadonlyArray<string>) => {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      kind: { type: "string" },
      title: { type: "string" },
      slug: { type: "string" },
      json: { type: "boolean" }
    }
  })
  const target = positionals[0]
  if (target === undefined || positionals.length > 1) throw new UsageError("publish takes one file or directory")
  const files = collectFiles(target)
  if (Object.keys(files).length === 0) throw new Error(`${target} has no files`)
  const config = clientConfig()
  const token = readToken(config)
  const kind = values.kind ?? inferKind(files)
  const title = values.title ?? inferTitle(target, files)
  const existing = values.slug === undefined
    ? undefined
    : await request(config.url, token, "GET", `/api/artifacts/${encodeURIComponent(values.slug)}`)
  let result: { url: string; slug: string; id: string; version: number }
  if (existing !== undefined && existing.status === 200) {
    const artifact = existing.json.artifact as { id: string; slug: string; head: number; url: string }
    const created = await request(config.url, token, "POST", `/api/artifacts/${artifact.id}/versions`, {
      baseVersion: artifact.head,
      files
    })
    if (created.status !== 201) throw new Error(`publish failed (${created.status}): ${String(created.json.error)}`)
    result = { url: artifact.url, slug: artifact.slug, id: artifact.id, version: created.json.version as number }
  } else {
    const created = await request(config.url, token, "POST", "/api/artifacts", {
      kind,
      title,
      files,
      ...(values.slug === undefined ? {} : { slug: values.slug })
    })
    if (created.status !== 201) throw new Error(`publish failed (${created.status}): ${String(created.json.error)}`)
    const artifact = created.json.artifact as { id: string; slug: string }
    result = { url: created.json.url as string, slug: artifact.slug, id: artifact.id, version: 1 }
  }
  if (values.json === true) process.stdout.write(`${JSON.stringify(result)}\n`)
  else process.stdout.write(`${result.url}\n${result.slug} (${result.id}) version ${result.version}\n`)
}

const openUrl = (url: string): boolean => {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return false
  const command = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined
  if (command === undefined) return false
  try {
    const child = spawn(command, [url], { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

const serve = (args: ReadonlyArray<string>) => {
  const { values } = parseArgs({
    args: [...args],
    options: {
      host: { type: "string" },
      port: { type: "string" },
      origin: { type: "string" },
      "trust-tailscale": { type: "boolean" },
      "unsafe-bind": { type: "boolean" }
    }
  })
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`bad port '${values.port}'`)
  const leaseMs = process.env.ARTIFACTS_LEASE_MS === undefined ? undefined : Number(process.env.ARTIFACTS_LEASE_MS)
  const options: ServerOptions = {
    host: values.host ?? "127.0.0.1",
    port,
    origin: values.origin ?? process.env.ARTIFACTS_ORIGIN,
    webDir: process.env.ARTIFACTS_WEB_DIR,
    leaseMs: leaseMs !== undefined && Number.isFinite(leaseMs) && leaseMs > 0 ? leaseMs : undefined,
    trustTailscale: values["trust-tailscale"] === true,
    unsafeBind: values["unsafe-bind"] === true
  }
  const refused = checkServerOptions(options)
  if (refused !== undefined) throw new UsageError(refused)
  const program = Effect.gen(function*() {
    const server = yield* ArtifactsServer
    const signIn = yield* server.signInUrl("/")
    process.stdout.write(
      `artifacts: serving ${server.origin}\n  state ${server.stateDir}\n  agent token ${server.tokenFile}\n` +
        `  sign in (one-time, 2 minutes; \`artifacts open\` makes a new one): ${signIn}\n`
    )
    return yield* Effect.never
  }).pipe(Effect.provide(serverLayer(options)))
  NodeRuntime.runMain(program)
}

const main = async (argv: ReadonlyArray<string>) => {
  const [command, ...rest] = argv
  switch (command) {
    case "serve":
      return serve(rest)
    case "publish":
      return publish(rest)
    case "token":
      process.stdout.write(`${clientConfig().tokenFile}\n`)
      return
    case "open": {
      // A one-time login code from the server (bearer), so the browser gets a session.
      const slug = rest[0]
      if (rest.length > 1) throw new UsageError("open takes at most one slug")
      const config = clientConfig()
      const next = slug === undefined ? "/" : `/a/${encodeURIComponent(slug)}`
      const minted = await request(config.url, readToken(config), "POST", "/api/login-codes", { next })
      if (minted.status !== 201) throw new Error(`cannot get a sign-in link (${minted.status}): ${String(minted.json.error)}`)
      const url = minted.json.url as string
      process.stdout.write(`${url}\n`)
      if (!openUrl(url)) process.stderr.write("artifacts: open the URL above in your browser (valid for 2 minutes, once)\n")
      return
    }
    case undefined:
    case "help":
    case "-h":
    case "--help":
      process.stdout.write(`${USAGE}\n`)
      return
    default:
      throw new UsageError(`unknown command '${command}'`)
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError) {
    process.stderr.write(`artifacts: ${error.message}\n\n${USAGE}\n`)
    process.exit(2)
  }
  fail(error instanceof Error ? error.message : String(error))
})


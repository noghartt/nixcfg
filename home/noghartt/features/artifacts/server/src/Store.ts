// Artifacts, versions, threads, agents and the delivery queue over SQLite
// (node:sqlite) and a sha256 blob directory. Fallible checks run first; each
// write then commits in one synchronous transaction, and its events go out
// after the commit.
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { Context, Effect, Exit, Layer, Schema } from "effect"
import { BadRequest, type Caller, Conflict, Forbidden, NotFound, VersionConflict } from "../../shared/src/Api.ts"
import type {
  Activity,
  Agent,
  Anchor,
  Artifact,
  ChatContext,
  ChatItem,
  CommentItem,
  Delivery,
  DeliveryItem,
  DeliveryRef,
  DeliveryState,
  DeliveryUpdate,
  FileInfo,
  Files,
  Link,
  Message,
  Thread,
  ThreadState,
  VersionInfo
} from "../../shared/src/Domain.ts"
import { sessionLabel, sessionName } from "../../shared/src/Labels.ts"
import {
  LOGIN_CODE_MS,
  MAX_BODY_BYTES,
  MAX_FIELD_BYTES,
  MAX_LEASE_EXPIRIES,
  ONLINE_MS,
  ServerConfig,
  SESSION_MS
} from "./Config.ts"
import { openDatabase, transaction } from "./core/db.ts"
import { Events, type ServerEvent } from "./Events.ts"
import { getKind, type Kind } from "./kinds/index.ts"

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"

export const newId = (prefix: "ar" | "th" | "ms" | "dl" | "ag"): string => {
  const bytes = randomBytes(16)
  let id = ""
  for (const byte of bytes) id += ALPHABET[byte & 31]
  return `${prefix}_${id}`
}

const iso = (millis: number): string => new Date(millis).toISOString()

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const MAX_FILES = 200

export const slugify = (title: string): string => {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
  return slug === "" ? "artifact" : slug
}

const mediaTypes: ReadonlyArray<readonly [string, string]> = [
  [".md", "text/markdown; charset=utf-8"],
  [".markdown", "text/markdown; charset=utf-8"],
  [".mmd", "text/vnd.mermaid; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"]
]

export const mediaTypeOf = (path: string): string =>
  mediaTypes.find(([extension]) => path.toLowerCase().endsWith(extension))?.[1] ?? "text/plain; charset=utf-8"

/** Why `path` cannot name a file in a version: relative, `/`-separated, no `.` or `..` segments. */
const badPath = (path: string): string | undefined => {
  if (path === "" || path.length > 512) return "a file path must be 1 to 512 characters"
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) return `bad file path '${path}'`
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return `bad file path '${path}'`
  }
  return undefined
}

const isHuman = (author: string): boolean => !author.startsWith("agent:") && author !== "agent"

const sha256Hex = (secret: string): string => createHash("sha256").update(secret).digest("hex")

/** Cuts `text` to at most `max` UTF-8 bytes. */
const truncateBytes = (text: string, max: number): string => {
  const bytes = Buffer.from(text, "utf8")
  return bytes.length <= max ? text : bytes.subarray(0, max).toString("utf8").replace(/\uFFFD$/, "")
}

interface ArtifactRow {
  readonly id: string
  readonly slug: string
  readonly kind: string
  readonly title: string
  readonly project: string | null
  readonly head: number
  readonly link_agent_id: string | null
  readonly link_conversation: number | null
  readonly created_by: string
  readonly created_at: number
  readonly updated_at: number
}

interface AgentRow {
  readonly id: string
  readonly host: string
  readonly session_id: string
  readonly session_name: string | null
  readonly cwd: string | null
  readonly harness: string | null
  readonly last_seen: number | null
  readonly activity: string | null
  readonly offline: number
}

interface ThreadRow {
  readonly id: string
  readonly artifact_id: string
  readonly kind: "comment" | "chat"
  readonly version: number | null
  readonly anchor: string | null
  readonly location: string | null
  readonly state: ThreadState
  readonly created_at: number
}

interface MessageRow {
  readonly id: string
  readonly thread_id: string
  readonly author: string
  readonly body: string
  readonly context: string | null
  readonly delivery_id: string | null
  readonly at: number
  readonly d_state: DeliveryState | null
  readonly d_reason: string | null
  readonly d_updated: number | null
}

interface DeliveryRow {
  readonly id: string
  readonly agent_id: string
  readonly artifact_id: string
  readonly payload: string
  readonly state: DeliveryState
  readonly lease_until: number | null
  readonly reason: string | null
  readonly expiries: number
  readonly updated_at: number
}

export interface RegisterInput {
  readonly host: string
  readonly sessionId: string
  readonly sessionName?: string | null | undefined
  readonly cwd?: string | null | undefined
  readonly harness?: string | null | undefined
}

export interface CreateArtifactInput {
  readonly kind: string
  readonly title: string
  readonly slug?: string | undefined
  readonly files: Files
  readonly link?: { readonly agentId: string; readonly conversation?: number | null | undefined } | null | undefined
}

const decodeJson = (text: string | null): unknown => {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const makeStore = (db: DatabaseSync, config: ServerConfig["Service"], bus: Events["Service"]) => {
  const blobDir = join(config.stateDir, "blobs")
  const leaseMs = config.leaseMs
  const now = config.now
  /** Last online state sent per agent, so a change is reported once. */
  const reportedOnline = new Map<string, boolean>()

  const writeBlob = (content: Buffer): string => {
    const sha256 = createHash("sha256").update(content).digest("hex")
    const dir = join(blobDir, sha256.slice(0, 2))
    const file = join(dir, sha256.slice(2))
    if (!existsSync(file)) {
      mkdirSync(dir, { recursive: true })
      const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
      writeFileSync(temp, content)
      renameSync(temp, file)
    }
    return sha256
  }

  const readBlob = (sha256: string): Buffer => readFileSync(join(blobDir, sha256.slice(0, 2), sha256.slice(2)))

  const one = <T>(sql: string, ...params: Array<string | number | null>): T | undefined =>
    db.prepare(sql).get(...params) as T | undefined
  const all = <T>(sql: string, ...params: Array<string | number | null>): Array<T> =>
    db.prepare(sql).all(...params) as Array<T>
  const run = (sql: string, ...params: Array<string | number | null>) => db.prepare(sql).run(...params)

  const flush = (events: ReadonlyArray<ServerEvent>, wake: ReadonlyArray<string> = []) => {
    for (const event of events) bus.emit(event)
    for (const agentId of wake) bus.wake(agentId)
  }

  // ---------------------------------------------------------------- agents

  const agentRow = (id: string): AgentRow | undefined => one<AgentRow>("SELECT * FROM agents WHERE id = ?", id)

  const isOnline = (row: AgentRow): boolean =>
    row.offline === 0 && row.last_seen !== null && now() - row.last_seen <= ONLINE_MS

  const activityOf = (row: AgentRow): Activity | null =>
    row.activity === "working" || row.activity === "idle" ? row.activity : null

  const agentJson = (row: AgentRow): Agent => ({
    id: row.id,
    host: row.host,
    sessionId: row.session_id,
    sessionName: row.session_name,
    cwd: row.cwd,
    harness: row.harness,
    lastSeen: row.last_seen === null ? null : iso(row.last_seen),
    online: isOnline(row),
    activity: activityOf(row)
  })

  const linkJson = (artifact: ArtifactRow): Link | null => {
    if (artifact.link_agent_id === null) return null
    const agent = agentRow(artifact.link_agent_id)
    return {
      agentId: artifact.link_agent_id,
      conversation: artifact.link_conversation,
      agent: agent === undefined
        ? null
        : {
          sessionName: agent.session_name,
          sessionId: agent.session_id,
          host: agent.host,
          online: isOnline(agent),
          activity: activityOf(agent)
        }
    }
  }

  /** `agent:<session name>`, or `agent:<short session id>@<host>` for an unnamed session. */
  const agentName = (row: AgentRow): string =>
    `agent:${sessionLabel({ sessionName: row.session_name, sessionId: row.session_id, host: row.host })}`

  /** `owner` (or the tailnet login) for humans; `agent:<session>` for agents. */
  const authorOf = (caller: Caller, artifact?: ArtifactRow): string => {
    if (caller._tag === "Human") return caller.login
    const named = caller.agentId === undefined ? undefined : agentRow(caller.agentId)
    const linked = artifact?.link_agent_id == null ? undefined : agentRow(artifact.link_agent_id)
    const agent = named ?? linked
    return agent === undefined ? "agent" : agentName(agent)
  }

  /** The `agent` events for an agent whose status changed: the list, and each linked artifact. */
  const agentEvents = (agentId: string): Array<ServerEvent> => {
    const row = agentRow(agentId)
    if (row === undefined) return []
    reportedOnline.set(agentId, isOnline(row))
    const events: Array<ServerEvent> = [{ scope: "global", event: "agent", data: { agent: agentJson(row) } }]
    for (const artifact of all<ArtifactRow>("SELECT * FROM artifacts WHERE link_agent_id = ?", agentId)) {
      events.push({ scope: "artifact", artifactId: artifact.id, event: "agent", data: { link: linkJson(artifact) } })
    }
    return events
  }

  const registerAgent = Effect.fn("Store.registerAgent")(function*(input: RegisterInput) {
    if (input.host.trim() === "" || input.sessionId.trim() === "") {
      return yield* new BadRequest({ error: "host and sessionId are required" })
    }
    const at = now()
    const existing = one<AgentRow>("SELECT * FROM agents WHERE host = ? AND session_id = ?", input.host, input.sessionId)
    const id = existing?.id ?? newId("ag")
    transaction(db, () => {
      if (existing === undefined) {
        run(
          `INSERT INTO agents (id, host, session_id, session_name, cwd, harness, last_seen, offline, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          id,
          input.host,
          input.sessionId,
          sessionName(input.sessionName),
          input.cwd ?? null,
          input.harness ?? null,
          at,
          at
        )
      } else {
        run(
          `UPDATE agents SET session_name = ?, cwd = ?, harness = ?, last_seen = ?, offline = 0 WHERE id = ?`,
          sessionName(input.sessionName) ?? existing.session_name,
          input.cwd ?? existing.cwd,
          input.harness ?? existing.harness,
          at,
          id
        )
      }
    })
    flush(agentEvents(id))
    return id
  })

  /** A claim's heartbeat: seen now, with the reported activity. */
  const touchAgent = Effect.fn("Store.touchAgent")(function*(agentId: string, activity: Activity | undefined) {
    const before = agentRow(agentId)
    if (before === undefined) return yield* new NotFound({ error: `no agent ${agentId}; register again` })
    run(
      "UPDATE agents SET last_seen = ?, offline = 0, activity = coalesce(?, activity) WHERE id = ?",
      now(),
      activity ?? null,
      agentId
    )
    const after = agentRow(agentId)
    const changed = after !== undefined &&
      (reportedOnline.get(agentId) !== true || activityOf(after) !== activityOf(before))
    if (changed) flush(agentEvents(agentId))
  })

  const removeAgent = Effect.fn("Store.removeAgent")(function*(agentId: string) {
    if (agentRow(agentId) === undefined) return yield* new NotFound({ error: `no agent ${agentId}` })
    run("UPDATE agents SET offline = 1, activity = NULL WHERE id = ?", agentId)
    flush(agentEvents(agentId))
  })

  const listAgents = Effect.sync(() =>
    all<AgentRow>("SELECT * FROM agents ORDER BY last_seen DESC").map(agentJson)
  )

  /** Reports agents that went offline by silence since the last look. */
  const sweepAgents = Effect.sync(() => {
    const events: Array<ServerEvent> = []
    for (const row of all<AgentRow>("SELECT * FROM agents")) {
      const online = isOnline(row)
      const reported = reportedOnline.get(row.id)
      if (reported !== undefined && reported !== online) events.push(...agentEvents(row.id))
      else if (reported === undefined) reportedOnline.set(row.id, online)
    }
    flush(events)
  })

  // ------------------------------------------------------------- artifacts

  const urlOf = (slug: string): string => `${config.origin()}/a/${slug}`

  const artifactJson = (row: ArtifactRow): Artifact => ({
    id: row.id,
    slug: row.slug,
    kind: row.kind,
    title: row.title,
    project: row.project,
    head: row.head,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    url: urlOf(row.slug),
    link: linkJson(row),
    openComments: one<{ count: number }>(
      "SELECT count(*) AS count FROM threads WHERE artifact_id = ? AND kind = 'comment' AND state = 'open'",
      row.id
    )?.count ?? 0
  })

  const artifactRow = (idOrSlug: string): ArtifactRow | undefined =>
    one<ArtifactRow>("SELECT * FROM artifacts WHERE id = ? OR slug = ?", idOrSlug, idOrSlug)

  const findArtifact = Effect.fnUntraced(function*(idOrSlug: string) {
    const row = artifactRow(idOrSlug)
    if (row === undefined) return yield* new NotFound({ error: `no artifact ${idOrSlug}` })
    return row
  })

  const kindOf = (row: ArtifactRow): Kind<unknown> => {
    const kind = getKind(row.kind)
    if (kind === undefined) throw new Error(`artifact ${row.id} has unknown kind ${row.kind}`)
    return kind
  }

  /** The kind's view of `files`: normalized, every path checked, and valid for the kind. */
  const checkFiles = Effect.fnUntraced(function*(kind: Kind<unknown>, input: Files) {
    const paths = Object.keys(input)
    if (paths.length === 0) return yield* new BadRequest({ error: "files is empty" })
    if (paths.length > MAX_FILES) return yield* new BadRequest({ error: `at most ${MAX_FILES} files` })
    for (const path of paths) {
      const problem = badPath(path)
      if (problem !== undefined) return yield* new BadRequest({ error: problem })
    }
    const total = Object.values(input).reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0)
    if (total > MAX_BODY_BYTES) {
      return yield* new BadRequest({ error: `a version holds at most ${MAX_BODY_BYTES / 1024 / 1024} MiB of files` })
    }
    const files = kind.normalize(input)
    const problem = kind.validate(files)
    if (problem !== undefined) return yield* new BadRequest({ error: problem })
    return files
  })

  const insertVersion = (artifactId: string, number: number, files: Files, author: string, message: string | null) => {
    run(
      "INSERT INTO versions (artifact_id, number, author, message, created_at) VALUES (?, ?, ?, ?, ?)",
      artifactId,
      number,
      author,
      message,
      now()
    )
    for (const [path, text] of Object.entries(files)) {
      const content = Buffer.from(text, "utf8")
      const sha256 = writeBlob(content)
      run(
        `INSERT INTO version_files (artifact_id, version, path, sha256, media_type, size) VALUES (?, ?, ?, ?, ?, ?)`,
        artifactId,
        number,
        path,
        sha256,
        mediaTypeOf(path),
        content.length
      )
    }
  }

  const versionJson = (row: { number: number; author: string; message: string | null; created_at: number }) =>
    ({ number: row.number, author: row.author, message: row.message, createdAt: iso(row.created_at) }) satisfies
      VersionInfo

  const listArtifacts = Effect.sync(() =>
    all<ArtifactRow>("SELECT * FROM artifacts ORDER BY updated_at DESC").map(artifactJson)
  )

  const createArtifact = Effect.fn("Store.createArtifact")(function*(input: CreateArtifactInput, caller: Caller) {
    const kind = getKind(input.kind)
    if (kind === undefined) return yield* new BadRequest({ error: `unknown kind '${input.kind}'` })
    const title = input.title.trim()
    if (title === "") return yield* new BadRequest({ error: "title is required" })
    if (input.slug !== undefined && !SLUG.test(input.slug)) {
      return yield* new BadRequest({ error: "a slug is 1-64 lowercase letters, digits and inner dashes" })
    }
    if (input.slug !== undefined && artifactRow(input.slug) !== undefined) {
      return yield* new Conflict({ error: `slug '${input.slug}' is taken` })
    }
    const link = input.link ?? null
    if (link !== null && agentRow(link.agentId) === undefined) {
      return yield* new NotFound({ error: `no agent ${link.agentId}` })
    }
    const files = yield* checkFiles(kind, input.files)
    const id = newId("ar")
    const at = now()
    const author = link !== null && caller._tag === "Agent"
      ? authorOf({ _tag: "Agent", agentId: caller.agentId ?? link.agentId })
      : authorOf(caller)
    const row = transaction(db, () => {
      let slug = input.slug ?? slugify(title)
      for (let n = 2; input.slug === undefined && artifactRow(slug) !== undefined; n++) {
        slug = `${slugify(title).slice(0, 44)}-${n}`
      }
      run(
        `INSERT INTO artifacts (id, slug, kind, title, project, head, link_agent_id, link_conversation, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 1, ?, ?, ?, ?, ?)`,
        id,
        slug,
        kind.name,
        title,
        link?.agentId ?? null,
        link?.conversation ?? null,
        author,
        at,
        at
      )
      insertVersion(id, 1, files, author, null)
      run(
        `INSERT INTO threads (id, artifact_id, kind, version, anchor, location, state, created_at, updated_at)
         VALUES (?, ?, 'chat', NULL, NULL, NULL, 'open', ?, ?)`,
        newId("th"),
        id,
        at,
        at
      )
      return artifactRow(id)!
    })
    const artifact = artifactJson(row)
    flush([{ scope: "global", event: "artifact", data: { artifact } }])
    return { artifact, version: 1, url: artifact.url }
  })

  const filesOf = (artifactId: string, version: number): Array<FileInfo> =>
    all<{ path: string; media_type: string; size: number; sha256: string }>(
      "SELECT path, media_type, size, sha256 FROM version_files WHERE artifact_id = ? AND version = ? ORDER BY path",
      artifactId,
      version
    ).map((file) => ({ path: file.path, mediaType: file.media_type, size: file.size, sha256: file.sha256 }))

  const checkVersion = Effect.fnUntraced(function*(row: ArtifactRow, version: number | undefined) {
    const number = version ?? row.head
    if (!Number.isInteger(number) || number < 1 || number > row.head) {
      return yield* new NotFound({ error: `${row.slug} has no version ${number}` })
    }
    return number
  })

  const getArtifact = Effect.fn("Store.getArtifact")(function*(idOrSlug: string, version?: number) {
    const row = yield* findArtifact(idOrSlug)
    const number = yield* checkVersion(row, version)
    return { artifact: artifactJson(row), version: number, files: filesOf(row.id, number), link: linkJson(row) }
  })

  const createVersion = Effect.fn("Store.createVersion")(function*(
    idOrSlug: string,
    input: { readonly baseVersion: number; readonly files: Files; readonly message?: string | null | undefined },
    caller: Caller
  ) {
    const row = yield* findArtifact(idOrSlug)
    const files = yield* checkFiles(kindOf(row), input.files)
    const author = authorOf(caller, row)
    const result = transaction(db, () => {
      const current = artifactRow(row.id)!
      if (current.head !== input.baseVersion) return { conflict: current.head } as const
      const number = current.head + 1
      insertVersion(row.id, number, files, author, input.message?.trim() || null)
      run("UPDATE artifacts SET head = ?, updated_at = ? WHERE id = ?", number, now(), row.id)
      return { version: number } as const
    })
    if ("conflict" in result) {
      return yield* new VersionConflict({
        error: `version ${input.baseVersion} is not the head (${result.conflict})`,
        head: result.conflict
      })
    }
    const updated = artifactRow(row.id)!
    const version = versionJson(
      one<{ number: number; author: string; message: string | null; created_at: number }>(
        "SELECT * FROM versions WHERE artifact_id = ? AND number = ?",
        row.id,
        result.version
      )!
    )
    flush([
      { scope: "artifact", artifactId: row.id, event: "version", data: { artifactId: row.id, version } },
      { scope: "global", event: "artifact", data: { artifact: artifactJson(updated) } }
    ])
    return result.version
  })

  const listVersions = Effect.fn("Store.listVersions")(function*(idOrSlug: string) {
    const row = yield* findArtifact(idOrSlug)
    return all<{ number: number; author: string; message: string | null; created_at: number }>(
      "SELECT * FROM versions WHERE artifact_id = ? ORDER BY number DESC",
      row.id
    ).map(versionJson)
  })

  const readFile = Effect.fn("Store.readFile")(function*(idOrSlug: string, version: number, path: string) {
    const row = yield* findArtifact(idOrSlug)
    const number = yield* checkVersion(row, version)
    const file = one<{ sha256: string; media_type: string }>(
      "SELECT sha256, media_type FROM version_files WHERE artifact_id = ? AND version = ? AND path = ?",
      row.id,
      number,
      path
    )
    if (file === undefined) return yield* new NotFound({ error: `${row.slug} v${number} has no file ${path}` })
    return { body: readBlob(file.sha256), mediaType: file.media_type }
  })

  const versionTexts = (artifactId: string, version: number): Map<string, string> =>
    new Map(filesOf(artifactId, version).map((file) => [file.path, readBlob(file.sha256).toString("utf8")]))

  const read = Effect.fn("Store.read")(function*(idOrSlug: string, version?: number) {
    const row = yield* findArtifact(idOrSlug)
    const number = yield* checkVersion(row, version)
    return { version: number, text: kindOf(row).read(versionTexts(row.id, number)) }
  })

  const setLink = Effect.fn("Store.setLink")(function*(
    idOrSlug: string,
    agentId: string | null,
    conversation: number | null
  ) {
    const row = yield* findArtifact(idOrSlug)
    if (agentId !== null && agentRow(agentId) === undefined) {
      return yield* new BadRequest({ error: `no agent ${agentId}` })
    }
    const at = now()
    const moved = transaction(db, () => {
      run(
        "UPDATE artifacts SET link_agent_id = ?, link_conversation = ?, updated_at = ? WHERE id = ?",
        agentId,
        agentId === null ? null : conversation,
        at,
        row.id
      )
      // Waiting work follows the artifact to its new session or conversation. A leased
      // delivery follows when its lease expires (requeueExpiredNow).
      if (agentId === null) return 0
      let moved = 0
      for (const delivery of all<DeliveryRow>("SELECT * FROM deliveries WHERE artifact_id = ? AND state = 'queued'", row.id)) {
        const payload = JSON.parse(delivery.payload) as Delivery
        if (delivery.agent_id === agentId && payload.conversation === conversation) continue
        run(
          "UPDATE deliveries SET agent_id = ?, payload = ?, updated_at = ? WHERE id = ?",
          agentId,
          JSON.stringify({ ...payload, agentId, conversation }),
          at,
          delivery.id
        )
        moved++
      }
      return moved
    })
    const updated = artifactRow(row.id)!
    const link = linkJson(updated)
    flush(
      [
        { scope: "artifact", artifactId: row.id, event: "agent", data: { link } },
        { scope: "global", event: "artifact", data: { artifact: artifactJson(updated) } }
      ],
      moved > 0 && agentId !== null ? [agentId] : []
    )
    return link
  })

  // --------------------------------------------------------------- threads

  const refOf = (id: string, state: DeliveryState, reason: string | null, at: number): DeliveryRef =>
    reason === null ? { id, state, at: iso(at) } : { id, state, reason, at: iso(at) }

  const messageJson = (row: MessageRow): Message => {
    const context = decodeJson(row.context) as ChatContext | null
    const message: Message = { id: row.id, author: row.author, body: row.body, at: iso(row.at) }
    return {
      ...message,
      ...(context === null ? {} : { context }),
      ...(isHuman(row.author)
        ? {
          delivery: row.delivery_id === null || row.d_state === null
            ? null
            : refOf(row.delivery_id, row.d_state, row.d_reason, row.d_updated ?? row.at)
        }
        : {})
    }
  }

  const messagesOf = (threadId: string): Array<MessageRow> =>
    all<MessageRow>(
      `SELECT m.*, d.state AS d_state, d.reason AS d_reason, d.updated_at AS d_updated
       FROM messages m LEFT JOIN deliveries d ON d.id = m.delivery_id
       WHERE m.thread_id = ? ORDER BY m.seq`,
      threadId
    )

  const threadJson = (row: ThreadRow): Thread => {
    const last = one<DeliveryRow>(
      `SELECT d.* FROM delivery_threads t JOIN deliveries d ON d.id = t.delivery_id
       WHERE t.thread_id = ? ORDER BY d.seq DESC LIMIT 1`,
      row.id
    )
    return {
      id: row.id,
      kind: row.kind,
      version: row.version,
      anchor: decodeJson(row.anchor) as Anchor | null,
      where: row.location,
      state: row.state,
      delivery: last === undefined ? null : refOf(last.id, last.state, last.reason, last.updated_at),
      createdAt: iso(row.created_at),
      messages: messagesOf(row.id).map(messageJson)
    }
  }

  const threadRow = (id: string): ThreadRow | undefined => one<ThreadRow>("SELECT * FROM threads WHERE id = ?", id)

  const findThread = Effect.fnUntraced(function*(id: string) {
    const row = threadRow(id)
    if (row === undefined) return yield* new NotFound({ error: `no thread ${id}` })
    return row
  })

  const chatThread = (artifactId: string): ThreadRow => {
    const existing = one<ThreadRow>("SELECT * FROM threads WHERE artifact_id = ? AND kind = 'chat'", artifactId)
    if (existing !== undefined) return existing
    const at = now()
    const id = newId("th")
    run(
      `INSERT INTO threads (id, artifact_id, kind, version, anchor, location, state, created_at, updated_at)
       VALUES (?, ?, 'chat', NULL, NULL, NULL, 'open', ?, ?)`,
      id,
      artifactId,
      at,
      at
    )
    return threadRow(id)!
  }

  const listThreads = Effect.fn("Store.listThreads")(function*(idOrSlug: string) {
    const row = yield* findArtifact(idOrSlug)
    requeueExpiredNow()
    transaction(db, () => chatThread(row.id))
    return all<ThreadRow>(
      "SELECT * FROM threads WHERE artifact_id = ? ORDER BY kind = 'chat' DESC, created_at",
      row.id
    ).map(threadJson)
  })

  const decodeAnchor = Effect.fnUntraced(function*(kind: Kind<unknown>, anchor: unknown) {
    const exit = Schema.decodeUnknownExit(kind.anchor)(anchor)
    if (Exit.isFailure(exit)) {
      return yield* new BadRequest({ error: `not a ${kind.name} anchor: ${JSON.stringify(anchor).slice(0, 200)}` })
    }
    return exit.value
  })

  /** A text the model will read: not blank, at most 32 KiB. */
  const checkBody = Effect.fnUntraced(function*(body: string, name: string = "body") {
    if (body.trim() === "") return yield* new BadRequest({ error: `${name} is empty` })
    if (Buffer.byteLength(body, "utf8") > MAX_FIELD_BYTES) {
      return yield* new BadRequest({ error: `${name} is longer than ${MAX_FIELD_BYTES / 1024} KiB` })
    }
    return body
  })

  const insertMessage = (
    threadId: string,
    author: string,
    body: string,
    context: ChatContext | null
  ): string => {
    const id = newId("ms")
    const at = now()
    run(
      "INSERT INTO messages (id, thread_id, author, body, context, at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      threadId,
      author,
      body,
      context === null ? null : JSON.stringify(context),
      at
    )
    run("UPDATE threads SET updated_at = ? WHERE id = ?", at, threadId)
    return id
  }

  const messageById = (id: string): Message =>
    messageJson(
      one<MessageRow>(
        `SELECT m.*, d.state AS d_state, d.reason AS d_reason, d.updated_at AS d_updated
         FROM messages m LEFT JOIN deliveries d ON d.id = m.delivery_id WHERE m.id = ?`,
        id
      )!
    )

  // ------------------------------------------------------------ deliveries

  const deliveryUpdate = (row: DeliveryRow): DeliveryUpdate => {
    const threadIds = all<{ thread_id: string }>(
      "SELECT thread_id FROM delivery_threads WHERE delivery_id = ?",
      row.id
    ).map((entry) => entry.thread_id)
    const messageIds = all<{ id: string }>("SELECT id FROM messages WHERE delivery_id = ?", row.id).map((entry) =>
      entry.id
    )
    return {
      id: row.id,
      state: row.state,
      ...(row.reason === null ? {} : { reason: row.reason }),
      threadIds,
      messageIds
    }
  }

  const deliveryEvent = (row: DeliveryRow): ServerEvent => ({
    scope: "artifact",
    artifactId: row.artifact_id,
    event: "delivery",
    data: { delivery: deliveryUpdate(row) }
  })

  /**
   * Queues one delivery for the artifact's linked agent (inside the caller's
   * transaction): the payload is fixed now, the threads and messages it carries
   * point at it.
   */
  const queueDelivery = (
    artifact: ArtifactRow,
    content: {
      readonly items: ReadonlyArray<DeliveryItem>
      readonly note?: string | undefined
      readonly steer: boolean
      readonly threadIds: ReadonlyArray<string>
      readonly messageIds: ReadonlyArray<string>
    }
  ): Delivery => {
    const agentId = artifact.link_agent_id!
    const id = newId("dl")
    const at = now()
    const delivery: Delivery = {
      id,
      agentId,
      conversation: artifact.link_conversation,
      steer: content.steer,
      createdAt: iso(at),
      artifact: {
        id: artifact.id,
        slug: artifact.slug,
        kind: artifact.kind,
        title: artifact.title,
        version: artifact.head,
        url: urlOf(artifact.slug)
      },
      ...(content.note === undefined ? {} : { note: content.note }),
      items: content.items
    }
    run(
      `INSERT INTO deliveries (id, agent_id, artifact_id, payload, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
      id,
      agentId,
      artifact.id,
      JSON.stringify(delivery),
      at,
      at
    )
    for (const threadId of new Set(content.threadIds)) {
      run("INSERT INTO delivery_threads (delivery_id, thread_id) VALUES (?, ?)", id, threadId)
    }
    for (const messageId of content.messageIds) {
      run("UPDATE messages SET delivery_id = ? WHERE id = ?", id, messageId)
    }
    return delivery
  }

  const deliveryRow = (id: string): DeliveryRow | undefined =>
    one<DeliveryRow>("SELECT * FROM deliveries WHERE id = ?", id)

  /** A comment thread's part of a delivery: the human messages not yet delivered. */
  const commentItem = (kind: Kind<unknown>, thread: ThreadRow): { item: CommentItem; messageIds: Array<string> } => {
    const messages = messagesOf(thread.id).filter((message) => isHuman(message.author))
    const pending = messages.filter((message) => message.delivery_id === null || message.d_state === "failed")
    const chosen = pending.length > 0 ? pending : messages.slice(-1)
    const anchor = decodeJson(thread.anchor)
    const decoded = Schema.decodeUnknownOption(kind.anchor)(anchor)
    return {
      item: {
        type: "comment",
        threadId: thread.id,
        version: thread.version ?? 1,
        where: thread.location ?? "",
        quote: decoded._tag === "Some" ? kind.quote(decoded.value) : "",
        body: chosen.map((message) => message.body).join("\n\n"),
        author: chosen.at(-1)?.author ?? "owner"
      },
      messageIds: chosen.map((message) => message.id)
    }
  }

  const createThread = Effect.fn("Store.createThread")(function*(
    idOrSlug: string,
    input: { readonly version?: number | undefined; readonly anchor: unknown; readonly body: string; readonly send?: boolean | undefined },
    caller: Caller
  ) {
    const row = yield* findArtifact(idOrSlug)
    const kind = kindOf(row)
    const version = yield* checkVersion(row, input.version).pipe(
      Effect.catchTag("NotFound", (error) => Effect.fail(new BadRequest({ error: error.error })))
    )
    const anchor = yield* decodeAnchor(kind, input.anchor)
    const body = yield* checkBody(input.body)
    const author = authorOf(caller, row)
    const send = input.send === true && caller._tag === "Human" && row.link_agent_id !== null
    const id = newId("th")
    const delivery = transaction(db, () => {
      const at = now()
      run(
        `INSERT INTO threads (id, artifact_id, kind, version, anchor, location, state, created_at, updated_at)
         VALUES (?, ?, 'comment', ?, ?, ?, 'open', ?, ?)`,
        id,
        row.id,
        version,
        JSON.stringify(anchor),
        kind.describe(anchor),
        at,
        at
      )
      insertMessage(id, author, body, null)
      if (!send) return undefined
      const { item, messageIds } = commentItem(kind, threadRow(id)!)
      return queueDelivery(row, { items: [item], steer: false, threadIds: [id], messageIds })
    })
    const thread = threadJson(threadRow(id)!)
    flush(
      [
        { scope: "artifact", artifactId: row.id, event: "thread", data: { thread } },
        // The list shows open comment counts.
        { scope: "global", event: "artifact", data: { artifact: artifactJson(artifactRow(row.id)!) } },
        ...(delivery === undefined ? [] : [deliveryEvent(deliveryRow(delivery.id)!)])
      ],
      delivery === undefined ? [] : [delivery.agentId]
    )
    return thread
  })

  const reply = Effect.fn("Store.reply")(function*(threadId: string, body: string, caller: Caller) {
    const thread = yield* findThread(threadId)
    const text = yield* checkBody(body)
    const artifact = artifactRow(thread.artifact_id)!
    const id = transaction(db, () => insertMessage(thread.id, authorOf(caller, artifact), text, null))
    const message = messageById(id)
    flush([{ scope: "artifact", artifactId: artifact.id, event: "message", data: { threadId: thread.id, message } }])
    return message
  })

  const setThreadState = Effect.fn("Store.setThreadState")(function*(threadId: string, state: ThreadState) {
    const thread = yield* findThread(threadId)
    if (thread.kind === "chat") return yield* new BadRequest({ error: "the chat thread cannot be resolved" })
    run("UPDATE threads SET state = ?, updated_at = ? WHERE id = ?", state, now(), thread.id)
    const updated = threadJson(threadRow(thread.id)!)
    flush([
      { scope: "artifact", artifactId: thread.artifact_id, event: "thread", data: { thread: updated } },
      { scope: "global", event: "artifact", data: { artifact: artifactJson(artifactRow(thread.artifact_id)!) } }
    ])
    return updated
  })

  /** On its way with nothing new: the thread's last delivery is queued or leased, and no reply since. */
  const inFlight = (thread: ThreadRow): boolean => {
    const last = one<DeliveryRow>(
      `SELECT d.* FROM delivery_threads t JOIN deliveries d ON d.id = t.delivery_id
       WHERE t.thread_id = ? ORDER BY d.seq DESC LIMIT 1`,
      thread.id
    )
    if (last === undefined || (last.state !== "queued" && last.state !== "leased")) return false
    return !messagesOf(thread.id).some((message) =>
      isHuman(message.author) && (message.delivery_id === null || message.d_state === "failed")
    )
  }

  const send = Effect.fn("Store.send")(function*(
    idOrSlug: string,
    input: { readonly threadIds: ReadonlyArray<string>; readonly note?: string | null | undefined; readonly steer?: boolean | undefined },
    caller: Caller
  ) {
    if (caller._tag !== "Human") return yield* new Forbidden({ error: "only a person sends comments to the session" })
    const row = yield* findArtifact(idOrSlug)
    if (input.threadIds.length === 0) return yield* new BadRequest({ error: "threadIds is empty" })
    const requested: Array<ThreadRow> = []
    for (const threadId of new Set(input.threadIds)) {
      const thread = threadRow(threadId)
      if (thread === undefined || thread.artifact_id !== row.id || thread.kind !== "comment") {
        return yield* new BadRequest({ error: `${threadId} is not a comment thread of ${row.slug}` })
      }
      requested.push(thread)
    }
    if (row.link_agent_id === null) {
      return yield* new Conflict({ error: `${row.slug} is not linked to a session` })
    }
    // A thread already queued or leased, with no reply since, is not sent twice.
    const threads = requested.filter((thread) => !inFlight(thread))
    if (threads.length === 0) {
      return yield* new BadRequest({ error: "nothing new to send: those comments are already on their way" })
    }
    const note = input.note?.trim()
    if (note !== undefined && note !== "") yield* checkBody(note, "note")
    const kind = kindOf(row)
    const delivery = transaction(db, () => {
      const parts = threads.map((thread) => commentItem(kind, thread))
      return queueDelivery(row, {
        items: parts.map((part) => part.item),
        note: note === undefined || note === "" ? undefined : note,
        steer: input.steer === true,
        threadIds: threads.map((thread) => thread.id),
        messageIds: parts.flatMap((part) => part.messageIds)
      })
    })
    flush([deliveryEvent(deliveryRow(delivery.id)!)], [delivery.agentId])
    return delivery
  })

  const chat = Effect.fn("Store.chat")(function*(
    idOrSlug: string,
    input: { readonly body: string; readonly steer?: boolean | undefined; readonly context?: ChatContext | null | undefined },
    caller: Caller
  ) {
    const row = yield* findArtifact(idOrSlug)
    const kind = kindOf(row)
    const body = yield* checkBody(input.body)
    const anchor = input.context?.anchor === undefined ? undefined : yield* decodeAnchor(kind, input.context.anchor)
    const context = input.context ?? null
    const author = authorOf(caller, row)
    const queue = caller._tag === "Human" && row.link_agent_id !== null
    const result = transaction(db, () => {
      const thread = chatThread(row.id)
      const messageId = insertMessage(thread.id, author, body, context)
      if (!queue) return { threadId: thread.id, messageId, delivery: undefined }
      const item: ChatItem = {
        type: "chat",
        messageId,
        body,
        author,
        ...(anchor === undefined ? {} : { where: `selection: ${kind.describe(anchor)}`, quote: kind.quote(anchor) })
      }
      const delivery = queueDelivery(row, {
        items: [item],
        steer: input.steer === true,
        threadIds: [thread.id],
        messageIds: [messageId]
      })
      return { threadId: thread.id, messageId, delivery }
    })
    const message = messageById(result.messageId)
    flush(
      [
        { scope: "artifact", artifactId: row.id, event: "message", data: { threadId: result.threadId, message } },
        ...(result.delivery === undefined ? [] : [deliveryEvent(deliveryRow(result.delivery.id)!)])
      ],
      result.delivery === undefined ? [] : [result.delivery.agentId]
    )
    return result.delivery === undefined ? { message } : { message, delivery: result.delivery }
  })

  /**
   * Expired leases go back to the queue, addressed to the artifact's current
   * link (agent and conversation), so a relink during a lease is honoured. A
   * delivery whose lease expired MAX_LEASE_EXPIRIES times fails instead.
   */
  const requeueExpiredNow = (): void => {
    const at = now()
    const expired = all<DeliveryRow>("SELECT * FROM deliveries WHERE state = 'leased' AND lease_until <= ?", at)
    if (expired.length === 0) return
    const wake = new Set<string>()
    transaction(db, () => {
      for (const delivery of expired) {
        const expiries = delivery.expiries + 1
        if (expiries >= MAX_LEASE_EXPIRIES) {
          run(
            `UPDATE deliveries SET state = 'failed', lease_until = NULL, expiries = ?, reason = ?, updated_at = ?
             WHERE id = ?`,
            expiries,
            `not acknowledged after ${expiries} leases`,
            at,
            delivery.id
          )
          continue
        }
        const payload = JSON.parse(delivery.payload) as Delivery
        const artifact = artifactRow(delivery.artifact_id)
        const agentId = artifact?.link_agent_id ?? delivery.agent_id
        const conversation = artifact?.link_agent_id == null ? payload.conversation : artifact.link_conversation
        run(
          `UPDATE deliveries SET state = 'queued', lease_until = NULL, expiries = ?, agent_id = ?, payload = ?,
           updated_at = ? WHERE id = ?`,
          expiries,
          agentId,
          JSON.stringify({ ...payload, agentId, conversation }),
          at,
          delivery.id
        )
        wake.add(agentId)
      }
    })
    flush(expired.map((delivery) => deliveryEvent(deliveryRow(delivery.id)!)), [...wake])
  }

  const requeueExpired = Effect.sync(requeueExpiredNow)

  /**
   * The agent's next delivery, leased to it: the one it already holds (lease
   * renewed, so a restarted bridge resumes it) or the oldest queued one.
   */
  const claimNext = Effect.fn("Store.claimNext")(function*(agentId: string) {
    requeueExpiredNow()
    const at = now()
    const claimed = transaction(db, () => {
      const held = one<DeliveryRow>(
        "SELECT * FROM deliveries WHERE agent_id = ? AND state = 'leased' ORDER BY seq LIMIT 1",
        agentId
      )
      const next = held ??
        one<DeliveryRow>("SELECT * FROM deliveries WHERE agent_id = ? AND state = 'queued' ORDER BY seq LIMIT 1", agentId)
      if (next === undefined) return undefined
      run(
        `UPDATE deliveries SET state = 'leased', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?`,
        at + leaseMs,
        at,
        next.id
      )
      return { row: deliveryRow(next.id)!, fresh: held === undefined }
    })
    if (claimed === undefined) return undefined
    if (claimed.fresh) flush([deliveryEvent(claimed.row)])
    return JSON.parse(claimed.row.payload) as Delivery
  })

  const delivered = Effect.fn("Store.delivered")(function*(id: string) {
    const row = deliveryRow(id)
    if (row === undefined) return yield* new NotFound({ error: `no delivery ${id}` })
    if (row.state === "delivered") return
    run(
      "UPDATE deliveries SET state = 'delivered', lease_until = NULL, reason = NULL, updated_at = ? WHERE id = ?",
      now(),
      id
    )
    flush([deliveryEvent(deliveryRow(id)!)])
  })

  const failed = Effect.fn("Store.failed")(function*(id: string, reason: string | undefined) {
    const row = deliveryRow(id)
    if (row === undefined) return yield* new NotFound({ error: `no delivery ${id}` })
    if (row.state === "delivered") return
    run(
      "UPDATE deliveries SET state = 'failed', lease_until = NULL, reason = ?, updated_at = ? WHERE id = ?",
      truncateBytes(reason?.trim() || "the session could not take it", MAX_FIELD_BYTES),
      now(),
      id
    )
    flush([deliveryEvent(deliveryRow(id)!)])
  })

  // ------------------------------------------------------------ sign-in

  /** A one-time login code, valid for 2 minutes; only its hash is stored. */
  const createLoginCode = Effect.sync(() => {
    const code = randomBytes(18).toString("base64url")
    run("INSERT INTO login_codes (hash, expires_at) VALUES (?, ?)", sha256Hex(code), now() + LOGIN_CODE_MS)
    return code
  })

  /** Spends a login code on a new browser session (30 days); the secret goes into the cookie. */
  const redeemLoginCode = (code: string) =>
    Effect.sync(() =>
      transaction(db, () => {
        const at = now()
        const used = run(
          "UPDATE login_codes SET used_at = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ?",
          at,
          sha256Hex(code),
          at
        )
        if (Number(used.changes) !== 1) return undefined
        const secret = randomBytes(32).toString("base64url")
        run(
          "INSERT INTO browser_sessions (hash, login, created_at, expires_at) VALUES (?, 'owner', ?, ?)",
          sha256Hex(secret),
          at,
          at + SESSION_MS
        )
        return secret
      })
    )

  /** The human a session cookie stands for, if it is live. */
  const sessionLogin = (secret: string): string | undefined =>
    one<{ login: string }>(
      "SELECT login FROM browser_sessions WHERE hash = ? AND expires_at > ?",
      sha256Hex(secret),
      now()
    )?.login

  const sweepSignIns = Effect.sync(() => {
    run("DELETE FROM login_codes WHERE expires_at <= ?", now())
    run("DELETE FROM browser_sessions WHERE expires_at <= ?", now())
  })

  return {
    createLoginCode,
    redeemLoginCode,
    sessionLogin,
    sweepSignIns,
    registerAgent,
    touchAgent,
    removeAgent,
    listAgents,
    sweepAgents,
    listArtifacts,
    createArtifact,
    getArtifact,
    createVersion,
    listVersions,
    readFile,
    read,
    setLink,
    listThreads,
    createThread,
    reply,
    setThreadState,
    send,
    chat,
    requeueExpired,
    claimNext,
    delivered,
    failed,
    artifactExists: (idOrSlug: string) => artifactRow(idOrSlug)?.id
  }
}

export type StoreService = ReturnType<typeof makeStore>

export class Store extends Context.Service<Store, StoreService>()("artifacts/Store") {
  static readonly layer = Layer.effect(
    Store,
    Effect.gen(function*() {
      const config = yield* ServerConfig
      const bus = yield* Events
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => openDatabase(join(config.stateDir, "artifacts.sqlite"))),
        (db) => Effect.sync(() => db.close())
      )
      return makeStore(db, config, bus)
    })
  )
}

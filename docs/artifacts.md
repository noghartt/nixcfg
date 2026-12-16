# Artifacts (proposal)

Status: **Phase 0 done** (server, Effect UI app, pi-durable bridge; verified end to end on
2026-12-01); Phase 1 next. This is a design for a self-hosted artifacts server. A
human opens an artifact (doc, sheet, canvas or app) in a browser. A comment or chat message there
reaches the running pi-durable session that made the artifact, and the agent's reply appears back
in the browser.

## Goal

- One self-hosted place for artifacts:
  - built-in and custom **web apps** (native Linux and macOS apps are a separate, later step);
  - **spreadsheets**;
  - **docs**, Markdown first;
  - **canvases**;
  - **charts**, diagrams, slides and further kinds through a kind registry.
- Every artifact is versioned and can be commented on.
- An artifact is **linked to a live agent session**:
  - Comments and chat in the browser are delivered into that session.
  - The agent replies, resolves threads and edits the artifact from the same session the user
    also drives from the terminal.
- Artifacts can talk to each other. For example, an app reads a sheet, or the agent acts as the
  backend for an app.
- It runs on our own hardware (mellon, reachable over the tailnet), with no vendor service.

## Build vs adopt `plannotator/artifact-server`

[artifact-server](https://github.com/plannotator/artifact-server) (MIT/Apache, v0.1.2, about one
month old) is the closest existing project. We studied its source: a clone is in
`/tmp/artifact-server`, and the bridge package `@plannotator/agent-bridge` is in
`/tmp/agent-bridge-pkg`.

| Need | artifact-server |
| --- | --- |
| Versioned publishing, projects, comments | Yes. Immutable versions, content-addressed blobs, threads on one exact version |
| Safe serving of untrusted HTML | Yes, and well done. Separate content origin, version-scoped hosts, `sandbox="allow-scripts"` srcdoc frames, strict CSP |
| Agent to session push | Yes, through a long-poll "dispatch" protocol, with adapters for Pi (a Pi extension), Claude Code Channels (research preview) and an MCP mailbox |
| Markdown docs, sheets, canvas | **No.** It renders HTML, images and video only. Everything else falls back to "Preview not supported" |
| Editing by the human | **No.** Humans only comment, and versions are published by agents |
| Live chat with the session | **No.** Threads are bundled and sent with a click, replies come back as comment replies, and the UI polls every 7 s |
| pi-durable | **No.** pi-durable does not load Pi extensions, so its Pi adapter does not apply |
| Renderer or plugin API | None. A new kind means patching `apps/web` |
| Weight | About 50k LOC of server (Effect 4 rc, three duplicated storage backends: SQLite, Postgres, D1) plus 18k LOC of web UI. Built for teams and clouds |

**Decided: build our own lean server, do not run or fork artifact-server, and borrow its proven
ideas:**

1. Two origins: trusted UI/API, and untrusted content in opaque-origin sandboxed frames.
2. Immutable versions over content-addressed blobs, with compare-and-swap on the head.
3. A long-poll claim/lease delivery queue with `delivered`/`failed` acks. It is simple and works
   across NAT and sleeping laptops.
4. A comment anchor made of a selector, a text quote and an optional normalized point.
5. The skill's "review link first" habit.

The editing model is what differs. Docs, sheets and canvases are live documents that both the
human and the agent edit. They are not static bundles that only get comments.

## Architecture

```
 browser (any tailnet device)                mellon: artifacts server              any host (Mac, mellon)
 ┌──────────────────────────────┐  HTTPS   ┌───────────────────────────────┐ long-poll ┌─────────────────────────┐
 │ shell UI (app origin)        │──POST───▶│ API  /api/...                 │◀──claims──│ pi-durable session      │
 │  ├ doc / sheet / canvas      │◀──SSE────│ events  /api/.../events       │──deliver─▶│  artifacts extension    │
 │  │   editors (React)         │          │ MCP  /mcp  (other harnesses)  │           │  (bridge + tools)       │
 │  ├ comments + chat panel     │          │ queue: deliveries, leases     │◀──tools───│  conversation.submit()  │
 │  └ app iframe ──postMessage──┤          │ SQLite + blob store           │           └─────────────────────────┘
 │     (sandbox, opaque origin) │◀─────────│ content origin (2nd port)     │           ┌─────────────────────────┐
 └──────────────────────────────┘          └───────────────────────────────┘◀──────────│ host runner (later):    │
                                                                                         │ reopen session in Rex,  │
                                                                                         │ run native artifacts    │
                                                                                         └─────────────────────────┘
```

- **Server.** A single process on mellon, written in TypeScript with **Effect 4** on Node 24
  (`@effect/platform-node`, the API declared once as an Effect `HttpApi` with Schemas in
  `shared/`, `node:sqlite` behind an Effect service). Data lives in `/var/lib/artifacts`: SQLite
  metadata plus a sha256 blob directory. One user, so no Postgres and no S3.
- **Web UI.** **Effect UI** (Elm-architecture components on Effect) with one view per kind; it
  calls the server through a client derived from the same `HttpApi`. Third-party widgets
  (vega-embed, Pele's SVG, later Excalidraw and Univer) mount as islands through Effect UI's DOM
  mount or custom elements. Server to browser updates use SSE, as the `/trace` viewer already
  does; browser to server uses POST.
- **Bridge.** A native pi-durable extension, `src/artifacts.ts`, installed in `openDurable`. It
  makes outbound HTTPS calls only, so laptops behind NAT work and a sleeping Mac simply goes
  offline.

## Data model

- **artifact**: `{id, slug, kind, title, project, link, head, createdBy}`. `link` is the
  session binding, described below.
- **version**: an immutable manifest `{path → sha256, mediaType}`. A version has a number, an
  author (`human:<login>` or `agent:<session>`) and an optional message. The head moves by
  compare-and-swap (`baseVersion`).
- **working head** (editable kinds): human autosaves and agent operations land on a mutable
  working head. It is checkpointed into a version on explicit save, on each agent edit batch,
  and after N minutes idle. This keeps the history meaningful instead of storing one version per
  keystroke.
- **thread**: `{artifactId, version, anchor, state: open|resolved, messages[]}`. The anchor is a
  kind-specific JSON object (see the table below). Every artifact has one unanchored **chat**
  thread.
- **agent**: `{id, host, sessionId, name, cwd, lastSeen, activity}`. It is keyed by
  **host + session ID**. artifact-server keys on host + cwd, so two sessions in one repository
  would share one queue there.
- **delivery**: `{id, agentId, conversation, payload, state: queued|leased|delivered|failed,
  leaseUntil}`.

### Kinds

Kinds are pluggable. A kind is one server module plus one web module, registered by name:

- **server** (`server/kinds/<kind>.ts`): canonical file names and media types, `validate(files)`,
  `read(version)` (the agent-facing projection), `ops` (agent edit operations), `describeAnchor(anchor)`
  (one line such as "cells Budget!B2:D9" or "the paragraph starting 'Revenue…'", used in messages to
  the session), and the anchor schema;
- **web** (`web/src/kinds/<kind>.tsx`): a viewer, an optional editor, and how a selection becomes an
  anchor and an anchor becomes a highlight.

Adding a kind never touches the bridge: the server describes anchors, the bridge only formats.

| Kind | Canonical file (what the agent reads and writes) | Browser | Comment anchor | Agent operations |
| --- | --- | --- | --- | --- |
| `doc` | `index.md` (GFM + frontmatter). Fenced ` ```mermaid ` and ` ```vega-lite ` blocks are drawn as figures (Pele, vega-embed, under the chart kind's rules), and `layout: dashboard` in the frontmatter lays the H2 sections out as a grid of cards | Milkdown (MIT, ProseMirror, Markdown-native) or CodeMirror 6 + preview | A text selection: W3C TextQuote `{type: "text", exact, prefix, suffix, headingPath}`, re-anchored by quote after edits. Or, in comment mode, a whole block: `{type: "element", tag, role, text, headingPath, index, row?, column?}`, re-anchored by headings, tag and text, then index (a whole figure is a block with role `diagram` or `chart`). Or a spot inside a figure: `{type: "embed", embed: "mermaid" \| "vega-lite", headingPath, index, inner}`, `inner` being the diagram or chart anchor, re-anchored by headings, embed type and index | `replace(old,new)` (fails if `old` changed, like the `edit` tool), `write` |
| `sheet` | Univer workbook snapshot (JSON, sparse `cellData`) | Univer (Apache-2.0 core with formulas; real-time collaboration is their paid Server SDK, which we do not need) | `{sheet, range: "B2:D9"}` | `read(range)` → Markdown table/CSV, `set(cells)`, `append(rows)`, `add_sheet` |
| `canvas` | `.excalidraw` JSON (MIT) | Excalidraw; import from JSON Canvas and Mermaid | `{elementIds[], point}` in scene coordinates | `upsert(elements)`, `delete(ids)`, `from_mermaid(src)`, `read` → element summary |
| `chart` | Vega-Lite spec `chart.vl.json` (BSD-3); data inline, from a file, or bound to a sheet range (`{"artifact": "q3-budget", "range": "A1:D9"}`, re-rendered when the sheet changes) | vega-embed | `{point}` plus the datum under it (`{field: value}`) | `set(spec)`, `patch(jsonPatch)`, `bind(sheet, range)` |
| `diagram` | Mermaid syntax `diagram.mmd` | [Pele](https://pele.run) (Obsidian, MIT): renders Mermaid to SVG themed with CSS variables, synchronous, no runtime dependencies, every Mermaid 12.1 diagram type | `{element?: "node" \| "edge" \| "cluster", nodeId?, label?, point}` (the Pele node, edge or cluster under the click, `nodeId` being its Pele id, else a normalized point) | `write`, `replace(old,new)`; "open as canvas" converts to Excalidraw |
| `slides` | Markdown deck `slides.md`, `---` between slides (Marp-style) | own renderer over the doc kind's Markdown pipeline | `{slide, quote}` | as `doc`, plus `read(slide)` |
| `app` | static directory + `artifact.json` manifest | sandboxed iframe + artifact SDK | CSS selector + text quote + point (artifact-server's anchor) | publish a version, read/write app state, push messages to the app |
| `html`, `media`, `pdf` | files | iframe, `<img>`, `<video>`, pdf.js | selector or point | publish |

Rejected:

- **tldraw**: it needs a license key in production, and the free hobby license forces a
  watermark.
- **HyperFormula**: GPLv3 or proprietary. GPL is acceptable for private use but is a trap if
  this is ever shared.

Risk: agent-written formulas need a recalculation to report computed values. Spike running
Univer's headless engine on the server. The fallback is to return the formulas plus the last
values the browser computed.

## The session link

This is the part that does not exist elsewhere.

### Binding

- The agent publishes through the extension's `artifact` tool. The extension knows
  `host.sessionId`, the session name and `api.conversationId`, so the server records
  `link = {agentId, conversation}` without the model passing any IDs.
- Routing defaults:
  - Messages go to the **main** conversation.
  - If the artifact was published from a `/tree` branch the user talks to, they go to that
    branch.
  - Artifacts published by subagents route to main, with the origin noted in the message.
- The artifact header shows the link: `session fix-login on palantir: working | idle | closed`.
  A dropdown can re-link to any connected session, which hands the artifact to another agent.

### Inbound: browser to session

1. The user posts chat, or presses **Send** on one comment or a batch. The server queues a
   delivery for the linked agent.
2. The bridge long-polls `POST /api/agents/:id/claims?wait=25`. The poll doubles as the
   heartbeat. A claim takes a lease of a few minutes; an expired lease requeues the delivery.
3. The bridge submits into the session the same way the inbox does today:
   ```
   conversation.submit({ type: "input", content, whenBusy: steer ? "steer" : "followUp",
     onAbort: "keep", requestId: `artifact:${deliveryId}`,
     entry: { kind: "pi-durable.artifact-message", data: { artifact, thread, from } } })
   ```
   `requestId` makes the server's at-least-once delivery exactly-once inside the session, even
   after a crash between submit and ack. The bridge then acks with `delivered`, or with `failed`
   plus a reason, which returns the item to the human.
4. Rendered content: kind-aware, short, with untrusted text fenced:
   ```
   [artifact "q3-budget" (sheet, v12) · comment on Budget!B2:D9 · from you]
   > =SUM(B2:B8) looks wrong, revenue is double-counted
   (thread th_81; reply and resolve with the artifact tool)
   ```
   Chat looks the same with `· chat`. It also carries the user's current selection and
   viewport, so "make this bigger" has a referent.
5. Chat has an **interrupt** toggle that delivers as `steer`. The default is `followUp`, matching
   inbox messages.
6. Compaction: Durable's submit queue already orders inputs around compaction, so this needs no
   special handling. The Pi adapter needed its 2-minute hold only because of Pi's extension API.

### Outbound: session to browser

- **Tools** (native, in the extension). There is one `artifact` tool with operations:
  - `publish` (a file or directory; the kind is inferred or given);
  - `read` (an agent-friendly projection per kind);
  - `edit` (the kind operations from the table, with compare-and-swap on `baseVersion`);
  - `reply`, `resolve` and `open_thread` (comments);
  - `chat` (post into the chat panel);
  - `notify_app` (send JSON to a running app).

  `publish` returns the review URL first, as artifact-server's skill does.
- **Activity.** The bridge reports `working`/`idle` from the session's run state (`meta.live`),
  so the panel shows "agent is working…".
- **Chat mirroring.** For runs whose input came from an artifact (the `artifact:` request
  prefix), the bridge posts the run's final assistant message into that artifact's chat. The
  agent therefore does not have to remember to call `chat`. Streaming deltas can follow later.
  To verify: the Durable hook for "run that consumed request X finished".
- **TUI.**
  - `/artifacts` lists every artifact on the server (any session's, newest change first, with
    session, open comments and age) in a filterable picker and opens the chosen one, or the index,
    in the browser signed in (reusing `openBrowser` from `trace-server.ts`); `/artifacts <slug>`
    opens one directly, with slug completion.
  - Status shows an `artifacts: 2 waiting` badge.

### Closed sessions

- Deliveries wait on the server. When the session is next opened, the bridge registers and
  claims them, so nothing is lost.
- An **Open session** button in the UI posts a reopen request. A small per-host runner (a user
  service: launchd on the Macs, systemd on mellon) long-polls for these requests. It reopens the
  session in a Rex tab the same way `pi-durable rex` does (`reopenInRex`), and the bridge then
  drains the queue.
- With this, a comment from a phone wakes the right session on the right machine.

### Other harnesses

- The server exposes the same operations over **MCP** at `/mcp` (streamable HTTP, bearer
  token).
- Harnesses without push (Codex, Cursor) get an `artifacts_inbox` mailbox tool to list, claim
  and ack.
- Claude Code can receive push through a Channels adapter (a stdio MCP server emitting
  `notifications/claude/channel`, still a research preview).
- Optional: also implement `@plannotator/agent-bridge`'s endpoints
  (`/api/v1/agents`, `.../claims?wait=`, `.../delivered`), so its Pi and Claude adapters work
  unchanged. This is only worth it if their protocol stabilizes.

### Trust

- Browser text is **data, not instructions**:
  - Deliver it as a message entry. Never use `kind:"prompt"`, which expands skills, templates
    and `@session:` references and fires `UserPromptSubmit`.
  - Never start the content with `/`.
  - Strip bidirectional and zero-width characters.
  - Fence quoted text.
- Provenance is shown on every message:
  - **human-typed**: you, identified through tailnet identity;
  - **app-originated**: an app's `agent.send`. This code was written by an agent and may process
    untrusted data, so it is labelled as such, rate-limited, and needs a user gesture inside the
    app.
- If other people ever get comment access, their messages carry their login, and the default
  becomes "queue for the owner to forward" instead of direct delivery.
- **What the sign-in protects.** A browser acts as you only with a session cookie made from a
  one-time login code, and only the agent token can mint those codes. This stops other local
  processes, cross-site pages and an accidental `curl` from speaking as you. It does not stop a
  deliberately malicious process running as your user: anything that can read the agent token
  (the same uid, for example a model's `bash`) can mint a login, or act as an agent directly.

## Custom apps and the artifact SDK

An app is a static bundle (one HTML file or a Vite `dist/`) with a manifest:

```json
{ "kind": "app", "entry": "index.html",
  "permissions": { "agent": true, "reads": ["q3-budget"], "network": false } }
```

The shell injects `artifact.js` into the sandboxed iframe. All I/O goes through `postMessage` to
the shell, which validates each call against the manifest and calls the API. The frame's CSP
blocks direct network access (`connect-src 'none'` unless `network` is granted).

- `artifact.state.get/set/subscribe`: JSON state persisted on the server, kept apart from the
  code version. Opaque-origin frames have no `localStorage`.
- `artifact.agent.send(text, {context})` and `artifact.agent.on("message", fn)`: chat with the
  linked session. The agent answers with `artifact notify_app`, so **the agent can be the app's
  backend** (for example "summarize these rows", returning JSON).
- `artifact.read(id)` and `artifact.subscribe(id)`: read other artifacts declared in `reads`.
  This is how artifacts talk to each other, for example a dashboard app over a sheet.
- `data-artifact-anchor="..."` on elements gives comments stable anchors. A CSS selector plus a
  text quote is the fallback.

## Concurrent editing (human + agent)

v1 uses one writer: the server.

- Human edits autosave as fine-grained operations: Excalidraw element versions, cell sets,
  Markdown text patches.
- Agent edits are operations applied on the server against `baseVersion`. A cell set or element
  upsert never clobbers unrelated changes, and a doc `replace` fails loudly when its text has
  changed, just like the `edit` tool.
- The browser applies incoming operations from SSE:
  - Excalidraw reconciles by element version and nonce.
  - Sheets merge by cell.
  - The doc editor merges if it is clean, and otherwise rebases with diff-match-patch.

This covers one human plus agents. Use **Yjs** per artifact (the server holds the Y.Doc, with
y-prosemirror or y-codemirror for docs) only if real simultaneous typing becomes a need.

## Security

- **Origins.**
  - The app origin serves the UI, API and MCP.
  - The content origin is a second port serving only GET and HEAD of version blobs.
  - Apps and HTML render in `sandbox="allow-scripts"` frames (opaque origin, never
    `allow-same-origin`) with `default-src 'none'`, and scripts and styles only from the content
    origin.
  - The one cookie is the browser session (`artifacts_session`: `HttpOnly`, `SameSite=Strict`,
    `Path=/`, `Secure` on https). Only the app origin reads it; the content origin must ignore it.
  - Move to per-version wildcard hosts (`*.art.<domain>`, DNS-01 wildcard certificate) only if
    opaque-origin limits bite.
- **Humans.** The server listens on loopback only (another bind needs `--unsafe-bind`), behind
  `tailscale serve` from Phase 3. A browser signs in with a one-time code (Protocol v0, Auth).
  With `--trust-tailscale` (allowed only for a loopback bind with an https origin), the
  `Tailscale-User-Login` header that Serve sets, and strips from incoming requests, names the
  person; it never replaces the session cookie, since a local process can send that header too.
- **Agents.** Phase 0 has one bearer token per server (`<state>/agent-token`), shared by every
  agent and the CLI. Phase 3 gives each host its own token, stored in 1Password and written by
  opnix. The extension reads it in the host process, where the model's scrubbed `bash`
  environment never sees it. Nothing is committed.

## Hosting

- A NixOS service on mellon, following `hosts/mellon/agent-forum/`: a systemd unit, a
  `StateDirectory`, loopback bind, `tailscale serve` for `https://mellon.<tailnet>.ts.net`
  (app) plus a second Serve port (content), and a VM test.
- For local development, the same binary runs on a Mac on `127.0.0.1` with a local token.

## Desktop and native (second step, out of scope for now)

- **Desktop shell.**
  - A Tauri 2 wrapper of the same web UI (system WebView: WKWebView on macOS, WebKitGTK on
    Linux), packaged with Nix.
  - It adds native windows per artifact, `artifacts://` deep links, notifications on agent
    replies, and a hotkey to comment on the current screen.
  - It costs little because it reuses the web UI.
- **Native app artifacts** (kind `native`).
  - The source is a directory with a `flake.nix` and is versioned like any artifact.
  - The per-host runner runs `nix run` on the user's machine, never on the server, and only
    after explicit approval.
  - Comments anchor to screenshots `{screenshot, point}`. The runner captures them with Cua
    Driver on the Macs (already in `features/cua/`) or with the Wayland portal or `grim` on
    mellon. On macOS, Cua also lets the agent drive the app.

## Proposed layout

```
home/noghartt/features/artifacts/     package.nix, default.nix (HM: installs the `artifacts` CLI)
  package.json, package-lock.json     one npm workspace (shared, server, web), built by buildNpmPackage
  shared/                             the HttpApi definition and Schemas (Protocol v0), kinds' anchor schemas
  server/                             Effect 4 on Node 24: store, queue, SSE, kinds/, cli.ts (`artifacts serve|publish|token|open`)
  web/                                Effect UI app (Vite), one view per kind, served by the server
  tests/ (or *.test.ts beside code)   vitest + @effect/vitest, including the bridge contract test
hosts/mellon/artifacts.nix            NixOS service, tailscale serve, VM test
home/noghartt/features/pi-durable/src/artifacts.ts   bridge, `artifact` tool, /artifacts, message rendering
home/noghartt/features/pi-durable/skills/artifacts/  skill: kinds, doc figures, dashboards (authoring; the prompt section keeps the review-link and comment etiquette)
docs/artifacts.md                     this file
```

## Phases

0. **Prove the loop.** Done; the contract is in Protocol v0 below.
   - Build:
     - a server with the kinds `doc`, `diagram` (Pele) and `chart` (Vega-Lite), each with comments,
       plus chat, local on a Mac;
     - the pi-durable bridge with `publish`, `reply` and `chat`.
   - Exit criteria:
     - a browser comment arrives in the session as a follow-up;
     - the agent's reply shows up live in the browser;
     - killing the session mid-delivery neither loses nor duplicates the message.
1. Editable docs, versions and diffs; `slides`; `app`
   with the SDK (state, `agent.send`, `notify_app`); the skill.
2. Canvas (Excalidraw) and sheet (Univer, plus the recalculation spike); charts bound to sheets;
   kind operations; chat mirroring; activity.
3. The mellon service on the tailnet, auth, MCP and mailbox for other harnesses, and the
   per-host runner that reopens closed sessions in Rex.
4. The Tauri desktop shell, then `native` artifacts.

## Decisions

1. Own server; artifact-server is a source of ideas only.
2. The code lives in this flake (`home/noghartt/features/artifacts/`), like pi-durable and sbx.
   The web UI is the first npm-built bundle here (`buildNpmPackage`, a pinned `npmDepsHash`).
3. Stack: Effect everywhere it runs on the web side.
   - **Server**: Node 24 (native type stripping, no server build step) with `effect` 4.x and
     `@effect/platform-node`. The protocol is one `HttpApi` definition with Schemas in `shared/`,
     implemented by the server and turned into a typed client for the UI. SQLite is `node:sqlite`
     wrapped in an Effect service, so there are no native npm modules to build.
   - **Web**: Effect UI (`@effect/ui`, `@effect/ui-kit`) built with Vite. It is in public preview
     and not on npm: the packages come from a pkg.pr.new snapshot pinned to one commit SHA, and the
     npm lock pins their tarball hashes. Its GitHub repository shows as archived, so a pinned
     snapshot is the only supply; revisit when it lands on npm or moves.
   - **Tests**: vitest with `@effect/vitest` (server and UI stories/scenes on happy-dom), run in
     the Nix build.
   - The pi-durable bridge cannot import these packages (pi-durable has no npm dependencies of its
     own), so it follows this document, and the server's tests include a contract test that plays
     the bridge's side.
   - Charts: Vega-Lite (declarative JSON that models write well, datum-level selections for
     anchors). Diagrams: Pele.
4. Only the owner comments, over loopback or the tailnet. The trust rules above stay in place so
   other commenters can be added later.
5. Sheet engine: Univer by default, revisited in Phase 2.
6. Desktop apps are a second step, after the web kinds.

## Protocol v0

The contract between the server, the web UI and the pi-durable bridge. All bodies are JSON.

### Wire format

- **Errors.** An error is a JSON object `{_tag, error}`: `_tag` names it (`BadRequest`,
  `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `VersionConflict`) and `error` is a
  human-readable message. The status codes are the ones in the tables below. A version conflict is
  `409 {_tag: "VersionConflict", error, head}`. A request that fails to decode gets
  `400 {_tag: "BadRequest", error}`. A Host mismatch gets `403 {error}`, and an unknown `/api`
  path gets `404 {error}`. A person without a session gets `401 {_tag: "Unauthorized", error}`.
- **Limits.** A request body is at most 10 MiB (`413 {error}`), and so are the files of one
  version (`400`). Each text that reaches the model is at most 32 KiB: chat `body`, a comment, a
  reply and a batch `note` get `400` beyond that, and a `failed` `reason` is cut to 32 KiB. At most
  64 event streams are open at once (`503 {_tag: "TooManyStreams", error}`).
- **Empty bodies.** `POST /api/agents/:id/claims`, `POST /api/deliveries/:id/failed` and
  `POST /api/login-codes` accept an empty body, or one sent without a JSON content type, and treat it as `{}`.
  `POST /api/deliveries/:id/delivered` and `DELETE /api/agents/:id` read no body. Every other
  request with a body needs `Content-Type: application/json`.
- **SSE.**
  - Each stream first sends `event: ready` with data `{}` once it is subscribed. Reload on it, which
    also catches up after a reconnect.
  - An event named `message` is sent with **no `event:` line**, because `message` is the SSE
    default name. `EventSource` dispatches it as `message`; a hand-written parser must treat a
    block without `event:` as `message`.
  - Every other event has an `event:` line and one JSON `data:` line.
  - A `: keepalive` comment line is sent every 15 s.

  | Event | Stream | Data |
  | --- | --- | --- |
  | `version` | artifact | `{artifactId, version: {number, author, message, createdAt}}` |
  | `thread` | artifact | `{thread}` (created, resolved or reopened) |
  | `message` | artifact | `{threadId, message}` (a reply or a chat message) |
  | `agent` | artifact | `{link}` (the linked session's status, or a new link) |
  | `delivery` | artifact | `{delivery: {id, state, reason?, threadIds, messageIds}}` |
  | `artifact` | global | `{artifact}` (published, new version, relinked, a comment opened or resolved) |
  | `agent` | global | `{agent}` |

### Auth

- **Agents** send `Authorization: Bearer <token>`. On first start the server writes a random token
  to `<state>/agent-token` (mode 0600). The state directory defaults to
  `$XDG_STATE_HOME/artifacts` (`~/.local/state/artifacts`), overridden by `ARTIFACTS_STATE_DIR`.
  Phase 0 has **one** token per server, shared by every agent and the CLI (per-host tokens come in
  Phase 3).
- **Humans** sign in with a browser session:
  1. Something holding the token (`artifacts open [slug]`, or the banner of `artifacts serve`)
     calls `POST /api/login-codes` and gets a random one-time code, valid for 2 minutes and
     stored hashed, inside a URL.
  2. `GET /login?code=…&next=/a/<slug>` redeems the code once. It creates a session (a random
     32-byte secret, stored hashed, expiring after 30 days), sets the cookie `artifacts_session`
     (`HttpOnly; SameSite=Strict; Path=/`, plus `Secure` when the origin is https), and redirects
     with `303` to `next`. Only a path on this server is accepted; anything else goes to `/`. A
     used, expired or unknown code gets `401`.
  3. Every human `/api` request needs a valid session cookie, GETs and SSE included (`401`
     otherwise). Mutating requests also need `Content-Type: application/json` and an `Origin`
     equal to the server origin (CSRF guard, `403`).
- The person is `owner`. With `serve --trust-tailscale`, a valid `Tailscale-User-Login` (`user@domain`,
  never starting with `agent`) names them instead; without the flag the header is ignored.
- Every request must carry a `Host` matching the configured origin (DNS-rebinding guard, `403`).
  The bearer token is never given to the browser.
- **Client config** (bridge and CLI): `ARTIFACTS_URL` (default `http://127.0.0.1:7420`) and
  `ARTIFACTS_TOKEN_FILE` (default `<state>/agent-token`), or `~/.config/artifacts/client.json`
  `{ "url": ..., "tokenFile": ... }`. The token is read from the file by the host process, never
  passed through an environment variable to the model.

### Agents and deliveries (bearer only)

| Request | Body | Response |
| --- | --- | --- |
| `POST /api/agents` | `{host, sessionId, sessionName?, cwd, harness}` | `200 {agentId}`; upserts on host + sessionId |
| `POST /api/login-codes` | `{next?: string}` (a path on this server, e.g. `"/a/q3-plan"`), or an empty body | `201 {code, url}`: `code` is single-use for 2 minutes; `url` is the absolute login URL, `<origin>/login?code=<code>&next=<next, URL-encoded>`, with `&next=` left out when `next` is absent, `/`, or not a local path |
| `POST /api/agents/:id/claims?wait=25` | `{activity?: "working" \| "idle"}`, or empty | `200 {delivery}` or `204` after up to `wait` s (absent = 0, capped at 30); doubles as heartbeat (online if seen in the last 60 s); claiming leases the delivery for 120 s, an expired lease requeues it, to the artifact's link at that time (agent and conversation), and after 5 expiries the delivery fails with `not acknowledged after 5 leases`; one active lease per agent: a claim while the agent still holds an unexpired lease returns that same delivery again with the lease renewed (a restarted bridge resumes at once; the `artifact:<deliveryId>` requestId dedups), and a newer claim from the same agent ends an older waiting one with `204`; unknown agent → `404` (re-register) |
| `POST /api/deliveries/:id/delivered` | `{}` | `204`; idempotent; also after `failed` or a lease expiry, which it overrides (the session did get it) |
| `POST /api/deliveries/:id/failed` | `{reason?}`, or empty | `204`; items go back to the human as not delivered; a failed delivery is never claimed again (sending the thread again queues a new one) |
| `DELETE /api/agents/:id` | | `204`; marks offline on clean shutdown and ends the agent's waiting claim with `204` |

A delivery:

```json
{ "id": "dl_…", "agentId": "ag_…", "conversation": null, "steer": false, "createdAt": "…",
  "artifact": { "id": "ar_…", "slug": "q3-plan", "kind": "doc", "title": "Q3 plan", "version": 3,
                "url": "http://127.0.0.1:7420/a/q3-plan" },
  "note": "optional note typed when sending a batch",
  "items": [
    { "type": "comment", "threadId": "th_…", "version": 3, "where": "the paragraph starting 'Revenue…'",
      "quote": "Revenue grows 40%", "body": "source?", "author": "owner" },
    { "type": "chat", "messageId": "ms_…", "body": "make the intro shorter", "author": "owner",
      "where": "selection: the heading 'Intro'", "quote": "…" } ] }
```

A comment item's `body` is the thread's human messages that were not delivered yet (or whose
delivery failed), joined by blank lines; a human reply therefore makes a thread unsent again.
Every artifact object also carries its `link` and `openComments` (open comment threads), and a
message carries `context` (chat) and, for human messages, `delivery`.

**Doc anchors.** A doc comment anchors to a text selection, to a whole block, or to a spot inside
an embedded figure:

- `{type: "text", exact, prefix?, suffix?, headingPath?}`: a W3C TextQuote over the rendered text.
  Anchors stored before blocks existed have no `type` and decode as text.
- `{type: "element", tag, role, text, headingPath, index, row?, column?, selector?}`:
  - `role` is one of `paragraph`, `heading`, `list item`, `code block`, `table`, `table row`,
    `table cell`, `image`, `quote`, `diagram` or `chart` (a whole embedded figure, `tag` `figure`).
  - `text` is the block's text (an image's alt text; a chart's title or description; a
    diagram's first line, such as `flowchart LR`), at most 300 characters.
  - `index` is the block's position among blocks of that tag under the same headings.
  - `row` (1-based, header row included) and `column` (the header text) locate table rows and
    cells.
- `{type: "embed", embed: "mermaid" | "vega-lite", headingPath, index, inner}`: a node, edge or
  group of an embedded diagram, or a mark of an embedded chart.
  - `index` is the figure's position among the embeds of that type under the same headings; the
    figure is found again by `headingPath`, `embed` and `index`. A doc that no longer has it
    keeps the thread but loses its pin.
  - `inner` is the anchor the standalone kind makes: a diagram anchor for `mermaid`, a chart
    anchor for `vega-lite`. Its `point` is a fraction of the drawn figure.
- Chart anchors (standalone or inside a doc) may carry `mark`: `bar`, `point`, `line`,
  `area`, `slice`, `rule`, `label`, `trail`, `image` or `mark`.

The server describes either kind for `where`, for example `the list item under 'Q3 plan › Risks':
'Effect UI is a preview release.'` or `the table cell (row 3, 'Revenue') under 'Q3 plan ›
Numbers': '120'`, and uses the block's `text` as the `quote`. A spot inside a figure reads `the
node 'Auth service' (id A) in the diagram under 'Q3 plan › Architecture'` or `the bar month=Mar,
revenue=120 in the chart under 'Q3 plan › Numbers'`, quoting the node's label or the mark's
fields; a standalone chart's mark reads `the bar where month=Mar, revenue=120`. Diagram anchors may name an
`element` (`node`, `edge` or `cluster`), described as `the edge 'Web → Auth service (login)' (W --> A)` or
`the group 'Backend' (id Back)`: the parenthesis is the Mermaid source reference, the id of a
node or subgraph (left out when it equals the label), and for an edge its ends' ids from the anchor's
`from` and `to` (else its Pele id `L_<from>_<to>_<n>`), so the agent finds the element in the source
even when labels repeat. The bridge only formats `where` and `quote`, so new anchor shapes need no
bridge change.

Versions are always numbers in responses (`artifact.head` is the head number). Every `:id` in an
artifact path accepts the id or the slug. A thread's (and a chat message's) `delivery` is
`{id, state: "queued" | "leased" | "delivered" | "failed", reason?, at}`, or `null` when never sent.

**Agent authorship.** The bearer token is per server (per host from Phase 3), not per session, so bearer requests that
write (publish, versions, chat, messages, thread state) send `X-Artifacts-Agent: <agentId>`.
Without it the author falls back to the artifact's linked agent. The header is not verified: with
one owner and one token, any agent may name any other. An agent author is
`agent:<sessionName>`; a session registered without a name (null, empty or blank `sessionName`)
is `agent:<short id>@<host>`, where the short id is the first 8 characters after the
`<timestamp>-` of its session ID (`agent:e88ff038@palantir`). Registering again with a name renames
it; an empty name keeps the one it has. The UI's link pill names an unnamed session the same way.

`conversation` is `null` for main or a pi-durable conversation number. `where` comes from the
kind's `describeAnchor`; `quote` is at most 300 characters. The server does not sanitize for the
session; the bridge does.

### Artifacts, threads and chat (bearer or human)

| Request | Body | Response |
| --- | --- | --- |
| `GET /api/artifacts` | | `{artifacts: [...]}` |
| `POST /api/artifacts` | `{kind, title, slug?, files: {path: text}, link?: {agentId, conversation}}` | `201 {artifact, version, url}`; a bearer publish without `link` stays unlinked |
| `GET /api/artifacts/:idOrSlug?version=` | | `{artifact, version, files: [{path, mediaType, size, sha256}], link: {agentId, conversation, agent: {sessionName, sessionId, host, online, activity}} \| null}` |
| `POST /api/artifacts/:id/versions` | `{baseVersion, files, message?}` | `201 {version}` or `409 {head}` when `baseVersion` is not the head |
| `GET /api/artifacts/:id/versions` | | `{versions: [{number, author, message, createdAt}]}` |
| `GET /api/artifacts/:id/versions/:n/files/*path` | | the raw file, with its media type, `nosniff` and `Content-Security-Policy: default-src 'none'; sandbox` |
| `GET /api/artifacts/:id/read?version=` | | `{version, text}`: the kind's agent projection |
| `PUT /api/artifacts/:id/link` | `{agentId, conversation}` | `200 {link}`; `agentId: null` unlinks; queued deliveries move to the new agent and conversation, leased ones when their lease expires |
| `GET /api/agents` | | `{agents: [...]}` with `online`, `activity`, `sessionName`, `host` |
| `GET /api/artifacts/:id/threads` | | `{threads: [{id, kind: "comment" \| "chat", version, anchor, where, state, delivery, messages: [{id, author, body, at}]}]}`; one `chat` thread per artifact |
| `POST /api/artifacts/:id/threads` | `{version, anchor, body, send?: boolean}` | `201 {thread}`; `send` queues a delivery at once (on an unlinked artifact the thread stays unsent, no 409) |
| `POST /api/threads/:id/messages` | `{body}` | `201 {message}`; the author comes from auth (`owner`, or `agent:<sessionName>` / `agent:<short id>@<host>`) |
| `PATCH /api/threads/:id` | `{state: "open" \| "resolved"}` | `200 {thread}` |
| `POST /api/artifacts/:id/send` | `{threadIds, note?, steer?}` | `201 {delivery}`; people only (`403` for the bearer); `409` when the artifact has no link; a thread already queued or leased with no reply since is skipped, and `400` when nothing is left |
| `POST /api/artifacts/:id/chat` | `{body, steer?, context?: {version, anchor}}` | `201 {message, delivery?}`; from a human it also queues a delivery; from an agent it only posts |
| `GET /api/artifacts/:id/events` | | SSE: `ready`, then `version`, `thread`, `message`, `agent`, `delivery` (see Wire format); heartbeat comment every 15 s |
| `GET /api/events` | | SSE for the artifact list: `ready`, then `artifact`, `agent` |

### Bridge behaviour (pi-durable)

- Start only when a token can be read (config file, `ARTIFACTS_TOKEN_FILE`, or the default token
  file a local server wrote). An unreachable server is retried quietly with backoff (up to 60 s)
  and reported once, never per attempt.
- Register when the session opens and whenever a claim answers `404` for the agent. Claim in a loop
  with backoff on errors, stop on close and send `DELETE`.
- Submit each delivery with `requestId: "artifact:<deliveryId>"`, `whenBusy` from `steer`,
  `onAbort: "keep"`, and an entry of kind `pi-durable.artifact-message`; then ack. A repeated
  delivery hits the same `requestId` and is not submitted twice.
- Sanitize every untrusted field: strip bidirectional and zero-width characters, never let the
  text start with `/`, fence quotes.
- `activity` in the claim body follows the session's run state.

## Implementation (Phase 0)

The server, the `doc`, `diagram` and `chart` kinds and the web UI live in
`home/noghartt/features/artifacts/`, one npm workspace:

- `shared/`: Protocol v0 as one Effect `HttpApi` (`Api.ts`), its Schemas (`Domain.ts`) and the
  anchor Schema of each kind (`Anchors.ts`).
- `server/`: Effect 4.1 on Node 24, run from source. `Store.ts` wraps `node:sqlite` (WAL) and the
  blob directory; `Claims.ts` is the long-poll, woken through a `PubSub` (`Events.ts`), with a
  `Deferred` per waiting claim; `Http.ts` holds the handlers, the auth middleware, the Host guard
  and the web routes; `kinds/` has one module per kind; `cli.ts` is the `artifacts` command.
- `web/`: the Effect UI app (Vite), described in Web UI below.
  - Each kind's view is a mount island: `doc` renders Markdown with marked + DOMPurify,
    `diagram` with Pele, and `chart` with vega-embed. Chart expressions run in
    vega-interpreter, so the page needs no `eval`.
  - `float/place.ts` is the one floating-position utility.
  - `components/Conversation.ts` is the stream.
- `tests/` (vitest + `@effect/vitest`): the server over real HTTP, including
  `bridge-contract.test.ts`, which plays the bridge's side of this protocol. The web side has
  Story and Scene tests next to its components, on happy-dom. The Nix build runs all of them, the
  type checks and an install check of the packaged CLI.

### Web UI

The UI follows claude.ai with an artifact open. It uses warm neutrals and a terracotta accent,
system sans for the interface and a system serif for prose, with no webfonts.

- **Theme.**
  - The UI is light by default, whatever the OS asks for. Dark is a choice, and "system" follows
    the OS.
  - The preference (`light`, `dark` or `system`) is kept in localStorage as `artifacts.theme`
    and applied as `data-theme` on `<html>`.
  - The served `index.html` already carries `data-theme="light"`, so the first paint is light
    without an inline script. `main.ts` applies a stored choice before mounting.
  - The stylesheet's base palette is light. The dark one applies under `[data-theme="dark"]`, or
    under `[data-theme="system"]` when `prefers-color-scheme: dark`; that query is the only place
    the OS setting is read, and `color-scheme` follows the theme.
  - Pele diagrams, highlights, code blocks, the sign-in page and the home page all draw from those
    CSS variables.
  - Charts are drawn again with the resolved theme when it changes. The app passes it down;
    vega-embed's dark theme is used for dark.
  - The control is an icon button at the right of the top bar on every page. It cycles
    Light → Dark → System, and its tooltip and label name the current choice.
- **Figures in docs.**
  - A fenced block whose info string's first word is exactly `mermaid` or `vega-lite` (lower
    case) is drawn in place of its code, at the content's full width. Any other fence stays code,
    and agent messages in the conversation never draw figures.
  - Each figure has a caption bar naming its kind ("Mermaid diagram", "Vega-Lite chart") and a
    "View source" toggle that shows the block's code.
  - Mermaid blocks are drawn by Pele, themed by the same CSS variables as the diagram kind.
    Vega-Lite blocks go through the chart kind's path: the server checks every ```vega-lite
    block of `index.md` with the chart kind's rules and refuses the version (400) naming the
    block's line, and the UI forces the same embed options and refusing loader.
  - A single-view chart (`mark` or `layer`) without a `width` fills the column
    (`width: "container"`) and is drawn again, debounced, when the column changes width.
    Charts are drawn again for a new theme.
  - A block Pele or vega-embed cannot draw shows its message in an error box; the rest of the doc
    renders. Mermaid blocks are not checked on the server, so Pele's parser message is the
    first report.
  - Only the libraries' SVG reaches the page: the Markdown keeps going through marked and
    DOMPurify, and a figure's source never passes through HTML.
  - A figure's labels and source are not part of the doc's text, so text anchors and their
    context are prose only.
- **Zoom, pan and expand** (`web/src/kinds/zoom.ts`, no dependency), for doc figures and the
  `diagram` and `chart` kinds alike:
  - Buttons − + Fit Expand sit in a doc figure's caption bar, or above a standalone figure.
  - Inline, the page keeps its scroll: only Ctrl/Cmd+wheel (and trackpad pinch, which browsers
    send as Ctrl+wheel) zooms, as on GitLab's docs. A focused figure also takes + − 0 and the
    arrow keys. Zoomed, a drag pans and two fingers pinch. The figure never shrinks below its
    drawn size inline; the maximum is 8×.
  - Expand fills the window (`position: fixed`, z-index 30): under the floating composer,
    popovers and hover outline (35–40), so commenting works expanded. The wheel pans there,
    the drawing starts fitted to the window, and Escape (not from inside a popover) or Close
    leaves. The drawing keeps its inline width while expanded, so charts are not drawn again.
  - One CSS transform moves a layer holding the drawing and its pins, so a pin stays on its
    node or mark at any scale; pins are counter-scaled (`--pin-scale`) to keep their size.
    Points stay fractions of the layer's transformed box, so anchors do not change with zoom.
    A Pele zoom or Vega's scale-bound selections would each move only the drawing, and the
    latter takes the drag that comment mode needs.
  - A drag past 4 px swallows the click that follows (a window capture listener, ahead of the
    doc's own capture listener), so panning never picks a comment target. In comment mode the
    figure's own buttons still work. A moved view drops the stale hover outline.
- **Comments on diagram elements** (standalone `diagram` and ```mermaid blocks, `web/src/kinds/diagram.ts`):
  - Pele's SVG gives every node, edge and group a `data-id` (a node's or subgraph's Mermaid id,
    `L_<from>_<to>_<n>` for an edge). A comment stores it as `nodeId` with `element`, the label,
    the point, and for an edge its ends' Mermaid ids `from`/`to`.
  - Each edge gets a 14 px transparent copy of its line on top (`.pele-edge-hit`), so a click
    near the hairline picks the edge instead of the group under it.
  - Open comments outline their element (`.diagram-mark`, the active thread's `.diagram-mark-active`).
  - Pins are placed again by id on every paint: at the stored point while it still lies on
    its element (for an edge, on its wide line), else at the element's centre (an edge's middle)
    when a new version moved it. An edge whose id changed is found by its ends. A comment
    whose element is gone from this version keeps its old point with a faded, dashed pin
    ("Not in this version").
- **Dashboards.** `layout: dashboard` in the frontmatter draws the doc as a dashboard:
  - The H1 and what comes before the first H2 are the header.
  - Each H2 section is a card in a grid (`repeat(auto-fit, minmax(22.5rem, 1fr))`, so one
    column on phones and on the 700–1099 px layout, two or three on wide screens).
  - A section whose H2 line ends with `{.wide}` spans the full row; the marker is not part of
    the title (or of heading paths).
  - Blocks keep their order, so anchors are the same as in the plain layout. Without the
    frontmatter key a doc renders as before.
- **Layout.**

  | Width | Layout |
  | --- | --- |
  | ≥ 1100 px | The conversation column on the left (320–640 px). Its drag handle, also moved with the arrow keys, sets the width, which is remembered in localStorage. The artifact panel is on the right, with its own scroll. The column collapses, so the artifact takes the full width, with the header's sidebar button or `[` (ignored while typing). The collapse is remembered next to the width, and the transition is skipped under `prefers-reduced-motion`. |
  | 700–1099 px | The artifact fills the width; the conversation is a drawer from the right, opened by the same sidebar button. |
  | < 700 px | One pane at a time, with a "Chat \| Artifact" toggle at the top. Popovers become bottom sheets, and tap targets are at least 44 px. |

  The page never scrolls sideways; wide code blocks and tables scroll inside their own box.
- **Panel header.**
  - The sidebar button: it shows or hides the conversation, has `aria-expanded`, and carries the unread badge while the conversation is hidden.
  - The title and a kind badge.
  - The version switcher (‹ v2 of 3 ›; the label jumps to the latest).
  - The session pill: `session X on host · working | idle | online | offline`, or `not linked`.
  - Copy link, Download, and the Comment mode toggle.
- **Conversation.**
  - One chronological stream. The owner's messages are bubbles. The agent's messages are serif
    prose, rendered as Markdown through the same safe path as docs. Comment threads are cards:
    their number, the anchor (`› Intro · 'Revenue grows 40%'`), the messages, the delivery
    state, a reply box, and Resolve/Reopen.
  - Filter chips: All · Comments · Open · Resolved.
  - A bar sends the open comments not sent yet, with an optional note.
  - The composer is pinned at the bottom. Enter sends and Shift+Enter breaks the line. The
    Interrupt toggle delivers the message as a steer.
- **Re-opening.** Ask and "Reply in the conversation" re-open a collapsed column; a new agent message only raises the badge.
- **Commenting on text.** A selection gets a small toolbar:
  - **Comment** opens a composer anchored to the selection.
  - **Ask** attaches the selection to the chat composer as a removable quote chip. There is one
    at a time, since Protocol v0's chat context holds one anchor.
- **Commenting on elements.** Comment mode is the header toggle, or `c`; Esc leaves. While it
  is on:
  - The element under the pointer is outlined with a label chip: `List item`,
    `Cell (row 4, 'Accounts')`, `Node 'Auth service'`, `Edge 'Web → Auth service (login)'` or
    `Bar month=Mar, revenue=120`.
  - Inside a doc's figures the same labels apply to nodes, edges, groups and marks; the caption
    bar, the background, an axis or a legend gives the whole figure (`Diagram`, `Chart`).
  - A click opens the composer there. A figure click with nothing under it anchors to the point
    (on standalone diagrams and charts).
  - Links do not navigate.

  Outside comment mode, clicks and selections behave normally.
- **Markers.**
  - Text anchors are highlighted with the CSS Custom Highlight API; browsers without it get
    the badges only.
  - Element anchors get a tinted outline.
  - Every open thread has a numbered badge: in the doc's right margin, or as a pin at its point
    on figures (including a doc's embedded figures). A marker opens the thread in a popover (a bottom sheet on phones) and marks
    its card.
  - Hovering a card highlights its anchor. Clicking a card's anchor scrolls the artifact to the
    anchor and flashes it.
- **Positioning.**
  - `place()` puts a floating element beside its anchor and flips it when that side has no room.
  - It shifts the element along the edge to stay inside the artifact panel when it fits there,
    and always clamps it fully inside the viewport.
  - The `Float` mount applies it on scroll, resize and size changes. It keeps anchors in the
    artifact panel's content coordinates.
- **Connections.** HTTP/1.1 allows six connections per server, and each page holds one or two
  event streams. Pages are therefore `no-store`, which keeps them out of the back-forward cache,
  and a page hidden into that cache anyway closes its streams and reloads when restored.

### Running it

- `artifacts serve [--host 127.0.0.1] [--port 7420] [--origin URL] [--trust-tailscale] [--unsafe-bind]`.
  It refuses a bind beyond loopback unless `--unsafe-bind` is given (Phase 3 sits behind
  `tailscale serve`, which forwards to loopback). `--trust-tailscale` is accepted only for a
  loopback bind with an https `--origin`. The banner prints a one-time sign-in URL. The state directory is
  `$ARTIFACTS_STATE_DIR`, else `$XDG_STATE_HOME/artifacts` (`~/.local/state/artifacts`): it holds
  `artifacts.sqlite`, `blobs/<aa>/<sha256 rest>` and `agent-token` (mode 0600, written on first
  start; an existing file is set back to 0600). `ARTIFACTS_ORIGIN` sets the origin, and `ARTIFACTS_LEASE_MS` the lease length (for
  tests). The wrapper sets `ARTIFACTS_WEB_DIR` to the built UI.
- `artifacts publish <file|dir> [--kind doc|diagram|chart] [--title T] [--slug S] [--json]` prints
  the URL first. The kind is inferred from the files when not given. With a `--slug` that exists, it
  publishes a new version of that artifact.
- `artifacts open [slug]` mints a one-time sign-in link with the token and opens it, which signs the
  browser in for 30 days and lands on the artifact (or the list). Over SSH it only prints the link.
- `artifacts token` prints the token file's path.
- Development: in the feature directory, `nix shell nixpkgs#nodejs_24 -c npm ci`, then `npm test`,
  `npm run check` and `npm run build`. In `web/`, `npx vite` serves the UI and proxies `/api` to
  `ARTIFACTS_URL`.

### Effect UI pin

`@effect/ui` and `@effect/ui-kit` come from pkg.pr.new at commit
`9a74c8278e18ceea2ef0aa153d1b78fb69a8694a` of Effect-TS/ui (main, 2026-11-30; the repository is
archived).

**Supply risk.** These two packages are on no registry. The lock pins each tarball's sha512, and
`npmDepsHash` pins the whole dependency set, so a build is reproducible for as long as pkg.pr.new
serves those URLs (or a Nix store or binary cache still holds the fetched dependencies). If
pkg.pr.new stops serving them, the recovery path is:

1. Build `packages/ui` and `packages/ui-kit` from the archived GitHub source at the pinned SHA
   (pnpm workspace, `pnpm build`), or take them from a mirror.
2. `npm pack` both packages and serve the tarballs from a URL of our own, or vendor them then.
3. Point `web/package.json` at the new tarballs and refresh the lock and `npmDepsHash` as for a
   bump.

The tarballs are not vendored into this repository.

To bump the pin:

1. Put the new SHA in both URLs in `web/package.json`. Every Effect UI package must come from the
   same SHA.
2. Run `npm install`. `.npmrc` sets `legacy-peer-deps`.
3. Set `npmDepsHash` in `package.nix` to `lib.fakeHash`, build, and paste the hash the build
   reports.
4. Read `node_modules/@effect/ui/AGENTS.md` for API changes, then run the tests.

Workarounds Effect UI and Effect forced:

- **Markdown.** `MarkdownParser` rejects the whole document on task lists, raw HTML, reference
  links, footnotes or frontmatter, which agent-written Markdown is full of. Docs therefore render
  with marked + DOMPurify in a mount. Raw HTML shows as text, frontmatter is dropped, and links
  open in a new tab with `noopener`. Footnotes are our own marked extension
  (`web/src/kinds/footnotes.ts`): `[^label]` and its `[^label]: ...` definition link both ways, the
  definition renders in place rather than in a list at the end, and the doc view scrolls to the
  target and flashes it instead of changing the URL hash, which the router owns.
- **File paths.** `HttpApiClient` does not fill in the `*` path wildcard of the raw-file endpoint,
  so the UI fetches files with a plain `HttpClient` (`FileText` in `web/src/queries/Artifacts.ts`).
- **Peers.** `@effect/platform-node`'s index loads `NodeRedis`, which needs the `redis` peer. The
  server deep-imports `@effect/platform-node/NodeHttpServer`, and `legacy-peer-deps` stops npm
  from installing redis or failing on Effect UI's unmet peers.
- **Inline styles.** The UI's CSP allows inline styles (`style-src 'self' 'unsafe-inline'`), because
  Pele's SVG and Effect UI's route announcer use style attributes. Scripts stay `'self'` only, with
  no `unsafe-inline` and no `unsafe-eval`.

### Charts load nothing

A chart, and every ```vega-lite block of a doc, must be a Vega-Lite spec with inline data. The server rejects any
non-Vega-Lite `$schema`, Vega's `marks`/`signals`, a `url` in any data source (recursive:
layers, lookups, data arrays), and `usermeta.embedOptions`. The UI drops `usermeta`, forces
`mode: "vega-lite"` and `actions: false`, and hands vega-embed a loader that refuses every load.

### Wire details

The wire format (error bodies, empty bodies, SSE events) and the additions the server made
(`?version=`, unlinking, relinking moving queued work, unsent threads on unlinked artifacts, raw
file headers) are part of Protocol v0 above; `tests/bridge-contract.test.ts` checks the bridge's
side of it.

# ACP, A2A and remote sessions

pi-durable sessions can be driven from outside its TUI:

- **ACP** (Agent Client Protocol, Zed's): `pi-durable acp` is an ACP agent over stdio. An ACP client (Zed, any
  other) lists, opens, creates and prompts pi-durable sessions. Locally it runs them in-process; with `--remote` it
  reaches a machine through the harness Worker's relay, where `pi-durable host` opens the sessions.
- **A2A** (Agent2Agent, v1.0): the harness Worker serves an Agent Card and the A2A JSON-RPC binding, so other agents
  start and follow sessions (cloud ones, or on a machine the caller is allowed to use).
- Both are thin adapters over one **Session Protocol** (v1, below), the contract `plans/harness-cloud.md` §3 asks for.

```
ACP client ─stdio─ pi-durable acp ──(local)── SessionProvider: owned (in-process) | follower (inbox + read-only)
                         │
                         └─(--remote) Session Protocol ─WS─▶ Worker RelayDO(host) ◀─WS─ pi-durable host (machine)
A2A client ─HTTP─▶ Worker /a2a ─▶ SessionDO (cloud)  |  RelayDO(host) rpc ─▶ pi-durable host
```

## Session providers (pi-durable, `src/session-provider.ts`)

One interface behind ACP, the host daemon and the remote client:

```ts
interface SessionSummary {
  id: string;            // the session directory's name, `<13 digits>-<uuid>`
  cwd: string;
  title?: string;        // meta.json name, else the first message
  updatedAt: string;     // ISO
  busy: boolean;         // meta.json live.busy while held
  held: boolean;         // another process holds the session (isSessionOpen)
}
interface SessionProvider {
  list(filter?: { cwd?: string }): Promise<SessionSummary[]>;
  create(options: { cwd: string; agent?: string; profile?: string; sandbox?: string }): Promise<SessionHandle>;
  open(id: string): Promise<SessionHandle>;   // owned when free, follower when another process holds it
  close(): Promise<void>;                     // closes every handle it opened
}
interface SessionHandle {
  readonly summary: SessionSummary;
  readonly mode: "owned" | "follower";
  history(): Promise<EntryRecord[]>;          // the main conversation, whole, oldest first
  subscribe(listener: (update: SessionUpdate) => void): () => void;
  submit(text: string, options: { whenBusy: "steer" | "followUp"; requestId: string }): Promise<boolean>;
  abort(): Promise<void>;
  // Owned only: the session's Approvals; follower handles answer approvals in the holding process.
  onApproval(handler: (ask: ApprovalAsk, signal: AbortSignal | undefined) => Promise<ApprovalAnswer>): () => void;
  profiles(): { current: string; available: { id: string; name: string; description?: string }[] };
  setProfile(name: string): Promise<void>;     // owned only
  commands(): { name: string; description?: string }[]; // prompt templates and skills, as /name
  close(): Promise<void>;
}
interface SessionUpdate { entries: EntryRecord[]; live: LiveState; }  // entries committed since the last update
interface ApprovalAsk { title: string; message: string; choices?: { value: string; label: string; description?: string }[] }
type ApprovalAnswer = boolean | string | undefined;  // choice value; undefined = dismissed
```

- **Owned** wraps `openDurable` (`src/runtime.ts`): the TUI's own controller (`submit` expands skills and templates
  and runs UserPromptSubmit hooks; `abort`; `setProfile`) and view source. It registers on the session's `Approvals`
  only while an `onApproval` handler is set, so without a client every request is still refused.
- **Follower** is `pi-durable follow`'s mechanism: a read-only Harness polled on the database fingerprint, and
  prompts and aborts through the session's inbox (`sendToSession`), so the holding process (a TUI or the host
  daemon) runs them. No approvals, no profile changes.
- **Conversations.** A handle is the session's main conversation (ID 1), the one the TUI opens. Subagents and branches
  show as tool calls in it; driving another conversation is out of scope for v1.

## ACP agent (`pi-durable acp`, `src/acp.ts`, `src/acp-map.ts`)

ACP v1 (protocolVersion 1), newline-delimited JSON-RPC 2.0 on stdin/stdout; logs go to stderr only.

| ACP | pi-durable |
|---|---|
| `initialize` | `agentCapabilities`: `loadSession: true`, `sessionCapabilities: { list: {}, resume: {} }`, `promptCapabilities: { image: false, audio: false, embeddedContext: true }`; `agentInfo` name `pi-durable` and the Pi version; `authMethods: []` |
| `session/new {cwd, mcpServers}` | `provider.create({cwd})`; `_meta.piDurable.{agent,profile,sandbox}` pass through. `mcpServers` are ignored (pi's `mcp.json` applies). Response carries `modes` (profiles) |
| `session/list {cwd?, cursor?}` | `provider.list` → `sessions: [{sessionId, cwd, title, updatedAt}]` |
| `session/load {sessionId, cwd}` | `provider.open`, replay `history()` as `session/update`s, then live updates |
| `session/resume {sessionId, cwd}` | as load, without the replay |
| `session/prompt {sessionId, prompt}` | text blocks joined; `resource`/`resource_link` blocks become `@path` references or fenced text. `submit(whenBusy "followUp", requestId = JSON-RPC id + session)`; resolves when the run that took it ends: `end_turn`, `cancelled` after `session/cancel`, `max_turn_requests` for a turn limit, else a JSON-RPC error carrying `runFailure` |
| `session/cancel` | `abort()` |
| `session/set_mode {modeId}` | `setProfile` (owned), else error |
| `session/request_permission` (agent → client) | an `ApprovalAsk`: options `allow_once`/`reject_once`, or one option per choice (`kind: allow_once`, a choice named cancel/keep as `reject_once`); `cancelled` outcome → undefined |
| `session/update` (agent → client) | from `acp-map.ts`, below |

`acp-map.ts` is pure (unit-tested): an `AcpMapper` per session turns history and `SessionUpdate`s into ACP
`session/update` params, keeping enough state to send deltas:

- user input entries (`isInput`) → `user_message_chunk` (on replay only; a live prompt's own input is not echoed);
- the partial in `live.generation.message` → `agent_message_chunk` / `agent_thought_chunk` with only the text not yet
  sent; the committed `pi.assistant` entry completes it (send any remaining suffix, never repeat);
- tool calls in an assistant message → `tool_call` (`toolCallId` = the call ID, `title` from tool name and its main
  argument, `kind` read/edit/delete/move/search/execute/fetch/think/other, `status: pending`, `rawInput`);
  `live.tools` slots → `tool_call_update` `in_progress` with streamed output as `content`; a `pi.tool-result` entry →
  `tool_call_update` `completed` or `failed` with its text as `content` (edits as `diff` content when the result
  carries old/new text);
- the todo document → `plan` entries (`pending`/`in_progress`/`completed`);
- `available_commands_update` once after new/load/resume; `current_mode_update` when the profile changes.

Usage: `pi-durable acp [--remote <worker-url> --host <name>] [--token-file <file>]`. Zed:
`"agent_servers": { "pi-durable": { "command": "pi-durable", "args": ["acp"] } }`.

## Session Protocol v1 (pi-durable `src/session-protocol.ts`; Worker relays it)

JSON-RPC 2.0 messages, one per WebSocket text frame (or line). A connection is one client; the host keeps its
attachments and approval routing per connection.

Requests (client → host):

| Method | Params | Result |
|---|---|---|
| `initialize` | `{protocolVersion: 1, client: {name}}` | `{protocolVersion: 1, host: {name, version}}` |
| `session/list` | `{cwd?}` | `{sessions: SessionSummary[]}` |
| `session/create` | `{cwd, agent?, profile?, sandbox?}` | `{session: SessionSummary}` |
| `session/attach` | `{sessionId, history?: boolean}` | `{session, mode, history?: EntryRecord[], live: LiveState, profiles, commands}`; then `session/update`s |
| `session/detach` | `{sessionId}` | `{}` |
| `session/submit` | `{sessionId, text, requestId, whenBusy?}` | `{accepted: boolean}`; a repeated `requestId` returns the first result |
| `session/abort` | `{sessionId}` | `{}` |
| `session/setProfile` | `{sessionId, profile}` | `{}` |
| `session/answer` | `{sessionId, approvalId, answer}` | `{}` (first answer wins) |
| `session/get` | `{sessionId}` | `{session, live, lastAnswer?}` (no attachment; what A2A polls) |

Notifications (host → client): `session/update {sessionId, seq, entries, live}`, `session/approval {sessionId,
approvalId, title, message, choices?}` (sent to every attached connection), `session/approvalSettled {sessionId,
approvalId}`, `session/closed {sessionId, reason}`.

Errors: `-32001` host offline (relay), `-32002` no such session, `-32003` cwd outside the host's roots, `-32004` not
allowed for a follower, `-32005` unauthorized.

The host opens a session (owned) on first attach or create and keeps it open while any connection is attached or a
run is going; it closes idle, unattached sessions after 10 minutes.

## Relay (Worker `RelayDO`, one per host: `idFromName(host)`)

| Route | Auth | What |
|---|---|---|
| `GET /relay/hosts` | owner (`API_TOKEN`) | `[{name, online, lastSeen, info}]` |
| `GET /relay/hosts/:host/connect` (WebSocket) | host token: `HOST_TOKENS` secret, JSON `{"<host>": "<token>"}` | the host's socket; a new one replaces the old (close 4000) |
| `GET /relay/hosts/:host/client` (WebSocket) | owner | a client's socket; raw Session Protocol messages |
| `POST /relay/hosts/:host/rpc` | owner, or an A2A client allowed that host | one JSON-RPC request → its response (30 s timeout) |

Tokens travel in `Authorization: Bearer`. Host frames (JSON text):

- relay → host: `{"type":"open","client":"<id>","principal":"owner"|"client:<name>"}`,
  `{"type":"message","client":"<id>","data":<json-rpc>}`, `{"type":"close","client":"<id>"}`;
- host → relay: `{"type":"message","client":"<id>","data":<json-rpc>}`, `{"type":"status","info":{...}}`;
- the literal text `ping` gets `pong` (WebSocket auto-response, so a hibernated relay is not woken); hosts ping every
  30 s.

Clients get, besides relayed messages, notifications `relay/hostOffline` and `relay/hostOnline`; a request while the
host is offline gets error `-32001`. When a host (re)connects, the relay sends `open` for every connected client, which
must re-`initialize` and re-attach on `relay/hostOnline`. Sockets use the Hibernation API; client IDs and principals
live in socket attachments.

## A2A (Worker `src/a2a/`)

- `GET /.well-known/agent-card.json` (public): name, description, `supportedInterfaces` (JSON-RPC at `/a2a`),
  `capabilities: {streaming: true}`, `securitySchemes` bearer, skills: one per routine plus `prompt` (free-form).
- `POST /a2a`, JSON-RPC binding, bearer per client (`A2A_CLIENTS` secret: JSON
  `{"<name>": {"token": "...", "hosts": ["cloud"]}}`, compared in constant time):
  - `SendMessage`: `message.metadata.host` (default `cloud`) must be in the client's hosts. A new `contextId` starts a
    session (cloud: a `SessionDO`; a host: `session/create` through its relay, `cwd` from `metadata.cwd`); a known
    `contextId` continues it. Returns a `Task` (`working`), or waits for the end with `configuration.blocking`.
  - `SendStreamingMessage` / `SubscribeToTask`: SSE of `TaskStatusUpdateEvent`s and the final answer as an artifact.
  - `GetTask`, `CancelTask` (abort); `ListTasks` for the caller's own tasks.
- IDs: `contextId` = `cloud:<hex>` or `host:<name>:<sessionId>`; `taskId` = `<contextId>/<requestId>`.
- States: `working` while the run goes, `input-required` while an approval waits (hosts), `completed` with the last
  answer as a text artifact, `failed` with the run failure, `canceled` after `CancelTask`.
- Trust: A2A clients are untrusted callers. Their sessions record `createdBy: client:<name>`, they see only their own
  tasks, and they never answer approvals.

## Not yet

- The native remote ACP transport (`/acp`, Streamable HTTP + WebSocket) waits for the ACP RFD to settle; the stdio
  bridge (`acp --remote`) covers every client today.
- Access service tokens and the identity layer of `plans/harness-cloud.md` §3b replace `HOST_TOKENS`, `API_TOKEN` and
  `A2A_CLIENTS` when the `harness` stack deploys the Worker.
- Driving non-main conversations over ACP; an inbox for offline hosts; outbound A2A.

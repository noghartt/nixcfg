# Changelog

All notable changes to this nixcfg are tracked here, newest first.
Date-based entries with [Keep a Changelog](https://keepachangelog.com/)
categories (Added / Changed / Fixed / Removed) — dotfiles don't semver.
Add user-facing changes under `[Unreleased]`; move them to a dated header
whenever it feels like a checkpoint.

## [Unreleased]

### Added

- **home/noghartt**: OrcaSlicer (`orca-slicer`) on mellon.

### Changed

- **home/noghartt/pi-durable**: `/artifacts` lists every artifact on the server, not only this session's, in a
  filterable picker (title, kind and version, slug, which session, open comments, age); Enter opens the chosen one
  in the browser signed in, the last item the server's index. `/artifacts <slug>` completes slugs and titles, so an
  artifact from a closed session is easy to find and open again.
- **home/noghartt/pi-durable**: technical work is never delegated below Opus 5.5 at medium. A subagent or swarm
  member that would run on Sonnet or Haiku (its agent's model or its parent's) runs on Opus 5.5 instead, unless its
  agent says `light: true` (simple lookups and decisions); main's and the coordinator's guides say so. `scout` and
  `researcher` stay on Sonnet as light agents; `explore`, `observability` and `pr-babysitter` move to Opus, and
  `sonnet-worker` becomes `spec-worker` (Opus at medium).
- **home/noghartt/pi-durable**: `/research` goes deep instead of wide. The old method (fixed angles, two rounds, an
  evidence-only critic) produced cited catalogues: in its first large run 90 of 192 sources carried a single note
  and 66 of 161 arXiv notes came from abstract pages. Now a short map is followed by a loop: the lead keeps a
  working `draft.md` (theses with note ids and confidence, surprises, open puzzles, ideas; earlier versions kept as
  `draft-r<n>.md`), a new `research-synthesist` agent (Opus, `read` only) brainstorms competing explanations,
  connections, ideas and ranked threads, researchers dive one thread each (full texts, references back and
  citations forward, disconfirming evidence, an interpretation and new questions), and `research-critic` also
  judges depth and draft regressions. It stops when no thread would change the draft or at the round limit (one
  dive round by default, two to four with `--deep`); `--steer` pauses for the user's picks after each synthesis.
  The report leads with insights and keeps labelled analysis and ideas. Tools to match: `lookup openalex` walks
  the citation graph (`cites:W123`, `references:W123`) and shows OpenAlex ids, `lookup arxiv` gives each paper's
  HTML full-text link, and `research_note` reports the lines it appended (note ids) and warns about claims whose
  numbers are not in their quote.
- **home/noghartt/pi-durable**, **home/noghartt/cli**: `lookup openalex` sends `OPENALEX_API_KEY` (mapped from
  `op://Nix/OPENALEX_API_KEY/notesPlain` in `secrets-env.nix`) as `api_key`, so research runs get the account's
  own daily allowance instead of the small budget OpenAlex has shared per IP address since February 2026; without
  the key it says so, and an error never echoes the key. A first `tests/research.test.ts` covers the URL and the
  quote check.
- **home/noghartt/pi-durable**, **AGENTS.md**: a leaner always-on prompt, after Anthropic's "Tool, skill, or
  subagent?" talk: about 76k characters per main request down to 60k (counted input tokens ~28.9k to ~22.5k),
  with the new prompt evals at 24/24 (from 21/24). AGENTS.md went from 22 KB to 9.6 KB: feature detail moved
  to `docs/` (structure, overlays, flake-inputs, mellon, secrets) and the commit rules to the on-demand
  `nixcfg-commit` repo skill. The agent list counts long MCP tool lists; the codemode listing leaves out tools
  already declared and occasional ones (still found by `searchTools`); artifact authoring moved to an
  `artifacts` skill; the todo section only shows with its tool; each rule (waiting, `pane: true`, delegation)
  is said once. Delegation guidance: subagents for breadth, a fresh mind, or keeping output out, never for
  what a few calls do, and every task states the answer's shape; built-in agents state theirs. Contradictions
  removed: polling vs watch, pr-babysit's subagent waiting, swarm push vs repo rules, workers' pull override,
  the rex skill's session renaming, and "never switch" now holds even when asked.
- **home/noghartt/pi-durable**: `parallel` runs up to 20 subagents at once (`maxConcurrency`, still 4 by
  default; was at most 8) and takes any number of tasks (was at most 16). The result is bounded instead: answers
  share about 48,000 characters, short ones whole, long ones cut at a line break with the conversation to read
  for the rest.

### Added

- **infra**, **lib**, **modules**: an infra layer for cloud resources as code (`docs/infra.md`). Stacks in
  `infra/stacks/<stack>` are modules over option-only `modules/infra`, evaluated and checked by `lib/infra` and
  rendered to OpenTofu JSON (`infraConfigurations`); secrets and identifiers stay `op://` references resolved by
  `nix run .#infra -- plan|apply <stack>` for the tofu process alone (plan with read-only tokens, apply with
  credentials in a separate `Infra-Write` vault), state and plans are encrypted, data stores get `prevent_destroy`
  and apply refuses plans that delete one, and providers come from nixpkgs. `bootstrap` creates the R2 state bucket;
  `edge` renders a Cloudflare Tunnel, DNS and Access for what hosts declare in the new `infra.endpoints` option
  (loopback origins, firewall on and the port closed, DNS-safe labels). Checks validate every stack offline against
  the provider schemas; `infra-tests` covers rendering and refusals, `infra-app` the app itself with a fake `op`.
  Nothing is applied yet.
- **infra/harness**: a spike of the agent harness's cloud side (`infra/services/harness`): GitHub webhook ingress
  (HMAC over the raw body with rotation, size caps, event allowlist), routines admitting senders by login or their own
  role, a Queue router (with a dead-letter queue) starting one `SessionDO` per routine and signed body, so
  redeliveries and replays under new delivery IDs start nothing twice, and `SessionDO` hosting Pi's Durable 1.6.0 on
  Durable Object SQLite with alarm wakeups; 32 tests in workerd cover signatures, sender trust, dedupe and a run
  finished after an eviction. Faux model, not deployed.
- **home/noghartt/pi-durable**: `pi-durable prompt-stats` (system prompt and tool sizes per section, no model
  call) and opt-in `pi-durable evals run|compare|list`: 12 scenarios graded on the model's first actions
  (skill loading, delegation, watch, no "Should I", no system switch, edit/write), results under
  `~/.local/state/pi-durable/evals/`; `scripts/run-checkout.sh` measures a branch before a rebuild.
- **home/noghartt/pi-durable**: per-subagent thinking levels: `subagent` and each `parallel` task take `thinking`
  (medium, high or xhigh), else the agent's level, else the parent's; no subagent or swarm member runs below medium,
  and levels are clamped to the child's model. The shipped agents set theirs by role (scouts, researchers, Sonnet
  workers medium; Opus/Codex workers and reviewers high), the agent list shows it, and on Antigravity agents it picks
  the agy model's level variant.
- **home/noghartt/artifacts**: diagrams and charts zoom, pan and expand, in docs and as standalone kinds:
  − + Fit Expand buttons, Ctrl/Cmd+wheel or pinch to zoom (plain scroll stays the page's), drag to pan, keys
  when focused, and a full-window view (wheel pans, Escape closes) where commenting still works. Comment pins
  ride the same transform, so they stay on their node or bar at any scale, and a pan never picks a target.
- **home/noghartt/artifacts**: diagram comments reference the SVG structure: the commented node, edge or group is
  outlined, its pin is found again by the element's id in later versions (faded when the element is gone), edges
  get a wide click target, and the agent's `where` carries the Mermaid source reference (`the node 'Queue' (id Q)`,
  `the edge 'API → Queue' (API --> Q)`), with an edge's ends stored as `from`/`to` in the anchor.
- **home/noghartt/pi-durable**: GPT-6.3 Astra (`openai-codex/gpt-6.3-astra`, released 2026-12-11) in `/model` for
  `pi-durable` and `pi`, through a Nix-linked `models.json` in the agent dir until Pi's catalog lists it; the
  `codex-reviewer`, `research-critic` and `security-reviewer` agents move to it from GPT-6.2 Astra.
- **home/noghartt/pi-durable**: Antigravity agents (`gemini`, `gemini-worker`) run in the background: `subagent` with
  `background: true` and `/agents spawn` start one agy run as a background task of the conversation, reported like a
  background subagent's answer (worktree summary included), counted by `/goal` and `/queue`, shown in the agents
  panel and `conversations list`, stopped with `conversations stop` or `/stop`. agy leads its own process group and a
  stop kills the group, also after a crash (the pid is recorded and checked on reopen); agy never runs twice for one
  call.
- **home/noghartt/pi-durable**: `readOnlyTools` (names or globs) in a server entry of the global `mcp.json` marks tools
  read-only for `mcp: readonly` agents, for servers that annotate only some tools (the Telepatia gateway passes
  annotations only for analytics). Project `mcp.json` files cannot set it; `/mcp` shows how many tools it covers.
- **home/noghartt/pi-durable**: agents' commands (the model's bash, watchers, git and `git twig` helpers, agy) run git
  with `gc.auto=0` and `maintenance.auto=false` (appended to any `GIT_CONFIG_COUNT`) and `GIT_PAGER`/`PAGER`/`MANPAGER`
  set to `cat`, unless a call sets its own; the user's `!` commands keep theirs. `PI_DURABLE_GIT_DEFAULTS=0` turns it
  off.
- **home/noghartt/pi-durable**: new agents `pr-babysitter` (Sonnet, the `pr-babysit` skill as a background subagent,
  stacks bottom-up), `security-reviewer` (Codex: CI trust boundaries, secrets, authorization, data exposure) and
  `observability` (Sonnet, read-only Datadog, Langfuse, Kubernetes, LaunchDarkly and PostHog tools of the Telepatia
  MCP listed by name, since the gateway's partial annotations make `mcp: readonly` drop them; no free SQL).
- **home/noghartt/pi-durable**: the Antigravity (`agy`) integration is back (the `antigravity` tool, `runner:
  antigravity` agents `gemini` and `gemini-worker`, Antigravity swarm members). Google's 2026-12-01 terms allow
  calling the unmodified agy CLI as a subagent or headless from another harness; only reusing its OAuth tokens or
  using agy as a raw model proxy stays banned. The agy model list drops the departing Gemini 3.8 Flash, Argon and
  gpt-oss (also in bare `pi`'s extension).
- **home/noghartt/pi-durable**: Ctrl+V pastes from the clipboard as Pi does: copied files as paths, an image as the
  path of a temp file holding it, else text. It did nothing before, so images could not be pasted.
- **home/noghartt/pi-durable**: `/login [provider]`, pi's `/login`. Bare, it opens pi's provider list with every
  provider's account (OAuth) and API-key sign-in and whether it is configured; an exact provider id signs in at once,
  asking for the method when it has both. Sign-in runs in pi's login dialog beside the agent and is saved to the
  agent dir's `auth.json`. The catalog is refreshed, and a conversation without a usable model gets the provider's
  default. API keys no longer need `pi auth login` (`docs/pi-durable.md` Accounts).
- **home/noghartt/pi-durable**: background tasks like Claude Code's background shells, on `watch`: a hidden command
  watcher keeps its whole output in a log file (named in the tool result and exit report), and `conversations read
  <name>` shows a command watcher's output so far (the log's tail, or its Rex pane). The prompt steers servers such as
  `artifacts serve` to a watch command instead of `&`/`nohup` in bash (`docs/pi-durable.md`, Agent tools).
- **home/noghartt/pi-durable**: the `artifact` tool and its prompt section know doc figures and dashboards: ```mermaid
  and ```vega-lite blocks (inline `data.values` only, no `data.url` or embed options, no `width` to fill),
  `layout: dashboard` with `##` cards and ` {.wide}`, and to present results in one dashboard doc rather than many
  chart or diagram artifacts (`docs/pi-durable.md` Artifacts).
- **home/noghartt/artifacts**: docs that mix text, diagrams and charts. A doc's fenced ```mermaid blocks are drawn by
  Pele and its ```vega-lite blocks by vega-embed, in place of their code, at full width, under a caption bar with a
  "View source" toggle; a block that cannot be drawn shows its parser message in an error box. Charts without a width
  fill the column and are drawn again when it resizes or the theme changes. On publish the server checks every
  ```vega-lite block with the chart kind's rules (Vega-Lite only, inline data, no embed options) and answers 400 naming
  the block's line. `layout: dashboard` in the frontmatter draws the H1 and its text as a header over a responsive grid
  of H2 cards (`{.wide}` at the end of an H2 spans the row). Comment mode and pins work inside the figures: a new doc
  anchor `{type: "embed", embed, headingPath, index, inner}` (described as "the node 'Auth service' in the diagram under
  'Q3 plan › Architecture'"), and a whole figure is an element anchor with role `diagram` or `chart`. Chart anchors
  name their mark (`mark: "bar"`). The server reads Markdown with marked, now a runtime dependency (no new package).
- **home/noghartt/artifacts**: Phase 0 of the self-hosted artifacts server (`artifacts serve`, every host): Protocol v0 as one
  Effect `HttpApi` shared by server and UI, `node:sqlite` metadata with sha256 blobs and versions with compare-and-swap,
  a claim/lease delivery queue whose long-polls wake as soon as work is queued, threads, chat and per-artifact SSE,
  bearer auth for agents; browsers sign in with one-time login codes (`artifacts open`) behind Host and
  Origin guards. An Effect UI app renders `doc` (Markdown), `diagram`
  (Pele) and `chart` (Vega-Lite) artifacts with text-quote or point comments, highlights and pins, a live session link,
  and chat with an interrupt toggle. `artifacts publish|token|open` for the CLI. Vitest suites (including a bridge contract
  test) and type checks run in the Nix build (`docs/artifacts.md` Implementation).
- **home/noghartt/pi-durable**: artifacts bridge and `artifact` tool (`src/artifacts.ts`, Phase 0 of
  `docs/artifacts.md`). With an agent token (`ARTIFACTS_TOKEN_FILE`, `~/.config/artifacts/client.json`, or the one a
  local server wrote), the session registers with the artifacts server, long-polls for comments and chat from the
  browser, and gets each as a message input (`pi-durable.artifact-message`, a collapsed card) exactly once through its
  `artifact:<deliveryId>` request ID, routed to main or the branch it was published from, steering when asked, with
  every untrusted field sanitized, acks retried or dropped by status. The `artifact` tool publishes a doc, Mermaid
  diagram, Vega-Lite chart or directory (or a new version) from inside the working directory (outside only with the
  user's approval; never hidden paths or the token file), reads, lists, replies in and resolves threads, and chats,
  leading with the review URL; `/artifacts` lists the session's artifacts and opens one signed in (a one-time login
  URL, never shown). Off without a token; an unreachable server is retried quietly and reported once
  (`docs/pi-durable.md` Artifacts, `tests/artifacts.test.ts`).
- **home/noghartt/pi-durable**: `watch` with `pane: true` runs a command in a Rex tab of its own (named after the
  watcher, unfocused, kept open), so the user watches a test suite, build or server live while the agent is woken by
  its exit (with the pane's last lines) or a matching line. The tab outlives pi-durable: a reopen waits on the same
  pane instead of reporting it stopped; stopping the watcher closes it, and a rerun with the same name replaces its
  finished tab. Same scrubbed environment as a hidden watcher; outside Rex or in a sandbox it runs hidden
  (`docs/pi-durable.md` Tools, `tests/watch.test.ts`).
- **home/noghartt/pi-durable**: `pi-durable rex`, a board of every pi-durable session for its own Rex tab: open
  sessions are joined to the Rex pane they run in (by the pid owning the pane's Program Status record) and sorted
  by what they need (blocked or failed, done, working, idle, then recently closed), with the Rex session and tab,
  project, last message, agents at work, model and cost. Enter focuses the pane and switches the app to it (with
  Remote Control on), or reopens a closed session in a new Rex tab; the board's own tab reports how many sessions
  wait on you (`docs/pi-durable.md` Rex board, `tests/rex-board.test.ts`).
- **home/noghartt/pi-durable**: code mode on by default, with models: every session installs Durable's `codemode`
  tool with `models.*` (classifiers and image models on the session's credentials), MCP or not, on one shared
  sandbox; MCP no longer installs or removes it (only when it is turned off, as before). Off through pi's
  `defaultTools` (`-codemode`, or a plain list without it) or `PI_DURABLE_CODEMODE=0`; `codemode.inlineBudget` is
  honoured. Profiles filter it by the `tools` rule alone. While a conversation has it, the prompt says when a script
  beats plain tool calls (dependent steps, large output, polling, repeated edits, parallel calls, judging images), and
  the worker agents say so too (`docs/pi-durable.md` Code mode).
- **home/noghartt/pi-durable**: a shared todo list: the `todo` tool (`list`, `add`, `update` by id with status
  `pending|in_progress|done|blocked|cancelled`, owner and note, `remove`), one Durable commit per action, on the
  root conversation's rewindable `pi-durable.todo` document, so subagents (also read-only ones: profiles always keep
  it), `parallel` children and swarm members edit their root's list at once without losing edits, and a `/tree`
  branch starts with the list as of its fork point. Starting an unowned item claims it (keyed by conversation);
  every result shows the bounded list; the prompt stays static but for a rarely changing open-items line. `/todo`
  (`add`, `done`, `rm`, `clear [all]`), a panel above the editor while items are open, and the count on the
  dashboard. `/goal`'s evaluator sees the list (capped at a quarter of its budget) and its continuations list the
  open items; swarm coordinators plan with owners and members claim theirs (`docs/pi-durable.md` Todo list).
- **home/noghartt/pi-durable**: schedules: the `schedule` tool (`create`/`list`/`cancel`, not offered to
  subagents) and `/schedule` send a prompt to the conversation that made them once (`at`: ISO, clock time,
  `in 20m`) or on a recurrence (`every`, at least 1m; `cron` in local time with our own parser, DST-safe: fixed
  times fire once on fall-back day, wildcard hours fire through it, never a past slot). Each schedule is a
  background task that sleeps durably between fires, so fire times survive restarts and a reopen past due fires
  once; delivery follows `/queue`, a fire is skipped while the previous one still waits, and a fire left queued
  by an Esc goes out with the next one. Recurring schedules expire after 7 days unless `until` says otherwise, at
  most 20 per session; they show in the agents panel and `/tasks` (`docs/pi-durable.md` Schedules).
- **home/noghartt/pi-durable**: user hooks in Claude Code's format: `hooks.json` in the agent dir and the trusted
  project's `.pi/hooks.json` run shell commands at `PreToolUse` (deny, ask with the full arguments in a scrollable
  dialog, rewrite arguments), `PostToolUse` (feedback, with the arguments the tool ran with), `UserPromptSubmit`
  (block, attach context), `Stop` and `SubagentStop` (send the agent back to work before `/goal` and `/queue` act,
  at most 8 times in a row), `SessionStart` (context as an entry, written again after a compaction), `SessionEnd`,
  `PreCompact` and `Notification`. Matchers take Durable's tool names and Claude Code's (`Edit|Write`, `Bash`,
  `Task`, `TodoWrite`). Each hook's result is memoized as it exits, so a replay never reruns a finished one; output
  past 256 KiB or unreadable JSON fails closed for gating events. Project hooks (and `.pi/mcp.json` stdio
  servers) need a saved trust decision, checked again at `/reload` and before every project hook runs, so a file
  that appears mid-session or a revoked project runs nothing. `/hooks` lists the configuration and recent runs
  (`docs/pi-durable.md` Hooks).
- **home/noghartt/pi-durable**: file checkpoints and `/rewind`, after Claude Code's: every file the agent's `write`
  and `edit` change is kept before and after the change (content-addressed, verified blobs in the session's
  `file-history/`, read through the conversation's environment, so worktrees and sandboxes work), and `/rewind`
  lists the conversation's messages with how many tracked files changed after each, then restores the code and the
  conversation (a branch just before the message, its text as the draft), the conversation only (`/fork`), or the
  code only (the model is told what changed). Files changed outside the conversation are listed and asked about
  (overwrite, keep, cancel), re-read right before each write, and never overwritten without a dialog; nothing is
  restored while a conversation on the same checkout works or a `!` command runs; a non-isolated subagent's edits
  are part of its parent's history; a restore cut short by a crash is finished on reopen. Bash and `!` commands are
  not tracked (`docs/pi-durable.md` Checkpoints and rewind).
- **home/noghartt/pi-durable**: pi's `!command` / `!!command` (Enter or the follow-up key). The command runs in the
  shown conversation's environment (worktree, sandbox, scrubbed local env) with `shellCommandPrefix`, streams into
  pi's bash card, Esc kills it, and output is bounded like bash with the full output in a temp file. It is recorded
  as a `pi-durable.shell` entry the model reads at its next request without a run (`!`) or never (`!!`), shown on
  reopen and in `/tree`; a crash mid-command never reruns it, and `pi-durable follow` panes refuse it
  (`docs/pi-durable.md` Shell commands).
- **home/noghartt/pi-durable**: `/goal <condition>`, after Claude Code's: the agent keeps working, run after run,
  until an evaluator model (`PI_DURABLE_GOAL_MODEL` or the conversation's) judges the condition met or impossible;
  a durable `afterRun` hook task sends it back with the evaluator's reason, a stall guard pauses after three runs
  without tools (or three unreadable verdicts), Esc pauses, `/goal clear` ends it, and the footer shows
  `◎ goal 4m · 3 turns`. Unbounded by default; `PI_DURABLE_GOAL_MAX_TURNS` / `PI_DURABLE_GOAL_MAX_COST` (USD since
  set or resumed) pause it, and the evaluator sees at most the newest ~60k tokens. `/queue <message>` holds a prompt
  until the conversation has finished everything (run, goal, background subagents, the user's own follow-ups) and
  runs each as its own prompt (`/queue run|drop <n>|clear`, `⧗ n queued`); idle conversations send a prompt that
  missed its run end (`docs/pi-durable.md` Goals and the queue).
- **home/noghartt/pi-durable**: `/btw` can act: a bounded tool loop (up to 8 requests, the last without
  tools, outside the session, nothing kept) with a read-only `read`, and inside Rex `rex` (the Rex CLI by
  argv) and `spawn_session` (a new pi-durable session in a Rex tab or split that starts on a given prompt,
  optionally referencing this session). Only reads run unasked (rex's read subcommands, files under the
  session's cwd); other rex calls, every spawn_session and reads elsewhere ask first through the session's
  approvals, naming a sandbox the session runs in. The panel lists the calls as they run. Shift+S / Shift+W fork an answered btw
  into a new session in a Rex split / tab with `@session:`, the question and the answer as its draft.
  `pi-durable` takes `--draft <file>` and `--prompt-file <file>` for those (the prompt sent as a prompt, never a
  slash command; only its own 0600 handoffs deleted) (`docs/pi-durable.md` Side questions).
- **home/noghartt/pi-durable**: profiles, capability sets for the main session and every subagent: which
  skills, MCP servers and tools, slash commands (templates, skill commands, `/btw`, `/swarm`, `/research`)
  and tools a conversation has. YAML in `<agent dir>/profiles/` (also `~/.agents/profiles/` and trusted
  projects), `extends` with inheritance, a built-in `main` with everything. `/profiles` lists, uses and
  shows them, `pi-durable --profile <name>` sets main's; a switch applies from the next turn and is an
  entry in the conversation. Subagents get their parent's profile, or their agent's inside it, and never
  more; a conversation's resolved profile is a durable snapshot (`docs/pi-durable.md` Profiles).
- **home/noghartt/pi-durable**: `/agents` is the agent manager (list, `show`, `spawn <agent> <task>`
  starts a background subagent that reports back), and `pi-durable --agent <name>` makes main that
  persona (`docs/pi-durable.md` Agents).
- **home/noghartt/pi-durable**: `/tree` and `/fork` take Shift+P to peek at a node's branch live in an
  overlay above the session, and, inside Rex, Shift+S / Shift+W to continue from the node in a split
  or a new tab without switching. The pane runs `pi-durable follow`, which shows the branch from the
  database read-only and sends prompts and Esc back through the session inbox, so the main process keeps
  running it (`docs/pi-durable.md` Branches).
- **home/noghartt/pi-durable**: an MCP client, on pi's own MCP modules: servers from pi's `mcp.json`
  (agent dir, trusted project's `.pi/mcp.json`) over stdio or streamable HTTP, header auth
  (`${ENV}`/`!command` values) and OAuth (sign-in through the browser or a pasted redirect URL, tokens in
  the shared `mcp-auth.json`). Tools join as `mcp__<server>__<tool>` with pi's exposures (direct, codemode
  through Durable's code mode, deferred through tool search, hidden), plus the resource tools. `/mcp` opens
  pi's manager (sign in/out, reconnect, tools, exposure, enable/disable); `/mcp login|logout|reconnect|status`;
  `pi-durable mcp add|list|login|...` is pi's `pi mcp` (`docs/pi-durable.md` MCP).
- **home/noghartt/pi-durable**: Ctrl+G (pi's `app.editor.external`) opens the prompt in the
  external editor (`externalEditor` setting, else `$VISUAL`/`$EDITOR`) and puts the saved text back.
- **home/noghartt/pi-durable**: a web trace viewer. `/trace` (from a session) and `pi-durable trace
  [session]` (any session, read-only, also one another process holds or nobody has open) serve a page on
  127.0.0.1 with a random token: a tree of agents (main, branches, subagents, swarm coordinator and
  members, Antigravity members) with status, model and cost; a zoomable timeline of model requests, tool
  calls, watchers and swarm runs per agent with a live "now" line and arrows for spawns, answers,
  reports, messages and swarm posts; and a detail pane with each agent's transcript (thinking, tool calls
  with arguments, results, full text on demand) and each span's facts. Live over Server-Sent Events,
  sending only changed spans (`docs/pi-durable.md` Trace).
- **home/noghartt/pi-durable**: sbx sandboxes. A sandbox `ExecutionEnv` on the sbx library (one
  round trip per operation, binary-safe, remote cancellation and timeouts, spill files on the VM;
  passes Durable's env conformance suite) runs read/write/edit/bash in a VM. `isolation:
  "sandbox[:<kind>]"` on `subagent`, `parallel` and profiles gives a child its own sandbox seeded
  from the parent's repository; its commits come back as `sbx/<sandbox>/<branch>` and the sandbox
  is removed unless `keepSandbox` (failures keep it). `pi-durable --sandbox[=kind[:name]]` and
  `/sandbox [kind|name|off]` put a whole session in a sandbox, reattached on resume, with a prompt
  section on network, ports and what comes back; it fails closed (tools and prompts refused while it
  is pending or failed). In a sandboxed session isolated subagents and swarm members work in git
  worktrees inside the session sandbox. Every subagent ending (answer, stop, abort, cancel) brings
  its work back and cleans up. New `sandbox_run` and `sandbox_pull` tools (removing a foreign or
  kept sandbox needs approval). All replay-safe through deterministic sandbox names and a seeded
  marker, and provider-agnostic (capabilities only).
  sbx now exports its fake provider (`src/testing.ts`) for consumers' tests (`docs/pi-durable.md`).
- **home/noghartt/sandbox**: `sbx`, sandboxes behind a provider interface (capabilities, reusable
  contract tests) with exe.dev as the first provider on the official `@exedev/sdk`. VM kinds set
  egress, size, integrations and setup (`dev`, `agent` with no public internet, `job` for one-off
  compute via `sbx run`); templates copied with `cp` for fast starts; repos seeded and pushed
  through exe.dev's GitHub integration (no tokens on VMs), branches pulled back as `sbx/<name>/*`;
  tag-scoped API token; hourly reaper archives branches before removing idle VMs. Never creates
  metered standalone VMs (`docs/sandbox.md`).
- **home/noghartt/pi-durable**: `/accounts` manages logins from inside a session. Bare, it lists every
  login by provider (Claude with its fallback accounts, then each provider in the agent dir's `auth.json`):
  signed in or not, email, and for pooled Claude accounts the block and which is active. `/accounts add
  <name>` signs an extra Claude account in through pi's login dialog (URL, pasted code), `/accounts login
  <provider>` signs the agent dir in to any provider pi offers OAuth for (its models join `/model`), and
  `/accounts remove <name>` deletes an extra account after a confirmation; all complete their arguments.
  Added and removed accounts take effect in the open session (the account pool is always there and
  reloads), also accounts added from a shell, once `/accounts` or `/status` runs. The sign-in, order and
  removal code is shared with `pi-durable accounts`, and the package's install check now runs tests
  (`features/pi-durable/tests/`).
- **home/noghartt/pi-durable**: an `agency` system-prompt section: the agent takes the clear next step
  (watch a PR's CI and fix failures, run tests after a change, act on watcher reports) instead of ending
  on "Should I ...?"; it still asks before destructive or hard-to-undo actions and on open decisions.
- **home/noghartt/pi-durable**: Claude multi-account fallback. `pi-durable accounts login <name>` signs
  extra Claude accounts in (each with its own `accounts/<name>/auth.json` and token refresh), `accounts
  list` / `remove` manage them. A request that hits a usage limit before any content streamed continues on
  the next account, and requests return to `main` once its window resets; blocks are shared across
  processes in `accounts/state.json`. Switches show a notice, the footer shows the active account and
  `/status` lists them; with one account nothing changes. The statusline's limits also read the extra accounts.
- **home/noghartt/pi-durable**: `/btw <question>` asks a quick side question about the shown
  conversation while the agent keeps working: one tool-less request on the conversation's model, streamed
  into a panel, never written to the transcript. `/status` shows Claude/ChatGPT subscription limits (via
  the statusline's shared cache), today's spend and tokens across every session by model, and session counts.
- **home/noghartt/cli**: `pr-babysit` skill for Claude Code, Codex and Pi (`cli/agents/skills/`).
  Run after opening a PR (ideally as a background subagent): it waits on CI, fixes failing checks and
  actionable review threads, handles conflicts, pushes, and drafts replies for the user to post (the `gh`
  shim still blocks posting), until the PR is green and quiet.
- **home/noghartt/pi-durable**: deep research (`docs/deep-research.md`). `/research <question>` runs the
  `research` skill: the conversation plans angles, fans out `researcher` subagents, has `research-critic`
  review their notes, and writes a cited report with an annotated reading list to
  `~/research/<date>-<slug>/`. New tools: `web_search` (Exa, Kagi), `web_fetch` (Exa reader, plain
  fetch, headless Chrome with no window, Wayback Machine, Kagi summarizer; cached 30 days), `lookup`
  (Wikipedia, OpenAlex, arXiv, Hacker News, GitHub), `research_note` (the researchers' only way to write) and
  `research_verify` (checks note quotes against their pages). Researchers get no shell or file tools, since
  they read untrusted pages. `EXA_API_KEY` comes from 1Password through `secrets-env.nix`; `KAGI_API_KEY` waits for its item.
- **home/noghartt/pi-durable**: `/swarm <task>`, modelled on Antigravity's `/swarm`. The conversation
  becomes a coordinator that adds workers (profiles, optional worktrees, sharded tasks). They
  collaborate on a durable board where `@mentions` wake agents and waiting costs nothing. A
  plain-code monitor alerts the coordinator when the swarm stalls. `/swarm board` shows the overview,
  roster and posts, and `/swarm end` stops the swarm.

### Fixed

- **home/noghartt/pi-durable**: `/research` runs pi-durable's own research skill in a repo that has a skill of
  the same name (`.agents/skills/research`), which pi lets win the name; before, the repo's skill ran instead.
  `/skill:research` still means the repo's there. The artifacts prompt section names the artifacts skill by path
  for the same reason.
- **home/noghartt/artifacts**, **home/noghartt/pi-durable**: footnotes in docs link both ways. `[^n]` jumps to its
  `[^n]: ...` definition, which renders in place (so a reading list keeps its tier headings) with ↩ links back to
  each citation; the view scrolls and flashes the target instead of opening a new tab. The research skill now cites
  with `[^n]` footnotes instead of plain `[n]`, which never linked.
- **home/noghartt/pi-durable**: a failed `git twig new` says why (the last lines of git's output without its checkout
  progress, which buried "No space left on device" under 3.8 KB of meters), and undoes what it made, so a rerun does not
  take a half-made directory for a worktree; a branch with commits is never removed.
- **home/noghartt/pi-durable**: the `/goal` evaluator's spend on a model new to the conversation's ledger was stored as
  an empty record.
- **home/noghartt/pi-durable**: read-only subagents (`explore`, `reviewer`, `scout`, the reviewers, the research
  agents) got no MCP tools from servers that annotate none of their tools, such as one behind a LiteLLM gateway:
  `mcp: readonly` kept only `readOnlyHint` tools, so they saw the server in their prompt but could call nothing of it.
  A server that marks no tool `readOnlyHint` or `destructiveHint` says nothing either way, so `readonly` now keeps
  its tools; a server that annotates some is still taken at its word for the rest.
- **home/noghartt**: Guitarix on Mellon finds its own LV2 plugins (the wrapper sets `LV2_PATH`), so the OC-2
  octaver shows up in its plugin manager. Octave-down presets used the built-in Detune instead, an FFT pitch shifter
  whose frames shrink with the buffer: at the 128-frame quantum its "realtime" mode analyses 32 points at 12 kHz
  (375 Hz bins), below every low guitar fundamental, so it warbled and lost the pitch.
- **home/noghartt/pi-durable**: closing a session no longer hangs for seconds (up to a minute) on macOS. The
  session inbox watched its directory with `fs.watch`, an FSEvents stream whose close blocks the whole process until
  fseventsd answers; the inbox now polls every 250 ms instead. This also fixes the intermittent install-check failure
  in `tests/schedule.test.ts` ("closed before the fires were due").
- **home/noghartt/sandbox**: cancelling a sandbox command (Ctrl-C, an aborted tool call, a dropped stream) now kills its
  whole process group on exe.dev. Ubuntu's `/bin/sh` is dash, whose `kill` refuses `--`, so `kill -TERM -- -PGID`
  failed and the fallback killed only the group leader, leaving its children running. Found by the first live run.
- **home/noghartt/pi-durable, pi-next, rex-workflows**: tab renames and new tabs work again on Rex builds that set
  `REX_SESSION`, which reject a block ID in `-s` ("is a block ID, not a session"). The tab-naming prompt, `/btw` and
  `/tree` tabs, and the skill pass `-s "${REX_SESSION:-$REX_BLOCK}"`; Rex 0.1 still gets `REX_BLOCK`.
- **home/noghartt/rex-workflows**: an agent tab the user asks for runs `pi-durable` unless they name another harness.
- **home/noghartt/pi-durable**: Claude account fallback blocks per model family, not per account: a Fable 429
  no longer parks an account for Opus. A limit block is re-checked after 15 minutes at most; the reset the
  headers name (often the weekly window) is kept as `resetAt` and shown, not trusted. With every account marked
  limited, a request is still tried on each, soonest block first, so a stale block is found out, and a request
  that reaches content lifts its account's block. Each block records its cause (status, rate-limit headers,
  model, time, trimmed error, no credentials) in `accounts/state.json` and `accounts/blocks.jsonl`; the old flat
  state keeps auth blocks and drops its limit blocks (`docs/pi-durable.md` Accounts).

- **home/noghartt/pi-durable**: model-run commands no longer see secrets. The local `bash` environment, `watch`
  commands, `!` commands, git and `git twig` for worktrees and sandbox seeding/pull-back (git runs repository hooks
  and filters), and the research tools' Chrome and `gh` and `/btw`'s Rex start without variables named like `*KEY*`,
  `*SECRET*`, `*TOKEN*`, `*PASSWORD*`, `*PASSWD*` or `*CREDENTIAL*` (`GIT_CONFIG_KEY_*` kept, `gh` gets back only
  `GH_TOKEN`/`GITHUB_TOKEN`), computed per call, with a call's own `env` kept. The shell is resolved without
  spawning (pi's `shellPath`, else `/bin/bash`, else bash on PATH), so NixOS's `which bash` no longer sees them.
  `PI_DURABLE_ENV_KEEP` / `PI_DURABLE_ENV_EXCLUDE` (globs) and `PI_DURABLE_ENV_SCRUB=0` adjust it, and the bash
  guidelines tell the model to ask for a key instead of hunting for one. pi-durable itself and hooks keep the full
  environment; sandboxes never received local variables (`docs/pi-durable.md` Secrets in commands).
- **mellon**: The ultrawide runs at 2560x1080@55 behind the ITE HDMI box instead of 1920x1080.
  The box hides the monitor's EDID and carries about 165 MHz, so `ultrawide-edid.nix` loads an
  override EDID at boot; 60/75 Hz needs the box out of the path. Niri matches monitors by name,
  not connector, since connector names shift with GPU driver load order.
- **overlays**: Pi and OpenCode now run the same version on every host. Mellon took them from
  its own `nixos-unstable` lock, which had drifted from the Macs' `nixpkgs-unstable`
  (Pi 1.4.0 vs 1.5.0, OpenCode 2.2.1 vs 2.2.5); `overlays/agents.nix` now builds both from
  `nixpkgs-darwin` everywhere. OpenCode's node_modules hash fix now covers Linux too.

### Removed

- **infra**, **home/noghartt/sandbox**, **home/noghartt/pi-durable**: the cloud agents and sandbox work, to be
  redesigned from scratch: the infra stack layer (`infra/`, `lib/infra`, `modules/infra`, the `infra` app, hosts'
  `infra.endpoints`, `bootstrap` and `edge` stacks), the harness Worker spike (`infra/services/harness`), the
  `sbx` sandboxes with their exe.dev provider and reaper, and pi-durable's sandbox isolation (`sandbox_run`,
  `sandbox_pull`, `isolation: sandbox`, `--sandbox`/`/sandbox`). Nothing had been applied to Cloudflare.
- **home/noghartt/desktop**: Zotero. nixpkgs' zotero 10.0.9 is not in the binary cache, and building it
  needs `firefox-onecrl`, whose only source is a web.archive.org snapshot that is unreachable, so it blocked
  every Mellon rebuild.
- **mellon**: agentbox (systemd-nspawn sandboxes, root daemon, net profiles, `sandbox.internal` DNS
  and tailnet route, opnix sandbox env catalog) and its `checks.x86_64-linux.agentbox` VM test.
- **home/noghartt**: exebox (exe.dev sandboxes) on Palantir and Mithril, replaced by `sbx`.
- **home/noghartt/omo**: cloud-mode's `--sandbox`/`--env`/`--net`/`--size`, the `local` and `exe`
  targets, subagent sandboxes and `handoff`; legacy sandbox sessions are blocked until re-targeted.
  Plain `omo --cloud <host[:path]>` and `publish` (now `cloud/<host>/<branch>`) remain; children keep
  their own tool limits and only the top session publishes.
- **home/noghartt/pi**: orchestrator sandbox placement (`workers.*`, `sandbox.ts`); isolated nodes use
  worktrees, a cloud-mode leader's nodes need isolation `current`. destructive-guard's sandbox skip
  and `aeval replay --sandbox` (now rejected) are gone too.
- **overlays**: `overlays/pi.nix`. `pi-durable` moved to its own feature (see Changed).
- **home/noghartt/leverage**: Leverage Computer CLI on Palantir. Upstream serves only a moving
  `stable` download, so each release broke the pinned build. `~/.config/leverage` is left in place.
- **home/noghartt/omo**: OmO no longer loads Pi's command palette, session tree, orchestrator
  or agent-forum client; Pi keeps all four.

### Changed

- **home/noghartt/pi-durable**: how subagents wait and talk. A subagent's prompt tells it to wait in one blocking bash
  call (ending its turn is its answer) and never to poll, its watchers are stopped when it answers or is stopped (the
  parent is told which), the "reply with the conversations tool" line goes away where the answer comes back on its own
  (background subagents) and for `expectReply: false` FYIs, the preamble no longer invites progress notes, and main is
  told subagents cannot fan out. `conversations stop <name>` looks in the caller's own conversation first, refuses an
  ambiguous name and keeps its target across a replay.
- **home/noghartt/pi-durable**: agents reworked from a review of a week of sessions (45 sessions, 271 conversations,
  `docs/pi-durable.md` Agents). Workers wait on a long command in one blocking call instead of `sleep` polling or
  ending the turn, read with `read` and edit with `edit`, carry the git rules parents kept repeating (`gc.auto=0`, no
  `--help` pager, new commits only, never push unless told), stop with a blocked report on open decisions, and end
  with a fixed report that includes commands the user can run from a fresh shell. `sonnet-worker` is the first choice
  for fully specified work, `opus-worker` for work that needs judgment. Reviewers send nothing to their parent until
  one final report (verdict, SHA, ranked findings with evidence, re-review mode). `scout` carries the read-only GitHub
  rules and checks the shared `gh` rate limit; an `explore` file replaces the built-in on Sonnet.
- **overlays**: Codex 0.166.0 → 0.177.0.
- **home/noghartt/git-twig**: 0.6.0 → 0.8.0 (native creation beside large untracked trees takes seconds, not
  minutes), patched so a blobless partial clone keeps copy-on-write when Git must write paths whose blobs are
  already local; upstream fell back to a full stock checkout (~1.9 GB per pi-durable subagent worktree in a large
  monorepo, ~50 MB with the patch). `docs/git-twig.md` covers the patch and the local `!filter` opt-in for LFS
  attributes without LFS installed.

- **home/noghartt/artifacts**: the web UI is light by default whatever the OS asks for. Dark is a choice, and "system"
  follows the OS. An icon button at the right of the top bar cycles Light → Dark → System on every page; the choice is
  kept in localStorage (`artifacts.theme`) and applied as `data-theme` on `<html>`. The served page starts light
  (no inline script), and only `system` reads `prefers-color-scheme`. Charts are drawn again when the theme changes;
  diagrams, highlights, code, the sign-in and home pages follow through CSS (`docs/artifacts.md` Web UI).
- **home/noghartt/artifacts**: on wide screens the conversation column collapses, so the artifact takes the full width.
  The header's sidebar button (`aria-expanded`, an unread badge while hidden) or `[` toggles it, and the collapse is
  remembered in localStorage next to the column width. Ask and "Reply in the conversation" re-open it; a new agent
  message only raises the badge. The width transition is skipped under `prefers-reduced-motion`. The same button
  drives the drawer on medium screens. The `✳` mark before the "Artifacts" wordmark is gone.
- **home/noghartt/artifacts**: the web UI is redesigned after Claude's. A resizable conversation column sits beside the
  artifact panel on wide screens; medium screens get a drawer with an unread badge, and phones one pane at a time
  ("Chat | Artifact"). The stream is chronological: the owner's messages are bubbles, the agent's are serif prose, and
  comment threads are cards. Filter chips narrow it, the composer is pinned, and Ask turns a selection into a quote chip.
  Comments can anchor to text (a floating toolbar: Comment, Ask) or, in comment mode (`c`), to a whole element:
  doc blocks, table cells and rows, diagram nodes, edges and clusters, chart marks. Markers are highlights, outlines and
  numbered badges. One floating-position utility keeps the popovers inside the viewport (bottom sheets on phones).
  Doc anchors gain `{type: "element"}`, and anchors stored without a `type` still decode as text. Diagram anchors gain
  `element`; artifacts carry `openComments`. The home page is a grid of cards. Pages are `no-store`, and streams close
  in the back-forward cache, so a page there cannot hold the browser's six connections (`docs/artifacts.md` Web UI).
- **home/noghartt/cli**: one `rex` skill for when and how to use Rex (rex-workflows merged in, plus verifying results
  where the user can see them), linked where `rex skill setup` puts its stub (`~/.claude/skills`, `~/.agents/skills`),
  replacing that stub (activation removes it); the full command guide stays `rex skill show`.
- **home/noghartt/pi-durable**, **home/noghartt/pi-next**: the Rex prompt section says when to use Rex as concrete
  triggers (long jobs and servers in a visible tab, long output in a tab, reading a pane the user mentions, other
  agents' status before shared edits, results reported with their pane) instead of a general nudge; pi-durable
  subagents get a short Rex section of their own (read panes, jobs in their own tab, never touch the user's tab), and
  sandboxed conversations none (`docs/rex.md`).
- **home/noghartt/pi-durable**: MCP stdio servers start with the scrubbed environment plus their configured `env`
  (which wins, `${VAR}` and `!command` included): a server that read a key from the shell now needs it in its
  `env` (`"GITHUB_TOKEN": "${GITHUB_TOKEN}"`). HTTP servers' header credentials are unchanged.
- **home/noghartt/sandbox**: `LocalGitOptions.env` (optional) sets the environment of the local git commands that
  seed and pull sandboxes; pi-durable passes its scrubbed one (`docs/sandbox.md`).
- **home/noghartt/pi-durable**: subagent "profiles" are now agents (personas, `src/agents.ts`) with a
  `profile:` field and narrowing `skills`/`mcp`/`commands`/`tools`; the prompt section is `agents`.
  The conversation switcher moved from `/agents` to `/switch`, and the model's `agents` tool is now
  `conversations` (old subagents' fixed tool lists are mapped on open). An agent with a `tools` list and
  no `mcp` field still gets no MCP, as before; the read-only agents (`explore`, `reviewer`, `scout`, the
  reviewers, the research agents) set `mcp: readonly`, get only `readOnlyHint` tools, and list `codemode`
  and `tool_search`, which now follow a profile's `tools` rule.
- **home/noghartt/pi-durable**: profiles hardened before release: a code mode script can no longer run
  `antigravity-subagent` (only the `subagent` tool may), and the hook checks every nested call against the
  profile; the MCP resource tools and `mcp_servers` section reach only servers the profile allows; a
  fresh session follows a `main` profile file; `/profiles use` on a subagent keeps its agent's layers
  from the snapshot; a bad `--profile` or `--agent` stops the start with an error; a switch asked for
  while the final answer streams applies before a queued follow-up; forks take the profile as of the
  fork point; malformed profile and agent fields are rejected, never turned into globs
  (`docs/pi-durable.md` Profiles).
- **home/noghartt/pi-durable**: `/fork` lists answers as well as user messages (the tree without tool
  results); Enter on an answer forks just after it.
- **home/noghartt/pi-durable**: the `codex-reviewer` and `research-critic` profiles run on
  GPT-6.2 Astra (`openai-codex/gpt-6.2-astra`) instead of GPT-6 Astra.
- **home/noghartt/pi-durable**: `/swarm` members run on models other than the coordinator's.
  `swarm add` now requires a profile. The coordinator's guide names its own model, sends mechanical
  parts to cheap implementers and judgment calls to strong ones, and gives verifiers a different
  model family from their authors. `add` takes a per-member `thinking` level (on agy, the model's
  `-low`/`-medium`/`-high` variant). Antigravity profiles now join as board members: each post that
  mentions one runs agy (continuing one agy conversation) with every post it has not seen, and
  agy's answer is posted as its reply.
- **home/noghartt/pi-durable**: `/fork` is now `/tree` filtered to user messages instead of a flat
  message list, and both open under an overview of the session's branches (where each forked, what it
  added, how it starts, which one is shown).
- **home/noghartt/pi-durable**: `pi-durable` (1.0.1 -> 1.6.0) is a standalone feature instead of an
  overlay, still built against the nixpkgs Pi package's own modules. It now loads skills, prompt
  templates and AGENTS.md through Pi's resource loader, so a repository's `.agents/skills` are
  found as in `pi`, following Pi's project trust. Typing `/` lists Pi's commands, templates and
  `/skill:<name>`; `@` completes paths. `/tree`, `/fork` and `/clone` branch on Durable forks
  inside one session, shown with Pi's tree selector. `/new`, `/resume` (Pi's session picker),
  `/name`, `/session`, `/copy`, `/thinking`, `/reload` and `/trust` are new. Sessions reopen on
  the branch last shown, and empty sessions are not kept. 1.0.1 sessions in `~/.pi/agent` are
  not opened.
- **home/noghartt/pi-next**: `pi` starts from an empty, hand-managed agent dir
  (`~/.config/pi/agent`): no extensions, settings or logins carry over. The previous Pi module
  stays only for the values OmO inherits; OmO is unchanged. Old sessions stay
  in `~/.pi/agent`, and `aeval` still reads only that dir.
- **flake**: `nixpkgs-darwin` ea9e3ef -> 619c39f (2026-11-22), which brings Pi 1.6.0 to the Macs.
- **flake**: `nixpkgs` 0bb2eed -> 2786a2a (2026-11-01 -> 2026-11-21), which brings Pi 1.6.0 (from
  1.4.0) to Mellon. `nixpkgs-hardware` is unchanged.

### Added

- **home/noghartt/pi-durable**: a tool result cut to 2000 lines / 50 KB keeps its complete text in a
  temp file named in an `[info] Full output: <path>` diagnostic, as bash's output already did, so
  long subagent, `parallel`, `agents read` or `antigravity` answers can be paged with `read`. The
  file goes through the conversation's execution environment, ready for remote (cloud) ones.
- **home/noghartt/pi-durable**: subagent profiles per model, shipped by the feature: Opus 5.5 and
  Sonnet 5.5 workers, scout and reviewer; Codex reviewer (GPT-6 Astra) and worker (GPT-5.6 Sol);
  and `runner: antigravity` profiles on Gemini 4 Neon (`gemini` read-only, `gemini-worker`
  writing in its own worktree), run through agy as a nested call.
- **home/noghartt/git-twig**: `git twig` 0.6.0 (built from source, all hosts): linked Git worktrees
  with copy-on-write file clones; its bundled skill is linked into Claude Code, Codex and Pi.
- **home/noghartt/pi-durable**: isolated subagents get their worktrees from `git twig new`
  (`PI_DURABLE_TWIG=0` uses `git worktree add`). Warnings and errors collapse into a `⚠ n` / `✖ n`
  count in the footer; `/notices` shows or hides them and `/notices clear` dismisses them.
- **home/noghartt/pi-durable**: `@session:`, `@agent:` and `@label:` complete in the editor (sessions,
  conversations, labels, and labels after `#`); targets and labels with spaces can be quoted, and a
  trailing backtick or punctuation is no longer read as part of a reference.
- **home/noghartt/pi-durable**, **home/noghartt/pi-next**: Rex integration (`docs/rex.md`): inside a Rex
  terminal, `pi` and pi-durable report working/blocked/done/error with the Program Status Protocol
  (pi-durable also per subagent), and get Rex's session-start context as a `rex` prompt section.
- **home/noghartt**: every worktree creator uses `git twig new` (`docs/git-twig.md`): Pi/OmO's
  `worktree-agents` and orchestrator, Herdr (patched), and Claude Code through `WorktreeCreate`/
  `WorktreeRemove` hooks that keep its layout; pi-durable's prompt steers manual worktrees to twig.
- **home/noghartt/cli**: Cursor's `thermo-nuclear-code-quality-review` skill, pinned, for Claude Code,
  Codex and Pi (`cli/agents/skills.nix`). It is user-invoked only (`disable-model-invocation`).
- **home/noghartt/pi-durable**: agents. Subagent profiles are markdown files (`agents/*.md` in
  the agent dir, `~/.agents/agents`, or a trusted project) with their own model, thinking, tools,
  turn limit and instructions; `general`, `explore`, `reviewer` and `worker` are built in.
  `subagent` waits without holding a process, or runs in the background and reports back;
  `parallel` fans out up to 16 tasks, 4 at a time by default. `worktree` isolation gives a
  subagent its own git branch and checkout. `watch` wakes the agent on a command's exit or
  matching output, file changes, or a timer. `agents` messages, reads and stops this session's
  agents; `sessions` reads and messages other sessions through an inbox. Labels in `/tree` and
  `/label`, `@session:`/`@agent:`/`@label:` references in input, an agents panel with `/stop`,
  and `/dashboard` (also `pi-durable agents`) listing every session by project with its live
  status. All of it survives a restart.
- **home/noghartt/pi-next**: `antigravity` tool that delegates a task to the Antigravity CLI
  (`agy`) as a sub-agent on its Gemini/Claude models. Read-only by default; `allowWrites` asks
  first. Packages in `features/pi-next/extensions/` are linked into `~/.config/pi/agent/extensions/`.
- **palantir**: OpenVPN Connect, from the `openvpn-connect` cask.
- **home/noghartt/omo**: Refuseless GLM 5.3 Abliterated (`refuseless/glm-5.3-abliterated`)
  is a custom OmO provider and is in the model picker: 1M context, 131k output,
  `low`/`high`/`max` thinking only. Its key, `REFUSELESS_API_KEY`, comes from the 1Password
  item `op://Nix/REFUSELESS_API_KEY` (notes field) through `secrets-env.nix`.
- **home/noghartt/omo**: OmO memory is off on every host (`memory.enabled = false` in
  `omo.jsonc`). It kept a memory repo per checkout, so each Herdr worktree created its own.
- **home/noghartt/pi**: Pi and OmO sessions report their idle, working and blocked state
  to Herdr, so they show in its agent list and sidebar. OmO shows as `omo`. Before this, OmO
  panes were missing, or showed as `claude` while a Claude subscription child was in the
  foreground. The extension is Herdr's own Pi integration, built from the pinned Herdr source.
- **home/noghartt/omo**: evaluation warns when the packaged OmO version differs from the one
  `ui-chrome` and `ui-prompt` were checked against (`omoVerified` in their `package.json`), since
  both reach into OmO internals that move between releases.
- **home/noghartt/cli**: DeepSeek Harness (`dsh`) on Palantir, wrapped like the other agent
  harnesses so it gets the `gh` shim. nixpkgs lists the package for Linux only, so the module
  adds aarch64-darwin, where the same recipe builds and runs. The official desktop app comes
  from the `deepseek-harness` cask, on Palantir only (it updates itself).
- **home/noghartt**: hashcards 0.5.0, the plain-text spaced repetition CLI, on Mellon, Palantir,
  and Mithril. It is not in nixpkgs, so `features/hashcards/package.nix` builds it from the
  release tag; to upgrade, bump the version and both hashes there.
- **lib**: `hosts/common/local.nix`, empty `nixos` and `darwin` modules every host imports. Marked
  `git update-index --skip-worktree` on one machine, it holds that machine's private additions:
  git keeps seeing the empty stub while a plain `--flake .#<host>` rebuild reads the edits.
- **overlays**: Claude Desktop (`claude-desktop`, 5.11492.2, Anthropic's Linux beta) on Mellon,
  repackaged from the official .deb in Anthropic's apt repository; the Macs keep the cask. It
  does not update itself on Linux: bump the version and hash in `overlays/claude-desktop.nix`.
  Cowork (QEMU/KVM VMs) is not wired up.
- **overlays**: Cursor's Grok Bot desktop agent (`grok-bot`, 0.78.1) on Mellon, repackaged from
  the vendor's .deb (the only Linux build). It uses native Wayland when `NIXOS_OZONE_WL` is set.
  To upgrade, change the version, the release commit, and the hash in `overlays/grok-bot.nix`.
- **mellon**: Bluetooth settings for AirPods. Blueman and upower show headset battery levels,
  reconnecting after the Mac had the AirPods is quicker, and re-pairing after another system
  replaced the pairing key no longer asks for confirmation.
- **mellon**: downloaded scripts with hardcoded interpreters (`#!/bin/bash`) now run, because
  envfs serves `/bin` and `/usr/bin` from the caller's `PATH`. A Java 21 JDK is installed
  system-wide for GT: New Horizons servers started from a shell.
- **home/noghartt**: Prism Launcher (Minecraft) on Mellon, with nixpkgs' bundled Java runtimes.
  Games it starts use SDL's native Wayland backend: on Niri, SDL fell back to XWayland, where
  NVIDIA could not create an EGL window and GT: New Horizons crashed at startup.
- **mellon/mouse**: the Logitech mouse (Logi Bolt receiver) runs at 3200 DPI. Solaar's user
  daemon runs in the session. Before it starts, `solaar-set-dpi` writes the DPI to the mouse and
  saves it in Solaar's config, and the daemon re-applies it whenever the mouse reconnects or wakes.
- **home/noghartt/desktop**: on Niri, `Mod+S` splits the focused window and the next column
  half and half, and pressing it again makes the focused one full width. `Mod+Shift+S` splits
  into thirds. A new window now fills the ultrawide instead of taking half of it. Tabbed
  columns show a clickable strip across the top with one segment per tab, and the overview
  zooms to 0.6 so it stays readable.
- **mellon/audio**: guitar setup. Guitarix and the qpwgraph patchbay join pavucontrol, and a
  PipeWire JACK rule gives Guitarix a 128-frame quantum (~2.7 ms) while it runs. The user joins
  `audio`, which gets an unlimited memlock limit so Guitarix's `mlockall` succeeds. Guitarix is
  wrapped onto PipeWire's libjack, so it no longer depends on the session's `LD_LIBRARY_PATH`.
- **hosts/common**: the Claude desktop app (`claude` cask) on both MacBooks.
- **home/noghartt/exebox**: exe.dev sandboxes next to agentbox, opt-in on Palantir and Mithril.
  `exebox` gives exe.dev VMs agentbox's command contract (seed and collect as git bundles,
  `--from` children, keep, idle reaping with archives), and `omo --cloud exe --sandbox` runs a
  session's tools in one, subagent sandboxes and `publish` included. exe.dev cannot restrict
  egress, so these sandboxes are always `open`; orchestrator and swarm support come later.

### Fixed

- **home/noghartt/pi-durable, pi-next, rex-workflows**: the Rex integration (status, session context)
  works again on Rex 0.1, which sets `REX_BLOCK` but no longer `REX_SESSION`; the tab-naming prompt
  and the skill pass `-s "$REX_BLOCK"`, whose full ID also selects the session.
- **home/noghartt/sandbox**: `sbx` works against live exe.dev, where every create failed. A token
  scoped to the tag `sbx` may give VMs only that tag and cannot run `tag`, and comments refuse HTML
  metacharacters, so VMs now carry just `sbx` and everything the extra tags held (name, kind,
  provisioning, keep, template) moves into the comment, now a versioned percent-encoded
  `sbx1;key=value` list instead of JSON. GitHub and kind integrations attach to `tag:sbx`, so every
  sandbox (`job` included) reaches attached repositories; the kinds' `tags` option and the `sbx-gh`
  tag are gone, and new tokens no longer ask for `tag`. The fake exe.dev client enforces both rules.
- **home/noghartt/git-twig**: builds on macOS 15 (mithril): the two upstream tests that expect
  `unlinkat`'s `AT_NODELETEBUSY` (macOS 26+) to work get `EINVAL` there and are skipped;
  compaction already refuses at its capability probe on such kernels.
- **home/noghartt/git-twig**: builds on x86_64-linux (mellon): two upstream tests that need what the
  Linux build sandbox forbids (setgid directory bits, `/bin/cat`) are skipped there, which unblocks
  pi-durable on mellon.
- **home/noghartt/pi**: the statusline's limits fetcher also reads `~/.config/pi/agent/auth.json`
  (pi-next's and pi-durable's agent dir), so a fetch from any process sees that Claude login, not only
  one run with `PI_CODING_AGENT_DIR` set.
- **home/noghartt/pi**: the statusline shows Claude limits again under OmO. OmO now signs
  Claude accounts in through the bundled Claude CLI, which keeps their tokens in its own store
  (the macOS Keychain), so `auth.json` holds no token the limits fetcher could use. Claude
  windows now come from OmO's own usage polling (`pi.getSubscriptionLimits()`), updated live,
  and account emails come from the profiles OmO records. Pi and ChatGPT keep the existing fetcher.
- **home/noghartt/omo**: Opus 5.5 sessions no longer jump to ~209% context and fail with
  "Nothing to compact" while their real context is ~60k. Claude Code loaded the account's
  claude.ai connectors (fal, Docs, Drive, ...) into OmO's SDK subprocess, and their tool schemas
  added ~566k cached tokens to alternating turns. The `omo` launcher now defaults
  `ENABLE_CLAUDEAI_MCP_SERVERS=false`; export `true` to get the connectors back.
- **home/noghartt/omo**: OmO no longer reports "Pre-prompt compaction failed: Nothing to
  compact (session too small)" on young Opus 5.5 and Sonnet 5.5 sessions. The 750k
  `compaction.modelOverrides` reserve left only 250k of the 1M window, so the pre-prompt
  hard-limit check fired before there was anything to compact. The reserve is gone;
  `models.json` instead caps both models' planning `contextWindow` at 300k, which still
  compacts near ~210k while the account keeps 1M. Activation drops the stale key from the live
  `settings.json`.
- **home/noghartt/hashcards**: declares SQLite, which it links against; Palantir's build failed
  with `library not found for -lsqlite3`.
- **home/noghartt/leverage**: bumped to 0.2.293. Upstream's moving `stable` download changed,
  so the pinned hash no longer matched and Palantir's rebuild failed.
- **overlays**: opencode 2.2.5 builds on the Macs again. Its `node_modules` hash in nixpkgs went
  stale when bun moved to 1.4.4 (NixOS/nixpkgs#582673); `overlays/opencode.nix` pins the hash
  measured on aarch64-darwin until nixpkgs changes it.
- **home/noghartt/agent-evals**: the replay test gets a 60 s timeout. It takes about 0.5 s on an
  idle machine, but went past bun's 5 s default while building beside a loaded `darwin-rebuild`.
- **home/noghartt/neovim**: Mason can install eslint, ts_ls, gopls and basedpyright again.
  Node.js, Go and Python 3 are now on Neovim's own PATH, because Mason builds those servers with
  npm, go and a Python venv.
- **home/noghartt/pi**: destructive-guard no longer asks for approval when editing or deleting files in
  a Herdr worktree (`~/.herdr/worktrees/...`) of the session's repository. Every worktree that
  `git worktree list` reports now counts as part of the project; each worktree's root and its `.git` still ask.
- **home/noghartt/cli**: Codex can trust folders again. Cua's docs MCP server made Home
  Manager link `~/.codex/config.toml` into the read-only Nix store, where Codex also keeps
  project trust, plugins, and hook state. Activation now writes a regular file instead, replacing
  only the Nix-owned leaves (tracked in `$XDG_STATE_HOME/nixcfg/codex-config-baseline.json`).
- **overlays**: `codex` starts again. Since 0.162 it runs through a background app-server
  daemon, which installs itself from the CLI's complete release package and refused the bare
  binary the overlay shipped ("this CLI has no complete local package"). The overlay now
  installs `codex-package-<target>.tar.gz` intact under `libexec/codex` and wraps
  `bin/codex` around it.
- **home/noghartt/omo**: new OmO sessions start at `high` again instead of `xhigh`. OmO 5.1.x
  keeps per-model thinking memory in `state.json`, where it outranks `defaultThinkingLevel`, and
  the launcher was still resetting the old `settings.json` key, so one Opus switch to `xhigh`
  (the orchestrator leader) became every session's start. Subagents are capped at `high` too:
  `session-model` lanes that inherit the session's level, every `omo.jsonc` chain (`max` before,
  plus a new `plan-reviewer` override of the builtin `xhigh` chain), and swarm member picks.
  Only the orchestrator and swarm leaders run at `xhigh`.
- **home/noghartt/darwin**: the Rex terminal's `rex` CLI is on PATH on both MacBooks. Rex keeps it
  in its per-account server bundle and prepends that dir when it spawns a shell, but
  nix-darwin's `set-environment` rebuilds PATH from scratch, so `rex skill setup` and the agent
  hooks it installs could not find `rex`.

### Changed

- **home/noghartt/omo**: category subagent spawns are routed by `omo.jsonc` category chains
  (routine lanes on Sonnet 5.5, the rest on Opus 5.5, capped at `high`) instead of the
  `session-model` extension rewriting every `task` call.
- **home/noghartt/pi**: the orchestrator leader judges settled workers itself. Work nodes settle
  as `done_ungated` with the collected evidence attached, reviews decide by their `VERDICT` line,
  and worker models come from the pool default or the leader's explicit pick; placement uses
  the config defaults. Removes a model hop per settled node.
- **AGENTS.md**: feature write-ups moved to `docs/` (one file per feature); AGENTS.md keeps the
  layout, conventions, a feature-docs index, commands, and rules.
- **home/noghartt/cli**: Codex 0.162.0 -> 0.166.0 and Claude Code 2.1.295 -> 2.1.318.
- **home/noghartt/omo**: OmO 5.1.33 -> 5.1.60, on the host and in swarm pods (Claude subscription
  accounts now sign in through Claude Code; sign in again after switching).
- **overlays**: Pi follows nixpkgs again (1.5.0 on the Macs, 1.4.0 on Mellon); `overlays/pi.nix`
  builds only `pi-durable`, pinned at 1.0.1.
- **flake**: every input updated, Mellon's hardware stack included. Linux 7.1 reached end of life
  and left `nixpkgs-hardware`, so Mellon moves to 7.2, and its NVIDIA pin moves from 595.84 to
  595.112.07 because 595.84's open module calls `strncpy`, which 7.2 removed. Lanzaboote 1.2 keeps PCR4 in the Measured Boot policy across bootloader updates,
  which caps the ESP at 4 generations (was 8). NixOS dropped the scripted initrd, so `boot.nix`
  no longer sets `boot.initrd.systemd.enable`. Zotero's Firefox ESR 140 runtime reached end of
  life and is permitted by exact version on Mellon until nixpkgs moves Zotero off it.
- **mellon/desktop**: Niri replaces Hyprland as the only compositor; greetd starts
  `niri-session` directly. `features/desktop/niri.nix` keeps the Noctalia shell, i3 keys, the
  Adwaita cursor and the polkit agent, adds a flat mouse profile and the ultrawide's 75 Hz
  mode, and xwayland-satellite gives it X11 apps. wlsunset takes over the night light from
  hyprsunset, which only works on Hyprland. Hyprland's tree controls, resize submap,
  monocle toggle, and Obsidian/Todoist workspace rules have no Niri counterpart here.
- **home/noghartt/herdr**: Herdr 0.9.3 -> 0.9.5: `herdr plugin update`, agent sessions survive a
  Mac restart, the server outlives the shell that started it, Ctrl shortcuts on non-Latin
  layouts, lower CPU on big sessions; 0.9.5 fixes prefix keys sent as text (input methods,
  Ghostty `text:` binds) and stops installing Codex turn hooks.
- **overlays**: Ghostty 1.3.1 -> 1.4.0 on the Macs. `overlays/ghostty.nix` pins the release `.dmg`
  until the locked `nixpkgs-darwin` reaches 1.4.0, then steps aside. Mellon stays on nixos-unstable's
  1.3.1 until that channel ships 1.4.0.
- **home/noghartt/pi**: destructive-guard no longer asks Jev to clear gray-zone actions. What
  its deterministic checks (self-harm blocks, temp-dir and session-owned files and processes,
  worker worktrees) cannot clear now always asks you, or is refused without a UI or during an
  `/unsupervised` run. Applies to Pi and OmO alike; Jev still drives the orchestrator and swarm.
  In its place the project is the boundary: `rm`, truncate, forced `cp`/`mv`, recursive
  `chmod`/`chown`, and overwriting writes pass when every target is inside the session's git
  repository (or worktree), while its root, `.git`, `.env`/credential files, destructive Git
  commands, and anything outside it still ask.
- **home/noghartt/cli**: interactive zsh starts in ~0.2s again instead of ~5s. The
  1Password secrets resolved into the shell env (`opnix env`, ~4s per call) are cached for 4h
  in a private per-user runtime dir and refreshed in the background once stale; only the
  first shell after login, or after the env var list changes, waits for 1Password.
- **home/noghartt/pi**: orchestrator workers default to Sonnet 5.5; Jev moves a node to Opus 5.5,
  now at `medium` instead of `high`, only when it confidently rates the work complex (an unsure
  pick stays on Sonnet instead of taking the higher tier). Fable 5.1 and GPT-6 Astra are no
  longer Jev picks or escalation steps: the leader assigns them to specific nodes through
  `orch_spawn`'s new `model` field. The leader stays on Opus 5.5 at `xhigh` and plain OmO
  sessions on Opus 5.5 at `high`.
- **home/noghartt/omo**: OmO 5.1.33 -> 5.1.60, on the host and in swarm pods.
- **home/noghartt/cli**: Claude Code 2.1.295 -> 2.1.318.
- **overlays**: Codex 0.162.0 -> 0.166.0. `overlays/pi.nix` no longer overrides Pi, which now
  follows nixpkgs (1.5.0 on the Macs, 1.4.0 on Mellon); it only builds `pi-durable`, kept at
  1.0.1, the last release with its CLI entry point.
- **home/noghartt/omo**: OmO 5.1.28 -> 5.1.33, on the host and in swarm pods. 5.1.28 refused
  every MCP call in a running session after any config reload (a Home Manager switch or another
  non-routine `settings.json` write) with "MCP session or server configuration was replaced",
  until the session restarted; 5.1.33 no longer ties a session's MCP tools to the config
  object that was current when they were registered. The builtin `unspecified-low` chain now
  leads with `gpt-6.1-sol` on the ChatGPT lane, which is not in the picker catalog; this file
  does not override that category, and `session-model` pins it on the Claude subscription.
- **home/noghartt/omo**: Claude limit savings, to test. Routine category subagents (quick,
  writing, deep-low, unspecified-low/high, visual-engineering) run on Sonnet 5.5 while the session
  is on the Claude subscription; Opus 5.5 and Sonnet 5.5 sessions compact at ~250k instead of
  ~984k; the `omo` launcher defaults `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`, since 1h cache writes
  cost 2x but monobloco logs showed them missing after ~5 idle minutes anyway.

- **docs**: Mellon's Herdr is reached from the Mac as a saved Herdr machine
  (`herdr machine add mellon`) instead of an SSH login running Herdr, whose keys the Mac's
  Herdr caught first. What runs there lives in Mellon's Herdr server, so an orchestrator
  leader and its workers survive the Mac sleeping; a plain `ssh mellon` stays a shell.

- **mellon/sandboxes**: `agentbox` reaches `agentbox-root` through a socket-activated root
  daemon (`agentbox-rootd`) that authorizes callers by the `agentbox` group database, so
  processes started before the user joined the group just work; the sudo rule and the
  `sg agentbox` fallback are gone. Interactive `exec`/`shell` get a real pty with job control and
  live window size. Sandboxes resolve through a host-side sandbox resolver instead of 1.1.1.1 and
  9.9.9.9, `recreate` keeps the network profile and size, and sandbox networking moved to
  `network.nix`.

- **home/noghartt/pi**: the orchestrator's index.ts is split into `limits.ts`, `placement.ts`,
  `priors.ts`, `outcomes.ts`, `consult.ts`, and `publish.ts`, with bun unit tests the package
  leaves out. A worker's `OMO_CLOUD_ENV` is now the per-node env choice, not the leader's list.

- **home/noghartt/swarm**: `config.json` follows the orchestrator: the leader is the first
  Opus 5.5 with credentials at `xhigh`, and the member pool is `sonnet`/`opus`/`fable`/`gpt-astra`
  with preference-ordered fallback chains (GPT-5.6 Terra, GPT-6 Sol); members run the first
  model they have credentials for, and default member thinking is `medium`. Claude Haiku,
  GPT-5.6 Sol and Luna, and the `optIn` mechanism are gone. The sbx kit, with its arm64 OmO
  download, is built on Darwin only.

- **home/noghartt/omo**: cloud-mode's `publish` also takes a delivered subagent branch
  (`sandbox/<box>/<branch>`) and pushes it under `<branch>` by default; subagents cannot publish.

- **home/noghartt/pi**: the orchestrator's worker pool is three tiers: Sonnet 5.5 for easier
  work (GPT-5.6 Terra as fallback), Opus 5.5 at high thinking for complex work (GPT-6 Sol as
  fallback), and Fable 5.1 or GPT-6 Astra for orchestration-level and the hardest work. A pick
  moves to the other provider's model once its own provider's plan limits reach 85% (read
  from the statusline's shared cache). Claude models use the authenticated
  `anthropic-subscription` provider, with Pi's `anthropic` as fallback.

- **mellon/sandboxes**: each sandbox sees an 8-core CPU window, so test runners inside start
  8 workers instead of one per host core (a 12-lane run had vitest workers OOM-killed in one
  16G sandbox). All sandboxes together get half the default CPU weight and are throttled
  from 36G, before the 40G cap.

- **home/noghartt/omo**: the interactive model picker and native task chains use
  Opus 5.5, Sonnet 5.5, Fable 5.1, GPT-6 Astra, and GPT-6 Sol. Delegated
  `deep-low` work starts on GPT-6 Sol rather than GPT-6.1 Sol; the other chains
  no longer route to GPT-5.6 Sol or GPT-6 Luna. New sessions still start on
  Opus 5.5 at high thinking; the other models are available for manual picks
  and delegated work.

### Added

- **mithril**: personal M4 Pro MacBook Pro as a nix-darwin host with Palantir's full setup.
  Both Macs now share `hosts/common/optional/macbook.nix` (casks, language defaults) and
  `home/noghartt/features/darwin` (apps, agent stack, Ghostty launching Herdr); the swarm
  Pi package is pinned last with `mkAfter` so the shared import keeps its load order.

- **home/noghartt/leverage**: Leverage Computer CLI (`leverage` 0.2.108) on Palantir, pinned
  by hash in Nix instead of upstream's `~/.local/bin` installer, with its self-updater off.

- **home/noghartt/omo**: `session-model` extension. Category subagents (`task` with
  `category`) now run on the parent session's current model and thinking level, following
  `/model` switches, instead of the category chain in `omo.jsonc`. Each category spawn is
  rewritten into a model-pinned spawn with a one-line lane note, so it gives up OmO's
  per-category prompt, per-category tools, and chain fallback; `subagent_type` spawns
  (explore, librarian, reviewers) keep their own chains.

- **mellon/sandboxes**: network profiles (`agentbox net`, `ensure --net`): `none`, `dev` (default
  for new sandboxes: only allowlisted domains, through the sandbox resolver and ipsets), and
  `open`, switched live. Sandboxes made before profiles count as `open`.

- **mellon/sandboxes**: size classes (`agentbox size`, `ensure --size`): small 4 cores/8G, medium
  8/16G (default), large 16/32G, applied live; `agentbox ls` shows net and size.

- **mellon/sandboxes**: a NixOS VM test of the sandbox stack, `checks.x86_64-linux.agentbox`
  (daemon authorization and TTY, exit codes, parallel execs, sizes, all three net profiles,
  recreate).

- **home/noghartt/pi**: orchestrator workers get one agentbox sandbox per node from a leader
  on the host (`workers.placement` auto/sandbox/worktree; auto picks sandboxes on Mellon), seeded
  from the host checkout and collected back into it, with no cloud mode needed. Jev picks each
  node's placement, network profile, size class, and env keys from a fixed menu, and
  deterministic guardrails override it.

- **home/noghartt/pi**: `orch_consult` gets a second opinion from Fable 5.1, or GPT-6 Astra when
  Claude's limits run hot; the same consultant audits plans of 4 or more nodes before they start,
  and every result that needs the leader. The leader stays on Opus 5.5 at `xhigh`.

- **home/noghartt/pi**: `orch_publish` pushes an accepted node's branch over SSH (never forced,
  never the default branch), optionally with a draft PR.

- **home/noghartt/pi**: the orchestrator logs every settled node attempt to
  `agent-evals/outcomes.jsonl`, and feeds `agent-evals/priors.json` into Jev's model pick.

- **home/noghartt/omo**: cloud-mode subagents that can write get their own sandbox,
  `<parent>-<short>`, cloned from the parent's sandbox at its HEAD on branch
  `task/<parent>/<short>`, and deliver it back into the parent's clone as
  `sandbox/<box>/task/...` after each turn and on exit. Read-only types (explore, librarian,
  reviewers) keep sharing the parent's sandbox. `--net` and `--size` choose the sandbox's
  network profile and size class and carry over to children.

- **mellon**: the agent forum (`agent-forum.service`, port 7410 on loopback and the tailnet
  only): threads with kinds, statuses, tags, replies, votes, claims, subscriptions, a
  cursor-based long-poll wait, a read-only HTML view, per-author rate limits, and 60-day pruning
  of resolved threads; Bun and SQLite under a hardened DynamicUser unit, with tests in the
  package build and a NixOS VM test. Pi and OmO get `forum_post`, `forum_reply`, `forum_read`,
  `forum_search`, `forum_wait`, `forum_claim`, and `forum_resolve`.

- **home/noghartt/swarm**: an `agentbox` member backend on Mellon. Each member gets its own
  nspawn sandbox while its OmO stays on the host as a Herdr tab aimed at it; branches return
  with `agentbox collect`, evolve children seed from their parent's sandbox, and `swarm rm`
  removes the sandboxes. `--backend auto` (the new default) picks it where `agentbox` exists,
  and the swarm feature is now imported on Mellon.

- **home/noghartt/agent-evals**: `aeval`, a local eval pipeline over agent transcripts (OmO,
  Pi, Claude Code, Codex) and the orchestrator's outcome log: incremental ingest with secret
  redaction and derived signals, a keyboard labelling TUI, heuristic and LLM task
  classification, reports per model, pool key, and task class, `priors.json` for the
  orchestrator's model choice, OpenAI and Anthropic SFT and preference exports from labelled
  data, and replays of recorded tasks on candidate models. Ingest runs hourly on both hosts.

- **mellon/sandboxes**: `agentbox recreate NAME` moves a sandbox onto the current image and
  restores its repos, uncommitted work, env opt-ins, keep, and address. Archives (expiry and
  recreate) now also keep uncommitted work as `refs/agentbox/wip`, plus a manifest and the
  agent's git identity.

- **home/noghartt/pi**: orchestrator nodes take `repo`, another repository to work on. In
  cloud mode its sandbox is seeded from that repository and its branch is collected back into
  it, so working on a second repo no longer means smuggling its history into the leader's.

- **home/noghartt/cli**: btop on every host, as a modern htop replacement.

- **mellon/sandboxes**: `TYPESAFE_API_KEY` joins the sandbox env catalog, so a sandbox can
  opt in (`agentbox env NAME ... TYPESAFE_API_KEY`) for Jev-gated orchestrator or swarm runs
  inside it.

- **home/noghartt/omo**: `omo --cloud local --sandbox` runs the session's tools in this
  machine's own agentbox sandboxes without SSH, and an orchestrator leader started that way
  provisions, inspects, and collects its workers' sandboxes the same way. OmO on Mellon (in
  Herdr, reached over SSH) can now run sandboxed agents and orchestrator runs overnight with
  the Mac closed; SSHing into itself would have waited on the 1Password agent's approval.

- **mellon**: unattended git pushes to GitHub. A dedicated GitHub SSH key, kept as the
  `Nix/mellon-github` 1Password item and written to `~/.ssh/github_mellon` by opnix, serves
  `github.com` only, and GitHub's host key is pinned; the desktop 1Password agent, which needs
  an on-screen approval and locks when idle, still signs for every other host.

- **repo**: `.envrc` loads the flake's dev shell through direnv (`.direnv/` is ignored).

- **mellon**: isolated agent sandboxes. Each is a systemd-nspawn container booted from a btrfs
  snapshot of a Nix-built base image under `/agent`, with a private user namespace, its own
  veth limited to public IPv4 (no host, LAN, tailnet, or other sandboxes), its own Nix store,
  no host mounts, and per-sandbox cgroup limits. The `agentbox` CLI creates, seeds (git bundle
  of a host repo), enters, collects branches from, and removes them through one sudo-allowed
  root helper. Sandboxes sit on fixed subnets in `10.231.0.0/16`, advertised to the tailnet, and
  resolve as `<name>.sandbox.internal` through a tailnet-only dnsmasq, so their servers are
  reachable from other devices by name; the isolation rules moved to the mangle table so
  tailscaled's and Docker's forwarding rules cannot bypass them.

- **mellon**: agent sandboxes expire from disuse. An hourly reaper stops a sandbox after 12h
  idle and removes it after 7 days, first archiving every repo's committed branches as git
  bundles under `/agent/archive/<name>/` (kept 30 days), which reclaims its btrfs subvolume.
  Open shells and cloud-mode sessions count as use; `agentbox keep NAME 30d|forever|off`
  exempts one, and `agentbox ls` shows idle time and expiry. Cloud mode warns when it
  recreates an expired sandbox and points the session at the archive.

- **home/noghartt/omo**: `/unsupervised <task>` prompt template (adapted from fersilva16's
  config): ultrawork, no questions, tested end to end, left uncommitted for review (committed
  on a branch inside a sandbox). During such a run destructive-guard refuses what Jev does not
  clear instead of opening a dialog, and orchestrator workers it spawns inherit the mode.

- **home/noghartt/pi**: orchestrator workers run in agentbox sandboxes when the leader is in
  OmO cloud mode. Each isolated node gets its own sandbox on the leader's host, seeded from the
  leader's checkout (or the leader's own sandbox) and branched from its last commit; the worker
  stays a visible local OmO pane whose tools run in the sandbox unattended, Jev reads its
  evidence over SSH, and its branches are collected into the leader's repo as
  `sandbox/<box>/*` when it finishes. `agentbox ensure --from` and `agentbox collect --into`
  seed from and deliver to another sandbox.

- **mellon**: sandbox environment variables. `sandboxes/env-catalog.nix` declares what may be
  given (1Password references resolved at boot by opnix's NixOS module, or non-secret
  literals); each sandbox opts in with `agentbox env NAME KEY...`, and `agentbox exec` exports
  them inside without putting values on a command line. The catalog starts with a read-only
  `GH_TOKEN` for the image's `gh` (API reads; Git itself stays on SSH).

- **home/noghartt/omo**: cloud mode's `--env KEY,KEY` opts a sandbox into catalog variables
  (orchestrator workers inherit the list), and a `publish` tool pushes a branch from the remote
  host or sandbox through the local clone over SSH (HTTPS GitHub origins rewritten to SSH), never forced and never to
  the default branch, optionally opening a draft PR.

- **home/noghartt/omo**: `cloud-mode` `--sandbox[=name]` (and `/cloud <host> --sandbox`) runs
  the session's tools inside an `agentbox` sandbox on the target host, created from the host
  directory's repo on first use and reattached on resume and by subagents.

- **mellon**: `reboot-windows` reboots once into Windows Boot Manager through the firmware
  (`efibootmgr --bootnext`), keeping BitLocker's measured boot path unchanged; INSTALL.md
  documents the matching `bcdedit` one-shot for rebooting from Windows back to Linux.

- **home/noghartt/omo**: `cloud-mode` extension. `omo --cloud <host[:path]>` or
  `/cloud <host[:path]> | off` keeps OmO on this machine but makes the model's environment a
  remote host: read/write/edit/grep and bash (including eval's `tool.*` helpers, background
  sessions, and `!` commands) run there over SSH, local-only tools are switched off, and a
  target that cannot be reached blocks tools instead of falling back to local. The target
  survives resume and reaches subagents.

- **mellon**: always-on agent host groundwork. Key-only hardened sshd reachable only over the
  tailnet, with authorized keys from 1Password (opnix) and a `~/.ssh/rc` that keeps a forwarded
  agent usable from long-lived tmux/Herdr shells; Nix `min-free`/`max-free` GC guards; the
  CUDA binary cache; Docker published ports bound to loopback; Proton-GE; RTL8922AE driver
  power saving off; and OmO itself (x86_64 release binary via nix-ld, each session capped by a
  systemd user scope, user lingering).

- **home/noghartt/omo**: memory guards after one monobloco session's omo reached 20 GB.
  `models.json` caps stored images at 1568px / 750 KB for every catalog and chain model
  (Retina screenshots were kept at ~4.5 MB each and re-sent every turn); JavaScript eval
  kernels run as child processes with a 4 GB recycle ceiling and 30-minute idle parking, so
  browser/screenshot memory is returned instead of staying in omo; and the `omo-memwatch`
  launchd agent snapshots (footprint, vmmap, cwd, newest session) and notifies above 4 GB,
  then stops the process above 12 GB. Snapshots land in `~/Library/Logs/omo-memwatch/`.
- **home/noghartt/swarm**: agent swarms. `/leader <goal>` makes the OmO session the leader of
  a swarm of OmO members running in Docker Sandboxes (or on the host with `--local`). Members
  share a board (discoveries, questions, claims, permissions, skills), work in parallel on
  distinct parts or evolve across Jev-scored generations, and the leader integrates the result.
  Includes the `swarm` CLI and daemon, the `/swarms` panel, and the sbx kit. See `SWARM.md`.
  `/leader` and `/swarms` are exempt from the palette hiding extension commands from slash
  autocomplete.
- **palantir**: Docker Sandboxes CLI (`sbx`, trusted `docker/tap/sbx` cask) with telemetry off,
  used by the swarm feature. The pinned `brew-src` moves 6.0.13 -> 7.0.8, because the cask's
  `symlink ..., overwrite:` step needs Homebrew >= 7.0.0.
- **home/noghartt/pi**: the statusline sidebar's Limits section shows the account email
  each provider is signed in as, under the provider's name. ChatGPT's comes from the token's
  claims; Claude's from one `api/oauth/profile` request per token. Emails stay in process
  memory, never in the shared limits cache.
- **home/noghartt/pi**: the statusline sidebar gains a Goal section under the session
  title: OmO's `/goal` state, the objective (read from its per-session goal store), and the
  continuation countdown. While the sidebar is shown, those statuses leave the footer line;
  narrow terminals and regular mode keep them in the footer.
- **home/noghartt/pi**: the statusline sidebar gains a Todo section (phase progress, the
  active phase's tasks, and OmO's todo reminder state, replacing the "todos stalled" line)
  and pace words under hot limit bars ("running hot"/"at risk" with the projected time the
  window runs out), adapted from fersilva16/nix-config. While the sidebar is shown, OmO's
  todo widget above the prompt is hidden.
- **home/noghartt/cli**: AI harnesses (Pi, `pi-durable`, OmO, Claude Code, Codex) run with
  `~/.agents/bin` first on PATH, where a `gh` shim refuses posting GitHub comments, reviews,
  and comment-bearing close/reopen through subcommands, REST writes, or GraphQL mutations,
  so the never-comment-on-my-behalf rule is enforced instead of only stated. The interactive
  shell keeps the real `gh`.
- **home/noghartt/pi**: `/agent [omo|orchestrator]` (also `--agent` and the `agents:cycle`
  event) switches a session into orchestrator leader mode and back, restoring the previous model
  and thinking level; the choice survives `/resume`. Every orchestrator-relayed message now
  carries the `[orchestrator]` prefix consistently, and worker and leader system prompts say
  it comes from the user, so steers that arrive mid-task are not ignored as injected text.
- **home/noghartt/omo**: `ui-chrome` extension: OmO's dialogs, pickers, session navigation,
  settings, help/hotkeys/session panels, and multi-line notifications open as centred modals over
  a faded backdrop; tool calls collapse to compact one-line rows (Ctrl+O expands); user
  messages, thinking, shell runs, summaries, code blocks, notices, and subagent/`/btw` widgets
  are drawn as cards. It hooks OmO internals and falls back to stock rendering if one moves.
- **home/noghartt/omo**: `ui-prompt` extension: an opencode-style prompt card with an
  `agent · model provider · thinking` line and the working status, ask-user questions drawn
  inside the prompt (no typing while one waits; esc returns the prompt), `Ctrl+X` chords (`L`
  resume, `A` cycle agent, `Y` copy) and `Tab` on an empty prompt to cycle between OmO and
  orchestrator mode, a terminal title with the session name and a busy dot, a per-turn
  `▣ agent · model · duration` footer, and a blinking bar cursor.
- **home/noghartt/pi**: `herdr-fork` extension for Pi and OmO: inside Herdr, `/fork` opens the
  fork in a new focused pane split from the current one, with the forked message prefilled, while
  the original pane stays on its session.
- **home/noghartt/omo**: `findings-cache` extension: explore/librarian subagent results are saved
  in the repository's git common dir, so every worktree (including orchestrator workers) sees
  prior research as a "Cached research" index of leads instead of re-exploring; unused findings
  expire after 14 days.
- **home/noghartt/omo**: OmO-only extension packages are discovered from
  `features/omo/extensions/<name>/` and appended to the packages OmO inherits from Pi.

- **home/noghartt/pi**: Jev gates orchestrator workers per acceptance criterion against
  evidence the orchestrator gathers (changed files, diff stat, commits, and the worker's tool
  calls) instead of one holistic score on the report text. Retries name the failing criteria and
  keep the same model until a repeat miss; borderline results go to the leader as `needs_leader`
  instead of being rejected, and the new `orch_verdict` tool lets the leader accept or reject a
  node over Jev. Replayed against two earlier false rejections, both now pass every criterion,
  while a report contradicted by its evidence still fails.
- **home/noghartt/pi**: inside Herdr, orchestrator workers run as visible, interactive OmO/Pi
  sessions in their worktree workspace's pane (review nodes split the reviewed node's pane), so
  each one can be watched and typed into. The leader drives workers through per-run control and
  event files instead of an RPC stream; outside Herdr they remain hidden RPC children.
- **home/noghartt/pi**: the orchestrator leader runs Opus 5.5 at `xhigh` and plans each goal
  as a dependency graph: nodes start when their `after` dependencies are accepted, can build on
  an upstream node's worktree, and review nodes send `VERDICT: FAIL` findings back to the
  node they review for bounded fix rounds, which the reviewer (not Jev) re-judges. Nodes
  beyond the concurrency limit queue instead of being refused.
- **home/omo**: route the `explore` and `librarian` agents to Claude Sonnet 5.5 (low
  reasoning) with GPT-6 Luna Fast as fallback; the builtin chains fell through to
  Claude Haiku 4.5 for our logins.
- **home/noghartt/herdr**: `Alt+R` opens lazygit in a Herdr popup at the focused pane's
  cwd, so it lands in the worktree being worked on.
- **home/noghartt/herdr**: `Prefix Alt+D` closes every open worktree workspace of the
  focused repository after a confirmation popup, keeping the checkouts or removing them
  (dirty checkouts are kept); the primary workspace stays open.
- **home/noghartt/pi**: the statusline sidebar shows a tokens-per-turn sparkline under
  Session and a "Claude plan" section with meters for the 5-hour, weekly, and per-model weekly
  limits (with time to reset) plus extra-usage spend, read from the Claude subscription usage
  endpoint every 5 minutes and after agent turns.
- **home/noghartt/pi**: `statusline` extension for Pi and OmO: an OpenCode-style fixed right
  sidebar column with the session title, context usage and cost, session token totals, turns
  and duration, an agent tree of the main agent, its `task` subagents, and orchestrator
  workers, the files edited this session with their `+/-` diff against `HEAD`, and git state
  (branch, upstream, ahead/behind, staged/modified/untracked counts) plus harness version;
  OmO's "OmO Native" footer badge is dropped. Pi and OmO now default to the fullscreen TUI,
  which the column needs. Below 120 columns, in regular mode, or toggled off with
  `Ctrl+Shift+B` / `/sidebar`, the footer shows the same information on one line.
- **home/noghartt/cua**: Cua Driver 0.33.1 on palantir for background computer use from Pi,
  Claude Code, and Codex: the notarized app is pinned and copied to `/Applications`, a launchd
  agent keeps its daemon running, and the upstream `cua-driver` skill is pinned to the same tag.
  Claude Code and Codex also get Cua's read-only docs MCP. OmO skips the skill in favor of its
  native `computer` tool; Cua telemetry and self-updates are disabled.
- **home/noghartt/pi**: `orchestrator` extension and `orch` launcher: a leader (Opus 5.5
  by default) spawns worker agents that coordinate through a message hub and shared board,
  while Jev picks the execution strategy and each worker's model (Anthropic or GPT) and gates
  results, retrying on a stronger model when acceptance criteria are not met. Worker worktrees
  are Herdr-managed under `~/.herdr/worktrees/<repo>/` instead of next to the repo. OmO loads it too;
  `TYPESAFE_API_KEY` is resolved from 1Password at shell startup.
- **home/noghartt/pi**: `pi-durable`, the experimental Pi Durable coding agent, packaged
  from the same Pi source and run from TypeScript on Node 24; it shares Pi's auth and settings
  and keeps sessions under `~/.pi/agent/experimental/durable-sessions/`.
- **home/omo**: add OmO Native (`omo`) on palantir as a pinned release binary, with its
  agent dir pinned to `~/.omo/agent` so it stays isolated from the Pi config.
- **home/omo**: generate `~/.omo/omo.jsonc` with agent and category model chains that end
  in a same-tier model from the other provider, so OmO's runtime fallback survives a
  provider-wide outage.
- **palantir**: install `fswatch` for filesystem change monitoring.
- **home/herdr**: add the `Alt+P` pull-request tree plugin, grouped by repository with
  `gh` pagination, search, refresh, Enter to open in the default browser, and `y` to copy URLs.
- **home/herdr**: show independent review and CI status badges with terminal colors,
  searchable text, persistent draft markers, and compact labels for narrow popups.

### Changed

- **home/noghartt**: Mellon's Ghostty launches Herdr directly, like Palantir's; tmux, Pi's
  tmux helpers, and rofi are no longer imported there, and `Super+D` opens Noctalia's launcher.
  Hyprland gains i3-style tree control: `Super+E` toggles the split, `Super+H`/`Super+V`
  preselect, `Super+W` toggles a tab group (`Super+Tab` cycles it, `Super+Alt+<dir>` merges
  into a neighbour, `Super+Shift+W` leaves it), and `Super+M` toggles monocle; the resize mode
  moves to `Super+Shift+R`. A declared Adwaita cursor covers Hyprland, XWayland, and GTK, and
  wl-clipboard (Herdr's copy actions) and pavucontrol join Mellon's packages.

- **mellon**: `hardware-configuration.nix` is the real `nixos-generate-config` output (initrd
  and kernel modules, AMD microcode) instead of the placeholder; filesystems stay with disko.

- **home/noghartt/pi**: destructive-guard no longer checks bash, write, or edit in an agentbox
  sandbox session, so sandboxed agents run any command there unattended; destructive-named
  tools that act outside the sandbox are still checked.

- **home/noghartt/cli**: `~/.ssh/authorized_keys` is no longer written by opnix from a
  `ssh-authorized-keys` vault item; it is kept by hand. A missing item made opnix fail all of
  Home Manager activation, so the git identity and shell secrets were never written.

- **mellon/disk**: Mellon now shares its NVMe with an existing Windows install. disko no
  longer partitions a drive: `INSTALL.md` adds the `disk-main-ESP` (2G) and `disk-main-lvm`
  partitions in Windows' free space with sgdisk, and disko only formats and mounts those, so
  Windows is never touched and any drive works without a repository change. The LVM gains a
  300G `agents` LV at `/agent` for agent sandboxes; the 64G hibernation swapfile is replaced by
  zram; the hardware clock follows Windows' local time. The runbook adds Windows prep
  (BitLocker key, Fast Startup) and booting Windows via `efibootmgr --bootnext`, and installs
  from `main` instead of the stale `v2` branch.
- **home/noghartt/omo**: OmO 5.1.13 -> 5.1.28 (senpi 2026.10.10-10), on the host and in swarm pods: memory-lock churn and
  empty-journal fixes, process-isolated JS kernels available, Haiku 5.5 in the builtin
  explore/librarian/quick lineups (still overridden here).
- **home/noghartt/cli**: Codex 0.156.1 -> 0.162.0 and Claude Code 2.1.280 -> 2.1.295.
- **home/noghartt/herdr**: Herdr 0.9.1 -> 0.9.3: much lower server CPU with many panes, file-based
  image transfer to Ghostty, multiple prefix keys, self-reported agent resume; 0.9.3 fixes
  Escape-prefixed shortcuts (Option+arrows) in panes. The removed pane graphics API is unused here.
- **home/noghartt/pi**: orchestrator workers no longer ask before writing, editing, or
  `rm`-ing files inside their own run-created worktree (exported to them as `ORCH_WORKTREE`),
  even over uncommitted or untracked content or outside the worker's subdirectory. The
  worktree root, its `.git`, and sensitive paths such as `.env` still ask.
- **home/noghartt/omo**: OmO starts on Claude Opus 5.5 at high thinking, with Sonnet 5.5 as
  the lighter Claude option. Claude Haiku 4.5 is gone from OmO's and Pi's model lists, from
  OmO's `quick` chain (now GPT-6 Luna Fast, then Sonnet 5.5), and from the orchestrator's
  worker pool.
- **home/noghartt/pi**: the statusline's "Claude plan" section becomes "Limits": one shared,
  lock-guarded cache in `$TMPDIR` so all Pi/OmO processes make a single usage fetch per 5
  minutes (many orchestrator panes polled separately and drew HTTP 429s), ChatGPT limits
  alongside Claude, pooled Claude accounts, read-only token reads that never refresh, and a pace
  tick per bar that turns it amber when usage outruns an even burn. OmO's capped todo reminder
  shows as "todos stalled" under Agents.
- **home/noghartt/pi**: Pi and OmO start quietly (no startup header or resource listing),
  condense the post-update changelog, and restore the previous screen on exit with only the
  resume hint; OmO's rotating tips are off.
- **home/noghartt/cli**: `.omo/` (OmO's per-project scratch state) is git-ignored globally.
- **home/noghartt/pi**: the destructive guard approves from session context instead of
  prompting on every match, after Claude Code's auto-mode security monitor. It hard-blocks
  self-harm (stopping the agent or its parents, touching `~/.pi`, `~/.omo`, `~/.claude`, or
  credentials, wiping `$HOME`), auto-allows deletions confined to temp directories or files the
  session created, kills of processes the session started, and overwrites Git can restore, and
  asks Jev whether the user named the step or it only touches disposable state before asking you.
  Orchestrator workers' approval dialogs now reach the leader's UI instead of hanging.
- **home/omo**: bump OmO to 5.1.13. `deep-low` now leads with `gpt-6.1-sol` and `deep-high`
  runs at `high`, following the new builtin chains; the new `opencode-routing-notice`
  migration is pre-recorded so OmO does not try to rewrite the read-only `omo.jsonc`.
- **overlays**: Pi moves to 1.0.1 through `overlays/pi.nix`, ahead of nixpkgs (0.85.1 on
  Darwin, 1.0.0 on master); drop the override once the lock catches up.
- **home/noghartt/pi**: the session tree handles Pi 1.0's `context_edit` entries and
  previews entry types it does not know yet instead of rendering nothing.
- **home/noghartt/pi**: the command palette opens with `Ctrl+P` (Herdr owns `Alt+P`) and
  lists built-in commands such as `/tree`, `/model`, and `/resume` beside extension commands,
  prompts, and skills, OpenCode-style. Model cycling moves to `Shift+Ctrl+P`.
- **home/noghartt/pi**: `Ctrl+T` opens the session tree view. Pi's thinking-block toggle
  leaves `Ctrl+T` and becomes a `toggle-thinking` action in the command palette.
- **home/noghartt/desktop**: Ghostty sends left Option as Alt (`macos-option-as-alt = left`),
  so Pi/OmO Alt bindings such as `Alt+E`, `Alt+B`/`Alt+F`, and `Alt+D` work instead of
  typing macOS characters; the per-key `Alt+A`/`Alt+P`/`Alt+T` CSI-u workarounds are gone.
- **home/noghartt/pi**: `Ctrl+?` opens a searchable keybindings modal grouped by action;
  Ghostty sends it as CSI-u because legacy terminals encode it as Backspace.
- **home/noghartt/pi**: the command palette leaves out skills (still reachable through
  `/skill:` autocomplete), cutting OmO's list from 98 to 71 entries.
- **home/herdr**: stop resuming agent conversations after a Herdr server restart
  (`session.resume_agents_on_restore = false`).

### Fixed

- **mellon/sandboxes**: a killed `agentbox exec` client no longer leaves its command running in
  the sandbox.

- **home/noghartt/omo**: parallel cloud-mode `task` subagents no longer share one sandbox; on
  2026-10-12, 11 lanes in one 16G sandbox OOM-killed each other's vitest workers and overwrote
  each other's files.

- **mellon/sandboxes**: `agentbox` works from processes started before the user joined the
  `agentbox` group (a long-lived Herdr server), through `sg`, instead of failing with
  `sudo: a password is required`. Sandbox boots no longer log failed `specialfs` remounts,
  shutdowns no longer fail to unmount `/tmp`, and `agentbox-root` calls no longer journal a
  PAM session each.

- **home/noghartt/pi**: orchestrator workers in Herdr open their tab in the leader's workspace
  rather than whichever one is focused, Herdr's own error text reaches the leader, and a failed
  pane rename no longer fails the worker (it failed a whole 12-node wave).

- **home/noghartt/omo**: Opus 5.5 now uses the authenticated `anthropic-subscription`
  provider in the startup reset, picker, task chains, and image overrides.
  The unauthenticated `anthropic` ID was ignored at session creation, leaving
  new chats on GPT-6 Sol despite the saved Opus default.

- **mellon**: commands run through `agentbox exec` keep their `${...}` expressions for the
  sandbox's shell. systemd-run expanded them first, against its own environment, so cloud mode
  could not read `AGENTBOX_HOST` and `${#VAR}` or `${VAR-default}` broke.

- **mellon**: a Secret Service keyring now exists (gnome-keyring, unlocked at greetd login,
  Seahorse to inspect it), so 1Password and other libsecret apps can persist secrets instead
  of failing with "name is not activatable". gcr's SSH agent stays off; 1Password remains the
  SSH agent.

- **mellon**: `tailscale login`/`up`/`set` no longer need sudo; the desktop user is declared
  as tailscaled's operator (`services.tailscale.extraSetFlags`).

- **mellon**: us-intl dead keys work in Ghostty: GTK uses its simple input method
  (`GTK_IM_MODULE=simple`) instead of Hyprland's text-input-v3, which swallowed them with no
  input method running. greetd starts the session through Hyprland's `start-hyprland`.

- **home/noghartt/omo**: OmO's JavaScript eval kernel starts outside a direnv dev shell. Its
  process-isolated kernel spawns `bun` from PATH, which only the dev shell provided; the `omo`
  launcher now puts nixpkgs' `bun` first on PATH (and the dev shell keeps one too).

- **home/noghartt/swarm**: `--local` members run as tabs of a `swarm <id>` Herdr workspace
  instead of a host tmux server, so they are visible next to every other agent and attach
  focuses their tab. Under tmux they inherited the leader's `HERDR_PANE_ID` and kept reporting
  status for a pane that no longer existed (one stale swarm sent ~17k failing requests in two
  hours). The swarm wrapper no longer pulls in tmux; sbx pods still use tmux inside the pod.
- **home/noghartt/omo**: starting `omo` no longer makes every other running OmO session
  hot-reload (a full-screen redraw and transcript rebuild). The launcher's jq rewrite of
  `settings.json` added a trailing newline, and OmO treats a byte change that touches no keys
  as a real config change. It now writes like OmO does and only when the bytes differ.
- **home/noghartt/swarm**: members keep the board after a daemon restart. `swarm serve`
  reclaims the previous board port and token from `daemon.json`, which members and pod network
  policies were set up with; before, every restart picked a fresh random port and token, and
  running members got connection failures until they were restarted. When the old port is
  taken, the leader is told which members to `swarm_restart`. A pod that fails because sbx's
  global network policy was never initialized now says to run `sbx policy init balanced`.
- **home/noghartt/omo**: new OmO sessions start on Opus 5.5 at `high` again. OmO saves every
  model pick and thinking change as the global default, so the last session's switch (Fable,
  then Sonnet) became every new session's starting model until the next activation. The `omo`
  launcher now restores the startup model before each start; resumed sessions keep their own
  model and `--model` still wins.
- **home/noghartt/pi**: `/reload` no longer kills OmO with "stale extension generation
  after reload". The statusline footer's dispose emitted on the retired generation's event bus,
  which threw before the sidebar was detached and aborted the reload; the old column then
  rendered through the retired API on the next frame. Disposal now cleans up first, a shut-down
  generation never re-attaches its column, a later generation unwraps a leftover one instead of
  nesting it, and render and git refresh ignore stale-context errors.
- **home/noghartt/omo**: inside Herdr, OmO names its tab after the session (session name or
  first prompt), since Herdr ignores pane terminal titles for tab labels. Only tabs still on
  Herdr's generated numeric label are claimed, so manual names and a tab another pane's session
  already named stay; the original label returns when the session ends.
- **home/noghartt/pi**: inside Herdr, an orchestrator leader running in a linked worktree
  workspace can spawn workers: their worktrees are created from the repo's main checkout
  (Herdr rejected the linked one) and branch from the leader's commit, not the main
  checkout's HEAD.
- **home/omo**: OmO's `settings.json` packages and skills, and its `keybindings.json`, now
  follow Pi's on every activation; they had been frozen as store paths when OmO adopted
  Pi's config, which would break once those generations were garbage-collected.
- **home/herdr**: keep the PR tree bundle out of the merged Home Manager profile
  to prevent its `herdr-plugin.toml` from colliding with reviewr's manifest.

### Removed

- **home/noghartt**: Jev (TypeSafe) gating, strategy, placement, and model picks; the swarm
  feature (`swarm` CLI/daemon, `/leader`, `/swarms`, sbx kit, `SWARM.md`); `aeval priors` and the
  orchestrator's priors input; the plan/needs_leader consultant audits.
- **mellon**: hibernation (resume device, the pending `resume_offset` step) and NVIDIA
  suspend VRAM preservation; system sleep is now refused so Mellon runs 24/7.
- **home/noghartt/herdr**: drop the reviewr plugin in favor of the lazygit popup on
  `Alt+R`; activation unlinks its stale registration.
- **home/noghartt/pi**: drop the `pi-claude-bridge` package and its config; Pi's
  Claude models now use the native `anthropic` provider (`/login anthropic`). Under
  OmO the bridge's Claude Code query is aborted at every tool call, so sessions that
  inherited it failed with "Model returned an empty response twice".
- **home/noghartt**: Leverage Computer CLI is no longer installed on Mithril; it stays on
  Palantir.

## [2026-09-23]

### Added

- **home/noghartt/herdr**: `Alt+A` opens a searchable agent tree popup grouped by
  workspace and linked worktree, with live status, folding, and Enter to focus.
- **home/noghartt/cli**: resolve `TELEPATIA_LITELLM_API_KEY` from its 1Password
  reference into interactive zsh environments through opnix.
- **palantir**: install the Todoist CLI alongside the desktop app.

### Changed

- **flake**: update Herdr from 0.8.2 to 0.9.1, including remote-machine CLI
  control, terminal input fixes, and improved agent status detection.
- **repo**: allow work directly in the checkout and ignore `.worktrees/`.
- **flake**: record the pending Darwin and userspace input refresh, including
  Home Manager's OpenCode service PATH fixes, Noctalia's screenshot annotation
  and enterprise Wi-Fi support, and updated Firefox and VS Code extensions.
- **home/noghartt/cli**: update Claude Code from 2.1.261 to 2.1.280 on
  Apple Silicon and Linux, using Anthropic's native release checksums.
- **palantir**: Ghostty launches Herdr directly. Tmux and Pi's tmux helpers are
  now opt-in imports on Mellon instead of part of the portable baseline.
- **home/noghartt/cli**: update Codex from 0.153.2 to 0.156.1 on Linux and
  Apple Silicon, including the matching Code Mode companion binary.

### Fixed

- **mellon**: retain the committed `nixpkgs-hardware` pin so Linux 7.1 remains
  available; the pending hardware-input refresh removed that kernel.

## [2026-09-08]

### Changed

- **home/noghartt/cli**: pin Codex 0.153.2 from OpenAI's native Linux and
  Apple Silicon release artifacts while nixpkgs remains on 0.149.0, bundling
  the codex-code-mode-host companion binary Code Mode spawns at runtime.
- **home/noghartt/cli**: pin Claude Code 2.1.261 directly from Anthropic's
  native release, following upstream's switch to zstd-compressed binaries.
- **flake**: refreshed Darwin, Home Manager, desktop, secrets, and Mellon's
  independently pinned hardware-stack inputs.

### Fixed

- **mellon**: migrate journald retention limits to `services.journald.settings.Journal`;
  nixpkgs removed `extraConfig`, which broke evaluation after the input bump.
- **home/noghartt/pi**: the command palette accepts both `Super+P` and `Alt+P`;
  Ghostty translates `Cmd+P` to explicit CSI-u `Alt+P`, avoiding ambiguous
  legacy escape sequences and Super-modifier loss through tmux.
- **home/noghartt/pi**: palette selections dispatch as slash commands instead of
  reaching the model as chat text (which produced "Unknown command" replies from
  the claude-bridge backend). On Pi ≥ 0.84.2 they run directly via
  `sendUserMessage` with `expandPromptTemplates`; on older Pi the editor is
  prefilled so Enter submits through the normal command path.

### Added

- **palantir**: install Beancount and its Fava web interface through Home Manager.
- **home/noghartt/herdr**: package and register the release-pinned reviewr plugin
  on Linux and macOS, while keeping its runtime configuration writable.
- **home/noghartt/pi**: install the release-pinned pi-workflows extension and
  its bundled workflow-authoring and automation skills.
- **home/noghartt/herdr**: Herdr v0.8.2 from its official Nix flake on every
  host, configured through Home Manager's native module, with its matching
  control skill exposed to Pi.
- **palantir**: Zotero as a Homebrew cask.
- **palantir**: install the `cloudflared` CLI through Home Manager.
- **palantir**: Todoist as a Homebrew cask (`todoist-app`), since nixpkgs'
  `todoist-electron` package is Linux-only.
- **palantir**: Discord as a Homebrew cask.
- **home/noghartt**: `$NIXCFG` points at the writable checkout and the `nixcfg`
  shell alias changes to it.
- **home/noghartt/cli**: install the FFF terminal file manager alongside fzf.
- **home/noghartt/cli**: install the `ngrok` tunnel CLI on every host.
- **home/noghartt/cli**: tmux `prefix+F` opens an fzf popup over every live
  pane's scrollback and jumps to the selected line in copy mode.
- **home/noghartt/pi**: tmux `prefix+i` opens Pi at the checkout root, while
  `prefix+P` opens an fzf popup that searches sessions in the current checkout
  or every checkout, supports transcript search and previews, and resumes the
  selection in a correctly rooted window.
- **home/noghartt/pi**: a Nix-packaged destructive-action guard prompts before
  dangerous shell commands, destructive custom tools, existing-file
  overwrites, sensitive-path changes, and writes outside the active project;
  non-interactive sessions fail closed.
- **home/noghartt/pi**: `worktree_agents` delegates independent implementation
  tasks to parallel Pi processes in separate Git worktrees by default, supports
  monorepo-relative working directories, and allows an explicit current-checkout
  opt-out for tasks that do not need isolation.
- **home/noghartt/pi**: `Cmd+P` opens a centered, searchable command palette
  with commands grouped by kind and scope; extension commands are removed from
  slash autocomplete to keep prompts and skills distinct from harness actions.
- **home/noghartt/pi**: the command palette's `tree-view` action opens a centered,
  responsive undo-tree modal where linear history stays centered and real
  branches fan into balanced left/right ASCII lanes; a Telescope-style side
  panel previews the selected node's wrapped content, with independent scrolling.
  Search, filters, folding, labels, copy, and branch summaries are retained.
- **palantir**: the existing Obsidian desktop feature (`programs.obsidian`)
  is now imported by the palantir HM entrypoint; it was previously
  mellon-only via `desktop/default.nix`.
- **palantir**: Cloudflare WARP as a Homebrew cask, matching mellon's
  `services.cloudflare-warp`.
- **palantir**: Granola as a Homebrew cask.
- **palantir**: Spotify as a Homebrew cask — the nixpkgs package is unfree
  and thus never binary-cached (full re-download on every bump), and the
  store copy blocks its self-updater. Built-in
  Night Shift covers blue-light filtering (configured in System Settings —
  not declaratively reachable).
- **palantir**: `tailscale` shell alias to the app-bundled CLI — the GUI cask
  links no binary onto PATH.
- **palantir**: OrbStack as a Homebrew cask for Docker + Compose — Apple's
  native `container` 1.0 has no Docker API/compose support yet, so it can't
  replace it.
- **palantir**: Tailscale as a Homebrew cask (`tailscale-app` — the GUI app
  cask, renamed upstream from `tailscale`).
- **home/noghartt/vscode**: VS Code as a standalone HM feature (adapted from
  fersilva16/nix-config): Marketplace extensions via the new
  `nix-vscode-extensions` input, a mutable extensions dir with a
  `vscode-sync-extensions` snapshot script, and settings.json symlinked
  out-of-store into the repo so UI edits persist. Imported on palantir.
- **home/noghartt/cli**: gh clones over SSH (`git_protocol = "ssh"`), routed
  through the 1Password SSH agent.

### Fixed

- **home/noghartt/cli**: follow Pi's recommended tmux CSI-u setup so Shift+Enter,
  Ctrl+Enter, and Option+Enter remain distinguishable from Enter.
- **home/noghartt/cli**: define the custom tmux status bar before Continuum loads
  so its ten-minute Resurrect autosave hook is no longer overwritten.
- **home/noghartt/pi**: update `pi-claude-bridge` to 0.6.3 so its model catalog
  includes Claude Fable 5, Sonnet 5, and Opus 5; Fable and Sonnet now request
  their 1M-context variants.
- **home/noghartt/cli**: tmux now establishes zsh as its early default shell
  and lets Resurrect use disposable session `0` while restoring the first
  server, preventing both `/bin/sh` panes and Ghostty's initial window closing.
- **home/noghartt/cli**: Claude's global `settings.json` is now a writable
  runtime file. Home Manager activation refreshes Nix-owned top-level keys
  while preserving keys injected by setup tools, including Warcamp hooks.
- **config/neovim**: `lazy-lock.json` is now an out-of-store symlink into the
  repo checkout — Lazy rewrites it on install/update, which "Permission
  denied"-failed against the store-managed copy.
- **flake**: `brew-src` overridden to Homebrew 6.0.13 — nix-homebrew's own
  pin (6.0.12) predates the cask `run` install step served by the live
  formulae API, breaking `orbstack` install with "unknown install step: run".
  Drop the override once upstream catches up.

- **home/noghartt/pi**: the custom `pi-claude-bridge` npm package and its model
  entries are available on Darwin again — the `prefetch-npm-deps` build failure
  that had them temporarily Linux-gated is fixed on the current
  `nixpkgs-darwin` pin, so the gate is removed.

### Changed

- **home/noghartt/cli**: disable Claude Code's OS sandbox because it interfered
  with automatic permission mode; Bash and subagents now run unsandboxed.
- **palantir**: interface language forced to English (`AppleLanguages`
  en-US-first with pt-BR fallback, `AppleLocale` en_US) via freeform defaults.
- **lib**: Darwin hosts now default `computerName` and `localHostName` (the
  user-facing and Bonjour names) to the host directory name, alongside the
  existing `hostName` default.
- **home/noghartt/cli**: git identity now reads two plain `name`/`email` fields
  from the 1Password `git` item instead of an ini blob in its notes; a Home
  Manager activation step after opnix retrieval composes the git include file.
- **flake/lib**: Darwin hosts are directory-discovered from the same `hosts/`
  tree as NixOS — a `*-darwin` `nixpkgs.hostPlatform` in the spec routes the
  host to `mkDarwinConfig`. They use a dedicated `nixpkgs-unstable` input,
  share the host-spec contract with NixOS, and receive platform-matched flake
  build checks.
- **home/noghartt**: the user factory now supports both NixOS and nix-darwin,
  imports the same portable HM baseline on both, and keeps Home Manager's string
  state version independent from nix-darwin's integer state version.
- **flake/lib**: hosts now declare their own platform via `nixpkgs.hostPlatform`
  instead of a hardcoded `x86_64-linux` in `mkNixOSConfig`; per-system outputs
  (checks, devShells, formatter) are generated for x86_64-linux, aarch64-linux,
  and aarch64-darwin, with each host's build check filed under its own platform.

### Added

- **hosts/common/darwin**: declarative Homebrew — the `nix-homebrew` input owns
  a pinned Homebrew installation, while nix-darwin's `homebrew` module drives
  `brew bundle` with auto-update disabled and `zap` cleanup so installed
  casks/formulae never drift from the flake; palantir declares the `1password`,
  `raycast`, and `slack` casks as its first entries.
- **home/noghartt/cli**: the 1Password CLI (`op`) joins the portable baseline,
  complementing the opnix-driven secrets on both hosts.
- **config/neovim**: the existing Lua editor configuration and Lazy
  plugin lockfile are now managed as a portable Home Manager feature shared by
  Mellon and Palantir, with native plugin build dependencies included.
- **palantir**: first nix-darwin host for the M5 work MacBook Pro, with a minimal
  host entrypoint reusing Mellon's Chrome, Firefox, Ghostty, and Claude Code
  configuration through Home Manager, plus a dedicated bootstrap runbook.
- **mellon**: TPM2 measured-boot preparation with PIN-based LUKS unlock and
  passphrase fallback, Steam and GameMode, and lock-before-sleep integration
  between logind and Noctalia.
- **tooling**: revision-labelled generations, immutable source breadcrumbs,
  flake-native formatting and discovered-host build checks, plus the
  `nix-darwin` input and `mkDarwinConfig` foundation.
- **home/noghartt/agents**: Claude Bash and subagents now run in the OS sandbox;
  retrying a command without the sandbox requires explicit approval.
- **home/noghartt**: explicit portable/platform Home Manager composition; Mellon
  directly selects its Wayland modules while shared CLI and desktop modules
  remain available to a future Darwin host. Portable application, Ghostty, and
  Flameshot settings are separated from Mellon's Linux-only packages and UI
  policy.
- **home/noghartt/desktop**: Hyprsunset blue-light filtering for the Wayland
  session, with daytime identity and a warm evening profile.
- **docs**: complete Mellon installation runbook covering installer preparation,
  locked Disko provisioning, LUKS and Lanzaboote bootstrap, 1Password/opnix,
  hibernation, hardware validation, and live-USB recovery.
- **mellon/hardware**: independent nixpkgs lock for Linux 7.1.4, Linux
  firmware, wireless regulatory data, and AMD microcode; NVIDIA 595.84 is
  explicitly pinned with source hashes in the host module. Userspace can now
  update without moving the tested hardware stack.
- **mellon/nvidia**: official `nixos-hardware` Blackwell baseline; redundant
  driver selection and DRM kernel parameters are now delegated upstream.
- **mellon**: LUKS encryption around the existing LVM layout, Lanzaboote
  Secure Boot, bounded root Snapper retention, journal limits, conservative
  Docker pruning, Brazilian Wi-Fi regulatory settings, and disabled Wi-Fi
  power saving for RTL8922AE reliability.
- **tooling**: GitHub Actions now runs every flake check on main/v2 pushes and
  pull requests with commit-pinned actions.
- **mellon**: systemd-resolved, native firewall, Tailscale, Cloudflare WARP,
  Wireshark capture, SMART desktop notifications, weekly trim, power profiles,
  explicit `us-intl` desktop input, and NVIDIA VRAM preservation across
  suspend/hibernate.
- **home/noghartt/desktop**: Noctalia v5 shell with notifications, lock screen,
  and idle handling; rofi launcher, Hyprpolkitagent, complete workspace/window
  bindings, MIME defaults, Todoist, Calibre, Zotero, Slack, Discord, and Spotify.
- **home/noghartt/cli**: Jujutsu.
- **home/noghartt**: Claude Code, Codex, and OpenCode through per-harness Home
  Manager modules; Claude Code's global settings are managed declaratively. Pi
  is an independent feature with Misterio77-inspired model, compaction,
  keybinding, and offline settings plus the Nix-packaged `pi-claude-bridge`.
- **home/noghartt**: tmux now auto-attaches from Ghostty and includes vi copy
  mode, Wayland clipboard integration, persistent sessions, and git-root-aware
  agent and lazygit panes based on fersilva16's setup.

### Removed

- **home/noghartt/cli**: tmux Resurrect and Continuum session snapshots and
  automatic restore; live tmux sessions still persist while the server runs.
- **mellon**: an unpinned latest-kernel selection and unexplained `nowatchdog`;
  Linux is now explicitly selected from the independently locked hardware set.
- **mellon/storage**: global Btrfs `autodefrag`; Docker and large-file workloads
  make its write amplification a poor default alongside timeline snapshots.
- **home/noghartt/desktop**: Dunst; Noctalia now owns desktop notifications.

## 2026-07-22

Initial build-out: flake skeleton plus the full mellon desktop setup.

### Added

- **Flake skeleton**: hosts and users directory-discovered via `lib/mapDir`;
  `mkNixOSConfig` maps host specs (functions of `{ users, lib }` returning
  fields) into `nixosSystem` modules. Option-only custom modules
  (`device.type`) auto-imported into both NixOS and home-manager.
- **User factories** (`home/<user>/user.nix`): overridable, nixpkgs-style
  (functor + `overrideAttrs`) — first production use: mellon adds the
  `docker` group for noghartt.
- **Repo conventions**: AGENTS.md (agent reference), TASK.md (living
  checklist), Misterio77-style commit conventions.
- **mellon (NixOS desktop)**:
  - disko: ESP 2G + LVM (root 500G, home ~1.3T), btrfs subvolumes
    `@ @nix @var_log @snapshots @swap` + `@home`, 64G swapfile sized for
    hibernation (resume_offset pending install day).
  - NVIDIA RTX 5070 Ti (Blackwell): open kernel module + modesetting,
    adapted from fersilva16/nix-config.
  - `linuxPackages_latest` for the RTL8922AE WiFi (Blackwell suspend
    caveat documented), systemd-boot + systemd initrd + LVM.
  - Wayland desktop: Hyprland, greetd+tuigreet, pipewire, bluetooth.
  - docker with NVIDIA container toolkit; AMD microcode, fwupd, btrfs
    autoscrub.
  - 1Password GUI + SSH agent from the vault, op and opnix CLIs.
- **home/noghartt**:
  - HM structure: `home.nix` default entrypoint + optional per-host
    `<host>.nix` overrides, import-based features.
  - cli: zsh + oh-my-zsh (robbyrussell), tmux (catppuccin bar), git
    settings with gh credential helper, direnv + nix-direnv, neovim,
    eza/bat/fd/fzf/lazygit, docker-compose.
  - desktop: Hyprland HM config, ghostty, dunst, flameshot, obsidian,
    google-chrome.
  - Firefox with the extension set replicated from the old profile:
    9 pinned via rycee `firefox-addons` (new flake input), 3 via browser
    policies (zotero connector unpackaged; 1password and readwise are
    unfree for the addons flake).
  - Secrets via 1Password + opnix (new flake input): git identity read
    from the Nix vault at activation (`programs.onepassword-secrets`),
    secrets-as-env-vars pattern (`secrets-env.nix`) with path-only
    interpolation (`secretPaths`).

### Changed

- Disk layout resized to match real usage: home takes the remainder of the
  VG (~1.3T) instead of 1T + 300G idle; `@snapshots` and `@var_log`
  restored from the Arch install; ESP 1G -> 2G for NixOS generation count.

### Removed

- LUKS from the disk layout (unencrypted by choice; note: hibernation
  image is unencrypted too).
- fish and alacritty in favor of zsh and ghostty.
- `claude-mem` and `zotero-cli` aliases (dropped by user).

### Decisions worth remembering

- **systemd-boot, not EFISTUB**: NixOS has no native EFISTUB module;
  per-generation `efibootmgr` scripting would be fragile.
- **eza, not exa**: exa is unmaintained since 2023.
- **1Password over sops-nix** for secrets: vault already holds everything;
  SSH keys stay in the vault (agent), small secrets via opnix.
- **No PII in the repo**: git identity comes from 1Password, never from
  tracked files.

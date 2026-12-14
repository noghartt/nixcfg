# Rex

Rex (Superlogical's terminal multiplexer) replaced Herdr as the terminal workspace; it is installed
and updated outside Nix. `rex skill setup` installs its SessionStart hook into Claude Code and Codex,
and a stub `rex` skill ("run `rex __internal skill`") into `~/.claude/skills/rex` and
`~/.agents/skills/rex` (Codex, OpenCode, Pi); our own `rex` skill replaces that stub (below).
Pi has no hook support, so both Pi harnesses carry their own integration, active only inside a Rex
terminal (`REX_BLOCK` set; Rex before 0.1 set `REX_SESSION`) and, for `pi`, only in the TUI (in rpc/json modes stdout is the protocol):

- **Program status** ([OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)).
  The agent reports what it does, and Rex shows it on unfocused tabs and in its session picker:
  `working` with the running tool, `blocked` while a question or approval waits on the user,
  then `done` with the answer's first line, `error` with the failure, or `idle` after Esc.
  `done` and `error` stay until Rex sees the user return. Quitting clears every record.
  pi-durable adds one child record per other conversation at work (`agents/<id>`, titled
  with the subagent's name), so background subagents show while main is idle.
- **Branches beside the session** (pi-durable). `/tree` opens a branch in a Rex split or tab
  (`rex split` / `rex window new` running `pi-durable follow`); see `docs/pi-durable.md` Branches.
- **Board of every session** (pi-durable). `pi-durable rex` lists every pi-durable session with the Rex session
  and tab it runs in and the Program Status it reported there, most urgent first; Enter jumps to the pane
  (`rex focus`, then `session.select` when Rex.app's Remote Control is on) or reopens a closed session in a new
  tab. Its own tab reports how many sessions wait on the user. See `docs/pi-durable.md` Rex board.
- **Side questions that act** (pi-durable). `/btw` gets a `rex` tool (the CLI, argv only,
  `--autostart=false`) and `spawn_session` (a new pi-durable session in a tab or split, prompt
  sent at once), and Shift+S / Shift+W fork an answered btw into a new session with it as a
  draft; see `docs/pi-durable.md` Side questions. `openInRex` in `src/rex.ts` opens any
  pi-durable command beside the pane; `openFollower` is built on it.
- **Session context.** The text Rex's hook gives Claude Code (`rex __internal session-start
  --agent pi`: the Rex session and pane IDs, how to use `rex`, and to name the Rex session after
  the task) becomes a `rex` system prompt section, read once per process from the installed
  `rex`, so a Rex upgrade updates it. Its session-naming paragraph is swapped for one that names
  the agent's own tab (`rex window rename`, window ID resolved with `rex whoami --json`) and
  forbids renaming the session, since one session holds many tabs; if Rex rewords the paragraph
  the tab one is appended instead. The `rex` skill gives the same rule, so the section and the
  skill agree. After it comes `USE_REX`: when to use Rex, as triggers the
  model can match against what it is about to do (long jobs and servers in a visible tab, output
  over ~40 lines in a tab, reading a pane the user mentions, `program_status` before touching
  another agent's checkout, reporting a result with the pane it is in), since the earlier "use Rex
  proactively, read the rex-workflows skill" left agents renaming their tab and little else
  (14 days of sessions: ~16k bash calls, ~20 `rex window new`, ~40 `rex capture`). pi-durable
  gives Rex's text to user-facing conversations only, since it tells the agent to name the tab;
  subagents get `SUBAGENT_REX` instead (read panes and `program_status`, a server beside their
  work in a tab of its own through `watch`'s `pane`, nothing else opened in Rex, never rename,
  focus or type into the user's pane; how a subagent waits is its bash rules', not repeated here),
  and swarm members, who wait on the board, `MEMBER_REX` (a long job in a tab of its own through
  `pane`). A conversation in an sbx sandbox gets neither: its commands cannot reach the Rex server.
- **Jobs in a Rex tab** (pi-durable). `watch` with `pane: true` runs its command in a tab of its
  own that wakes the agent on exit; the Rex section (and only it, so sandboxed conversations never
  hear of it) suggests it for test suites, builds and servers (to a subagent only for servers). See `docs/pi-durable.md` Tools.
- **`rex` skill** (`features/cli/agents/skills/rex/`), one skill for when and how: background tabs
  for servers and long jobs, tabs for big diffs or output, reading other panes with scrollback
  (`format`, not `capture`), other agents' `program_status`, verifying results where the user can
  see them, remote hosts (`-S`), driving shells, API-only layouts and Lua, with the commands for
  each; the full command guide stays upstream (`rex skill show`), so it follows Rex upgrades. Like
  the prompt section, it has the agent label the tab it works in and never `rex session rename`,
  whatever the upstream guide says. `skills.nix` links it exactly where Rex puts its stub,
  `~/.claude/skills/rex` and `~/.agents/skills/rex` (not `~/.codex/skills` or Pi's agent dir,
  which would load it twice), and an activation step removes Rex's stub first (only a file
  carrying Rex's "Installed by" marker, which would block the link). `rex skill setup` leaves a
  `rex` skill it did not install alone (it reports a conflict) and still manages
  its hooks. Recheck the skill against `rex skill show` and `rex api list` after Rex upgrades.

Code: `features/pi-durable/src/rex.ts` (status from the TUI's view and approvals, prompt section
in `prompt.ts`) and `features/pi-next/extensions/rex/` for `pi` (Pi's agent, tool, `ui_prompt`
and `agent_settled` events, `before_agent_start` for the section). Change both together.

To watch what Rex receives: `rex events -s "${REX_SESSION:-$REX_BLOCK}" --json | grep program_status`.

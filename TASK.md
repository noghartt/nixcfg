# TASK.md

Working checklist for the nixcfg rebuild. Keep this file updated as items land.

## Foundation

- [x] Fix flake.nix (`outputs`, `nixosConfigurations`, `follows`)
- [x] lib helpers: `mapDir` (directory-driven hosts) + `mkNixOSConfig`
- [x] Foundry layout: `hosts/{common,<host>}` + `home/<user>/{user.nix,home.nix,features,<host>.nix}` with portable/platform HM composition
- [x] Host specs: `mkNixOSConfig` maps host fields (`users`, `imports`) into modules; overridable user factories (call / `overrideAttrs`)
- [x] Custom option-only modules (`device.type`) auto-imported into NixOS + HM
- [x] home-manager as NixOS module; per-host HM entrypoint keyed by `networking.hostName`
- [x] devShell (nixd, nixfmt, statix, deadnix) + formatter output (manual formatting remains `nixfmt <file>`)

## mellon — NixOS desktop

- [x] NVIDIA Blackwell module (`nixos-hardware` architecture baseline + host-pinned driver and desktop policy)
- [x] disko: shares the NVMe with Windows; formats only the labelled Linux partitions (2G ESP + LUKS -> LVM: root 500G, agents 300G at /agent, home remainder), btrfs subvolumes @ @nix @var_log @snapshots + @agent + @home; zram swap
- [x] Hardware stack: independently locked Linux 7.1.4 + firmware/microcode 20260622; NVIDIA 595.84 pinned in `nvidia.nix`
- [x] Boot: Lanzaboote Secure Boot + systemd initrd + encrypted LVM
- [x] Desktop: Niri (Wayland) + greetd + pipewire + bluetooth (replaced Hyprland)
- [x] `time.timeZone` (America/Sao_Paulo)
- [ ] Install day: follow `INSTALL.md` exactly (Windows prep, Linux partitions beside Windows, Disko format, temporary LUKS secret, hardware config, Lanzaboote keys, login password)
- [ ] Install day: after passphrase and Secure Boot validation, enroll TPM2 LUKS unlock with a PIN and test passphrase fallback
- [ ] Pre-install decision: keep a persistent root or add Foundry-style impermanence (requires a Disko persistence subvolume and explicit state inventory)
- [x] docker + compose (daemon on the host, `docker` group via user factory `overrideAttrs`, NVIDIA container toolkit)
- [x] Reliability: SMART monitoring + desktop notifications, weekly fstrim, power-profiles-daemon, bounded journal/Docker growth, root Snapper timeline
- [x] Networking: NetworkManager + RTL8922AE desktop tuning, Brazilian regulatory domain, systemd-resolved, native firewall, Tailscale, Cloudflare WARP, Wireshark capture
- [x] Always-on: system sleep refused, hibernation and NVIDIA suspend VRAM preservation dropped
- [x] Remote access: hardened key-only sshd on the tailnet only, authorized keys kept by hand (unmanaged), forwarded-agent `~/.ssh/rc`
- [x] Nix `min-free`/`max-free` guards, CUDA binary cache, Docker published ports on loopback by default
- [x] Gaming: Proton-GE; RTL8922AE power saving off at the driver
- [x] OmO on Mellon: x86_64 release binary through nix-ld, per-session systemd memory scope, linger
- [ ] Verify OmO on Mellon after install (binary starts under nix-ld, scope limits apply, eval kernels run)
- [x] OmO `cloud-mode`: `--cloud`/`/cloud` runs read/write/edit/grep/bash on an SSH host (verified against an OrbStack Ubuntu machine: tools, eval `tool.*`, background server + `kill_bash`, fail-closed, resume)
- [ ] First `omo --cloud mellon` run from Palantir once Mellon is installed; measure per-call latency over Tailscale
- [x] Orchestrator: three-tier pool with limit-based spill, per-node `repo`, Herdr tab in the leader's workspace, non-fatal pane rename
- [x] Swarm config aligned with the orchestrator tiers (no Haiku, no GPT-5.6 Sol/Luna, `anthropic-subscription` first)
- [x] Orchestrator: host-side leader with a worktree per node, `orch_consult` + plan/needs_leader audits (Fable 5.1 / GPT-6 Astra), `orch_publish`, outcome log and priors
- [x] Agent forum: Mellon service (`hosts/mellon/agent-forum`) + Pi/OmO client tools (`forum_*`)
- [x] agent-evals: `aeval` ingest/label/classify/report/priors/export/replay (`features/agent-evals`)
- [ ] Verify after rebuild: `orch_consult` answers from Fable (Astra when Claude limits are at 85%+), and `orch_publish` pushes a worktree node's branch under a new name with a draft PR and refuses the default branch
- [ ] Verify after rebuild: `~/.local/state/agent-evals/outcomes.jsonl` gains one line per settled attempt (directory 0700, file 0600), then `aeval ingest` counts them
- [ ] Follow-up: tag `workpool`/`workflow`/`team_*` spawns like `task` in cloud-mode; typecheck the TypeScript extensions (no tsc in the dev shell)
- [ ] Verify the forum after rebuild: `systemctl status agent-forum`, the journal lists 127.0.0.1:7410 plus the tailnet addresses, `ss -ltnp | grep 7410` shows no 0.0.0.0 or LAN address, `curl http://mellon:7410/api/health` from Palantir, and an OmO session loads `forum_*` through tool_search (Pi: active at start) for a post/wait/claim/resolve round trip across two machines
- [ ] Verify aeval after rebuild: the hourly timer (Mellon) / launchd agent (Palantir) runs clean, `aeval classify --llm --limit 5` works through `omo -p`, `aeval replay` on a real session, and Codex/Pi parsing on first real files
- [ ] Start labelling sessions in `aeval label` so reports and exports have data
- [x] `/unsupervised <task>` OmO template, inherited by orchestrator workers
- [ ] Try `/unsupervised` once after activation: template listed, ultrawork loads, a guarded command is refused without a dialog
- [x] Mellon GitHub key: create the `Nix/mellon-github` SSH Key item (ed25519) and add its public key to GitHub before rebuilding; then `ssh -T git@github.com` on Mellon answers without a 1Password prompt
- [x] Gaming: Steam + GameMode (32-bit graphics already enabled by the NVIDIA module)
- [ ] Verify the work WARP profile uses traffic-only mode and excludes Tailscale IPv4/IPv6 ranges

## Home Manager

- [x] Terminal: Ghostty launches Herdr on Palantir and Mellon, with zsh (autosuggestion, syntax-highlighting)
- [x] tmux cross-session/window scrollback search with an fzf popup and copy-mode jump
- [x] cli tooling: eza, bat, fd, fff, fzf, lazygit, ngrok + browsers (firefox, chrome)
- [x] Herdr through its native Home Manager module, with release-pinned packaging, settings, and the Nix-managed lazygit popup plugin (`Alt+R`)
- [x] Herdr `Alt+A` agent tree popup: workspace/worktree groups, search, live status, and focus by pane ID
- [x] Herdr `Alt+P` PR tree plugin: all authored open PRs via `gh`, repository groups, search, browser opening, and URL copying
- [x] PR tree status badges: independent review/CI colors, draft/null/unknown states, status search, and narrow/monochrome rendering
- [x] Retain the PR tree bundle through its activation reference to avoid profile manifest collisions
- [x] AI coding agents: Claude Code, release-pinned Codex, OpenCode, Pi
- [x] Pi 1.0.1 overlay ahead of nixpkgs, plus the experimental `pi-durable` agent
- [x] Pi/tmux integration: CSI-u modified keys, checkout-rooted launcher, and cross-project transcript search popup
- [x] Pi destructive-action guard with fail-closed confirmation for dangerous commands and out-of-project or sensitive writes
- [x] Context-aware destructive guard: self-harm hard blocks, deterministic temp-file and session-process approvals, gray zone asks the user (Jev judge removed 2026-10-24), worker dialogs relayed to the orchestrator leader
- [x] Pi worktree agents for isolated parallel delegation, with an explicit current-checkout opt-out
- [x] Pi Workflows extension with its bundled workflow-authoring and automation skills
- [x] Pi/OmO orchestrator: Opus 5.5 (xhigh) leader + worker mesh, Jev-decided strategy, worker models, and result gating (`orch`)
- [x] Orchestrator dependency graphs: `after`/`workdir` nodes and review nodes with bounded fix loops
- [x] OmO simplification (2026-11-05): Jev, TypeSafe, swarm, and `aeval priors` removed; the leader judges settled workers itself; `session-model` replaced by category routing in `omo.jsonc`; AGENTS.md split into `docs/`; OmO version guard on ui-chrome/ui-prompt
- [ ] Apply the "implement directly by default" opening to `~/.claude/CLAUDE.md` by hand (the agent guard blocks edits to it)
- [ ] After the simplification rebuild: a plain OmO `task` category spawn lands on its `omo.jsonc` model, an `orch` run settles nodes as `done_ungated` with evidence attached, and no evaluation warning about `omoVerified` appears
- [x] Swarm mode design and decisions recorded in `SWARM.md`; `sbx` installed on Palantir
- [x] Swarm: daemon + board, member/leader extension (`/leader`), parallel and evolve patterns, Jev model pick and gating, skills, approvals, `/swarms` panel, `swarm` CLI, sbx kit
- [x] Swarm: local-backend end-to-end run (board negotiation, gating, generation 2 from a survivor, held permission, skill publish)
- [x] Pi `Cmd+P` command palette with Ghostty/tmux forwarding, grouped search, and extension commands hidden from slash autocomplete
- [x] Pi command-palette tree view with a centered ASCII undo tree and responsive node preview pane
- [x] `Ctrl+P` command palette listing built-in commands too, and `Alt+T` for the session tree view
- [x] `Ctrl+?` keybindings modal; skills left out of the command palette
- [x] OmO settings follow Pi's extensions, skills, and keybindings instead of a frozen adopted copy
- [x] OmO picker and task chains use Opus 5.5, Sonnet 5.5, Fable 5.1, GPT-6 Astra, and GPT-6 Sol, with authenticated subscription provider IDs and cross-provider fallbacks
- [x] OmO 5.1.28 with chains re-derived from its builtin `omo-task.js` (its new Haiku 5.5 rungs only reach explore/librarian/quick, which stay overridden)
- [x] OmO 5.1.33: MCP tools keep working in running sessions after a config reload
- [ ] Verify after rebuild: in a new `omo` session a telepatia MCP tool still answers after a non-routine `settings.json` change reloads the session
- [x] OmO memory guards: 1568px image cap (`models.json`), process-isolated JS eval kernels with idle parking (`codemode.json`), `omo-memwatch` launchd snapshot/notify/stop agent
- [ ] Tune `omo-memwatch` limits (4 GB warn / 12 GB stop) from its first real snapshots
- [x] Pi/OmO statusline: badge-free footer and fixed right sidebar column (fullscreen TUI) with title, context, subagents, orchestrator workers, a tokens-per-turn sparkline, Claude plan limit meters with pace words and run-out time, and a Todo section mirroring OmO's todo list
- [x] Cua Driver 0.33.1 on Palantir: pinned app + launchd daemon, skill for Pi/Claude/Codex (not OmO), Cua docs MCP
- [x] Agent PATH `gh` shim refusing GitHub comments/reviews for every harness (Pi, OmO, Claude Code, Codex)
- [x] Global `.omo/` git ignore; quiet Pi/OmO startup, condensed changelog, resume-hint exit, OmO tips off
- [x] OmO-only extension packages auto-discovered from `features/omo/extensions/`
- [x] Orchestrator: consistent `[orchestrator]` relay prefix + system-prompt note; `/agent` switch between omo and leader mode
- [x] OmO `ui-prompt`: prompt card + info line, in-prompt questions, `Ctrl+X` chords, `Tab` agent cycle, title with busy dot, turn footer, bar cursor
- [x] OmO `ui-chrome`: modal dialogs/pickers/panels over a faded backdrop, compact tool rows, transcript/code/notice/widget cards
- [ ] Recheck `ui-prompt`/`ui-chrome` internal hooks (their `host.ts` headers) on every OmO version bump
- [x] Bare `pi` on its own agent dir (`features/pi-next`), in parallel with OmO
- [x] `antigravity` tool in bare `pi`: `agy` as a sub-agent (Nix-tracked `pi-next/extensions/`)
- [ ] Try `agy acp` instead of `-p` if multi-turn or permission prompts through Pi are needed
- [x] `pi-durable` as a standalone feature (`features/pi-durable/`) on Pi's resource loader and TUI components
- [x] `pi-durable` parity: `/skill:*` and prompt templates, `@` paths, `/tree` + `/fork` + `/clone` on Durable forks, `/new` + `/resume` + `/name`, `/trust`, `/reload`
- [x] `pi-durable` agents: profiles (`agents/*.md`), `subagent` (parked or background), `parallel` fan-out with a cap, worktree isolation, `watch` (command/file/timer), `agents` + `sessions` messaging with an inbox, labels in `/tree`, `@session:`/`@agent:`/`@label:` references, agents panel + `/stop`, `/dashboard` + `pi-durable agents`
- [ ] Verify `pi-durable` agents with real models after the next switch: a profile with its own model, a `parallel` of `worker`s merging cleanly, a background subagent's report, a `watch` on a real test run, a message between two open sessions
- [ ] After the next switch: `pi-durable prompt-stats` shows the `artifacts` and `nixcfg-commit` skills listed and the slimmer worker bodies; run `pi-durable evals run --reps 2` and compare against 2026-12-14T02-27-47 (24/24); add harder scenarios (multi-turn reviews, swarm waits) so the suite can still climb
- [x] `pi-durable` `/btw` (tool-less side question, not kept) and `/status` (subscription limits, today's usage across sessions, session counts)
- [x] `pi-durable` Claude multi-account fallback: `pi-durable accounts login/list/remove`, an `AccountPool` that moves a request limited before content to the next account, shared blocks in `accounts/state.json`
- [ ] Sign a second Claude account in with `pi-durable accounts login` (browser) and watch a real usage-limit switch and the return to `main`
- [x] `/accounts` in the TUI: list logins by provider (emails, blocks, active), `add <name>`, `login <provider>` (OAuth), `remove <name>`; the pool reloads in the open session
- [ ] Finish a real `/accounts add` and `/accounts login openai-codex` sign-in in the TUI (checked only up to the code prompt)
- [ ] Try `/btw` mid-run in the TUI (panel over a running bash, Esc aborting) and `/status` with a Claude login after the next switch
- [ ] Try `git twig` worktrees: a `worker` subagent in a large repo (TWIG_TRACE=1 shows CoW), and `git twig adopt --dry-run` on existing worktrees; build git-twig on Mellon (Linux reflink path untested); `claude --worktree` and a Claude subagent with `isolation: worktree` (hooks), `herdr worktree create` (patch)
- [x] Rex integration for `pi` and pi-durable: program status (OSC 7501) and session-start context (`docs/rex.md`)
- [x] `pi-durable` `/tree`/`/fork` peek overlay (Shift+P) and branches opened in a Rex split/tab (Shift+S/Shift+W, `pi-durable follow` over the inbox); `/fork` lists answers too
- [x] `pi-durable` `/btw` acts through Rex (`rex`, `spawn_session`, `read` tools in a bounded loop) and forks into a new session in a Rex split/tab (Shift+S/Shift+W, `pi-durable --draft`; spawn_session uses `--prompt-file`)
- [ ] Try `/btw` tools with a real model inside Rex: open a tab running a command, read another pane, `spawn_session` with `reference: true`, and a Shift+W fork whose `@session:` reference expands on send
- [ ] Rex 0.1 dropped `REX_SESSION`: detection now uses `REX_BLOCK`; recheck the `rex` skill against `rex skill show` after the next Rex upgrade
- [x] One `rex` skill (rex-workflows merged in, replacing Rex's stub), trigger-based "when to use Rex" in the prompt (subagents too), `watch` `pane: true` runs jobs in a Rex tab (`docs/rex.md`)
- [ ] After the next switch: check that agents use Rex more (open tabs for jobs, read panes, `watch` `pane`) over a week of sessions, and that `rex skill status` shows the stub replaced
- [ ] Herdr is no longer used (Rex replaced it): decide whether to drop `features/herdr`, its twig patch, the herdr-state/herdr-fork Pi extensions and the orchestrator's Herdr placement, or keep them for Mellon
- [ ] Rex: open a pi-durable subagent or the orchestrator's workers in Rex panes (`rex split`), as Herdr placement did
- [x] `pi-durable` `/swarm` (agy-style coordinator, workers, mention-woken board, stall monitor, `/swarm board`)
- [ ] Verify `/swarm` with real models after the next switch: a worktree author plus a verifier, merged by the coordinator
- [x] `/swarm` members on other models than the coordinator (required profile, model-picking guide) and Antigravity members (agy runs per mention)
- [x] Bring Antigravity back to `pi-durable`: Google's 2026-12-01 terms allow agy as a subagent from other harnesses
- [ ] Verify a mixed `/swarm` for real: Fable coordinator, Sonnet/Codex authors, a Codex or Opus verifier, a Gemini member through agy
- [ ] `/swarm` follow-ups: board channels, forked workers, uncommitted changes in worktrees, workers adding helpers
- [x] `pi-durable` `/goal` (evaluator-judged completion condition, continued through an `afterRun` hook task, stall guard, footer indicator) and `/queue` (prompts that run once the conversation finished everything) (`docs/pi-durable.md` Goals and the queue)
- [ ] Try `pi-durable` `/goal` with a real model: a condition met after a few turns, `PI_DURABLE_GOAL_MODEL` on a cheaper model, Esc mid-loop and resume, a background subagent deferring evaluation
- [x] `pi-durable` trace viewer: `/trace` and `pi-durable trace [session]` serve a live web timeline of agents, tasks, transcripts and interactions (`docs/pi-durable.md` Trace)
- [ ] Trace viewer: try `/trace` from the TUI on a real swarm (browser opening, follow while it runs, a /resume stopping it)
- [x] `pi-durable` profiles (capability sets: skills, MCP servers/tools, commands, tools; YAML in `profiles/`, `extends`, built-in `main`) and agents (today's subagent profiles renamed: personas with `profile:` and narrowing fields, `mcp: readonly` on the read-only ones); `/profiles` list/use/show, `/agents` list/show/spawn, `/switch` (was `/agents`), `--profile`, `--agent`; durable per-conversation snapshots, switches at the turn boundary marked in the transcript; the `agents` tool renamed `conversations` (`docs/pi-durable.md` Agents, Profiles)
- [x] Profiles review fixes: tools-only tools only under their owner (no agy from code mode), nested calls and code mode under the tools rule, MCP resources per profile, `main` file as the default, `/profiles use` keeping agent layers from the snapshot, fail-closed `--profile`/`--agent`, always-on after-run switch (queued follow-ups), rewindable profile document for forks, reconcile rechecked in its commit, strict parsing, tools list without `mcp` = no MCP, old `agents` modelTools mapped
- [ ] Verify profiles and agents with real models: a `--profile` session whose skills, MCP servers and commands are filtered, a mid-turn `/profiles use` applied at the turn's end, `/agents spawn` reporting back, a `mcp: readonly` reviewer against a real MCP server (found: an unannotated LiteLLM gateway gave read-only agents no tools; fixed by keeping unannotated servers' tools), `--agent` personas
- [x] `pi-durable` agents reworked from a week of sessions: worker, reviewer and scout bodies, Sonnet `explore`, routing by task kind, new `pr-babysitter`, `security-reviewer` and `observability`
- [x] `pi-durable` follow-ups from the session review: background Antigravity runs, `readOnlyTools` for partly annotated MCP servers, subagent waiting and messaging (blocking-call guidance, watchers stopped at answers and stops, reply footers, `expectReply`, no fan-out), git defaults in agents' commands, readable and self-cleaning `git twig new` failures
- [ ] Verify with real models after the next switch: a background `gemini-worker` reporting back, a scout reaching Datadog through `readOnlyTools`, a background worker's watchers stopped at its answer
- [ ] `pi-durable` headless mode (`run "<prompt>"`, resumable) for unattended jobs
- [x] `pi-durable` Durable hooks (tests after edits): user hooks from `hooks.json` in Claude Code's format, memoized per hook, fail-closed on unreadable output, project hooks only on a saved trust decision (`docs/pi-durable.md` Hooks)
- [ ] `pi-durable`: durable approvals (signals for `beforeTool` gates) and permission rules/modes for bash, write and edit
- [x] `pi-durable` shared todo list (`todo` tool, `/todo`, panel; one rewindable list per root shared by subagents and swarm members; feeds `/goal` and the swarm guides) (`docs/pi-durable.md` Todo list)
- [x] `pi-durable` schedules (`schedule` tool, `/schedule`: `at`/`in`/`every`/`cron`, durable sleeps, `/queue` delivery, 7-day expiry, DST-safe cron) (`docs/pi-durable.md` Schedules)
- [x] `pi-durable` file checkpoints and `/rewind` (code, conversation, or both; rewindable `pi-durable.files`, verified blobs in `file-history/`, conflict dialog, crash-safe restore) (`docs/pi-durable.md` Checkpoints and rewind)
- [x] `pi-durable` `!`/`!!` shell commands and secret scrubbing for every model-run local process (bash, watch, `!`, git/twig, MCP stdio, Chrome, `gh`, Rex) (`docs/pi-durable.md` Shell commands, Secrets in commands)
- [ ] Try the todo list with real models: a multi-step task planned up front and closed with verification notes, a `/goal` run whose continuations cite open items, a swarm whose coordinator assigns items and members claim them, the open-items line after a compaction
- [ ] Try schedules with a real model: `/schedule in 2m <prompt>` firing once with its card, `every 1m` during a long run (waits, then skips), cancel from `/stop`, a close through a slot and reopen firing once, "check CI every 30 minutes" picking `schedule` with sane bounds and `watch` for a one-off reminder
- [ ] Try hooks with a real model and the TUI: a blocked prompt back in the editor, a tests-after-edits Stop loop, the `ask` dialog with long arguments, SessionStart context after `/compact`; paste a real Claude Code `hooks` block and note which scripts need `tool_input` names changed (`path` vs `file_path`); decide on `async`/`if` hooks
- [ ] Verify `/rewind` with a real model: edits over two prompts and each of the three choices, the conflict dialog after a hand edit, a non-isolated subagent's edit restored from main, a restore inside `/sandbox`; decide whether `file-history/` needs pruning
- [ ] With a real model: `!git status` read in the next prompt, `!` while the agent works, `!!` kept out of the context; on mellon, check the default scrub against its environment names and that `gh`, git over SSH and MCP servers still work
- [ ] `pi-durable`: spend caps per subagent/fan-out (beyond `maxTurns`), and a global cap on concurrent subagents
- [x] Deep research (`docs/deep-research.md`): `/research` + `research` skill, `researcher` and `research-critic` profiles, `web_search` (Exa/Kagi), `web_fetch` ladder (Exa, fetch, headless Chrome, Wayback, Kagi summarizer; cached), `lookup` (Wikipedia, OpenAlex, arXiv, HN, `gh`), `research_note`, `research_verify`
- [x] Deep research: `EXA_API_KEY` item in the `Nix` vault, mapped in `secrets-env.nix`
- [ ] Deep research: create the `KAGI_API_KEY` item (notes field), THEN add its mapping back to `secrets-env.nix` (`opnix env` fails all-or-nothing); run a first `/research` end to end with real keys (Exa highlights and Kagi request shapes are untested)
- [ ] Deep research: after the switch, check `web_fetch` reaches the `headless chrome` step through `PI_DURABLE_CHROME` (Macs and Mellon); restart the general `cua-driver` agent, which answered every call with `permissions_pending` (exit 75) during testing
- [ ] Deep research: opt-in logged-in route (`/research --logged-in`, a Cua Driver runtime with `--grant existing-profile` for that run only; Cua notes in the doc), hard spend caps per run
- [ ] Re-port `pi-durable` whenever nixpkgs moves Pi past `verifiedPiVersion` (evaluation warns)
- [x] Herdr `/fork` into a new pane (Pi + OmO) and OmO findings cache shared across worktrees
- [x] Statusline limits: shared cross-process cache + lock, ChatGPT group, pooled Claude accounts, pace ticks, todos-stalled marker
- [ ] Cua Driver first run: grant Accessibility and Screen Recording (`cua-driver permissions grant`), then check `cua-driver doctor`
- [x] Disable Claude's Bash/subagent sandbox after it proved unreliable with automatic permission mode
- [x] Writable Claude runtime settings with Nix-owned baseline keys and preserved injected hooks
- [x] Desktop shell: Noctalia (launcher, session, control center) + Polkit agent + lock/idle behavior + wlsunset night light
- [x] Migrate i3 workflow: workspaces, focus/move/resize, audio, launcher, session controls
- [x] Desktop apps: Todoist, Calibre, Zotero, Slack, Discord, Spotify
- [x] Jujutsu
- [x] git identity strategy (opnix-generated local include; bootstrap remains below)
- [x] Editor: shared Neovim Lua config and locked Lazy plugins on Mellon and Palantir
- [ ] prompt (starship?) + remaining shell tooling (zoxide)
- [ ] Declare a monitor option schema for connector, mode, scale, position, and workspace
- [ ] Add Mellon kanshi profiles after monitor connector names are known

## Sandboxes (sbx)

- [x] Retire agentbox (Mellon) and exebox (Macs); cloud-mode is plain SSH only, orchestrator uses worktrees
- [ ] Before rebuilding Mellon: clear the retired `10.231.0.0/16` route (`sudo tailscale set --advertise-routes=`) and delete the `sandbox.internal` split DNS entry in the Tailscale admin console
- [ ] Before rebuilding the Macs: collect any branches out of old exebox VMs and `ssh exe.dev rm` them (the exebox reaper goes away with the rebuild)
- [x] `sbx`: provider interface + contract tests, VM kinds (dev/agent/job), exe.dev provider on `@exedev/sdk`, git seed/pull via the GitHub integration, archive-then-reap (`features/sandbox`, `docs/sandbox.md`)
- [ ] exe.dev setup: `sbx auth setup` (tag-scoped token), link GitHub on the Integrations page, `sbx github add <owner/repo>` per repo, attach printed integrations by tag
- [ ] Live-verify `sbx` (`SBX_LIVE=1`) (tag-scoped tokens allow only the `sbx` tag and no `tag` command, comments refuse HTML metacharacters: verified, metadata moved to the comment): `cp` of a paused template, `integrations attach` to `tag:sbx`, setup scripts with sudo, push through `github.int.exe.xyz`, remote kill on cancel; build `sbx` on Mellon (x86_64 tests not run yet)
- [x] pi-durable: sandbox `ExecutionEnv` (Durable's env conformance on the fake provider), `isolation: "sandbox[:<kind>]"` for subagent/parallel/profiles with pull-back as `sbx/<sandbox>/<branch>`, `--sandbox`/`/sandbox` sessions, `sandbox_run` and `sandbox_pull` tools (`docs/pi-durable.md` Sandboxes)
- [ ] Live-verify pi-durable sandboxes on exe.dev: a `sandbox:dev` subagent end to end (seed, bash/edit in the VM, commit, pull-back branch, removal), Esc during a long bash kills the remote group, a large `read` (snapshot chunks) and a spill file over the network, `--sandbox` then `--continue` reattaching, `/sandbox agent` (no internet; the prompt says so), the port URL in the prompt, `sandbox_run` artifacts, latency of the per-call round trips
- [ ] Measure exe.dev usage for a few weeks before deciding on standalone (metered) VMs
- [ ] Mellon provider: self-hosted runner implementing the `sbx` provider interface (passes `tests/contract.ts`)

## Artifacts

Self-hosted artifacts (docs, sheets, canvases, charts, apps) linked to live pi-durable sessions; design and Protocol v0 in `docs/artifacts.md`.

- [x] Design: own server (ideas from plannotator/artifact-server, not the code), kind registry, session bridge, Protocol v0
- [x] Phase 0: Effect 4 server (HttpApi = Protocol v0, node:sqlite, claim/lease queue, SSE, browser sign-in codes) with `doc`, `diagram` (Pele) and `chart` (Vega-Lite) kinds, comments and chat; Effect UI web app; pi-durable bridge + `artifact` tool + `/artifacts`; verified end to end with a real session: browser comment → session → in-thread reply and resolve; a chat queued while the session was killed (SIGKILL) was delivered exactly once on `--continue`
- [ ] Apply: rebuild a Mac to install `artifacts`, run `artifacts serve` (a launchd agent comes with Phase 3) and sign in with `artifacts open`
- [ ] pi-durable: artifact messages count as typed inputs in `/tree` re-ask and show as `user:` in transcripts and the trace (as `pi-durable.message` does); give them their own branch
- [ ] Effect UI comes from a pinned pkg.pr.new snapshot of an archived repo: move to npm, or build from source at the pin, when it lands
- [ ] Phase 1: editable docs, versions and diffs; `chart` (Vega-Lite), `diagram` (Mermaid), `slides`; `app` kind with the SDK and sandboxed content origin; the `artifacts` skill
- [ ] Phase 2: `canvas` (Excalidraw), `sheet` (Univer + headless recalculation spike), charts bound to sheet ranges, chat mirroring, activity
- [ ] Phase 3: mellon NixOS service behind `tailscale serve` (identity headers, opnix agent tokens, VM test), MCP + mailbox for other harnesses, per-host runner that reopens closed sessions in Rex
- [ ] Phase 4 (second step): Tauri desktop shell, `native` artifacts run by the host runner

## Infra

Stacks as code (`docs/infra.md`); the agent harness on Cloudflare is the first user (plan: the `harness-cloud-plan` artifact).

- [x] Stack layer: option-only `modules/infra`, `lib/infra` (evalStack/mkStack, checks, OpenTofu JSON, `prevent_destroy`), `infra` app (list/render/validate/plan/apply; references through `op`, `TF_ENCRYPTION`, apply needs a terminal), offline `tofu validate` checks with nixpkgs providers, `infra-tests`
- [x] `bootstrap` (R2 state bucket) and `edge` (tunnel, DNS, Access from hosts' `infra.endpoints`) stacks
- [x] Harness Worker spike (`infra/services/harness`): GitHub ingress with HMAC and caps, routines, Queue router, `SessionDO` on Durable 1.6.0 with alarms, faux model; 32 tests in workerd (review fixes: sender trust, body-hash dedupe, DLQ)
- [ ] Bootstrap: create the Infra vault items (docs/infra.md), `nix run .#infra -- apply bootstrap`, R2 S3 credentials
- [x] Zone: `noghartt.dev`, committed in the edge stack (public in DNS; hosts need hostnames at evaluation)
- [ ] Edge host side: opnix system secrets on NixOS, `hosts/common/global/edge.nix` cloudflared unit (declared ingress only, Access JWT check, 404 default), credentials JSON written to 1Password by `apply edge`, `outputs.json`; VM test
- [ ] First endpoint: the agent forum on mellon through Access
- [ ] Scope the `service` Access policy to service tokens this layer creates (today: any valid token in the account)
- [ ] Harness: Worker build and tests in the Nix build (npm 11, workerd patched on NixOS), `harness` stack (D1, Queues, Access, routines from Nix), payloads over 128 KB through R2, correlation to running sessions, real models through the model proxy
- [ ] Harness hosts: `pi-durable host` daemon + RelayDO, Session Protocol v1, identity layer (docs in the plan)

## Tooling / CI

- [x] Allow direct-checkout work in this repository and ignore `.worktrees/`
- [x] Pin Codex 0.156.1 and Herdr 0.9.1 (2026-09-23)
- [x] Herdr 0.9.3, Codex 0.162.0, Claude Code 2.1.295 (2026-10-09)
- [x] Herdr 0.9.5; Codex from its complete release package for the app-server daemon (2026-10-26)
- [x] Retain Mellon's committed hardware pin while recording the userspace updates
- [x] Flake checks: nixfmt + statix + deadnix formatting check and builds for every discovered NixOS host
- [x] CI: run all flake checks on main/v2 pushes and pull requests
- [x] Generation revision/label + immutable `/etc/nixcfg` and `/etc/nixpkgs` breadcrumbs
- [x] Secrets: 1Password via opnix (HM user secrets; SSH keys via the 1Password agent)
- [x] Bootstrap: create a 1Password service account (Nix-vault scoped), then on the machine:
      `opnix token -path ~/.config/opnix/token set && chmod 600 ~/.config/opnix/token`
      (HM activation skips secret retrieval until this exists; git identity depends on it)
      — done on palantir; repeat the token step when bootstrapping mellon
- [x] Bootstrap: create the `git` item in the Nix vault with text fields `name` and `email`
      (an activation step composes them into the `~/.config/git/user` include)
- [x] Declare secrets as env vars in `home/noghartt/features/cli/secrets-env.nix`, starting with `TELEPATIA_LITELLM_API_KEY`

## palantir — work macbook

- [x] nix-darwin input + `mkDarwinConfig` helper
- [x] Second nixpkgs branch (`nixpkgs-unstable` for Darwin, keep `nixos-unstable` for NixOS)
- [x] Directory-discovered Darwin hosts + build checks
- [x] Cross-platform user factory with independent HM and nix-darwin state versions
- [x] Palantir host composition reusing Mellon's Chrome, Firefox, Ghostty, and Claude Code configuration
- [x] Install the Cloudflare Tunnel CLI (`cloudflared`) through Home Manager
- [x] Install Beancount and Fava through Home Manager
- [x] Install fswatch through Home Manager
- [x] Install Todoist through Homebrew (`todoist-app`)
- [x] Install Discord through Homebrew
- [x] Official Nix installer + first nix-darwin activation runbook (`DARWIN.md`)
- [x] First activation on the Mac and validate app copying, Spotlight discovery, and browser launch
- [x] Declarative Homebrew: nix-homebrew-managed installation + nix-darwin `homebrew` casks (1Password)
- [ ] Add macOS system defaults only after the managed-device policy is known
- [x] Make the custom Pi Claude bridge package build natively on Darwin before enabling it on Palantir
      (fixed upstream on the current `nixpkgs-darwin` pin; the Linux gate is removed)
- [ ] Decide whether arm64 macOS CI is worth the hosted-runner cost; until then validate on palantir

## mithril — personal macbook

- [x] Create the personal Darwin host using the shared palantir foundation
      (`hosts/common/optional/macbook.nix` + `home/noghartt/features/darwin`)
- [ ] Bootstrap on the M4 Pro (DARWIN.md): set the hostname, install Nix, opnix token, first `darwin-rebuild switch --flake .#mithril`
- [ ] Check `omo-memwatch` limits against this Mac's RAM (tuned for Palantir's 24 GB)
- [ ] homebrew module if an application is unavailable or unsuitable through nixpkgs
- [ ] Karabiner/Hammerspoon-style key remaps (ref: fersilva16 darwin modules)

## Someday / maybe

- [x] Snapper timeline on root `@` (separate mounts and home deliberately excluded)
- [ ] Off-machine backup destination and tested restore procedure for `/home`
- [ ] Theming namespace (colors/fonts shared across NixOS + HM)
- [ ] Per-host activation apps (`nix run '.#nixosActivations/mellon'`)

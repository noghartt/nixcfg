# AGENTS.md

Unified NixOS + nix-darwin + home-manager flake.
Hosts are named after Lord of the Rings names/artifacts: lowercase, short, hostname-safe.
Layout follows [Misterio77/Foundry](https://github.com/Misterio77/Foundry).

## Hosts

| Host | Type | Hardware |
| --- | --- | --- |
| `mellon` | NixOS desktop, always-on agent host (`docs/mellon.md`) | AMD CPU, NVIDIA RTX 5070 Ti (Blackwell) |
| `palantir` | nix-darwin work laptop | Apple M5 MacBook Pro |
| `mithril` | nix-darwin personal laptop | Apple M4 Pro MacBook Pro |

## Layout

Features are described in their `docs/` file; this map only says where things live.

```
flake.nix                    inputs + outputs only; hosts directory-discovered via lib/mapDir
config/neovim/               portable Neovim config + Home Manager integration
lib/                         mapDir, mkNixOSConfig, mkDarwinConfig
modules/nixos/               custom NixOS options — OPTION-ONLY, auto-imported into every host
modules/home-manager/        custom HM options — OPTION-ONLY, auto-imported into every user
modules/infra/               custom infra stack options — OPTION-ONLY, imported into every stack (docs/infra.md)
lib/infra/                   evalStack/mkStack, renderers to OpenTofu JSON, the `infra` app
infra/stacks/<stack>/        infra stacks (one OpenTofu state each), directory-discovered like hosts
infra/services/<worker>/     Cloudflare Worker apps; harness/: the agent harness's cloud side (spike)
overlays/                    shared nixpkgs overlays applied to every host (docs/overlays.md)
hosts/common/global/         imported by every NixOS host (nix settings, HM wiring)
hosts/common/darwin/         imported by every Darwin host (nix settings, HM wiring)
hosts/common/optional/       opt-in system modules shared by 2+ hosts (macbook.nix: casks, defaults for both Macs)
hosts/common/local.nix       per-machine private additions; committed empty (see Conventions)
hosts/<host>/                host specs, routed to mkNixOSConfig or mkDarwinConfig
hosts/mellon/agent-forum/    agent forum service (Bun + SQLite) and its VM test (docs/agent-forum.md)
home/<user>/user.nix         cross-platform user factory (functor + overrideAttrs)
home/<user>/home.nix         portable HM baseline imported on every host
home/<user>/<host>.nix       optional per-host HM overrides
home/<user>/features/
  cli/                       shared shell/dev tools; agents/: Claude, Codex, OpenCode, agent-path gh shim, shared skills (skills.nix; own ones in skills/) (docs/omo.md)
  desktop/                   portable desktop default + platform-specific modules
  darwin/                    shared Mac composition (apps, agent stack, Ghostty+Herdr) for palantir.nix and mithril.nix
  herdr/                     Herdr: native HM settings + pinned package (docs/herdr.md)
  pi/                        previous Pi setup: settings + packaged extensions OmO inherits, agent-forum client (docs/extensions.md)
  pi-next/                   `pi` on a hand-managed agent dir; Nix links only extensions/ and skills/ (docs/rex.md)
  pi-durable/                `pi-durable`, our durable agent harness: src/, tests/, agents/, skills/ (docs/pi-durable.md)
  omo/                       OmO Native (`omo`): own agent dir, model chains, memory guards (docs/omo.md)
  vscode/                    VS Code: marketplace extensions + live settings.json
  cua/                       Cua Driver: pinned app + daemon, skill and docs MCP (Macs)
  hashcards/                 hashcards CLI built from source; bump package.nix
  git-twig/                  `git twig` CoW worktrees, built from source (docs/git-twig.md)
  sandbox/                   `sbx` provider-agnostic sandboxes (docs/sandbox.md)
  agent-evals/               `aeval` transcript eval pipeline (docs/agent-evals.md)
  artifacts/                 `artifacts` self-hosted artifacts server + web UI (docs/artifacts.md)
.agents/skills/              repo skills for every harness (.claude/skills links them): nixcfg-commit
TASK.md                      living checklist of planned work — keep it updated
INSTALL.md                   destructive install + LUKS/Secure Boot runbook
DARWIN.md                    Darwin bootstrap and activation runbook
docs/                        per-feature design notes
```

## Conventions

Read `docs/structure.md` before adding a host, user or feature or changing `lib/`. In short:

- Hosts are specs (functions of `{ users, lib, ... }`) consumed by `mkNixOSConfig`/`mkDarwinConfig`;
  a Darwin host sets `nixpkgs.hostPlatform` inline in its spec. Hardware modules stay in the host
  dir until a second host needs them; never hand-edit `hardware-configuration.nix`.
- `modules/{nixos,home-manager}/` declare options ONLY, never config.
- Users live in `home/<user>/` (`user.nix` factory + HM config); HM features are import-based,
  composed per host in `home/<user>/<host>.nix`; `desktop/default.nix` stays evaluable on Linux and
  Darwin.
- `hosts/common/local.nix` stays the committed empty stub: never stage, commit, or describe its
  local contents.
- Overrides shared by Linux and Darwin live in `overlays/` (`docs/overlays.md`).
- Modules reach flake inputs/outputs through the `flake` specialArg, never by importing
  `../flake.nix`.
- Channels: `nixpkgs` (NixOS), `nixpkgs-darwin` (Macs), `nixpkgs-hardware` (Mellon's kernel and
  firmware, updated only deliberately); every input and why: `docs/flake-inputs.md`.
- No frameworks (flake-parts, blueprint, den, ...). Vanilla `nixpkgs.lib` + `lib/`.
- The writable checkout is `~/www/nixcfg` (`$NIXCFG`, alias `nixcfg`); store paths remain the
  source of evaluated configuration.

## Feature docs

Feature-level design lives in `docs/`, which is not loaded automatically: read the matching doc
before changing a feature, and update it in the same change.

- `docs/pi-durable.md`: the Durable agent, its TUI, agent tools (profiles, subagent, parallel, watch, agents, sessions), sandboxes, prompt evals, re-porting.
- `docs/artifacts.md`: self-hosted artifacts: design, Protocol v0, implementation, Effect UI pin and how to bump it.
- `docs/sandbox.md`: `sbx` sandboxes: provider interface, kinds, exe.dev provider, auth, git flow, reaper.
- `docs/rex.md`: Rex (replaces Herdr): program status, session context, the `rex` skill, jobs in Rex tabs.
- `docs/herdr.md`: Herdr launch from Ghostty, saved machines, plugins and their packaging, keybindings.
- `docs/git-twig.md`: CoW worktrees, and every place that creates them.
- `docs/deep-research.md`: `/research` in pi-durable.
- `docs/omo.md`: harness modules, agent-path `gh` shim, OmO settings, model chains, memory guards.
- `docs/orchestrator.md`: leader + worker runs, graph, placement, leader tools.
- `docs/agent-evals.md`: `aeval` ingest, labelling, reports, export, replay.
- `docs/agent-forum.md`: forum service and client tools.
- `docs/extensions.md`: herdr-fork, findings-cache and antigravity (`agy` sub-agent).
- `docs/statusline.md`, `docs/destructive-guard.md`, `docs/omo-ui.md`, `docs/cloud-mode.md`: footer and limits, approval layers, OmO UI, `--cloud`.
- `docs/structure.md`: host specs, user factories, platform routing, feature composition, `local.nix`.
- `docs/infra.md`: infra stacks: modules, rendering, references and state, the `infra` app, endpoints, the harness Worker.
- `docs/mellon.md`, `docs/overlays.md`, `docs/flake-inputs.md`, `docs/secrets.md`: the agent host, overlays and pins, inputs, secrets.

## Commands

- `nixfmt <file>` — format nix files (rfc-style). Do NOT use `nix fmt`: with Determinate Nix +
  nixfmt 1.4 it mis-invokes nixfmt and has already corrupted a file once (moved an attribute
  between attrsets). Format per-file, then check `git diff`.
- `nix eval .#nixosConfigurations.mellon.config.system.build.toplevel.drvPath` — cheap eval smoke test
- `nix eval .#darwinConfigurations.palantir.system.drvPath` — Darwin eval smoke test (same for `mithril`)
- `nix flake check` — full evaluation (builds; slow)
- `sudo nixos-rebuild switch --flake .#mellon` / `sudo darwin-rebuild switch --flake .#palantir` (`.#mithril`) — apply (commands to hand the user; see Hard rules)
- `nix flake update [input]` — bump inputs; review the `flake.lock` diff after (`docs/flake-inputs.md`)
- `nix run .#infra -- validate|plan <stack>` — check or plan an infra stack (`apply`: the user only)

## Style

- nixfmt-rfc-style formatting; keep statix- and deadnix-clean.
- Comments explain *why* (hardware quirks, workarounds, tradeoffs), never *what*.
- Small files, one concern per file. If a host file grows past ~80 lines, something belongs
  in `hosts/common/` or a feature dir.
- Commits: conventional `type(scope): description`, lowercase, path-based scope, CHANGELOG.md
  entry for notable changes. Follow the `nixcfg-commit` skill before every commit.

## Hard rules

- Work directly in this checkout: do not create a worktree for your own work here. Subagents
  keep their agent's isolation (worker agents get a worktree), and you merge their branches back.
  The checkout is shared, so preserve unrelated uncommitted edits and stage only your own hunks;
  keep `.worktrees/` git-ignored.
- Never commit secrets. 1Password via opnix (`docs/secrets.md`); the service-account token lives
  outside the repo. Never resolve secret values during Nix evaluation.
- No personal data in the repo: no real names, emails, or other PII in any file
  (git identity, SSH config with personal hosts, etc. stay local).
- Don't add flake inputs without a documented reason in `docs/flake-inputs.md`.
- In this checkout, run `git pull --rebase --autostash` before starting any change, and again
  right before committing or pushing. If the pull conflicts, stop and resolve it (or ask) before
  continuing; never force-push over remote work. Push finished commits promptly so others pull
  them too. On a worktree branch a parent lands, just commit: the parent pulls, merges and pushes.
- Never run `nixos-rebuild switch` or `darwin-rebuild switch` (or `boot`/`test`), even when asked
  to apply a change and even when sudo works without a password: evaluate, then give the user the
  exact command to run themselves.
- Never run `nix run .#infra -- apply` (or `tofu apply`, `wrangler deploy`, `nixos-anywhere`, a
  `--target-host` switch): they change real infrastructure. Validate or plan, then give the user
  the exact command. `apply` refuses without an interactive terminal anyway. The Cloudflare MCP
  (`cloudflare` in pi's `mcp.json`) is for reading: its `execute` never sends a request that
  creates, changes or deletes anything, and never one that returns a secret (a new API token).
- Update this file and TASK.md whenever structure or conventions change.

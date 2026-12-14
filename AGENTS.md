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

- Host files are host SPECS consumed by `mkNixOSConfig` or `mkDarwinConfig`, not plain modules:
  functions of `{ users, lib, ... }` returning fields. `users` lists user factories
  (flake output `users`, auto-discovered from `home/<user>/user.nix`): bare name for
  defaults, `(name { ... })` to replace fields, `name.overrideAttrs (old: { ... })`
  to extend the defaults. `imports` holds inner modules;
  everything else passes through as system config. Both constructors map the resolved
  users into the host's module list.
- Custom options (`device.*`, future `monitors.*`, ...) live in `modules/{nixos,home-manager}/`
  and declare options ONLY — never config. NixOS side: auto-imported by `mkNixOSConfig`.
  HM side: auto-imported via `home-manager.sharedModules`. Same namespace on both sides.
- Users are colocated in `home/<user>/`: `user.nix` is a cross-platform overridable
  system module factory (functor attrset with `__functor` + `overrideAttrs`, nixpkgs-style);
  everything else in that dir is HM config. It imports `./home.nix` and `./<host>.nix` when
  present, and forwards `inherit (config) device;` into HM.
  Home Manager's string state version is independent of nix-darwin's integer state version.
- `hosts/common/local.nix` is committed as `{ nixos = { }; darwin = { }; }` (lib imports the half
  matching each host's platform) and must stay that empty stub in git. A machine
  that needs private, uncommitted additions runs `git update-index --skip-worktree` on it and
  edits it in place: git keeps reporting the stub (no diff, never staged), while Nix reads the
  working tree, so a plain `--flake .#<host>` rebuild applies the edits. Never stage, commit, or
  describe its local contents; it cannot add flake inputs, so it pins any external flake with
  `builtins.getFlake` on a locked URL (with `narHash`).
- Hardware-specific modules live in the host dir (e.g. mellon's `nvidia.nix`); promote to
  `hosts/common/optional/` only when a second host needs them.
- Package overrides shared by Linux and Darwin live in `overlays/`, applied by both common host
  modules; each one steps aside once the lock catches up (`docs/overlays.md`).
- HM features are import-based (`home/<user>/features/<area>/`), not enable-flag-based.
  Portable baseline areas are imported by `home.nix`; platform features are composed by the
  user host entrypoint. Do not nest a substantial feature under `cli/` merely because its
  executable is a CLI. Native application config that should remain independent of a user or
  host can live under `config/`, as Neovim does. Use a directory when a feature has multiple
  concerns. Optional system modules use the same plain-file pattern in `hosts/common/optional/`.
- Platform composition stays at the user host entrypoint: `home.nix` imports the portable
  baseline, while `<host>.nix` combines portable desktop features with the platform-specific
  modules it needs. `desktop/default.nix` must remain evaluable on both Linux and Darwin;
  platform-only integrations are imported directly by the corresponding host entrypoint.
- The writable checkout is conventionally `~/www/nixcfg`, exposed as `$NIXCFG`; the `nixcfg`
  shell alias changes to it. Store paths remain the source of evaluated configuration.
- Hosts declare their own platform via `nixpkgs.hostPlatform` (mellon: in
  `hardware-configuration.nix`); `mkNixOSConfig`/`mkDarwinConfig` take no `system`.
  A `*-darwin` hostPlatform declared in the spec itself routes that hosts/
  directory to `mkDarwinConfig` during discovery, so Darwin hosts must set it
  inline; NixOS hosts may keep it in `hardware-configuration.nix`.
  Per-system flake outputs (checks, devShells, formatter) come from `forAllSystems`
  over the `systems` list in flake.nix — extend that list for a new platform. Each
  host's build check lands in its own platform's check set.
- Modules access flake inputs/outputs through the `flake` specialArg (`flake.inputs.x`,
  `flake.outputs.x`), never by importing `../flake.nix`.
- `hardware-configuration.nix` is machine-generated (`nixos-generate-config`); do not hand-edit.
- Channels: `nixpkgs` (`nixos-unstable`, NixOS), `nixpkgs-darwin` (`nixpkgs-unstable`, Macs) and
  `nixpkgs-hardware` (Mellon's kernel, firmware and microcode, updated only as a deliberate,
  separately tested change). Every input and why it exists: `docs/flake-inputs.md`.
- No frameworks (flake-parts, blueprint, den, ...). Vanilla `nixpkgs.lib` + `lib/`. Patterns are
  adapted from Misterio77/Foundry, fersilva16/nix-config, thiagokokada/nix-configs and
  lucasew/nixcfg.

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
- `docs/mellon.md`, `docs/overlays.md`, `docs/flake-inputs.md`, `docs/secrets.md`: the agent host, overlays and pins, inputs, secrets.

## Commands

- `nixfmt <file>` — format nix files (rfc-style). Do NOT use `nix fmt`: with Determinate Nix +
  nixfmt 1.4 it mis-invokes nixfmt and has already corrupted a file once (moved an attribute
  between attrsets). Format per-file, then check `git diff`.
- `nix eval .#nixosConfigurations.mellon.config.system.build.toplevel.drvPath` — cheap eval smoke test
- `nix eval .#darwinConfigurations.palantir.system.drvPath` — Darwin eval smoke test (same for `mithril`)
- `nix flake check` — full evaluation (builds; slow)
- `sudo nixos-rebuild switch --flake .#mellon` / `sudo darwin-rebuild switch --flake .#palantir` (`.#mithril`) — apply; the user runs these
- `nix flake update [input]` — bump inputs; review the `flake.lock` diff after (`docs/flake-inputs.md`)

## Style

- nixfmt-rfc-style formatting; keep statix- and deadnix-clean.
- Comments explain *why* (hardware quirks, workarounds, tradeoffs), never *what*.
- Small files, one concern per file. If a host file grows past ~80 lines, something belongs
  in `hosts/common/` or a feature dir.
- Commits: conventional `type(scope): description`, lowercase, path-based scope, CHANGELOG.md
  entry for notable changes. Follow the `nixcfg-commit` skill before every commit.

## Hard rules

- Work directly in this checkout: do not create a worktree for your own work here. Parallel
  subagents that edit files at the same time still get isolated worktrees, whose branches you
  merge back. The checkout is shared, so preserve unrelated uncommitted edits and stage only your
  own hunks; keep `.worktrees/` git-ignored.
- Never commit secrets. 1Password via opnix (`docs/secrets.md`); the service-account token lives
  outside the repo. Never resolve secret values during Nix evaluation.
- No personal data in the repo: no real names, emails, or other PII in any file
  (git identity, SSH config with personal hosts, etc. stay local).
- Don't add flake inputs without a documented reason in `docs/flake-inputs.md`.
- Always pull the latest changes: run `git pull --rebase --autostash` before starting any
  change, and again right before committing or pushing. If the pull conflicts, stop and resolve
  it (or ask) before continuing; never force-push over remote work. Push finished commits
  promptly so others pull them too.
- Never run `nixos-rebuild switch` or `darwin-rebuild switch` (or `boot`/`test`), even when asked
  to apply a change and even when sudo works without a password: evaluate, then give the user the
  exact command to run themselves.
- Update this file and TASK.md whenever structure or conventions change.

---
name: nixcfg-commit
description: Commit, changelog and push rules for the nixcfg repository - conventional commit scopes, flake.lock bump messages, CHANGELOG.md entries, staging only your own hunks. Use before every commit or push in nixcfg.
---

# Committing in nixcfg

## Before committing

On a worktree branch your parent lands (a worker subagent), skip the pull and push steps: just
commit, and the parent pulls, merges and pushes. In the main checkout:

1. `git pull --rebase --autostash`. If it conflicts, stop and resolve it (or ask); never
   force-push over remote work.
2. Evaluate what you touched (cheap smoke tests, never `switch`):
   - `nix eval .#nixosConfigurations.mellon.config.system.build.toplevel.drvPath`
   - `nix eval .#darwinConfigurations.palantir.system.drvPath` (and `mithril`)
3. Format changed nix files one by one with `nixfmt <file>` and check `git diff` (never `nix fmt`).
4. Stage only your own changes. The checkout is shared: other sessions leave uncommitted edits,
   sometimes in the same file. Use `git add -p` or `git apply --cached` with a patch of your hunks;
   never `git add -A`. `hosts/common/local.nix` must never be staged.
5. Update `CHANGELOG.md`, and `AGENTS.md`/`TASK.md`/`docs/` when structure, conventions or a
   feature's design changed.

## Message

`type(scope): description`, lowercase, no period at the end.

- `type`: `feat`, `fix`, `refactor`, `docs`, `chore`, `WIP`.
- `scope` follows the path of what changed:
  - user config: `home/<user>` or `home/<user>/<feature>` (`home/noghartt`, `home/noghartt/cli`,
    `home/noghartt/pi-durable`);
  - host-specific: `<host>` or `<host>/<module>` (`mellon`, `mellon/nvidia`);
  - shared code: the component (`lib`, `modules`, `hosts/common`, `flake`, `overlays`).
- `flake.lock` bumps summarize what changed upstream: the short hash range per input plus a
  bullet list of meaningful commits, so the diff is reviewable without leaving the repo.

## CHANGELOG.md

Record notable changes under `[Unreleased]` as date-based entries with Added / Changed / Fixed /
Removed subsections, and date-stamp them at checkpoints. Match the wording style of the existing
entries.

## After committing

In the main checkout, pull again (`git pull --rebase --autostash`) right before pushing, then push promptly so other
machines and sessions get the change.

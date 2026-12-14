# Overlays and pinned packages

Package overrides shared by Linux and Darwin live in `overlays/` and are applied by both common
host modules (`hosts/common/global`, `hosts/common/darwin`). Each overlay steps aside on its own
once the lock catches up, so a `nix flake update` never leaves a stale override in place.

- `overlays/agents.nix` takes the agent harnesses every host runs (Pi, OpenCode) from
  `nixpkgs-darwin` on all hosts, so Mellon's separate `nixos-unstable` lock cannot leave them on a
  different version than the Macs. Tools pinned in the repo (OmO, Claude Code, Codex, Herdr)
  already match.
- Pi comes from nixpkgs unmodified; `pi-durable` is our own app on the Durable library inside that
  Pi package (`features/pi-durable/`), marked broken when Pi moves past its `verifiedPiVersion`
  (see `docs/pi-durable.md`).
- `overlays/ghostty.nix` (Darwin only) keeps `ghostty-bin` at a release newer than the locked
  `nixpkgs-darwin` and steps aside once the lock reaches that version.
- `overlays/opencode.nix` replaces opencode 2.2.5's stale `node_modules` hash per platform
  (NixOS/nixpkgs#582673) and steps aside once nixpkgs changes it.
- `overlays/grok-bot.nix` (NixOS only) repackages Cursor's Grok Bot Electron app from the vendor's
  .deb (autoPatchelf + Wayland wrapper); Mellon installs it through Home Manager.
- `overlays/claude-desktop.nix` (NixOS only) does the same for Anthropic's Claude Desktop Linux beta
  from its apt repository's .deb (the Macs use the `claude` cask). It never self-updates on Linux,
  so bump its version and hash by hand. Cowork's QEMU/KVM is not wired.

## Pinned outside nixpkgs

The artifacts web UI takes `@effect/ui` and `@effect/ui-kit` from pkg.pr.new snapshot tarballs at
one Effect-TS/ui commit (Effect UI is on no registry, and its repository is archived). The npm lock
pins their sha512s and `npmDepsHash` the set, so builds stay reproducible while pkg.pr.new serves
them. Recovery (build both from the archived source at that SHA, or a mirror) and bumping are in
`docs/artifacts.md`, Implementation.

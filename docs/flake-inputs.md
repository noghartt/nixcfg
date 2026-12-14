# Flake inputs

Every input beyond `nixpkgs` needs a documented reason here (AGENTS.md, Hard rules). No
frameworks (flake-parts, blueprint, den, ...): vanilla `nixpkgs.lib` + `lib/`.

## Channels

- `nixpkgs` tracks `nixos-unstable` for NixOS; `nixpkgs-darwin` tracks `nixpkgs-unstable` for
  macOS (palantir and mithril, through nix-darwin).
- `nixpkgs-hardware` is locked independently and supplies Mellon's kernel build stack, Linux
  firmware, wireless regulatory data and AMD microcode. The NVIDIA version and source hashes are
  pinned in `hosts/mellon/nvidia.nix` via that kernel package set's `mkDriver`. Update either only
  as a deliberate, separately tested hardware-stack change:
  - `nix flake update nixpkgs` updates userspace without moving Mellon's hardware stack;
  - `nix flake update nixpkgs-hardware` deliberately updates the hardware stack.

## Extra inputs and why

- `disko`: declarative disk layout for Mellon.
- `lanzaboote`: Secure Boot signing and systemd-boot integration.
- `nixos-hardware`: upstream hardware quirks; Mellon uses its Blackwell module.
- `nix-darwin`: Darwin system constructor for palantir and mithril.
- `nix-homebrew`: declarative, pinned Homebrew installation on Darwin; casks are declared via
  nix-darwin's `homebrew` module with cleanup enabled.
- `brew-src`: temporary override of nix-homebrew's brew pin. Cask definitions are served live by
  the formulae API, so brew must stay new enough for their DSL; drop it when upstream's pin
  catches up.
- `firefox-addons`: rycee's packaged Firefox extensions, used by the desktop feature.
- `nix-vscode-extensions`: the full VS Code Marketplace as Nix packages, used by the standalone
  vscode feature; no `follows`, since it is prebuilt against its own pin.
- `opnix`: 1Password secrets (AGENTS.md, Hard rules).
- `noctalia`: native desktop shell and its Home Manager module, newer than the legacy nixpkgs
  package.
- `herdr`: official, release-pinned source build of the terminal workspace manager.

Pinned outside the flake (pkg.pr.new tarballs for the artifacts UI): `docs/overlays.md`.

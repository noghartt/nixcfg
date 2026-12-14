# Flake structure: hosts, users, features

How the pieces in the layout fit together. Read this before adding a host, a user or a feature, or
changing `lib/`.

## Host specs

Host files are host SPECS consumed by `mkNixOSConfig` or `mkDarwinConfig`, not plain modules:
functions of `{ users, lib, ... }` returning fields. `users` lists user factories (flake output
`users`, auto-discovered from `home/<user>/user.nix`): bare name for defaults, `(name { ... })` to
replace fields, `name.overrideAttrs (old: { ... })` to extend the defaults. `imports` holds inner
modules; everything else passes through as system config. Both constructors map the resolved users
into the host's module list.

Hosts declare their own platform via `nixpkgs.hostPlatform` (mellon: in
`hardware-configuration.nix`); `mkNixOSConfig`/`mkDarwinConfig` take no `system`. A `*-darwin`
hostPlatform declared in the spec itself routes that `hosts/` directory to `mkDarwinConfig` during
discovery, so Darwin hosts must set it inline; NixOS hosts may keep it in
`hardware-configuration.nix`. Per-system flake outputs (checks, devShells, formatter) come from
`forAllSystems` over the `systems` list in flake.nix; extend that list for a new platform. Each
host's build check lands in its own platform's check set.

Hardware-specific modules live in the host dir (e.g. mellon's `nvidia.nix`); promote them to
`hosts/common/optional/` only when a second host needs them. `hardware-configuration.nix` is
machine-generated (`nixos-generate-config`); do not hand-edit it.

## Custom options

Custom options (`device.*`, future `monitors.*`, ...) live in `modules/{nixos,home-manager}/` and
declare options ONLY, never config. NixOS side: auto-imported by `mkNixOSConfig`. HM side:
auto-imported via `home-manager.sharedModules`. Same namespace on both sides.

## Users

Users are colocated in `home/<user>/`: `user.nix` is a cross-platform overridable system module
factory (functor attrset with `__functor` + `overrideAttrs`, nixpkgs-style); everything else in
that dir is HM config. It imports `./home.nix` and `./<host>.nix` when present, and forwards
`inherit (config) device;` into HM. Home Manager's string state version is independent of
nix-darwin's integer state version.

## Features and platform composition

HM features are import-based (`home/<user>/features/<area>/`), not enable-flag-based. Portable
baseline areas are imported by `home.nix`; platform features are composed by the user host
entrypoint (`<host>.nix`), which combines portable desktop features with the platform-specific
modules it needs. `desktop/default.nix` must remain evaluable on both Linux and Darwin;
platform-only integrations are imported directly by the corresponding host entrypoint.

Do not nest a substantial feature under `cli/` merely because its executable is a CLI. Native
application config that should remain independent of a user or host can live under `config/`, as
Neovim does. Use a directory when a feature has multiple concerns. Optional system modules use the
same plain-file pattern in `hosts/common/optional/`.

## `hosts/common/local.nix`

Committed as `{ nixos = { }; darwin = { }; }` (lib imports the half matching each host's platform)
and must stay that empty stub in git. A machine that needs private, uncommitted additions runs
`git update-index --skip-worktree` on it and edits it in place: git keeps reporting the stub (no
diff, never staged), while Nix reads the working tree, so a plain `--flake .#<host>` rebuild
applies the edits. It cannot add flake inputs, so it pins any external flake with
`builtins.getFlake` on a locked URL (with `narHash`).

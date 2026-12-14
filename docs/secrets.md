# Secrets

1Password through opnix; nothing secret is ever committed or resolved during Nix evaluation.

- **User secrets:** `programs.onepassword-secrets` (Home Manager). **System secrets:**
  `services.onepassword-secrets` (NixOS, none yet).
- **Service-account token:** outside the repo, `~/.config/opnix/token` for Home Manager and
  `/etc/opnix-token` for NixOS once one exists, provisioned with `opnix token set`.
- **Shell environment secrets** are declared by reference in
  `home/noghartt/features/cli/secrets-env.nix` and resolved at interactive zsh startup. Each
  `opnix env` call takes ~4s, so values are cached for 4h in a 0700 per-user runtime dir
  (`$XDG_RUNTIME_DIR` or `$TMPDIR`, `opnix-env-$UID/`); stale values are served while a background
  refresh runs. A new mapping needs configuration activation and a new shell; adding a vault item
  alone does not export it.
- **Mellon's GitHub key** comes from opnix too: `docs/mellon.md`.
- **Infra stacks** reference secrets as `op://` strings that `nix run .#infra -- plan|apply` reads
  with the user's own `op` at run time, for the tofu process alone: plan- and apply-time items in the
  `Homelab` vault, which is shared with no service account; tunnel items in `Nix`, which hosts'
  opnix reads (`docs/infra.md`).

# Mellon: always-on agent host

Mellon (NixOS desktop, AMD + RTX 5070 Ti) doubles as the always-on host agents run on.

- **No sleep:** system sleep is refused (`hosts/mellon/power.nix`).
- **SSH:** sshd is key-only and reachable only on `tailscale0` (`ssh.nix`).
  `~/.ssh/authorized_keys` is kept by hand, not by Nix; `~/.ssh/rc` keeps a forwarded agent for
  long-lived shells.
- **Network:** Docker publishes ports on loopback, and the native NixOS firewall owns the rules
  (nixpkgs has no ufw).
- **GitHub:** git reaches GitHub with a dedicated key (`github-ssh.nix`). opnix writes
  `~/.ssh/github_mellon` from the `Nix/mellon-github` SSH Key item, and GitHub's host key is
  pinned, so unattended runs can push. Every other SSH connection still signs through the desktop
  1Password agent, which asks on screen for each new client and locks after an idle hour.
- **Hardware:** `nvidia.nix` and the other hardware modules stay in `hosts/mellon/` until a second
  host needs them; the hardware stack's channel is in `docs/flake-inputs.md`. Install and
  LUKS/Secure Boot: `INSTALL.md`.

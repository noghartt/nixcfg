# Imported into every stack (lib/infra `stacks`), like hosts/common/global into every host.
_: {
  # Homelab is shared with no service account: it holds the state passphrase and the apply-time
  # write credentials, which the opnix token (readable by anything running as the user) must
  # never reach. Plan and apply items share it; the owner's own `op` session reads both anyway.
  infra.vaults = {
    plan = "Homelab";
    apply = "Homelab";
  };
  # Tunnel items go where hosts' opnix service account already reads: their cloudflared will need
  # the credentials.
  infra.edge.vault = "Nix";
}

# Imported into every stack (lib/infra `stacks`), like hosts/common/global into every host.
_: {
  infra.vaults = {
    # What `infra plan` reads: read-only tokens, account ID, state passphrase and endpoint.
    plan = "Infra";
    # What only `infra apply` reads; never shared with the opnix service account.
    apply = "Infra-Write";
  };
  # Tunnel items go where hosts' opnix service account already reads: their cloudflared will need
  # the credentials, while the plan vault (state passphrase) stays out of that account's reach.
  infra.edge.vault = "Nix";
}

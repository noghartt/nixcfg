# The one stack with local state: it creates the R2 bucket every other stack keeps its state in.
# Applied once by the owner; its state file lives under ~/.local/state/nixcfg-infra/bootstrap.
_: {
  infra = {
    stack.description = "R2 bucket holding every other stack's (encrypted) OpenTofu state.";
    providers = [ "cloudflare" ];
    state.backend = "local";
    cloudflare.r2.buckets.state.name = "nixcfg-tofu-state";
  };
}

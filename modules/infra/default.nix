# Custom infra modules. Like modules/nixos, these only DECLARE options (never config), so mkStack
# imports every one of them into every stack; lib/infra/render turns the options into OpenTofu JSON.
{
  core = import ./core.nix;
  variables = import ./variables.nix;
  state = import ./state.nix;
  cloudflare = import ./cloudflare.nix;
  edge = import ./edge.nix;
}

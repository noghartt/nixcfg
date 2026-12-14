# Infra stacks: evalModules over the option-only modules/infra, the renderers in ./render and a
# stack's own module, checked, then turned into OpenTofu JSON. System-independent: packages
# (tofu, providers, the plan/apply app) are added per system in flake.nix.
{ self, lib }:
let
  # OpenTofu interpolation, written once so stacks never hand-escape `${`.
  tf = {
    var = name: "\${var.${name}}";
    ref = address: "\${${address}}";
  };

  # Provider constraints follow the nixpkgs lock (Cloudflare 5.27.0, GitHub 6.13.0): a major bump
  # there fails `infra-<stack>` checks before anything is applied.
  providers = {
    cloudflare = {
      source = "cloudflare/cloudflare";
      version = "~> 5.27";
      plugin = "cloudflare_cloudflare";
    };
    github = {
      source = "integrations/github";
      version = "~> 6.13";
      plugin = "integrations_github";
    };
  };

  # Data stores whose loss is not recoverable by re-applying.
  protectedTypes = [
    "cloudflare_d1_database"
    "cloudflare_r2_bucket"
    "cloudflare_workers_kv_namespace"
    "cloudflare_zone"
  ];

  protect =
    allowDestroy: resources:
    lib.mapAttrs (
      type: byName:
      if lib.elem type protectedTypes then
        lib.mapAttrs (
          name: body:
          if lib.elem "${type}.${name}" allowDestroy then
            body
          else
            lib.recursiveUpdate body { lifecycle.prevent_destroy = true; }
        ) byName
      else
        byName
    ) resources;

  evalStack =
    {
      name,
      modules,
      specialArgs ? { },
    }:
    lib.evalModules {
      specialArgs = {
        flake = self;
        infraLib = { inherit tf providers; };
      }
      // specialArgs;
      modules =
        builtins.attrValues (import ../../modules/infra)
        ++ [
          ./render/core.nix
          ./render/edge.nix
          { infra.stack.name = name; }
        ]
        ++ modules;
    };

  # Evaluate and check a stack. Failed assertions throw, naming the stack, so `nix flake check`
  # and every `infra` command refuse an invalid stack before tofu sees it.
  mkStack =
    {
      name,
      modules,
      specialArgs ? { },
    }:
    let
      evaluated = evalStack { inherit name modules specialArgs; };
      cfg = evaluated.config.infra;
      failed = map (a: a.message) (lib.filter (a: !a.assertion) cfg.assertions);
      tofu =
        cfg.tofu
        // lib.optionalAttrs (cfg.tofu ? resource) {
          resource = protect cfg.allowDestroy cfg.tofu.resource;
        };
    in
    if failed != [ ] then
      throw "infra stack `${name}`:\n- ${lib.concatStringsSep "\n- " failed}"
    else
      lib.warnIf (cfg.warnings != [ ]) "infra stack `${name}`: ${lib.concatStringsSep "; " cfg.warnings}"
        {
          inherit name tofu;
          config = cfg;
          # What `infra plan|apply` needs besides the tofu JSON: references to resolve and where
          # state lives. References only; values are read at run time.
          meta = {
            inherit (cfg) providers allowDestroy;
            inherit (cfg.stack) description;
            inherit protectedTypes;
            variables = lib.mapAttrs (_: v: { inherit (v) reference sensitive; }) (
              lib.filterAttrs (_: v: v.reference != null) cfg.variables
            );
            state = {
              inherit (cfg.state)
                backend
                bucket
                key
                endpoint
                credentials
                ;
              encryptionPassphrase = cfg.state.encryption.passphrase;
            };
            tokens = cfg.cloudflare.tokens;
          };
          json = builtins.toJSON tofu;
        };
in
{
  inherit
    tf
    providers
    evalStack
    mkStack
    protectedTypes
    ;

  # Every directory in infra/stacks is a stack, as every directory in hosts/ is a host.
  # `common` is imported into every stack, as hosts/common/global is into every host.
  stacks =
    { dir, common }:
    lib.mapAttrs (
      name: _:
      mkStack {
        inherit name;
        modules = [
          common
          (dir + "/${name}")
        ];
      }
    ) (lib.filterAttrs (_: type: type == "directory") (builtins.readDir dir));
}

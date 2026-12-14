{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  options.infra = {
    stack = {
      name = mkOption {
        type = types.strMatching "[a-z][a-z0-9-]*";
        description = "Stack name: its directory under infra/stacks, its state key and resource prefix.";
      };
      description = mkOption {
        type = types.str;
        default = "";
      };
    };

    vaults = {
      plan = mkOption {
        type = types.str;
        default = "Infra";
        description = ''
          1Password vault of what `infra plan` reads: the read-only tokens, the account, the state
          passphrase and endpoint. Every reference default is built from these two names.
        '';
      };
      apply = mkOption {
        type = types.str;
        default = "Infra-Write";
        description = ''
          1Password vault of what only `infra apply` reads (write token, state write credentials).
          Never share it with the opnix service account: its token file is readable by anything
          running as the user, agents included.
        '';
      };
    };

    providers = mkOption {
      type = types.listOf (
        types.enum [
          "cloudflare"
          "github"
        ]
      );
      default = [ ];
      description = "OpenTofu providers the stack uses; their plugins come from nixpkgs, never the registry.";
    };

    tofu = mkOption {
      type = types.attrsOf types.anything;
      default = { };
      description = ''
        Raw OpenTofu JSON (`resource`, `data`, `output`, ...), merged from every module. Typed
        options render into it; stacks may add to it directly for resources without a module yet.
      '';
    };

    allowDestroy = mkOption {
      type = types.listOf types.str;
      default = [ ];
      example = [ "cloudflare_r2_bucket.scratch" ];
      description = "Addresses of data stores that may be destroyed; every other one gets `prevent_destroy`.";
    };

    assertions = mkOption {
      type = types.listOf (
        types.submodule {
          options = {
            assertion = mkOption { type = types.bool; };
            message = mkOption { type = types.str; };
          };
        }
      );
      default = [ ];
    };

    warnings = mkOption {
      type = types.listOf types.str;
      default = [ ];
    };
  };
}

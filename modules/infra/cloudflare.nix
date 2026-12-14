{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  options.infra.cloudflare = {
    account = mkOption {
      type = types.str;
      default = "op://Infra/cloudflare/account-id";
      description = "Account ID, as a reference: it is not a secret, but stays out of the repository.";
    };
    tokens = {
      read = mkOption {
        type = types.str;
        default = "op://Infra/cloudflare-tofu-read/credential";
        description = "API token for `infra plan`; read permissions only, so agents may run plans.";
      };
      write = mkOption {
        type = types.str;
        default = "op://Infra/cloudflare-tofu-write/credential";
        description = "API token for `infra apply`, which only the owner runs.";
      };
    };
    r2.buckets = mkOption {
      default = { };
      description = "R2 buckets; data stores, so protected from destroy unless listed in `infra.allowDestroy`.";
      type = types.attrsOf (
        types.submodule (
          { name, ... }:
          {
            options = {
              name = mkOption {
                type = types.str;
                default = name;
              };
              location = mkOption {
                type = types.nullOr (
                  types.enum [
                    "apac"
                    "eeur"
                    "enam"
                    "weur"
                    "wnam"
                    "oc"
                  ]
                );
                default = null;
              };
            };
          }
        )
      );
    };
  };
}

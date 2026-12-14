{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  options.infra.variables = mkOption {
    default = { };
    description = ''
      OpenTofu input variables. A value is either a committed literal (non-secret, non-personal) or
      a 1Password reference resolved by `infra plan|apply` into `TF_VAR_<name>` for the tofu process
      alone, so nothing secret or personal is ever evaluated or stored in the repository.
    '';
    type = types.attrsOf (
      types.submodule {
        options = {
          reference = mkOption {
            type = types.nullOr types.str;
            default = null;
            example = "op://Infra/cloudflare/account-id";
          };
          value = mkOption {
            type = types.nullOr types.str;
            default = null;
          };
          sensitive = mkOption {
            type = types.bool;
            default = false;
          };
          description = mkOption {
            type = types.str;
            default = "";
          };
        };
      }
    );
  };
}

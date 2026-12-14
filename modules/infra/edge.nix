{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  options.infra.edge = {
    enable = mkOption {
      type = types.bool;
      default = false;
      description = "Render tunnels, DNS and Access for the hosts' `infra.endpoints`.";
    };
    zone = {
      name = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Zone name, committed; leave null and set `reference` to keep it out of the repository.";
      };
      reference = mkOption {
        type = types.nullOr types.str;
        default = null;
      };
    };
    owner.email = mkOption {
      type = types.str;
      default = "op://Infra/owner/email";
      description = "Owner's identity for the `owner` Access policy, as a reference (personal data).";
    };
    vault = mkOption {
      type = types.str;
      default = "Infra";
      description = "1Password vault of the per-host tunnel items (`tunnel-<host>`).";
    };
    sessionDuration = mkOption {
      type = types.str;
      default = "24h";
    };
    hosts = mkOption {
      default = { };
      description = ''
        Hosts with endpoints, filled by the edge stack from the flake's host configurations (tests
        set it directly).
      '';
      type = types.attrsOf (
        types.submodule {
          options = {
            platform = mkOption {
              type = types.enum [
                "nixos"
                "darwin"
              ];
            };
            endpoints = mkOption {
              type = types.attrsOf types.anything;
              default = { };
            };
            firewall = {
              enable = mkOption {
                type = types.bool;
                default = true;
              };
              ports = mkOption {
                type = types.listOf types.port;
                default = [ ];
                description = "TCP ports the host's firewall opens on every interface.";
              };
              ranges = mkOption {
                type = types.listOf (types.attrsOf types.port);
                default = [ ];
                description = "TCP port ranges (`{ from; to; }`) the firewall opens on every interface.";
              };
            };
          };
        }
      );
    };
  };
}

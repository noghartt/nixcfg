# Services a host exposes beyond the tailnet. Declared next to the service in the host's own
# config; the infra `edge` stack reads every host's endpoints and renders the Cloudflare side
# (tunnel route, DNS, Access), so one declaration drives both ends (docs/infra.md).
{ lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  options.infra.endpoints = mkOption {
    default = { };
    description = "Services this host exposes through the edge (Cloudflare Tunnel + Access).";
    type = types.attrsOf (
      types.submodule (
        { name, ... }:
        {
          options = {
            port = mkOption {
              type = types.port;
              description = "Port the service listens on, on `bind`.";
            };
            protocol = mkOption {
              type = types.enum [
                "http"
                "https"
              ];
              default = "http";
              description = "How cloudflared reaches the origin.";
            };
            bind = mkOption {
              type = types.str;
              default = "127.0.0.1";
              description = "Address cloudflared connects to; loopback keeps the origin off the network.";
            };
            label = mkOption {
              type = types.nullOr (types.strMatching "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?");
              default = null;
              description = ''
                DNS label under the zone. Default `<name>-<host>`: one level deep, because
                Cloudflare's Universal SSL certificate covers only `*.<zone>`.
              '';
            };
            access = mkOption {
              type = types.enum [
                "owner"
                "service"
                "public"
              ];
              default = "owner";
              description = ''
                Who gets through Cloudflare Access: `owner` (the owner's identity-provider login),
                `service` (Access service tokens only, for machines), `public` (no Access at all;
                needs `publicReason`).
              '';
            };
            publicReason = mkOption {
              type = types.nullOr types.str;
              default = null;
              description = "Why this endpoint needs no Access; required when `access = \"public\"`.";
            };
            via = mkOption {
              type = types.enum [ "cloudflare" ];
              default = "cloudflare";
              description = "Transport; `tailscale` (tailscale serve) is planned.";
            };
            name = mkOption {
              type = types.str;
              default = name;
              readOnly = true;
              internal = true;
            };
          };
        }
      )
    );
  };
}

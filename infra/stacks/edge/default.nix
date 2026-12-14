# DNS, Access and tunnels for whatever the hosts declare in `infra.endpoints`. Hosts are read from
# the flake, so adding an endpoint to a host's config is all it takes for this plan to show it.
{ flake, lib, ... }:
let
  fromHosts =
    platform: configurations:
    lib.mapAttrs (
      _: c:
      let
        fw = c.config.networking.firewall or { };
      in
      {
        inherit platform;
        inherit (c.config.infra) endpoints;
        # Openings on every interface only: per-interface ones (tailscale0) face the trusted
        # tailnet, not the internet the tunnel is meant to replace.
        firewall = {
          enable = fw.enable or true;
          ports = fw.allowedTCPPorts or [ ];
          ranges = fw.allowedTCPPortRanges or [ ];
        };
      }
    ) configurations;
in
{
  infra = {
    stack.description = "Cloudflare Tunnel, DNS and Access for the hosts' declared endpoints.";
    providers = [ "cloudflare" ];
    edge = {
      enable = true;
      # Committed: a handle-based domain, public in DNS anyway, and hosts need the hostnames at
      # evaluation to render their cloudflared ingress.
      zone.name = "noghartt.dev";
      hosts = lib.filterAttrs (_: h: h.endpoints != { }) (
        fromHosts "nixos" flake.nixosConfigurations // fromHosts "darwin" flake.darwinConfigurations
      );
    };
  };
}

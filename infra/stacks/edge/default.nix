# DNS, Access and tunnels for whatever the hosts declare in `infra.endpoints`. Hosts are read from
# the flake, so adding an endpoint to a host's config is all it takes for this plan to show it.
{ flake, lib, ... }:
let
  fromHosts =
    platform: configurations:
    lib.mapAttrs (_: c: {
      inherit platform;
      inherit (c.config.infra) endpoints;
      openPorts = c.config.networking.firewall.allowedTCPPorts or [ ];
    }) configurations;
in
{
  infra = {
    stack.description = "Cloudflare Tunnel, DNS and Access for the hosts' declared endpoints.";
    providers = [ "cloudflare" ];
    edge = {
      enable = true;
      # Pending decision: commit the zone name (it is public in DNS) or keep this reference.
      zone.reference = "op://Infra/cloudflare/zone";
      hosts = lib.filterAttrs (_: h: h.endpoints != { }) (
        fromHosts "nixos" flake.nixosConfigurations // fromHosts "darwin" flake.darwinConfigurations
      );
    };
  };
}

# An edge stack with one endpoint of each access mode, for `tofu validate` against the real
# Cloudflare provider schema: the live edge stack renders no resources until a host declares one.
{ lib, ... }:
let
  endpointsOf =
    endpoints:
    (lib.evalModules {
      modules = [
        ../../../modules/nixos/endpoints.nix
        { infra.endpoints = endpoints; }
      ];
    }).config.infra.endpoints;
in
{
  infra = {
    providers = [ "cloudflare" ];
    edge = {
      enable = true;
      zone.reference = "op://Infra/cloudflare/zone";
      hosts.mellon = {
        platform = "nixos";
        endpoints = endpointsOf {
          forum.port = 7410;
          api = {
            port = 9000;
            access = "service";
          };
          status = {
            port = 8080;
            access = "public";
            publicReason = "fixture";
          };
        };
      };
    };
  };
}

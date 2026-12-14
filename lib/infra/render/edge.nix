# Renders the Cloudflare side of the hosts' `infra.endpoints`: one tunnel per host, a proxied
# CNAME per endpoint, and an Access application on shared owner/service policies for every
# endpoint that is not public. The host renders its own ingress from the same declarations, so
# nothing here can route to a port the host did not declare.
{
  config,
  lib,
  infraLib,
  ...
}:
let
  cfg = config.infra.edge;
  inherit (infraLib) tf;

  zone = if cfg.zone.name != null then cfg.zone.name else tf.var "zone_name";

  endpoints = lib.concatLists (
    lib.mapAttrsToList (
      host: h:
      lib.mapAttrsToList (
        name: e:
        e
        // {
          inherit host name;
          inherit (h) platform openPorts;
          label = if (e.label or null) != null then e.label else "${name}-${host}";
          key = "${host}_${name}";
        }
      ) h.endpoints
    ) cfg.hosts
  );
  protected = lib.filter (e: e.access != "public") endpoints;
  hosts = lib.attrNames cfg.hosts;
  fqdn = e: "${e.label}.${zone}";
  labels = map (e: e.label) endpoints;

  policies = {
    owner = "owner";
    service = "service";
  };
in
lib.mkIf cfg.enable {
  infra = {
    variables = {
      owner_email = {
        reference = cfg.owner.email;
        sensitive = true;
        description = "Owner identity allowed by the `owner` Access policy.";
      };
    }
    // lib.optionalAttrs (cfg.zone.name == null) {
      zone_name = {
        inherit (cfg.zone) reference;
        description = "Zone the endpoints live under.";
      };
    }
    // lib.genAttrs (map (h: "tunnel_secret_${h}") hosts) (v: {
      reference = "op://${cfg.vault}/tunnel-${lib.removePrefix "tunnel_secret_" v}/secret";
      sensitive = true;
      description = "Tunnel secret (32 random bytes, base64) the host's cloudflared also holds.";
    });

    tofu = lib.mkIf (endpoints != [ ]) {
      data.cloudflare_zone.edge.filter.name = zone;

      resource = {
        cloudflare_zero_trust_tunnel_cloudflared = lib.genAttrs hosts (host: {
          account_id = tf.var "cloudflare_account_id";
          name = host;
          # The host renders its own ingress rules: Cloudflare-side access alone cannot route
          # the tunnel to a port the host did not declare.
          config_src = "local";
          tunnel_secret = tf.var "tunnel_secret_${host}";
        });

        cloudflare_dns_record = lib.listToAttrs (
          map (
            e:
            lib.nameValuePair e.key {
              zone_id = tf.ref "data.cloudflare_zone.edge.zone_id";
              name = fqdn e;
              type = "CNAME";
              content = "${tf.ref "cloudflare_zero_trust_tunnel_cloudflared.${e.host}.id"}.cfargotunnel.com";
              proxied = true;
              ttl = 1;
              comment = "managed by nixcfg/edge (${e.host}.${e.name})";
            }
          ) endpoints
        );

        cloudflare_zero_trust_access_policy = {
          ${policies.owner} = {
            account_id = tf.var "cloudflare_account_id";
            name = "nixcfg owner";
            decision = "allow";
            include = [ { email.email = tf.var "owner_email"; } ];
          };
          ${policies.service} = {
            account_id = tf.var "cloudflare_account_id";
            name = "nixcfg service tokens";
            decision = "non_identity";
            include = [ { any_valid_service_token = { }; } ];
          };
        };
      }
      // lib.optionalAttrs (protected != [ ]) {
        cloudflare_zero_trust_access_application = lib.listToAttrs (
          map (
            e:
            lib.nameValuePair e.key {
              account_id = tf.var "cloudflare_account_id";
              name = "${e.host} ${e.name}";
              domain = fqdn e;
              type = "self_hosted";
              session_duration = cfg.sessionDuration;
              policies = [
                {
                  id = tf.ref "cloudflare_zero_trust_access_policy.${policies.${e.access}}.id";
                  precedence = 1;
                }
              ];
            }
          ) protected
        );
      };

      # Non-secret IDs the hosts need (tunnel ID for cloudflared, AUD for its JWT check);
      # `infra apply edge` writes them to infra/stacks/edge/outputs.json.
      output = {
        tunnel_ids.value = lib.genAttrs hosts (
          host: tf.ref "cloudflare_zero_trust_tunnel_cloudflared.${host}.id"
        );
        access_aud.value = lib.listToAttrs (
          map (
            e:
            lib.nameValuePair "${e.host}.${e.name}" (
              tf.ref "cloudflare_zero_trust_access_application.${e.key}.aud"
            )
          ) protected
        );
      };
    };

    assertions = [
      {
        assertion = (cfg.zone.name == null) != (cfg.zone.reference == null);
        message = "infra.edge.zone: set exactly one of `name` or `reference`.";
      }
      {
        assertion = lib.length labels == lib.length (lib.unique labels);
        message = "edge: endpoint labels collide: ${
          lib.concatStringsSep ", " (lib.unique (lib.filter (l: lib.count (x: x == l) labels > 1) labels))
        }.";
      }
      {
        assertion = lib.all (h: builtins.match "[a-z0-9]([a-z0-9-]*[a-z0-9])?" h != null) hosts;
        message = "edge: host names must be DNS labels to name tunnels and labels.";
      }
    ]
    ++ map (e: {
      assertion = e.access != "public" || (e.publicReason or null) != null;
      message = "edge: ${e.host}.${e.name} is public, so it needs `publicReason`.";
    }) endpoints
    ++ map (e: {
      assertion = e.platform == "nixos";
      message = "edge: ${e.host}.${e.name}: endpoints are supported on NixOS hosts only (no cloudflared service on Darwin yet).";
    }) endpoints
    ++ map (e: {
      assertion = !(lib.elem e.port e.openPorts);
      message = "edge: ${e.host}.${e.name}: port ${toString e.port} is also open in the host's firewall; reach it through the tunnel only.";
    }) endpoints;
  };
}

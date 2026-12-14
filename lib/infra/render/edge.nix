# Renders the Cloudflare side of the hosts' `infra.endpoints`: one tunnel per host, a proxied
# CNAME per endpoint, and an Access application on shared owner/service policies for every
# endpoint that is not public. Tunnels are locally managed (`config_src = "local"`) so that the
# host, rendering its ingress from the same declarations (planned: hosts/common/global/edge.nix),
# stays the final gate: nothing configured on Cloudflare's side can reach a port it did not declare.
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
          inherit (h) platform firewall;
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
  isLabel = l: lib.stringLength l <= 63 && builtins.match "[a-z0-9]([a-z0-9-]*[a-z0-9])?" l != null;
  # Host names may hold dashes; tofu variables and bash exports may not.
  secretVar = host: "tunnel_secret_${lib.replaceStrings [ "-" ] [ "_" ] host}";
  loopback = [
    "127.0.0.1"
    "::1"
    "localhost"
  ];
  inRange = port: r: port >= r.from && port <= r.to;

  policies = {
    owner = "owner";
    service = "service";
  };
in
lib.mkIf cfg.enable {
  infra = {
    # Only with endpoints: a plan of an empty edge stack resolves nothing from 1Password.
    variables = lib.mkIf (endpoints != [ ]) (
      {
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
      // lib.listToAttrs (
        map (
          host:
          lib.nameValuePair (secretVar host) {
            reference = "op://${cfg.vault}/tunnel-${host}/secret";
            sensitive = true;
            description = "Tunnel secret (32 random bytes, base64) the host's cloudflared also holds.";
          }
        ) hosts
      )
    );

    tofu = lib.mkIf (endpoints != [ ]) {
      data.cloudflare_zone.edge.filter.name = zone;

      resource = {
        cloudflare_zero_trust_tunnel_cloudflared = lib.genAttrs hosts (host: {
          account_id = tf.var "cloudflare_account_id";
          name = host;
          # The host renders its own ingress rules: Cloudflare-side access alone cannot route
          # the tunnel to a port the host did not declare.
          config_src = "local";
          tunnel_secret = tf.var (secretVar host);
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
      assertion = isLabel e.label;
      message = "edge: ${e.host}.${e.name}: label `${e.label}` is not a DNS label (a-z, 0-9, inner dashes, at most 63); set `label`.";
    }) endpoints
    ++ map (e: {
      assertion =
        e.access != "public" || (e.publicReason or null) != null && lib.trim e.publicReason != "";
      message = "edge: ${e.host}.${e.name} is public, so it needs `publicReason`.";
    }) endpoints
    ++ map (e: {
      assertion = lib.elem (e.bind or "127.0.0.1") loopback;
      message = "edge: ${e.host}.${e.name}: `bind` must be loopback, so the origin is reachable only through the tunnel.";
    }) endpoints
    ++ map (e: {
      assertion = e.platform == "nixos";
      message = "edge: ${e.host}.${e.name}: endpoints are supported on NixOS hosts only (no cloudflared service on Darwin yet).";
    }) endpoints
    ++ map (e: {
      assertion = e.firewall.enable;
      message = "edge: ${e.host}.${e.name}: the host's firewall is off, so every port is open; endpoints need it on.";
    }) endpoints
    ++ map (e: {
      assertion = !(lib.elem e.port e.firewall.ports || lib.any (inRange e.port) e.firewall.ranges);
      message = "edge: ${e.host}.${e.name}: port ${toString e.port} is also open in the host's firewall; reach it through the tunnel only.";
    }) endpoints;
  };
}

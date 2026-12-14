# Evaluation tests for the infra layer: what stacks render and which mistakes their checks refuse.
# Pure Nix, no tofu: `checks.<system>.infra-tests` fails with every broken expectation listed.
{ lib, infraLib }:
let
  stack =
    modules:
    infraLib.evalStack {
      name = "test";
      inherit modules;
    };
  failures =
    modules: map (a: a.message) (lib.filter (a: !a.assertion) (stack modules).config.infra.assertions);
  rendered =
    modules:
    (infraLib.mkStack {
      name = "test";
      inherit modules;
    }).tofu;

  # Endpoints exactly as a host's config yields them, defaults included.
  endpointsOf =
    endpoints:
    (lib.evalModules {
      modules = [
        ../../modules/nixos/endpoints.nix
        { infra.endpoints = endpoints; }
      ];
    }).config.infra.endpoints;

  edgeWith = hosts: {
    infra = {
      providers = [ "cloudflare" ];
      edge = {
        enable = true;
        zone.name = "example.org";
        inherit hosts;
      };
    };
  };
  nixosHost = endpoints: {
    platform = "nixos";
    endpoints = endpointsOf endpoints;
  };

  forum = edgeWith { mellon = nixosHost { forum.port = 7410; }; };

  refuses =
    name: modules: fragment:
    let
      messages = failures modules;
    in
    {
      inherit name;
      ok = lib.any (lib.hasInfix fragment) messages;
      detail = "expected a failed check containing \"${fragment}\", got: ${builtins.toJSON messages}";
    };
  holds = name: ok: detail: { inherit name ok detail; };

  tests = [
    (
      let
        r = (rendered [ forum ]).resource;
      in
      holds "edge renders tunnel, DNS and Access for an owner endpoint" (
        r.cloudflare_zero_trust_tunnel_cloudflared.mellon.config_src == "local"
        && r.cloudflare_dns_record.mellon_forum.name == "forum-mellon.example.org"
        && r.cloudflare_dns_record.mellon_forum.proxied
        && r.cloudflare_zero_trust_access_application.mellon_forum.domain == "forum-mellon.example.org"
        &&
          r.cloudflare_zero_trust_access_application.mellon_forum.policies == [
            {
              id = "\${cloudflare_zero_trust_access_policy.owner.id}";
              precedence = 1;
            }
          ]
      ) (builtins.toJSON r)
    )
    (
      let
        r =
          (rendered [
            (edgeWith {
              mellon = nixosHost {
                status = {
                  port = 8080;
                  access = "public";
                  publicReason = "status page";
                };
              };
            })
          ]).resource;
      in
      holds "a public endpoint gets DNS and no Access application" (
        r ? cloudflare_dns_record.mellon_status && !(r ? cloudflare_zero_trust_access_application)
      ) (builtins.toJSON r)
    )
    (
      let
        r =
          (rendered [
            (edgeWith {
              mellon = nixosHost {
                api = {
                  port = 9000;
                  access = "service";
                  label = "api";
                };
              };
            })
          ]).resource;
      in
      holds "a service endpoint uses the service-token policy and its own label" (
        r.cloudflare_dns_record.mellon_api.name == "api.example.org"
        &&
          (lib.head r.cloudflare_zero_trust_access_application.mellon_api.policies).id
          == "\${cloudflare_zero_trust_access_policy.service.id}"
      ) (builtins.toJSON r)
    )
    (
      let
        v = (stack [ forum ]).config.infra.variables;
      in
      holds "per-host tunnel secrets and the owner email are sensitive references" (
        v.tunnel_secret_mellon.reference == "op://Infra/tunnel-mellon/secret"
        && v.tunnel_secret_mellon.sensitive
        && v.owner_email.sensitive
        && !(v ? zone_name)
      ) (builtins.toJSON v)
    )
    (
      let
        t = rendered [
          (edgeWith { mellon = nixosHost { forum.port = 7410; }; })
          { infra.edge.zone.name = lib.mkForce null; }
          { infra.edge.zone.reference = "op://Infra/cloudflare/zone"; }
        ];
      in
      holds "an unpublished zone stays a variable" (
        t.resource.cloudflare_dns_record.mellon_forum.name == "forum-mellon.\${var.zone_name}"
        && t.variable.zone_name.sensitive == false
      ) (builtins.toJSON t.variable)
    )
    (refuses "a public endpoint without a reason" [
      (edgeWith {
        mellon = nixosHost {
          status = {
            port = 8080;
            access = "public";
          };
        };
      })
    ] "needs `publicReason`")
    (refuses "an endpoint on a Darwin host" [
      (edgeWith {
        palantir = {
          platform = "darwin";
          endpoints = endpointsOf { forum.port = 7410; };
        };
      })
    ] "NixOS hosts only")
    (refuses "a port also open in the firewall" [
      (edgeWith {
        mellon = {
          platform = "nixos";
          endpoints = endpointsOf { forum.port = 7410; };
          firewall.ports = [ 7410 ];
        };
      })
    ] "also open in the host's firewall")
    (refuses "a port inside a firewall range" [
      (edgeWith {
        mellon = {
          platform = "nixos";
          endpoints = endpointsOf { forum.port = 7410; };
          firewall.ranges = [
            {
              from = 7000;
              to = 7999;
            }
          ];
        };
      })
    ] "also open in the host's firewall")
    (refuses "a host with its firewall off" [
      (edgeWith {
        mellon = {
          platform = "nixos";
          endpoints = endpointsOf { forum.port = 7410; };
          firewall.enable = false;
        };
      })
    ] "firewall is off")
    (refuses "an origin bound beyond loopback" [
      (edgeWith {
        mellon = nixosHost {
          forum = {
            port = 7410;
            bind = "0.0.0.0";
          };
        };
      })
    ] "`bind` must be loopback")
    (refuses "an endpoint name that makes no DNS label" [
      (edgeWith { mellon = nixosHost { my_api.port = 9000; }; })
    ] "label `my_api-mellon` is not a DNS label")
    (refuses "a blank public reason" [
      (edgeWith {
        mellon = nixosHost {
          status = {
            port = 8080;
            access = "public";
            publicReason = "  ";
          };
        };
      })
    ] "needs `publicReason`")
    (refuses "a variable name bash cannot export" [
      { infra.variables."my-var".reference = "op://Infra/x/y"; }
    ] "names are lowercase letters, digits and underscores")
    (
      let
        v = (stack [ (edgeWith { my-host = nixosHost { forum.port = 7410; }; }) ]).config.infra.variables;
      in
      holds "a dashed host name gets an exportable secret variable" (
        v.tunnel_secret_my_host.reference == "op://Infra/tunnel-my-host/secret"
      ) (builtins.toJSON (lib.attrNames v))
    )
    (
      let
        c = (stack [ (edgeWith { }) ]).config.infra;
      in
      holds "an edge stack without endpoints resolves only the account and renders no resources" (
        lib.attrNames c.variables == [ "cloudflare_account_id" ] && !(c.tofu ? resource)
      ) (builtins.toJSON c.variables)
    )
    (refuses "two endpoints with the same label" [
      (edgeWith {
        mellon = nixosHost {
          a = {
            port = 1;
            label = "same";
          };
        };
        rivendell = nixosHost {
          b = {
            port = 2;
            label = "same";
          };
        };
      })
    ] "labels collide: same")
    (refuses "both a zone name and a reference" [
      forum
      { infra.edge.zone.reference = "op://Infra/cloudflare/zone"; }
    ] "set exactly one of `name` or `reference`")
    (refuses "a sensitive variable with a committed value" [
      {
        infra.variables.token = {
          value = "literal";
          sensitive = true;
        };
      }
    ] "must be a 1Password `reference`")
    (refuses "a reference that is not op://" [
      { infra.variables.account.reference = "vault/item"; }
    ] "must be an op:// reference")
    (refuses "a literal where a reference belongs" [
      { infra.cloudflare.account = "0123456789abcdef"; }
    ] "`infra.cloudflare.account` must be an op:// reference")
    (refuses "local state outside bootstrap" [
      { infra.state.backend = "local"; }
    ] "only the `bootstrap` stack keeps local state")
    (
      let
        r =
          (rendered [
            {
              infra = {
                providers = [ "cloudflare" ];
                cloudflare.r2.buckets = {
                  keep = { };
                  scratch = { };
                };
                allowDestroy = [ "cloudflare_r2_bucket.scratch" ];
              };
            }
          ]).resource.cloudflare_r2_bucket;
      in
      holds "data stores get prevent_destroy unless allowed" (
        r.keep.lifecycle.prevent_destroy && !(r.scratch ? lifecycle)
      ) (builtins.toJSON r)
    )
    (holds "a failed check stops the stack from rendering" (
      !(builtins.tryEval (rendered [ { infra.state.backend = "local"; } ])).success
    ) "mkStack rendered a stack whose checks failed")
  ];

  broken = lib.filter (t: !t.ok) tests;
in
if broken != [ ] then
  throw "infra tests failed:\n${lib.concatMapStringsSep "\n" (t: "- ${t.name}: ${t.detail}") broken}"
else
  {
    passed = lib.length tests;
    names = map (t: t.name) tests;
  }

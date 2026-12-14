# Renders the stack-wide pieces: providers, variables, backend, R2 buckets, and the checks that
# keep secrets and personal data references rather than literals.
{
  config,
  lib,
  infraLib,
  ...
}:
let
  cfg = config.infra;
  inherit (infraLib) tf providers;
  usesCloudflare = lib.elem "cloudflare" cfg.providers;
  isReference = lib.hasPrefix "op://";

  references = {
    "infra.state.endpoint" = cfg.state.endpoint;
    "infra.state.credentials.read.accessKeyId" = cfg.state.credentials.read.accessKeyId;
    "infra.state.credentials.read.secretAccessKey" = cfg.state.credentials.read.secretAccessKey;
    "infra.state.credentials.write.accessKeyId" = cfg.state.credentials.write.accessKeyId;
    "infra.state.credentials.write.secretAccessKey" = cfg.state.credentials.write.secretAccessKey;
    "infra.state.encryption.passphrase" = cfg.state.encryption.passphrase;
    "infra.cloudflare.account" = cfg.cloudflare.account;
    "infra.cloudflare.tokens.read" = cfg.cloudflare.tokens.read;
    "infra.cloudflare.tokens.write" = cfg.cloudflare.tokens.write;
  };
in
{
  infra = {
    variables = lib.mkIf usesCloudflare {
      cloudflare_account_id = {
        reference = cfg.cloudflare.account;
        description = "Cloudflare account ID.";
      };
    };

    tofu = lib.mkMerge [
      # Empty provider blocks are invalid OpenTofu, so a provider-free stack renders none.
      (lib.mkIf (cfg.providers != [ ]) {
        terraform.required_providers = lib.genAttrs cfg.providers (p: {
          inherit (providers.${p}) source version;
        });
        # Credentials come from the environment (CLOUDFLARE_API_TOKEN, GITHUB_TOKEN) that
        # `infra plan|apply` sets for the tofu process alone.
        provider = lib.genAttrs cfg.providers (_: { });
      })
      (lib.mkIf (cfg.variables != { }) {
        variable = lib.mapAttrs (
          _: v:
          {
            type = "string";
            inherit (v) sensitive;
          }
          // lib.optionalAttrs (v.description != "") { inherit (v) description; }
          // lib.optionalAttrs (v.value != null) { default = v.value; }
        ) cfg.variables;
      })
      {
        # Partial backend config: the endpoint names the account, so `infra` passes it at init.
        terraform.backend =
          if cfg.state.backend == "r2" then
            {
              s3 = {
                inherit (cfg.state) bucket key;
                region = "auto";
                use_path_style = true;
                use_lockfile = true;
                skip_credentials_validation = true;
                skip_region_validation = true;
                skip_requesting_account_id = true;
                skip_metadata_api_check = true;
                skip_s3_checksum = true;
              };
            }
          else
            { local = { }; };
      }
      (lib.mkIf (cfg.cloudflare.r2.buckets != { }) {
        resource.cloudflare_r2_bucket = lib.mapAttrs (
          _: b:
          {
            account_id = tf.var "cloudflare_account_id";
            inherit (b) name;
          }
          // lib.optionalAttrs (b.location != null) { inherit (b) location; }
        ) cfg.cloudflare.r2.buckets;
      })
    ];

    assertions =
      lib.mapAttrsToList (name: _: {
        # `infra` exports each as TF_VAR_<name>; bash refuses names outside this set.
        assertion = builtins.match "[a-z_][a-z0-9_]*" name != null;
        message = "variable `${name}`: names are lowercase letters, digits and underscores.";
      }) cfg.variables
      ++ lib.mapAttrsToList (name: v: {
        assertion = (v.reference == null) != (v.value == null);
        message = "variable `${name}`: set exactly one of `reference` or `value`.";
      }) cfg.variables
      ++ lib.mapAttrsToList (name: v: {
        assertion = !v.sensitive || v.reference != null;
        message = "variable `${name}` is sensitive: it must be a 1Password `reference`, never a committed `value`.";
      }) cfg.variables
      ++ lib.mapAttrsToList (name: v: {
        assertion = v.reference == null || isReference v.reference;
        message = "variable `${name}`: `reference` must be an op:// reference.";
      }) cfg.variables
      ++ lib.mapAttrsToList (option: value: {
        assertion = isReference value;
        message = "`${option}` must be an op:// reference, not a literal.";
      }) references
      ++ [
        {
          assertion = cfg.state.backend == "r2" || cfg.stack.name == "bootstrap";
          message = "only the `bootstrap` stack keeps local state; every other stack uses the R2 backend.";
        }
        {
          assertion = cfg.cloudflare.r2.buckets == { } || usesCloudflare;
          message = "R2 buckets need `infra.providers` to include \"cloudflare\".";
        }
      ];
  };
}

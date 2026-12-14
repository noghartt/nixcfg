{ config, lib, ... }:
let
  inherit (lib) mkOption types;
in
{
  options.infra.state = {
    backend = mkOption {
      type = types.enum [
        "local"
        "r2"
      ];
      default = "r2";
      description = ''
        `r2`: the shared state bucket (S3 API). `local`: a file under the user's state dir, only
        for `bootstrap`, which creates that bucket.
      '';
    };
    bucket = mkOption {
      type = types.str;
      default = "nixcfg-tofu-state";
    };
    key = mkOption {
      type = types.str;
      default = "${config.infra.stack.name}.tfstate";
    };
    endpoint = mkOption {
      type = types.str;
      default = "op://${config.infra.vaults.plan}/cloudflare-r2-state/endpoint";
      description = "R2 S3 endpoint (it names the account), as a reference resolved at init.";
    };
    # Two R2 tokens: `plan` (which agents may run) reads state with an object-read token and no
    # lock; only `apply` holds the token that can write or delete state.
    credentials = {
      read = {
        accessKeyId = mkOption {
          type = types.str;
          default = "op://${config.infra.vaults.plan}/cloudflare-r2-state-read/access-key-id";
        };
        secretAccessKey = mkOption {
          type = types.str;
          default = "op://${config.infra.vaults.plan}/cloudflare-r2-state-read/secret-access-key";
        };
      };
      write = {
        accessKeyId = mkOption {
          type = types.str;
          default = "op://${config.infra.vaults.apply}/cloudflare-r2-state-write/access-key-id";
        };
        secretAccessKey = mkOption {
          type = types.str;
          default = "op://${config.infra.vaults.apply}/cloudflare-r2-state-write/secret-access-key";
        };
      };
    };
    encryption.passphrase = mkOption {
      type = types.str;
      default = "op://${config.infra.vaults.plan}/tofu-state-encryption/password";
      description = ''
        OpenTofu state and plan encryption (pbkdf2 + AES-GCM), configured through `TF_ENCRYPTION`
        at run time, so secrets that land in state are encrypted at rest.
      '';
    };
  };
}

# Per-system pieces of the infra layer: an offline validation check per stack and the `infra`
# app (plan/apply). OpenTofu and its providers come from nixpkgs, never the registry.
{
  pkgs,
  lib,
  infraLib,
  stacks,
  # Stacks validated by `checks` but never planned or applied (schema fixtures).
  fixtures ? { },
}:
let
  tofuWith =
    providers:
    pkgs.opentofu.withPlugins (p: map (name: p.${infraLib.providers.${name}.plugin}) providers);

  allProviders = lib.unique (lib.concatMap (s: s.meta.providers) (lib.attrValues stacks));

  filesOf = lib.mapAttrs (
    name: s: {
      tofu = pkgs.writeText "infra-${name}.tf.json" s.json;
      meta = pkgs.writeText "infra-${name}.meta.json" (builtins.toJSON s.meta);
    }
  );
  stackFiles = filesOf stacks;

  index = pkgs.writeText "infra-stacks.json" (builtins.toJSON stackFiles);
in
{
  # `tofu init -backend=false` + `validate`: schema errors (a wrong attribute for provider 5.27,
  # a bad reference) fail `nix flake check`, with no credentials and no network.
  checks = lib.mapAttrs' (
    name: files:
    lib.nameValuePair "infra-${name}" (
      pkgs.runCommand "infra-${name}-validate"
        { nativeBuildInputs = [ (tofuWith (stacks // fixtures).${name}.meta.providers) ]; }
        ''
          export HOME=$TMPDIR CHECKPOINT_DISABLE=1 TF_IN_AUTOMATION=1
          mkdir work && cp ${files.tofu} work/main.tf.json && cd work
          tofu init -backend=false -input=false -no-color > init.log 2>&1 || { cat init.log; exit 1; }
          tofu validate -no-color
          cp main.tf.json $out
        ''
    )
  ) (stackFiles // filesOf fixtures);

  app = pkgs.writeShellApplication {
    name = "infra";
    # `op` is the user's own (features/cli/onepassword.nix): it is unfree, and the desktop app's
    # CLI integration is what signs the reads.
    runtimeInputs = [
      (tofuWith allProviders)
      pkgs.jq
      pkgs.coreutils
      pkgs.git
    ];
    runtimeEnv.INFRA_STACKS = index;
    text = builtins.readFile ./infra.sh;
  };
}

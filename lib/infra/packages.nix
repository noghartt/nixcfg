# Per-system pieces of the infra layer: an offline validation check per stack, tests of the
# `infra` app, and the app itself (plan/apply). OpenTofu and its providers come from nixpkgs,
# never the registry.
{
  pkgs,
  lib,
  infraLib,
  stacks,
  # Stacks validated by `checks` but never planned or applied (schema fixtures).
  fixtures ? { },
  # A provider-free stack the app tests plan offline, as if it were `bootstrap`.
  appFixture ? null,
}:
let
  tofuWith =
    providers:
    pkgs.opentofu.withPlugins (p: map (name: p.${infraLib.providers.${name}.plugin}) providers);

  filesOf = lib.mapAttrs (
    name: s: {
      tofu = pkgs.writeText "infra-${name}.tf.json" s.json;
      meta = pkgs.writeText "infra-${name}.meta.json" (builtins.toJSON s.meta);
    }
  );
  stackFiles = filesOf stacks;

  mkApp =
    appStacks:
    let
      files = filesOf appStacks;
      # A stack failing its checks is listed as broken instead of breaking the whole app, so the
      # others still plan; the failure itself shows with `nix eval`.
      index = pkgs.writeText "infra-stacks.json" (
        builtins.toJSON (
          lib.mapAttrs (
            name: s:
            if (builtins.tryEval (builtins.deepSeq s.json s.meta)).success then
              files.${name} // { broken = false; }
            else
              { broken = true; }
          ) appStacks
        )
      );
    in
    pkgs.writeShellApplication {
      name = "infra";
      # `op` is the user's own (features/cli/onepassword.nix): it is unfree, and the desktop
      # app's CLI integration is what approves the reads. Every known provider is included, so
      # the app never needs every stack to evaluate.
      runtimeInputs = [
        (tofuWith (lib.attrNames infraLib.providers))
        pkgs.jq
        pkgs.gnused
        pkgs.coreutils
        pkgs.git
      ];
      runtimeEnv = {
        INFRA_STACKS = index;
        INFRA_PROTECTED_DELETES = ./protected-deletes.jq;
      };
      text = builtins.readFile ./infra.sh;
    };

  # Answers `op read --no-newline <ref>` like 1Password would, or fails for one chosen reference.
  fakeOp =
    failing:
    pkgs.writeShellScriptBin "op" ''
      ref="$3"
      [ "$ref" != "${failing}" ] || { echo "[ERROR] item not found" >&2; exit 1; }
      case "$ref" in
        */tofu-state-encryption/password) printf '%s' 'p"w\d''${var.x}%{if x}'"
        "'-0123456789' ;;
        */fixture/greeting) printf '%s' 'hello-from-1password' ;;
        *) printf '%s' 'fake-value' ;;
      esac
    '';
in
{
  app = mkApp stacks;

  checks =
    # `tofu init -backend=false` + `validate`: schema errors (a wrong attribute for provider
    # 5.27, a bad reference) fail `nix flake check`, with no credentials and no network.
    lib.mapAttrs' (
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
    ) (stackFiles // filesOf fixtures)
    // {
      # The deletion guard's filter on a synthetic plan: protected deletes are named, allowed or
      # unprotected ones and replacements of other types are not.
      infra-protected-deletes =
        pkgs.runCommand "infra-protected-deletes" { nativeBuildInputs = [ pkgs.jq ]; }
          ''
            cat > meta.json <<'EOF'
            {"protectedTypes": ["cloudflare_r2_bucket", "cloudflare_d1_database"], "allowDestroy": ["cloudflare_r2_bucket.scratch"]}
            EOF
            cat > plan.json <<'EOF'
            {"resource_changes": [
              {"address": "cloudflare_r2_bucket.state", "type": "cloudflare_r2_bucket", "change": {"actions": ["delete"]}},
              {"address": "cloudflare_d1_database.index", "type": "cloudflare_d1_database", "change": {"actions": ["delete", "create"]}},
              {"address": "cloudflare_r2_bucket.scratch", "type": "cloudflare_r2_bucket", "change": {"actions": ["delete"]}},
              {"address": "cloudflare_dns_record.x", "type": "cloudflare_dns_record", "change": {"actions": ["delete"]}},
              {"address": "cloudflare_r2_bucket.kept", "type": "cloudflare_r2_bucket", "change": {"actions": ["update"]}}
            ]}
            EOF
            got="$(jq -r --slurpfile meta meta.json -f ${./protected-deletes.jq} plan.json | paste -sd, -)"
            [ "$got" = "cloudflare_r2_bucket.state,cloudflare_d1_database.index" ] ||
              { echo "protected deletes: got '$got'"; exit 1; }
            touch $out
          '';
    }
    // lib.optionalAttrs (appFixture != null) {
      # The app end to end on a provider-free stack, offline, with a fake `op`.
      infra-app =
        let
          app = mkApp { bootstrap = appFixture; };
        in
        pkgs.runCommand "infra-app-test" { nativeBuildInputs = [ pkgs.gnugrep ]; } ''
          export HOME=$TMPDIR
          run() { PATH="$1/bin:$PATH" ${app}/bin/infra "''${@:2}"; }

          # A failed 1Password read stops the run: no empty variable reaches tofu.
          if run ${fakeOp "op://Infra/fixture/greeting"} plan bootstrap > failed.log 2>&1; then
            echo "plan went on after a failed read"; cat failed.log; exit 1
          fi
          grep -q "cannot read op://Infra/fixture/greeting" failed.log
          if grep -q "will be created" failed.log; then echo "tofu planned after a failed read"; exit 1; fi

          # A passphrase with quotes, backslashes, template syntax and a newline is data: the
          # plan runs, and state, plan and work dir hold no plaintext secret.
          run ${fakeOp "none"} plan bootstrap > plan.log 2>&1 || { cat plan.log; exit 1; }
          grep -q "terraform_data.greeting will be created" plan.log
          dir=$HOME/.local/state/nixcfg-infra/bootstrap
          [ "$(stat -c %a "$dir" 2>/dev/null || stat -f %Lp "$dir")" = 700 ]
          if grep -rq "hello-from-1password" "$dir"; then echo "plaintext secret in $dir"; exit 1; fi

          # apply needs a terminal.
          if run ${fakeOp "none"} apply bootstrap < /dev/null > apply.log 2>&1; then
            echo "apply ran without a terminal"; exit 1
          fi
          grep -q "apply needs an interactive terminal" apply.log

          # Unknown stacks are named.
          if run ${fakeOp "none"} plan nope 2> unknown.log; then echo "unknown stack planned"; exit 1; fi
          grep -q "unknown stack" unknown.log
          touch $out
        '';
    };
}

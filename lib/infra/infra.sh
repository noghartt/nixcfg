# infra: plan and apply the stacks in infra/stacks (docs/infra.md).
#   infra list                  stacks and what they are for
#   infra render <stack>        path of the rendered OpenTofu JSON
#   infra validate <stack>      offline init + validate (what `nix flake check` runs)
#   infra plan <stack>          plan with the read-only token; agents may run this
#   infra apply <stack>         plan, confirm, apply with the write token; the owner only
# References (op://...) are resolved with the 1Password CLI into the tofu process's environment;
# nothing secret is written to disk except encrypted state and plans.

die() {
  echo "infra: $*" >&2
  exit 1
}

usage() {
  cat >&2 <<'EOF'
usage: infra list
       infra render|validate|plan|apply <stack>
EOF
  exit 2
}

stack_field() {
  jq -er --arg s "$1" --arg f "$2" '.[$s][$f]' "$INFRA_STACKS" 2>/dev/null ||
    die "unknown stack \`$1\` (infra list)"
}

meta() {
  jq -r "$2" "$(stack_field "$1" meta)"
}

read_ref() {
  command -v op >/dev/null || die "the 1Password CLI (op) is not on PATH"
  op read --no-newline "$1" || die "cannot read $1 from 1Password"
}

workdir() {
  local dir="${XDG_STATE_HOME:-$HOME/.local/state}/nixcfg-infra/$1"
  mkdir -p "$dir"
  chmod 700 "$dir"
  install -m 600 "$(stack_field "$1" tofu)" "$dir/main.tf.json"
  printf '%s' "$dir"
}

# Credentials and variables for one tofu run, exported into this process only.
prepare() {
  local stack="$1" token="$2" dir="$3" name ref passphrase
  export CHECKPOINT_DISABLE=1 TF_IN_AUTOMATION=1 TF_INPUT=0
  CLOUDFLARE_API_TOKEN="$(read_ref "$(meta "$stack" ".tokens.$token")")"
  export CLOUDFLARE_API_TOKEN
  while IFS=$'\t' read -r name ref; do
    [ -n "$name" ] || continue
    export "TF_VAR_$name=$(read_ref "$ref")"
  done < <(meta "$stack" '.variables | to_entries[] | [.key, .value.reference] | @tsv')

  passphrase="$(read_ref "$(meta "$stack" .state.encryptionPassphrase)")"
  # State and plans are encrypted at rest; `enforced` refuses to write either unencrypted.
  TF_ENCRYPTION="$(
    cat <<EOF
key_provider "pbkdf2" "main" {
  passphrase = "$passphrase"
}
method "aes_gcm" "main" {
  keys = key_provider.pbkdf2.main
}
state {
  method = method.aes_gcm.main
  enforced = true
}
plan {
  method = method.aes_gcm.main
  enforced = true
}
EOF
  )"
  export TF_ENCRYPTION

  if [ "$(meta "$stack" .state.backend)" = r2 ]; then
    AWS_ACCESS_KEY_ID="$(read_ref "$(meta "$stack" .state.credentials.accessKeyId)")"
    AWS_SECRET_ACCESS_KEY="$(read_ref "$(meta "$stack" .state.credentials.secretAccessKey)")"
    export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
    tofu -chdir="$dir" init -reconfigure -no-color \
      -backend-config="endpoints={s3=\"$(read_ref "$(meta "$stack" .state.endpoint)")\"}" >"$dir/init.log" ||
      { cat "$dir/init.log" >&2; die "init failed"; }
  else
    tofu -chdir="$dir" init -reconfigure -no-color \
      -backend-config="path=$dir/terraform.tfstate" >"$dir/init.log" ||
      { cat "$dir/init.log" >&2; die "init failed"; }
  fi
}

# Non-sensitive outputs (tunnel IDs, Access AUDs) go to infra/stacks/<stack>/outputs.json in the
# checkout, for the owner to review and commit; hosts read them at evaluation.
export_outputs() {
  local stack="$1" dir="$2" repo target
  repo="$(git rev-parse --show-toplevel 2>/dev/null)" || return 0
  [ -d "$repo/infra/stacks/$stack" ] || return 0
  target="$repo/infra/stacks/$stack/outputs.json"
  tofu -chdir="$dir" output -json |
    jq 'with_entries(select(.value.sensitive | not) | .value = .value.value)' >"$target.tmp"
  if [ "$(jq length "$target.tmp")" -gt 0 ]; then
    mv "$target.tmp" "$target"
    echo "infra: wrote ${target#"$repo"/}; review and commit it."
  else
    rm -f "$target.tmp"
  fi
}

cmd="${1:-}"
stack="${2:-}"
if [ "$cmd" != list ]; then
  [ -n "$stack" ] || usage
  stack_field "$stack" tofu >/dev/null
fi
case "$cmd" in
list)
  jq -r 'keys[]' "$INFRA_STACKS" | while read -r s; do
    printf '%-12s %s\n' "$s" "$(meta "$s" .description)"
  done
  ;;
render)
  stack_field "$stack" tofu
  ;;
validate)
  dir="$(mktemp -d)"
  trap 'rm -rf "$dir"' EXIT
  cp "$(stack_field "$stack" tofu)" "$dir/main.tf.json"
  export CHECKPOINT_DISABLE=1 TF_IN_AUTOMATION=1
  tofu -chdir="$dir" init -backend=false -input=false -no-color >"$dir/init.log" ||
    { cat "$dir/init.log" >&2; die "init failed"; }
  tofu -chdir="$dir" validate -no-color
  ;;
plan)
  dir="$(workdir "$stack")"
  prepare "$stack" read "$dir"
  tofu -chdir="$dir" plan -no-color -lock=false -out="$dir/plan.bin"
  ;;
apply)
  # Applying changes real infrastructure: only a person at a terminal does it, never an agent's
  # non-interactive shell.
  [ -t 0 ] && [ -t 1 ] || die "apply needs an interactive terminal; agents run \`infra plan\` only"
  dir="$(workdir "$stack")"
  prepare "$stack" write "$dir"
  tofu -chdir="$dir" plan -no-color -out="$dir/plan.bin"
  read -r -p "Type the stack name ($stack) to apply this plan: " answer
  [ "$answer" = "$stack" ] || die "not applied"
  tofu -chdir="$dir" apply -no-color "$dir/plan.bin"
  export_outputs "$stack" "$dir"
  ;;
*)
  usage
  ;;
esac

# infra: plan and apply the stacks in infra/stacks (docs/infra.md).
# References (op://...) are resolved with the 1Password CLI into the tofu process's environment;
# nothing secret reaches the command line, and only encrypted state and plans reach the disk.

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
  if [ "$(jq -r --arg s "$1" 'if has($s) then .[$s].broken else "missing" end' "$INFRA_STACKS")" != false ]; then
    jq -e --arg s "$1" 'has($s)' "$INFRA_STACKS" >/dev/null || die "unknown stack \`$1\` (infra list)"
    die "stack \`$1\` fails its checks; \`nix eval .#infraConfigurations.$1.json\` shows why"
  fi
  jq -r --arg s "$1" --arg f "$2" '.[$s][$f]' "$INFRA_STACKS"
}

meta() {
  jq -r "$2" "$(stack_field "$1" meta)"
}

# Every caller assigns the result before exporting it: `export X=$(...)` would hide a failed read
# behind export's own status and carry on with an empty value.
read_ref() {
  command -v op >/dev/null || die "the 1Password CLI (op) is not on PATH"
  op read --no-newline "$1" || die "cannot read $1 from 1Password"
}

workdir() {
  local dir="${XDG_STATE_HOME:-$HOME/.local/state}/nixcfg-infra/$1"
  mkdir -p "$dir"
  chmod 700 "$dir"
  install -m 600 "$(stack_field "$1" tofu)" "$dir/main.tf.json"
  # Providers are pinned by Nix; a lock file left from an older nixpkgs would refuse the new one.
  rm -f "$dir/.terraform.lock.hcl"
  printf '%s' "$dir"
}

# OpenTofu state and plan encryption as JSON, so the passphrase is data, never configuration: jq
# quotes it, and template sequences are escaped because the JSON syntax still reads them.
encryption_config() {
  local passphrase="$1"
  [ "${#passphrase}" -ge 16 ] || die "the state passphrase needs at least 16 characters"
  passphrase="$(printf '%s' "$passphrase" | sed -e 's/\$[{]/$${/g' -e 's/%[{]/%%{/g')"
  jq -nc --arg p "$passphrase" '{
    key_provider: { pbkdf2: { main: { passphrase: $p } } },
    method: { aes_gcm: { main: { keys: "key_provider.pbkdf2.main" } } },
    state: { method: "method.aes_gcm.main", enforced: true },
    plan: { method: "method.aes_gcm.main", enforced: true }
  }'
}

# Credentials and variables for one tofu run, exported into this process only. `mode` is read
# (plan) or write (apply): the read mode never holds a token that can change infrastructure or
# state.
prepare() {
  local stack="$1" mode="$2" dir="$3" name ref value
  export CHECKPOINT_DISABLE=1 TF_IN_AUTOMATION=1 TF_INPUT=0

  value="$(read_ref "$(meta "$stack" ".tokens.$mode")")"
  export CLOUDFLARE_API_TOKEN="$value"
  while IFS=$'\t' read -r name ref; do
    [ -n "$name" ] || continue
    value="$(read_ref "$ref")"
    export "TF_VAR_$name=$value"
  done < <(meta "$stack" '.variables | to_entries[] | [.key, .value.reference] | @tsv')

  value="$(read_ref "$(meta "$stack" .state.encryptionPassphrase)")"
  value="$(encryption_config "$value")"
  export TF_ENCRYPTION="$value"

  if [ "$(meta "$stack" .state.backend)" = r2 ]; then
    value="$(read_ref "$(meta "$stack" ".state.credentials.$mode.accessKeyId")")"
    export AWS_ACCESS_KEY_ID="$value"
    value="$(read_ref "$(meta "$stack" ".state.credentials.$mode.secretAccessKey")")"
    export AWS_SECRET_ACCESS_KEY="$value"
    # The endpoint names the account: through the environment, not the command line.
    value="$(read_ref "$(meta "$stack" .state.endpoint)")"
    export AWS_ENDPOINT_URL_S3="$value"
    tofu -chdir="$dir" init -reconfigure -no-color >"$dir/init.log" ||
      { cat "$dir/init.log" >&2; die "init failed"; }
  else
    tofu -chdir="$dir" init -reconfigure -no-color \
      -backend-config="path=$dir/terraform.tfstate" >"$dir/init.log" ||
      { cat "$dir/init.log" >&2; die "init failed"; }
  fi
}

# Deletes of data stores in a saved plan. `prevent_destroy` only guards what is still declared, so
# a data store removed from a stack (by mistake or a refactor) is caught here instead.
protected_deletes() {
  local stack="$1" dir="$2"
  tofu -chdir="$dir" show -json "$dir/plan.bin" |
    jq -r --slurpfile meta "$(stack_field "$stack" meta)" -f "$INFRA_PROTECTED_DELETES"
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
  jq -r 'to_entries[] | [.key, (if .value.broken then "(fails its checks)" else "" end)] | @tsv' "$INFRA_STACKS" |
    while IFS=$'\t' read -r s broken; do
      if [ -n "$broken" ]; then
        printf '%-12s %s\n' "$s" "$broken"
      else
        printf '%-12s %s\n' "$s" "$(meta "$s" .description)"
      fi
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
  # No lock: the read-only state token cannot write the lock object, and a plan changes nothing.
  tofu -chdir="$dir" plan -no-color -lock=false -out="$dir/plan.bin"
  deletes="$(protected_deletes "$stack" "$dir")"
  [ -z "$deletes" ] || echo "infra: this plan deletes data stores; apply will refuse it:" "$deletes" >&2
  ;;
apply)
  # A speed bump, not a lock: a pseudo-terminal passes it. What really gates apply is the write
  # token and state credentials living in a vault only the owner's own `op` session can read.
  [ -t 0 ] && [ -t 1 ] || die "apply needs an interactive terminal; agents run \`infra plan\` only"
  dir="$(workdir "$stack")"
  prepare "$stack" write "$dir"
  tofu -chdir="$dir" plan -no-color -out="$dir/plan.bin"
  deletes="$(protected_deletes "$stack" "$dir")"
  [ -z "$deletes" ] || die "refusing to delete data stores: $deletes (list them in infra.allowDestroy to allow it)"
  read -r -p "Type the stack name ($stack) to apply this plan: " answer
  [ "$answer" = "$stack" ] || die "not applied"
  tofu -chdir="$dir" apply -no-color "$dir/plan.bin"
  export_outputs "$stack" "$dir"
  ;;
*)
  usage
  ;;
esac

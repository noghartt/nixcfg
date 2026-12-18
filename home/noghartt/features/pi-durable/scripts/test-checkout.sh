#!/usr/bin/env bash
# Run this checkout's tests/*.test.ts beside its src/ on the installed pi-durable's Node, Pi and sbx, as package.nix's
# install check does, without a rebuild (docs/pi-durable.md, "How it is built").
#   home/noghartt/features/pi-durable/scripts/test-checkout.sh [test-file-glob]   (default: every test)
set -euo pipefail

feature=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
installed=$(command -v pi-durable) || {
	echo "test-checkout: no pi-durable on PATH to take Node and Pi from" >&2
	exit 1
}
# The profile's script and the agent-path wrapper exec the next one; the last is the compiled wrapper naming Node and
# main.ts.
target=$(readlink -f "$installed")
for _ in 1 2 3 4 5 6; do
	next=$(grep -aoE '/nix/store/[a-z0-9]{32}-pi-durable[^/ "]*/bin/pi-durable' "$target" | grep -vxF "$target" | head -n 1 || true)
	[ -n "$next" ] || break
	target=$(readlink -f "$next")
done
lib=$(grep -aoE '/nix/store/[a-z0-9]{32}-pi-durable-[^/ "]*/lib/pi-durable' "$target" | head -n 1 || true)
node=$(grep -aoE '/nix/store/[a-z0-9]{32}-nodejs[^/ "]*/bin/node' "$target" | head -n 1 || true)
if [ -z "$lib" ] || [ -z "$node" ] || [ ! -e "$lib/pi" ]; then
	echo "test-checkout: cannot find the installed pi-durable's lib and Node behind $installed" >&2
	exit 1
fi

glob=${1:-*.test.ts}
scratch=$(mktemp -d "${TMPDIR:-/tmp}/pi-durable-tests.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
cp "$feature"/src/*.ts "$feature"/src/*.html "$feature"/src/package.json "$scratch/"
cp "$feature/../pi/extensions/statusline/limits.ts" "$scratch/limits.ts"
rm -f "$scratch"/*.d.ts
for link in node_modules pi sbx; do ln -s "$(readlink -f "$lib/$link")" "$scratch/$link"; done
# shellcheck disable=SC2086 # the glob picks the test files
cp "$feature"/tests/$glob "$scratch/"
ln -s "$feature/agents" "$scratch/agents"
ln -s "$feature/skills" "$scratch/skills"
# Sessions, config and sbx state stay in the scratch dir, out of the real agent dir.
export HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/config" PI_CODING_AGENT_DIR="$scratch/agent"
mkdir -p "$HOME"
cd "$scratch"
# shellcheck disable=SC2086
"$node" --disable-warning=ExperimentalWarning --test "$scratch"/$glob

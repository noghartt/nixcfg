#!/usr/bin/env bash
# Run this checkout's pi-durable (src/) on the installed pi-durable's Node, Pi and sbx, without a rebuild: how
# `prompt-stats` and `evals` measure a branch's prompt before it is switched to (docs/pi-durable.md, "Prompt evals").
#   home/noghartt/features/pi-durable/scripts/run-checkout.sh prompt-stats --cwd ~/www/nixcfg
set -euo pipefail

feature=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
installed=$(command -v pi-durable) || {
	echo "run-checkout: no pi-durable on PATH to take Node and Pi from" >&2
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
	echo "run-checkout: cannot find the installed pi-durable's lib and Node behind $installed" >&2
	exit 1
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/pi-durable-checkout.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
cp "$feature"/src/*.ts "$feature"/src/*.html "$feature"/src/package.json "$scratch/"
cp "$feature/../pi/extensions/statusline/limits.ts" "$scratch/limits.ts"
rm -f "$scratch"/*.d.ts
for link in node_modules pi sbx; do ln -s "$(readlink -f "$lib/$link")" "$scratch/$link"; done

export PI_DURABLE_SOURCE="$feature"
export PI_SKIP_VERSION_CHECK="${PI_SKIP_VERSION_CHECK:-1}" PI_TELEMETRY="${PI_TELEMETRY:-0}"
"$node" --disable-warning=ExperimentalWarning "$scratch/main.ts" "$@"

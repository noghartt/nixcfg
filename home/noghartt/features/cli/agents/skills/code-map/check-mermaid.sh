#!/usr/bin/env bash
# Renders every ```mermaid block of a Markdown file (or a whole .mmd file) with Pele, the renderer the
# artifacts UI uses, and reports each block that fails with its first line, so a map is never published
# with an error box in place of a figure. Exit 1 when any block fails.
#
#   check-mermaid.sh FILE.md|FILE.mmd
#
# Pele is installed once into ~/.cache/code-map (needs network the first time). Keep PELE_VERSION in
# step with home/noghartt/features/artifacts/web/package.json.
set -euo pipefail

file="${1:?usage: check-mermaid.sh FILE.md|FILE.mmd}"
[ -f "$file" ] || { echo "$file: no such file" >&2; exit 2; }
file=$(cd "$(dirname "$file")" && pwd)/$(basename "$file")

PELE_VERSION=1.13.0
cache="${XDG_CACHE_HOME:-$HOME/.cache}/code-map/pele-$PELE_VERSION"

run() {
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then "$@"
  else nix shell nixpkgs#nodejs_24 -c "$@"; fi
}

if [ ! -f "$cache/node_modules/pele/package.json" ]; then
  mkdir -p "$cache"
  echo '{"private":true,"type":"module"}' >"$cache/package.json"
  run npm install --prefix "$cache" --silent --no-audit --no-fund "pele@$PELE_VERSION" >&2
fi

cat >"$cache/check.mjs" <<'EOF'
import { readFileSync } from "node:fs";
import { render } from "pele";

const [file] = process.argv.slice(2);
const text = readFileSync(file, "utf8");
const blocks = [];
if (/\.(mmd|mermaid)$/.test(file)) blocks.push({ line: 1, source: text });
else {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/^```mermaid\s*$/.test(lines[i])) continue;
    const start = i + 1;
    let end = start;
    while (end < lines.length && !/^```\s*$/.test(lines[end])) end++;
    blocks.push({ line: start + 1, source: lines.slice(start, end).join("\n") });
    i = end;
  }
}
let failed = 0;
for (const { line, source } of blocks) {
  const kind = source.trim().split(/\s/)[0];
  try {
    render(source, { responsive: true });
    console.log(`ok    line ${line}: ${kind}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  line ${line}: ${kind}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(`${blocks.length - failed}/${blocks.length} mermaid blocks render`);
process.exit(failed > 0 ? 1 : 0);
EOF

cd "$cache"
run node check.mjs "$file"

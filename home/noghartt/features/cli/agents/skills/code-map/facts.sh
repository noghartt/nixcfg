#!/usr/bin/env bash
# Facts for a code map, from git (and gh for PRs) so it works on any language with nothing else
# installed: the range, commits with their files, areas and files with +/- counts, the enclosing
# symbol of each hunk and definition-looking lines added or removed. The agent supplies the meaning.
#
#   facts.sh [--pr N|URL] [--base REF] [--head REF] [--worktree] [--depth N] [--] [PATHSPEC...]
#
# --pr N|URL    a GitHub PR: fetches its head and base into refs/code-map/ (merged PRs work too)
# --base REF    compare from the merge base with REF (default: origin's default branch, else main/master)
# --head REF    compare up to REF (default HEAD)
# --worktree    include uncommitted and untracked changes (merge base against the working tree)
# --depth N     path components below the changed files' common prefix that make an area (default: the
#               shallowest depth where no area holds more than half the files, at most 4)
#
# Side effects, none on tracked files or the index: --pr runs `git fetch` into refs/code-map/, and the
# scratch directory `code-map/` is created at the repo root and listed in .git/info/exclude.
set -euo pipefail

pr="" base="" head="HEAD" worktree=0 depth=""
paths=()
while [ $# -gt 0 ]; do
  case "$1" in
    --pr) pr="${2:?--pr needs a number or URL}"; shift 2 ;;
    --base) base="${2:?--base needs a ref}"; shift 2 ;;
    --head) head="${2:?--head needs a ref}"; shift 2 ;;
    --worktree) worktree=1; shift ;;
    --depth) depth="${2:?--depth needs a number}"; shift 2 ;;
    --) shift; paths=("$@"); break ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) paths+=("$1"); shift ;;
  esac
done

root=$(git rev-parse --show-toplevel)
cd "$root"

default_base() {
  local ref
  ref=$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)
  if [ -n "$ref" ]; then echo "$ref"; return; fi
  for ref in origin/main origin/master main master; do
    if git rev-parse -q --verify "$ref^{commit}" >/dev/null; then echo "$ref"; return; fi
  done
  echo "no base found: pass --base" >&2
  exit 2
}

pr_info="" merge=""
if [ -n "$pr" ]; then
  if [[ "$pr" =~ /pull/([0-9]+) ]]; then pr=${BASH_REMATCH[1]}; fi
  [[ "$pr" =~ ^[0-9]+$ ]] || { echo "--pr takes a PR number or URL, not $pr" >&2; exit 2; }
  base_name=""
  if command -v gh >/dev/null 2>&1; then
    pr_info=$(gh pr view "$pr" --json title,url,state,baseRefName,mergeCommit,body \
      -q '"\(.state)\t\(.baseRefName)\t\(.mergeCommit.oid // "")\t\(.title) (\(.url))\n\(.body)"' 2>/dev/null || true)
    base_name=$(printf '%s' "$pr_info" | head -1 | cut -f2)
    merge=$(printf '%s' "$pr_info" | head -1 | cut -f3)
  fi
  [ -n "$base_name" ] || base_name=$(default_base | sed 's#^origin/##')
  git fetch -q origin "+refs/pull/$pr/head:refs/code-map/pr-$pr" "+refs/heads/$base_name:refs/code-map/pr-$pr-base"
  head="refs/code-map/pr-$pr"
  base="refs/code-map/pr-$pr-base"
fi
[ -n "$base" ] || base=$(default_base)

mb=$(git merge-base "$base" "$head")
from="merge base of \`$base\` and \`$head\`"
# A PR merged with a merge commit is already in its base: compare against the merge's first parent.
if [ -n "$merge" ] && [ "$mb" = "$(git rev-parse "$head")" ]; then
  git cat-file -e "$merge^{commit}" 2>/dev/null || git fetch -q origin "$merge"
  mb=$(git rev-parse "$merge^1")
  from="first parent of the merge commit \`$(git rev-parse --short "$merge")\`, to the PR head"
fi
short_mb=$(git rev-parse --short "$mb")
if [ "$worktree" = 1 ]; then
  range=("$mb")
  shown="$short_mb..working tree"
  diff_cmd="git diff -M $short_mb"
else
  range=("$mb" "$head")
  shown="$short_mb..$(git rev-parse --short "$head")"
  diff_cmd="git diff -M $shown"
fi
spec=(-- "${paths[@]+"${paths[@]}"}")

# Git's built-in funcname drivers name the heading or function around each hunk; repo attributes win.
attrs=$(mktemp)
trap 'rm -f "$attrs"' EXIT
cat >"$attrs" <<'EOF'
*.md diff=markdown
*.markdown diff=markdown
*.py diff=python
*.go diff=golang
*.rs diff=rust
*.rb diff=ruby
*.java diff=java
*.kt diff=kotlin
*.cs diff=csharp
*.c diff=cpp
*.cc diff=cpp
*.cpp diff=cpp
*.h diff=cpp
*.hpp diff=cpp
*.m diff=objc
*.php diff=php
*.ex diff=elixir
*.exs diff=elixir
*.sh diff=bash
*.css diff=css
*.html diff=html
EOF
diff() { git -c core.quotePath=false -c core.attributesFile="$attrs" diff -M --no-color "$@" "${range[@]}" "${spec[@]}"; }

# With --worktree, new files git does not track yet count as added (without touching the index).
untracked=()
if [ "$worktree" = 1 ]; then
  while IFS= read -r -d '' file; do
    case "$file" in code-map/*) ;; *) untracked+=("$file") ;; esac
  done < <(git ls-files -z --others --exclude-standard "${spec[@]}")
fi

echo "# Code map facts"
echo
if [ -n "$pr_info" ]; then
  echo "- PR: $(printf '%s' "$pr_info" | head -1 | cut -f4-) ($(printf '%s' "$pr_info" | head -1 | cut -f1 | tr 'A-Z' 'a-z'))"
fi
echo "- Range: \`$shown\` ($from)"
echo "- Diff: \`$diff_cmd${paths[*]+ -- ${paths[*]}}\`"
git diff --shortstat -M "${range[@]}" "${spec[@]}" | sed 's/^ */- Size: /'
[ ${#untracked[@]} -eq 0 ] || echo "- Untracked: ${#untracked[@]} new files (counted below as added)"

if [ -n "$pr_info" ]; then
  body=$(printf '%s\n' "$pr_info" | tail -n +2 | sed '/^[[:space:]]*$/d')
  if [ -n "$body" ]; then
    echo
    echo "## PR description (the stated intent: check it against the code)"
    echo
    printf '%s\n' "$body" | head -40 | sed 's/^/> /'
    [ "$(printf '%s\n' "$body" | wc -l)" -le 40 ] || echo "> … (cut at 40 lines: gh pr view $pr)"
  fi
fi

echo
echo "## Commits"
echo
if [ "$worktree" = 1 ] && [ "$mb" = "$(git rev-parse HEAD)" ]; then
  echo "(uncommitted changes only)"
else
  count=$(git rev-list --count --no-merges "$mb..$head" "${spec[@]}")
  if [ "$count" = 0 ]; then
    echo "(none in these paths)"
  elif [ "$count" -le 10 ]; then
    # Few commits: show their files, so an unrelated commit riding along stands out.
    git log --no-merges --format='%n- %h %s' --name-only "$mb..$head" "${spec[@]}" \
      | sed -e '/^$/d' -e '/^- /!s/^/  - /'
  else
    git log --no-merges --format='- %h %s' "$mb..$head" "${spec[@]}" | head -50
    [ "$count" -le 50 ] || echo "- … $((count - 50)) more"
  fi
fi

# numstat with -z keeps renames as "old\0new" and paths unquoted.
numstat=$(diff --numstat -z | awk -v RS='\0' '
  /\t/ { split($0, f, "\t"); add=f[1]; del=f[2]; path=f[3]
         if (path == "") { pending=1; next } print add "\t" del "\t" path "\t"; next }
  pending == 1 { old=$0; pending=2; next }
  pending == 2 { print add "\t" del "\t" $0 "\t" old; pending=0 }')
status=$(diff --name-status | awk -F'\t' '{ s=substr($1,1,1); print s "\t" $NF }')
for file in "${untracked[@]+"${untracked[@]}"}"; do
  if grep -Iq . "$file" 2>/dev/null; then added=$(wc -l <"$file" | tr -d ' ') removed=0; else added=- removed=-; fi
  numstat+=$'\n'"$added"$'\t'"$removed"$'\t'"$file"$'\t'
  status+=$'\n'"A"$'\t'"$file"
done
numstat=$(printf '%s\n' "$numstat" | sed '/^$/d')

# Areas sit below the changed files' common directory; files directly in it are "(root)".
prefix=$(printf '%s\n' "$numstat" | cut -f3 | awk -F/ '
  NR == 1 { n = NF - 1; for (i = 1; i <= n; i++) p[i] = $i; next }
  { m = (NF - 1 < n) ? NF - 1 : n; n = m; for (i = 1; i <= m; i++) if (p[i] != $i) { n = i - 1; break } }
  END { out = ""; for (i = 1; i <= n; i++) out = out p[i] "/"; print out }')
areas() {
  printf '%s\n' "$numstat" | awk -F'\t' -v d="$1" -v pre="$prefix" 'NF {
    path = substr($3, length(pre) + 1); n = split(path, p, "/")
    if (n == 1) a = "(root)"; else { a = p[1]; for (i = 2; i <= d && i < n; i++) a = a "/" p[i] }
    files[a]++; if ($1 != "-") { add[a] += $1; del[a] += $2 }
    # An area is named by the directory all its files share, so a lone chain of folders reads in full.
    dir = path; sub(/\/[^\/]*$/, "", dir); if (n == 1) dir = "(root)"
    if (!(a in common)) common[a] = dir
    else while (common[a] != dir && index(dir "/", common[a] "/") != 1) sub(/\/?[^\/]*$/, "", common[a])
  } END { for (a in files) printf "%s\t%d\t%d\t%d\n", (common[a] == "" ? a : common[a]), files[a], add[a], del[a] }'
}
total=$(printf '%s\n' "$numstat" | grep -c . || true)
if [ -z "$depth" ]; then
  depth=1
  while [ "$depth" -lt 4 ] && [ "$total" -gt 3 ] &&
    [ "$(areas "$depth" | awk -F'\t' -v t="$total" '$1 != "(root)" && $2 * 2 > t { print 1 }' | head -1)" = 1 ]; do
    depth=$((depth + 1))
  done
fi

echo
echo "## Areas (under \`${prefix:-./}\`, depth $depth)"
echo
echo "| Area | Files | + | − |"
echo "| --- | ---: | ---: | ---: |"
areas "$depth" | sort -t$'\t' -k3,3nr | awk -F'\t' '{ printf "| `%s` | %d | %d | %d |\n", $1, $2, $3, $4 }'

echo
echo "## Files"
echo
echo "| | File | + | − |"
echo "| --- | --- | ---: | ---: |"
awk -F'\t' 'NR==FNR { st[$2]=$1; next } NF {
  s = ($3 in st) ? st[$3] : "M"; name = "`" $3 "`"
  if ($4 != "") { s="R"; name = name " (was `" $4 "`)" }
  if ($1 == "-") { $1="bin"; $2="bin" }
  printf "| %s | %s | %s | %s |\n", s, name, $1, $2
}' <(printf '%s\n' "$status") <(printf '%s\n' "$numstat")

echo
echo "## Touched symbols"
echo
echo "Heading or function around each hunk, then definition-looking lines added (+) or removed (−);"
echo "test files last. Heuristic: places to read, not facts."
echo
{
  diff -U0
  for file in "${untracked[@]+"${untracked[@]}"}"; do git -c core.attributesFile="$attrs" diff --no-index --no-color -U0 /dev/null "$file" || true; done
} | awk '
  function flush(   line) {
    if (file != "" && out != "") {
      line = "- `" file "`" out (dropped > 0 ? "\n  - … and " dropped " more" : "")
      if (file ~ /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.|_test\.|(^|\/)test_/) tests = tests line "\n"; else print line
    }
    out = ""; n = 0; dropped = 0; delete seen
  }
  function add(key, text) {
    if (key in seen) return
    seen[key] = 1
    if (n < cap) { out = out "\n  - " text; n++ } else dropped++
  }
  /^diff --git / { flush(); file = ""; skip = ($0 ~ /(\.lock|-lock\.json|\.sum)( |$)/); next }
  skip { next }
  /^\+\+\+ / { if ($2 != "/dev/null") file = substr($2, 3)
               cap = (file ~ /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.|_test\.|(^|\/)test_/) ? 6 : 24; next }
  /^--- / { if ($2 != "/dev/null") file = substr($2, 3); next }
  /^@@/ { ctx = $0; sub(/^@@[^@]*@@ ?/, "", ctx); gsub(/^[ \t]+|[ \t]+$/, "", ctx)
          if (ctx != "") add("@" ctx, "in `" substr(ctx, 1, 90) "`"); next }
  /^[+-]/ {
    sign = substr($0, 1, 1); line = substr($0, 2)
    if (line ~ /^[ \t]*(export[ \t]+)?(default[ \t]+)?(abstract[ \t]+)?(async[ \t]+)?(pub(\([a-z]+\))?[ \t]+)?(static[ \t]+)?(function|def|fn|func|class|interface|type|struct|enum|trait|impl|module|object|record)[ \t]+[A-Za-z_$(<]/ ||
        line ~ /^[ \t]*(export[ \t]+)?(const|let)[ \t]+[A-Za-z_$][A-Za-z0-9_$]*[ \t]*(:[^=]*)?=[ \t]*(async[ \t]*)?(\(|function)/ ||
        line ~ /^[A-Za-z_][A-Za-z0-9_-]*[ \t]*\(\)[ \t]*\{/) {
      d = line; gsub(/^[ \t]+|[ \t]+$/, "", d)
      add(sign d, (sign == "+" ? "+" : "−") " `" substr(d, 1, 90) "`")
    }
  }
  END { flush(); printf "%s", tests }'

scratch="$root/code-map"
exclude="$(git rev-parse --git-path info/exclude)"
mkdir -p "$scratch" "$(dirname "$exclude")"
grep -qxF '/code-map/' "$exclude" 2>/dev/null || echo '/code-map/' >>"$exclude"
echo
echo "## Scratch"
echo
echo "Write the artifact under \`$scratch/\` (git-ignored through \`.git/info/exclude\`)."
[ -z "$pr" ] || echo "PR refs: \`refs/code-map/pr-$pr\`, \`refs/code-map/pr-$pr-base\` (reruns fetch them again)."

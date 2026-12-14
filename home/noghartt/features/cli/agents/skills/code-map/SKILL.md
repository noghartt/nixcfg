---
name: code-map
description: Map a pull request, a diff or a code flow as an interactive artifact - domain map with what changed, sequence diagrams of the flows it touches, state charts of lifecycles it alters, a change table and a validation checklist, every box and arrow traced to code. The user comments on any box or arrow and you answer, drill down or publish a new version. Use when asked to visualize, map, diagram or explain how a PR, a branch, a feature or a flow works.
---

# Code map

Turn code into pictures the user can check: what a PR introduces and changes, how a flow runs, which
domains it crosses. The map is a `doc` artifact (Markdown with ```mermaid figures) on the self-hosted
artifacts server, so the user reads it in a browser and comments on a node, an edge or a sentence; the
comment comes back to you and the map grows where they ask. You supply the meaning; git and the code
supply the facts. Never draw what you have not read.

The argument is a PR (number or URL), a range (`main..feature`), "my changes", or a flow or area in plain
words ("how checkout charges a card", "the auth module"). Without one, map the current branch against its
base.

## 1. Gather facts

**A PR, a branch or uncommitted work.** Run the facts script from this skill's directory:

    bash <skill dir>/facts.sh --pr 123            # a GitHub PR, number or URL (fetched; merged PRs too)
    bash <skill dir>/facts.sh                     # this branch against origin's default branch
    bash <skill dir>/facts.sh --worktree          # including uncommitted and untracked files
    bash <skill dir>/facts.sh --base main --head feature --depth 3 -- src/

It prints, from git (and `gh` for a PR): the range, the PR description, the commits (with their files
when there are few, so an unrelated commit riding along stands out), areas and files with `+/−` counts
and A/M/D/R status, the heading or function around each hunk, definition-like lines added or removed
(test files last), and the scratch directory for the artifact. The symbols are a heuristic, a list of
places to read, not facts. It touches no tracked file or the index, but a PR run fetches into
`refs/code-map/`, and every run creates `code-map/` and lists it in `.git/info/exclude`. Delete the refs
when the session ends, not after the first map: reruns fetch them again
(`git for-each-ref --format='%(refname)' refs/code-map | xargs -n1 git update-ref -d`).

Then read, in this order, until you can say what each changed area does and who calls it:

1. The PR description and commit messages: the stated intent, to check against the code, not to copy.
2. The diff of each changed file, largest behaviour change first (tests and docs last).
3. One hop out: callers of changed symbols and what changed code calls (`rg -n '\bsymbol\b'`), routes,
   handlers, jobs, schemas, migrations, config and feature flags that reach it.
4. Tests in the diff: they name the behaviour the author meant.

For a big PR (more than ~40 files or ~3 areas), fan out with read-only subagents, one per area, each
returning: what the area does, what changed in it (behaviour, not lines), its edges to other areas with
`path:line`, and risks. Merge their answers; do not paste them.

**A flow or an area (no diff).** Find the entry point (route, command, handler, UI action, job) with `rg`
and follow it call by call to where it ends (response, write, event, error). Record `path:line` for each
hop. There are no change marks in this mode unless the user asks to compare two refs.

## 2. Decide what to draw

Pick the levels the request needs; do not draw all of them by default.

| Level | Figure | When | Budget |
| --- | --- | --- | --- |
| Domain map | `flowchart` of domains, datastores, outside services, people | always for a PR or an area | 4-12 boxes, ≤ 20 arrows |
| Flows | `sequenceDiagram` per behaviour | a PR that changes runtime behaviour; any flow request | ≤ 3 diagrams, ≤ 15 messages each |
| States | `stateDiagram-v2` | something has a lifecycle: a status column, an enum of phases, retries, a UI mode, a flag that gates a path | ≤ 12 states, ≤ 20 arrows |
| Inside a domain | `flowchart TB` of files and symbols in one domain | by default when ≤ 3 code domains changed (docs and tests do not count); otherwise on request | ≤ 12 boxes each |

A **domain** is grouped by what code *does* (Checkout, Sessions, Billing API, Notifications), not by
folder, though folders usually agree. Name boxes in 1-3 words and give each a ≤ 10-word line of what it
does (`Sessions<br/>issues and refreshes logins`). Include unchanged domains only when a changed one
talks to them, and mark them as context. Label every arrow with how the two sides talk: `calls`,
`HTTP POST /login`, `SQL users`, `event order.paid`, `reads env`, `renders`.

Write labels in the user's words, as in a statechart: "the card is declined", not `handleErr(e)`. State
conditions go in brackets: `retry [under 3 attempts]`. Two code paths that look the same to the user
share one arrow.

Figures are drawn at the doc column's width (about 750 px), so a long chain left to right shrinks to
unreadable text. Use `LR` only when the longest path is 5 boxes or fewer; otherwise `TB`, with
`subgraph`s for layers (client, server, data) so it stays compact.

When a figure is over budget, coarsen before you cut: merge boxes that behave alike, drop calls that
change nothing the user cares about. Never merge away a changed box, a removed edge or a failure path.
List whatever you left out under "Not shown".

A change unrelated to the rest (a commit riding along, a drive-by config tweak) stays out of the
figures: give it a row in Changes and a line in "At a glance" or "Look here first" (bundling unrelated
work is itself worth flagging).

## 3. Mark what changed

Change marks are borders, dashes and words, never fill colours alone, so the map reads in light and dark
themes and without colour.

````markdown
```mermaid
flowchart LR
  web["Web app<br/>login form"]:::context
  sessions["~ Sessions<br/>issues logins · +84 −12"]:::changed
  tokens["+ Token store<br/>refresh tokens"]:::added
  legacy["− Legacy auth"]:::removed
  db[("users DB")]
  web -->|HTTP POST /login| sessions
  sessions ==>|"+ writes refresh token"| tokens
  sessions -.->|"− verify password"| legacy
  tokens -->|SQL refresh_tokens| db
  sessions -.->|"? emits login event"| audit["Audit log"]:::context
  classDef added stroke:#16a34a,stroke-width:3px
  classDef changed stroke:#d97706,stroke-width:3px
  classDef removed stroke:#dc2626,stroke-width:2px,stroke-dasharray:6 4
  classDef context stroke-dasharray:2 3,opacity:0.7
  linkStyle 1 stroke:#16a34a,stroke-width:2px
  linkStyle 2 stroke:#dc2626,stroke-dasharray:6 4
```
````

- Boxes: `+` added, `~` changed, `−` removed, prefixed to the name, with the class of the same meaning
  and `+added −removed` lines when they help weigh the change.
- Arrows: a new one is thick (`==>`) with a `+` label and a green `linkStyle`; a removed one is dashed
  with a `−` label and a red `linkStyle`. `linkStyle` counts arrows from 0 in source order, so recount
  after any edit.
- An arrow you believe exists but could not trace to a line is dotted with a `?` label. Say so in
  Sources; resolve it before calling the map done if you can.
- In sequence diagrams, wrap new steps in `rect rgba(22,163,74,0.15)` … `end` and removed steps in
  `rect rgba(220,38,38,0.12)` … `end`, and prefix their messages with `+`/`−`. Use `alt`/`opt`/`loop`
  for branches, `Note over` for what a step guarantees.
- When a whole figure is new (a new feature, a new flow), say so in its heading ("Flow: opening the PR
  tree (new)") and drop the per-step marks: an all-green figure marks nothing.
- When a PR rewrites a flow rather than adjusting it, draw it twice, "Before" and "After", with the same
  participants in the same order.
- Node IDs are short, stable and readable (`sessions`, `tokens`): comment anchors carry them, and
  threads follow them into the next version. Never renumber IDs between versions.
- Mermaid pitfalls: flowchart labels with `()[]{}|:;#<>"` go in double quotes; sequence and state
  diagram text cannot be quoted, so avoid `;` (it ends the statement) and `#` there, or write them as
  `#59;` and `#35;`. `linkStyle` takes a list (`linkStyle 1,4 stroke:…`).

## 4. Write the artifact

Write `<scratch>/<slug>.md` (the scratch directory facts.sh prints: `code-map/` at the repo root, kept
out of git through `.git/info/exclude`; create and exclude it yourself in flow mode). Slugs:
`pr-<n>-map`, `<branch>-map`, `map-<flow>`. The doc uses the dashboard layout: H2 sections become
cards, and `{.wide}` sections span the row, which figures need. In pi-durable, the `artifacts` skill
has the rest of the doc syntax (figures, dashboards, the server's rules); this template is all a map needs.

````markdown
---
layout: dashboard
---

# PR 123: refresh tokens for sessions

One paragraph: what the change does for a user and why, in plain words. Then the verdict in one line:
what is solid, what to look at first.

## At a glance

- 14 files, +420 −96, 5 commits; domains: Sessions (changed), Token store (new), Legacy auth (removed)
- Behaviour: logins now return a refresh token; expired access tokens refresh silently
- Not touched: the login form, the password check itself

## Look here first

1. `src/auth/refresh.ts:40` rotates the token before the write commits (race on concurrent refresh?)
2. The migration adds `refresh_tokens` without an index on `user_id`

## Domain map {.wide}

```mermaid
...
```

## Flow: logging in {.wide}

```mermaid
sequenceDiagram
...
```

## States: a session {.wide}

```mermaid
stateDiagram-v2
...
```

## Changes {.wide}

| Domain | File | ± | What changed |
| --- | --- | --- | --- |
| Sessions | `src/auth/session.ts` | +84 −12 | issues a refresh token with each login |

## Validate {.wide}

- [ ] Concurrent refreshes keep one valid token: `npm test -- refresh.race`
- [ ] Old sessions without a refresh token still log out cleanly: log in on main, switch, reload

## Sources {.wide}

| Box or arrow | Where |
| --- | --- |
| `sessions` → `tokens` (+ writes refresh token) | `src/auth/session.ts:118` |

## Not shown {.wide}

- Test-only helpers; the logging middleware (unchanged, on every request)
````

- **Look here first** is the reviewer's shortlist: the riskiest behaviour changes, mismatches between
  the PR description and the code, missing tests, migrations and flags. Cite `path:line`.
- **Validate** turns each claim the map makes into something the user can run or click: a test, a
  command, a request, a manual step. This is how the user checks the map against reality; for a
  lifecycle, include the shortest path to each failure state.
- **Sources** maps every box and arrow to where you saw it. A box spanning many files cites its entry
  point.
- **Validate** for a PR that is not checked out: make a worktree at its head (`git twig new <path>
  refs/code-map/pr-<n>`, else `git worktree add --detach`) and run its tests there, through `nix shell`
  when the toolchain is not on `PATH`. Tick the items you ran, with the result; leave the rest for the
  user.
- Add sections when the change needs them (a reference table of new statuses, a config matrix); keep
  the ones above in their order.
- No diffs in the doc. They come on request (section 6).
- Before publishing, run `bash <skill dir>/check-mermaid.sh code-map/<slug>.md`: it renders every
  block with Pele, the artifacts UI's renderer, and names each failing block's line. Fix until it
  passes; a failing block shows an error box in place of the figure. Also check that `linkStyle`
  indexes still point at the arrows you mean, which no renderer catches.

## 5. Publish

- **pi-durable**: the `artifact` tool, `operation: publish`, `path: code-map/<slug>.md`, `slug`, `title`.
  Give the user the URL first. Comments come back to the conversation that published, so a subagent
  without the tool should hand the doc to its parent rather than publish with the CLI.
- **Other harnesses, or no `artifact` tool**: `artifacts publish code-map/<slug>.md --slug <slug> --title "<title>"` (it
  prints the URL first). If the server is not running, start `artifacts serve` as a background task,
  and `artifacts open <slug>` signs the browser in. Comments reach only pi-durable sessions: elsewhere,
  ask the user to paste the comment or tell you what to open.
- If the server cannot be reached, say so and show the doc's figures in the answer as ```mermaid
  blocks.

Then answer in a few lines: the URL, the one-line verdict, the "Look here first" items, and what was
left out.

## 6. Interact

Comments and chat from the browser arrive as `[artifact …]` messages naming the thread and the anchor
(a node ID and label, an edge, a text quote). The user is pointing at a box and asking; treat each like
a right-click menu:

| They ask | You do |
| --- | --- |
| Explain this / what is this? | Read the code under that box or arrow; reply in the thread in 3-6 lines with `path:line` |
| How does it connect? | Reply with its callers and callees; if the map lacks one, add it |
| What's risky here? | Reply with concrete risks and how to check each; add them to "Look here first" if they matter |
| Show the change / the diff | Reply with the relevant hunks only (≤ 40 lines, fenced `diff`), plus the command for the full diff |
| Open this / zoom in | Add an "Inside: <box>" section with its files and symbols (or a finer sequence), publish a new version |
| This is wrong | Recheck the code. If they are right, fix the figure and Sources and publish; if not, reply with the lines that show it |
| Before vs after | Add the Before figure next to the After one |

- New versions: `artifact` publish with `artifact: <slug>` and a `message` naming what changed
  ("open Sessions; fix the refresh arrow"). Keep IDs and section titles stable so open threads stay
  anchored.
- Reply in the thread first, then resolve it once the version that answers it is up (`resolve` with a
  last reply pointing at the new section). Leave threads that are questions to the user open.
- A chat message about the whole map gets a chat answer, not a thread reply.
- When the PR moves (new commits), rerun facts.sh, update the marks, and publish a new version with
  the new range in its message.

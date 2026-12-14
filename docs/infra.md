# Infra: stacks as code

The infra layer declares cloud resources (Cloudflare today, more providers and machines such as
Rivendell later) in this flake, next to the hosts. It is meant to outlive any one project: the
agent harness is its first user, not its owner. The design discussion and the harness plan it serves
are in the `harness-cloud-plan` artifact; this file is the reference for what exists.

## Shape

```
modules/infra/            option-only modules, imported into every stack (like modules/nixos)
modules/nixos/endpoints.nix  option-only: infra.endpoints.<name>, declared by hosts
lib/infra/default.nix     evalStack / mkStack: evalModules, checks, OpenTofu JSON, prevent_destroy
lib/infra/render/         turn the options into OpenTofu JSON (core: providers, variables, backend,
                          R2 buckets; edge: tunnels, DNS, Access from host endpoints)
lib/infra/packages.nix    per system: an offline validation check per stack, the `infra` app
lib/infra/infra.sh        the app: list, render, validate, plan, apply
infra/stacks/<stack>/     one stack = one OpenTofu state; discovered like hosts/
infra/services/<worker>/  Worker apps (harness: the cloud side of the agent harness, a spike)
infra/tests/              pure-Nix tests and schema fixtures
```

Flake outputs: `infraModules`, `infraConfigurations.<stack>` (`.json`, `.tofu`, `.meta`,
`.config`), `checks.<system>.infra-<stack>`, `infra-tests`, `infra-app`, `infra-protected-deletes`,
`apps.<system>.infra`.

The edge stack evaluates every host configuration, so a host's config must never read
`self.infraConfigurations` (infinite recursion); hosts read a stack's committed `outputs.json`.

## Principles

- **Nix declares and checks; tofu applies.** A stack is a module evaluated with `lib.evalModules`
  (no framework, no terranix). Failed assertions throw before tofu ever sees the stack, naming the
  stack and the problem.
- **References, never values.** Secrets and personal or account identifiers are `op://`
  references in `infra.variables` (and the state, token and account options). `infra plan|apply`
  resolves them with the user's `op` into `TF_VAR_<name>` for the tofu process alone. A check
  refuses a sensitive variable with a committed value and any literal where a reference belongs.
- **Providers from nixpkgs.** `opentofu.withPlugins` supplies the providers (Cloudflare 5.27.0,
  GitHub 6.13.0), so nothing is downloaded from a registry, and a major provider bump in the
  nixpkgs lock fails `infra-<stack>` before anything applies.
- **Data stores are protected twice.** R2 buckets, D1 databases, KV namespaces and zones get
  `lifecycle.prevent_destroy` unless their address is in `infra.allowDestroy`; since that only
  guards what is still declared, `infra` also reads every saved plan and refuses to apply a delete
  of a protected type (a data store dropped from a stack), and `plan` warns about it.
- **One state per stack**, in the R2 bucket `nixcfg-tofu-state` (S3 backend, `use_lockfile`), except
  `bootstrap`, which creates that bucket and keeps local state. State and saved plans are encrypted
  (OpenTofu pbkdf2 + AES-GCM, `enforced`), configured through `TF_ENCRYPTION` at run time from a
  1Password passphrase, so secrets that end up in state are encrypted at rest.

## The `infra` app

```
nix run .#infra -- list                 stacks and their descriptions (or that one fails its checks)
nix run .#infra -- render <stack>       path of the rendered OpenTofu JSON
nix run .#infra -- validate <stack>     offline init + validate (no credentials)
nix run .#infra -- plan <stack>         plan with read-only tokens, no state lock
nix run .#infra -- apply <stack>        plan, refuse protected deletes, type the stack name, apply
```

- Work directories are `~/.local/state/nixcfg-infra/<stack>/` (0700): rendered JSON, encrypted
  plan, and for `bootstrap` its encrypted state. The provider lock is dropped on every run: Nix
  pins the providers.
- `plan` holds only read credentials: the read Cloudflare token and an R2 token that can read
  state but not write or delete it (hence no lock). It still needs the state passphrase to read
  state.
- `apply` uses the write token and state credentials, kept in the apply vault (`Homelab`),
  which is never shared with the opnix service account: its token file is readable by anything
  running as the user, agents included, while the apply vault needs the owner's own `op` session
  (desktop app, unlocked). That session reads both vaults once unlocked, so it is not a fresh
  approval per apply. The interactive terminal check is only a speed bump against agents (a
  pseudo-terminal passes it); the rule that agents never apply is in AGENTS.md.
- Every value is read before it is exported, so a failed 1Password read stops the run instead of
  handing tofu an empty variable. The encryption config is JSON built by `jq`, with template
  sequences escaped, so any passphrase (16+ characters) is data. The R2 endpoint, which names the
  account, travels in `AWS_ENDPOINT_URL_S3`, never on the command line.
- A stack that fails its checks shows as broken in `list` and refuses commands; the others work.
- After an apply, non-sensitive outputs go to `infra/stacks/<stack>/outputs.json` in the checkout,
  for review and commit; hosts read them at evaluation (tunnel IDs, Access AUD tags).

### 1Password items

Vault names live in one place, `infra/common.nix` (imported into every stack): `infra.vaults.plan`
and `infra.vaults.apply` (module defaults `Infra` and `Infra-Write`; both set to `Homelab` there,
which must stay shared with no service account); every reference below is built from them, so
moving to another vault is one line. The tunnel items follow
`infra.edge.vault`, set to `Nix` there: hosts' opnix service account already reads that vault and
will need the tunnel credentials, while the plan vault (it holds the state passphrase) is shared
with no service account.

| Vault / item | Field | Used for |
| --- | --- | --- |
| `Homelab/cloudflare` | `account-id` | account variable |
| `Homelab/cloudflare-tofu-read` | `credential` | API token for plan (read permissions) |
| `Homelab/cloudflare-r2-state` | `endpoint` | the R2 S3 endpoint |
| `Homelab/cloudflare-r2-state-read` | `access-key-id`, `secret-access-key` | R2 token: object read on the state bucket |
| `Homelab/tofu-state-encryption` | `password` (16+ characters) | state and plan encryption |
| `Homelab/owner` | `email` | the `owner` Access policy |
| `Nix/tunnel-<host>` | `secret` (32 random bytes, base64) | each host's tunnel (read by the host's opnix later) |
| `Homelab/cloudflare-tofu-write` | `credential` | API token for apply |
| `Homelab/cloudflare-r2-state-write` | `access-key-id`, `secret-access-key` | R2 token: object read/write on the state bucket |

### Bootstrap (once, by the owner)

1. Create the items above (the write token needs Workers, R2, D1, Queues, DNS, Access and Tunnel
   edit permissions; the read token the same as read).
2. `nix run .#infra -- apply bootstrap` creates the state bucket (local, encrypted state).
3. Create two R2 API tokens scoped to that bucket (object read; object read and write) and fill
   `cloudflare-r2-state-read`, `cloudflare-r2-state-write` and the endpoint.
4. Every other stack now plans and applies against R2.

## Stacks

- **bootstrap**: the R2 state bucket.
- **edge**: for every host with `infra.endpoints`, a Cloudflare Tunnel (`config_src = "local"`), a
  proxied CNAME per endpoint, and an Access application per non-public endpoint on two shared,
  reusable policies (`owner`: the owner's email; `service`: any valid service token in the
  account, to be scoped to tokens this layer creates once it creates any). Outputs: `tunnel_ids`
  per host, `access_aud` per endpoint. With no endpoints it renders nothing and resolves only the
  account ID.

### Endpoints

A host declares what it exposes in its own config; the edge stack reads every NixOS and Darwin
configuration, so one declaration drives both ends:

```nix
infra.endpoints.forum = { port = 7410; access = "owner"; };
```

Options: `port`, `protocol` (`http`, `https`), `bind` (default `127.0.0.1`), `label` (default
`<name>-<host>`), `access` (`owner`, `service`, `public` with `publicReason`), `via` (`cloudflare`).
Labels are one level deep because Cloudflare's Universal SSL certificate covers only `*.<zone>`.
The zone is `noghartt.dev`, committed (public in DNS, and hosts need the hostnames at evaluation),
so mellon's forum would be `forum-mellon.noghartt.dev`. `zone.reference` remains for a zone that
must stay out of the repository.

Checks: every final label is a DNS label (63 characters at most) and unique across hosts; public
endpoints carry a non-blank reason; endpoints only on NixOS hosts (Darwin has no cloudflared
service yet); `bind` is loopback; the host's firewall is on and opens the port neither alone nor
in a range on every interface (per-interface openings such as `tailscale0` face the trusted
tailnet and are allowed); host names are DNS labels (a dashed host's secret variable uses
underscores); exactly one of a zone name or reference. Variable names are what bash can export.

Not built yet (next steps, in order): the host side (`hosts/common/global/edge.nix`: opnix system
secret with the tunnel credentials, a cloudflared unit rendering ingress only for declared
endpoints with the Access JWT check, `http_status:404` otherwise, inert until `outputs.json` names
the host's tunnel); `infra apply edge` writing the tunnel credentials JSON to 1Password; then a
first endpoint (the agent forum). Until then no host declares an endpoint, so the edge stack
renders no resources.

## Cloudflare MCP

Cloudflare's API MCP (`https://mcp.cloudflare.com/mcp`, code mode: `search`, `execute`, `docs`,
`whoami`) is configured for pi and pi-durable in the hand-managed `~/.config/pi/agent/mcp.json` as
`cloudflare`, signed in with OAuth (`pi-durable mcp login cloudflare`; tokens in `mcp-auth.json`).
It starts with the baseline `user:read` and `account:read` scopes; grant more, read-only, when a
check needs it. `readOnlyTools` marks `search`, `docs` and `whoami` as reads, so read-only agents
get those and not `execute`.

Use it to investigate: the account ID, whether R2 and Zero Trust are on, what already exists under
the zone (to import into a stack rather than recreate), a token's permissions, why a plan or
apply failed, a Worker's logs. Changes go through the stacks and `infra apply`, never through
`execute`: a change made on the side drifts from the code, and a created token's value would pass
through the agent's transcript instead of going straight into 1Password (AGENTS.md, Hard rules).

## Adding a stack

Create `infra/stacks/<name>/default.nix` returning a module (`{ flake, lib, infraLib, ... }:`
are available; `infraLib.tf.var`/`tf.ref` write interpolations). Set `infra.providers`, use typed
options where they exist and `infra.tofu` for the rest, keep identifiers in `infra.variables`
references. `nix flake check` then validates it offline; add tests to `infra/tests` for new checks.
Typed options belong in `modules/infra/` (options only) with their renderer in `lib/infra/render/`.

## Harness Worker (spike)

`infra/services/harness/` is the cloud side of the agent harness, not deployed yet: GitHub webhook
ingress (HMAC over the raw body, two secrets for rotation, size caps, event allowlist), routines
with sender allowlists (a sender's role counts only for objects they authored) and payload
templates, a Queue router (dead-letter queue, unconsumed yet) starting one `SessionDO` per routine
and signed body (redeliveries and replays under fresh delivery IDs dedupe alike), and `SessionDO`
hosting Pi's Durable 1.6.0 Harness on Durable Object SQLite, woken by
its alarm (pinned to the Durable in nixpkgs' Pi). The model is faked. Its README lists what it
proves and what is open. Run: `nix shell nixpkgs#nodejs_24 -c npm ci && nix shell
nixpkgs#nodejs_24 -c npm test` in that directory (npm 11 is required; workerd runs from npm, so
NixOS needs patching before these tests can run in the Nix build).

## Tests

- `checks.<system>.infra-tests`: rendering (tunnel, DNS, Access per access mode, labels, zone
  variable, references, a dashed host, an empty edge) and every refusal above; `prevent_destroy`;
  a failed check stops rendering.
- `checks.<system>.infra-app`: the app on a provider-free fixture stack with a fake `op`, offline:
  a failed read stops before tofu runs, a passphrase full of quotes, backslashes, template
  syntax and a newline plans fine with no plaintext secret in the work directory, `apply` refuses
  without a terminal, unknown stacks are named.
- `checks.<system>.infra-protected-deletes`: the deletion guard's filter on a synthetic plan.
- `checks.<system>.infra-<stack>` and `infra-edge-fixture`: `tofu init -backend=false && tofu
  validate` against the provider schemas, offline. The fixture has one endpoint of each access mode,
  since the live edge stack renders nothing yet.

# harness (Cloudflare Worker spike)

A spike of the agent harness's cloud side: a GitHub webhook ingress, a queue-driven router, and one Durable Object
per session hosting a pi-durable Harness on the object's SQLite storage, woken by its alarm.

## What it proves

- `@earendil-works/pi-durable` 1.6.0 (the version Pi 1.6.0 ships, pinned exactly with `pi-ai` and `chord`) runs in
  workerd with only `nodejs_compat`, from its published `dist` (no source aliases), and bundles with
  `wrangler deploy --dry-run` (about 890 KiB, 200 KiB gzipped).
- The README's Durable Object pattern holds: a run an eviction cuts off mid-request is picked up by the alarm in a
  new instance, which retries the charged attempt and answers (`test/session.test.ts`).
- Dedupe needs no table of its own: one object per `(routine, delivery)` through `idFromName`, and the request ID
  `trigger:<delivery>` makes a repeated `submit` return the first submission. Three POSTs of one delivery give one
  session, one model call, one answer (`test/dedupe.test.ts`, end to end through Miniflare's queue).
- Ingress: HMAC-SHA256 over the raw body with `crypto.subtle.verify`, one or two secrets for rotation, a body cap
  checked on `Content-Length` and while reading, events no routine listens to dropped before the queue.

## Run

```sh
npm ci
npm test          # vitest in workerd through @cloudflare/vitest-plugin
npm run typecheck
```

Needs npm 11 (Node 24): npm 10.9 crashes while building the tree (`Cannot read properties of null (reading
'edgesOut')`). From this repository: `nix shell nixpkgs#nodejs_24 -c npm ci`.

## Layout

| Path | Concern |
| --- | --- |
| `src/index.ts` | `fetch` routes (`POST /hooks/github`, `GET /sessions/:id`, `POST /sessions/:id/submit`), `queue`, exports `SessionDO` |
| `src/ingress/github.ts` | signature, body cap, headers, normalization to `TriggerEvent`, enqueue |
| `src/routines.ts`, `src/routines.json` | routine fixture (Nix renders the real one), matching, sender allowlist, `{a.b.c}` templates |
| `src/router.ts` | queue consumer: one `start` per matching routine; ack, or retry the message |
| `src/session.ts` | `SessionDO`: Harness host, alarm arming, `start`/`submit`/`snapshot` RPC |
| `src/model.ts` | faux model: scripted responses kept in storage, else an echo of the newest user message |

Session IDs in the API are the object's hex ID. The session API takes `Authorization: Bearer <API_TOKEN>` and refuses
everything when `API_TOKEN` is unset.

## Faked

- Models: `MODEL_MODE=faux` only; any other mode fails the object open. No provider keys anywhere.
- Routines: `src/routines.json` is a fixture (`example-org/example-repo`).
- Secrets: tests bind `GITHUB_WEBHOOK_SECRETS=test-secret-1,test-secret-2` and `API_TOKEN=test-api-token` through
  Miniflare; deployed, they would be `wrangler secret put` values.
- The router tests call the exported `queue` handler with `createMessageBatch` and read acks and retries through
  `getQueueResult`; the dedupe test goes through Miniflare's real queue (producer and consumer of the same Worker).

## Open issues

- A Queue message holds at most 128 KB, while the body cap is 1 MiB and GitHub sends up to 25 MB: a large
  `pull_request` payload fails `TRIGGERS.send` and the delivery answers 500. Options: stash the payload in R2 and
  queue a reference, or have ingress keep only the fields routines' templates and filters read.
- GitHub does not redeliver failed deliveries on its own, so an ingress 5xx loses the event unless something
  redelivers through the API (a cron that lists failed deliveries).
- The correlation key is stored, but nothing uses it yet: a later push to the same pull request starts a new session
  instead of steering the running one. Deciding that (`idFromName(correlation)` with per-delivery request IDs, or a
  router lookup) changes the dedupe story above.
- Every object instantiation opens the Harness, creating its tables and a fallback alarm, also for a `GET` on an ID
  that was never started (it then answers 404 and its alarm is cleared again).
- `snapshot()` scans the whole transcript to count entries; fine for a spike, a counter or the conversation watch
  window would bound it.
- The retry backoff for an interrupted attempt is a durable sleep the alarm wakes; Miniflare fires it after about a
  second, so the durability test takes that long. Production backoff (2 s base) is a guess.
- `scriptFaux`, `fauxCalls` and `hanging` are test hooks on the production class; they refuse outside faux mode.
- For a Nix build: the lock carries workerd's per-platform binaries as optional dependencies; tests on NixOS will
  need the Linux workerd binary patched (or `nix-ld`), and npm 11 for the install.

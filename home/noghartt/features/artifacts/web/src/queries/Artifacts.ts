// What the pages show, kept live: each stream query reloads its data whenever
// the server's SSE stream reports a change (and once it is connected, so a
// reconnect catches up). File contents are immutable per version.
import { Query } from "@effect/ui"
import { Effect, Schema, Stream } from "effect"
import { HttpClient } from "effect/http"
import { Artifact, Link, Thread, VersionInfo } from "../../../shared/src/Domain.ts"
import { ApiClient, isNotFound, reasonOf } from "../api/ApiClient.ts"

/** The stream again after a drop (2 s later), unless the server says there is no such thing. */
const reconnecting = <A, E>(open: () => Stream.Stream<A, E>): Stream.Stream<A, E> =>
  open().pipe(
    Stream.catchIf(
      (error: E) => !isNotFound(error),
      () => Stream.unwrap(Effect.as(Effect.sleep("2 seconds"), Stream.suspend(() => reconnecting(open))))
    )
  )

/** Reloads with `load` once connected and on every event of `events`. */
const reloadOn = <A, E1, E2>(events: () => Stream.Stream<unknown, E1>, load: Effect.Effect<A, E2>) =>
  reconnecting(events).pipe(
    Stream.debounce("40 millis"),
    Stream.mapEffect(() => load)
  )

export class ArtifactList extends Query.StreamService<ArtifactList>()("artifacts/ArtifactList", {
  success: Schema.Array(Artifact),
  error: Schema.String
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return () =>
      reloadOn(
        () => Stream.unwrap(api.events.global()),
        Effect.map(api.artifacts.list(), (result) => result.artifacts)
      ).pipe(Stream.mapError(reasonOf))
  }))
}

export const ArtifactView = Schema.Struct({
  artifact: Artifact,
  link: Schema.NullOr(Link),
  versions: Schema.Array(VersionInfo),
  threads: Schema.Array(Thread)
})
export type ArtifactView = typeof ArtifactView.Type

/** Why an artifact page has nothing to show. */
export const ArtifactError = Schema.Struct({ notFound: Schema.Boolean, reason: Schema.String })

export class ArtifactState extends Query.StreamService<ArtifactState>()("artifacts/ArtifactState", {
  args: { slug: Schema.String },
  success: ArtifactView,
  error: ArtifactError
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* ApiClient
    return ({ slug }) => {
      const load = Effect.all({
        detail: api.artifacts.get({ params: { id: slug }, query: {} }),
        versions: api.artifacts.listVersions({ params: { id: slug } }),
        threads: api.threads.list({ params: { id: slug } })
      }, { concurrency: "unbounded" }).pipe(
        Effect.map(({ detail, threads, versions }) => ({
          artifact: detail.artifact,
          link: detail.link,
          versions: versions.versions,
          threads: threads.threads
        }))
      )
      return reloadOn(() => Stream.unwrap(api.events.artifact({ params: { id: slug } })), load).pipe(
        Stream.mapError((error) => ({ notFound: isNotFound(error), reason: reasonOf(error) }))
      )
    }
  }))
}

/**
 * A file of one version. Not through the typed client: HttpApiClient does not
 * fill in the endpoint's `*` path wildcard, so the URL is built here.
 */
export class FileText extends Query.Service<FileText>()("artifacts/FileText", {
  args: { id: Schema.String, version: Schema.Number, path: Schema.String },
  success: Schema.String,
  error: Schema.String,
  staleTime: "1 hour"
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
    return ({ id, path, version }) =>
      client.get(fileUrl(id, version, path)).pipe(
        Effect.flatMap((response) => response.text),
        Effect.mapError(reasonOf)
      )
  }))
}

export const fileUrl = (id: string, version: number, path: string): string =>
  `${globalThis.location?.origin ?? ""}/api/artifacts/${encodeURIComponent(id)}/versions/${version}/files/${
    path.split("/").map(encodeURIComponent).join("/")
  }`

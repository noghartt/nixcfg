// `/`: recent artifacts as cards (kind, title, linked session, open comments,
// last change), a responsive grid kept live by the list's SSE stream.
import { Component, Head } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Cause, Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { Artifact } from "../../../shared/src/Domain.ts"
import { ApiClient } from "../api/ApiClient.ts"
import { LinkPill } from "../components/LinkPill.ts"
import { SignIn } from "../components/SignIn.ts"
import { ArtifactList } from "../queries/Artifacts.ts"
import { AppRoute } from "../routes.ts"

const ago = (at: string, now = Date.now()): string => {
  const seconds = Math.max(0, Math.round((now - new Date(at).getTime()) / 1000))
  if (seconds < 60) return "just now"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" })
}

const card = <M>(h: Html.H<M>, artifact: Artifact) =>
  h.li.key(artifact.id).class("home-card").children(
    h.a.class("home-link").attr("href", AppRoute.Artifact.href({ params: { slug: artifact.slug } })).children(
      h.div.class("home-card-top").children(
        h.span.class("kind-badge").children(artifact.kind),
        h.span.class("muted").children(`v${artifact.head} · ${ago(artifact.updatedAt)}`)
      ),
      h.h2.class("home-title").children(artifact.title)
    ),
    h.div.class("home-card-bottom").children(
      LinkPill(h, artifact.link),
      artifact.openComments > 0 &&
        h.span.class("count").attr("title", "Open comments").children(
          `${artifact.openComments} open comment${artifact.openComments === 1 ? "" : "s"}`
        )
    )
  )

export const ArtifactsIndexNoDeps = Html.component({
  name: "ArtifactsIndex",
  model: Schema.Null,
  message: Schema.Never,
  queries: { artifacts: { query: ArtifactList, args: () => ({}) } }
}).make({
  init: () => null,
  update: ($) => $.model,
  head: () => [Head.title("Recent artifacts")],
  view: (h) =>
    h.section.class("home").children(
      h.div.class("home-head").children(
        h.h1("Artifacts"),
        h.p.class("muted").children("Docs, diagrams and charts your sessions publish, newest change first.")
      ),
      AsyncResult.match(h.queries.artifacts, {
        onInitial: () => h.p.class("muted").children("Loading…"),
        onFailure: (failure) => {
          const error = Option.getOrUndefined(Cause.findErrorOption(failure.cause))
          return error?.unauthorized === true
            ? SignIn(h)
            : h.p.class("alert").children(`Cannot list artifacts: ${error?.reason ?? "unknown error"}`)
        },
        onSuccess: ({ value }) =>
          value.length === 0
            ? h.div.class("home-empty").children(
              h.p("Nothing published yet."),
              h.p.class("muted").children("Agents publish with the artifact tool; from a terminal, run "),
              h.pre.children(h.code.children("artifacts publish notes.md"))
            )
            : h.ul.class("home-grid").children(value.map((artifact) => card(h, artifact)))
      })
    )
})

export const ArtifactsIndex = ArtifactsIndexNoDeps.pipe(
  Component.provide(ArtifactList.layer.pipe(Layer.provide(ApiClient.layer)))
)

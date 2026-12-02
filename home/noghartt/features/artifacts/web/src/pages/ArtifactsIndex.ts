// `/`: every artifact, newest change first, kept live by the list's SSE stream.
import { Component, Head } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Cause, Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ApiClient } from "../api/ApiClient.ts"
import { LinkPill } from "../components/LinkPill.ts"
import { SignIn } from "../components/SignIn.ts"
import { ArtifactList } from "../queries/Artifacts.ts"
import { AppRoute } from "../routes.ts"

export const ArtifactsIndexNoDeps = Html.component({
  name: "ArtifactsIndex",
  model: Schema.Null,
  message: Schema.Never,
  queries: { artifacts: { query: ArtifactList, args: () => ({}) } }
}).make({
  init: () => null,
  update: ($) => $.model,
  head: () => [Head.title("All artifacts")],
  view: (h) =>
    h.section.class("index").children(
      h.h1("Artifacts"),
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
            ? h.p.class("muted").children("Nothing published yet. Agents publish with the artifact tool; you can use `artifacts publish <file>`.")
            : h.ul.class("artifact-list").children(
              value.map((artifact) =>
                h.li.key(artifact.id).children(
                  h.a.attr("href", AppRoute.Artifact.href({ params: { slug: artifact.slug } })).children(
                    h.span.class("artifact-title").children(artifact.title),
                    h.span.class("muted").children(
                      ` ${artifact.kind} · v${artifact.head} · ${new Date(artifact.updatedAt).toLocaleString()}`
                    )
                  ),
                  LinkPill(h, artifact.link)
                )
              )
            )
      })
    )
})

export const ArtifactsIndex = ArtifactsIndexNoDeps.pipe(
  Component.provide(ArtifactList.layer.pipe(Layer.provide(ApiClient.layer)))
)

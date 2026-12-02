import { Route } from "@effect/ui"
import { Schema } from "effect"

export const AppRoute = Route.union({
  Index: Route.make("/"),
  Artifact: Route.make("/a/:slug", { params: { slug: Schema.String } }),
  NotFound: Route.make("/*")
})

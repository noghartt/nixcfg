import { Head, Router, UiSchema } from "@effect/ui"
import { Html, HtmlHead } from "@effect/ui/html"
import { Schema } from "effect"
import { ArtifactPage } from "./pages/a/ArtifactPage.ts"
import { ArtifactsIndex } from "./pages/ArtifactsIndex.ts"
import { AppRoute } from "./routes.ts"

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute }
})

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage
}).make({
  init: ($) => ({ route: $.props.route }),
  update: { ChangedRoute: (_$, { route }) => ({ route }) },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route }))
  ],
  head: () => [Head.titleTemplate((title) => `${title} · Artifacts`), HtmlHead.lang("en")],
  view: (h, { route }) =>
    h.div.class("app").children(
      h.header.class("top").children(
        h.a.class("brand").attr("href", AppRoute.Index.href()).children("Artifacts")
      ),
      h.main(
        AppRoute.match(route, {
          Index: (route) => ArtifactsIndex(h, { key: AppRoute.printPath(route) }),
          Artifact: (route) =>
            ArtifactPage(h, { key: AppRoute.printPath(route), props: { slug: route.params.slug } }),
          NotFound: () =>
            h.section.class("empty").children(
              h.h1("Not found"),
              h.a.attr("href", AppRoute.Index.href()).children("All artifacts")
            )
        })
      )
    )
})

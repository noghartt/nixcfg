import { Head, Router, UiSchema } from "@effect/ui"
import { Html, HtmlHead } from "@effect/ui/html"
import { Button } from "@effect/ui-kit"
import { Schema } from "effect"
import { Icon } from "./components/Icons.ts"
import { ArtifactPage } from "./pages/a/ArtifactPage.ts"
import { ArtifactsIndex } from "./pages/ArtifactsIndex.ts"
import { AppRoute } from "./routes.ts"
import { ApplyTheme, nextPreference, preferenceName, resolveTheme, systemDark, ThemePreference } from "./theme.ts"

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ClickedTheme: {},
  ChangedSystemTheme: { dark: Schema.Boolean }
})

const AppModel = Schema.Struct({
  route: AppRoute,
  theme: ThemePreference,
  /** What the OS asks for; read only while the preference is `system`. */
  systemDark: Schema.Boolean
})

export const App = Html.component({
  name: "App",
  // `initialTheme` seeds the preference: main.ts reads it from localStorage before mounting.
  props: Schema.Struct({ route: AppRoute, initialTheme: ThemePreference }),
  model: AppModel,
  message: AppMessage
}).make({
  init: ($) => ({ route: $.props.route, theme: $.props.initialTheme, systemDark: false }),
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
    ClickedTheme: ($) => {
      const theme = nextPreference($.model.theme)
      return $.evolve({ theme }).run(ApplyTheme.make({ preference: theme }))
    },
    ChangedSystemTheme: ($, { dark }) => $.evolve({ systemDark: dark })
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    model.theme === "system" && systemDark((dark) => AppMessage.ChangedSystemTheme({ dark }))
  ],
  head: () => [Head.titleTemplate((title) => `${title} · Artifacts`), HtmlHead.lang("en")],
  view: (h, { route, systemDark, theme }) => {
    const resolved = resolveTheme(theme, systemDark)
    const next = nextPreference(theme)
    return h.div.class("app").children(
      h.header.class("top").children(
        h.a.class("brand").attr("href", AppRoute.Index.href()).children("Artifacts"),
        Button(h, { onPress: AppMessage.ClickedTheme() })
          .class("icon-button", "theme-button")
          .attr("aria-label", `Theme: ${preferenceName[theme]}. Switch to ${preferenceName[next]}`)
          .attr("title", `Theme: ${preferenceName[theme]}${theme === "system" ? ` (${resolved})` : ""}`)
          .children(Icon(h, theme === "light" ? "sun" : theme === "dark" ? "moon" : "monitor"))
      ),
      h.main(
        AppRoute.match(route, {
          Index: (route) => ArtifactsIndex(h, { key: AppRoute.printPath(route) }),
          Artifact: (route) =>
            ArtifactPage(h, {
              key: AppRoute.printPath(route),
              props: { slug: route.params.slug, theme: resolved }
            }),
          NotFound: () =>
            h.section.class("empty").children(
              h.h1("Not found"),
              h.a.attr("href", AppRoute.Index.href()).children("All artifacts")
            )
        })
      )
    )
  }
})

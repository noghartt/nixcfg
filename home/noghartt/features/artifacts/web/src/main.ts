// The browser entry: mounts the routed app; only platform Layers here.
import "./styles.css"
import { Router } from "@effect/ui"
import { BrowserHost, BrowserRouter } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { closeStreamsOnBackForwardCache, trackedFetch } from "./api/streams.ts"
import { App } from "./App.ts"
import { AppRoute } from "./routes.ts"

closeStreamsOnBackForwardCache()

const Main = BrowserHost.mount(App, Router.props(AppRoute), document.getElementById("app")!).pipe(
  Layer.provide([
    BrowserRouter.layer({ routes: AppRoute }),
    FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, trackedFetch)))
  ])
)

Layer.launch(Main).pipe(Effect.runFork)

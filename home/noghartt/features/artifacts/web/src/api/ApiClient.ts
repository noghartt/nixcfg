// The typed client of Protocol v0, derived from the shared HttpApi. The browser
// sends no token: the server trusts the page by its origin.
import { Context, Layer } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { Api } from "../../../shared/src/Api.ts"

export class ApiClient extends Context.Service<ApiClient, HttpApiClient.ForApi<typeof Api>>()("artifacts/web/ApiClient") {
  static readonly layer = Layer.effect(
    ApiClient,
    HttpApiClient.make(Api, {
      transformClient: (client) =>
        client.pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(globalThis.location?.origin ?? "")))
    })
  )
}

/** The `error` a Protocol v0 error carries, or what went wrong on the way. */
export const reasonOf = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    const record = error as { error?: unknown; message?: unknown; _tag?: unknown }
    if (typeof record.error === "string") return record.error
    if (typeof record.message === "string" && record.message !== "") return record.message
    if (typeof record._tag === "string") return record._tag
  }
  return String(error)
}

export const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "NotFound"

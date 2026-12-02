// The browser holds at most six HTTP/1.1 connections per server, and each open
// page keeps one or two event streams. A page kept in the back-forward cache
// would hold its streams and starve the next page, so streams are closed when
// the page is hidden into that cache, and a page restored from it reloads.
const streams = new Set<AbortController>()

/** `fetch`, remembering event-stream responses so they can be closed. */
export const trackedFetch: typeof fetch = (input, init) => {
  const controller = new AbortController()
  const outer = init?.signal
  if (outer !== undefined && outer !== null) {
    if (outer.aborted) controller.abort(outer.reason)
    else outer.addEventListener("abort", () => controller.abort(outer.reason), { once: true })
  }
  return fetch(input, { ...init, signal: controller.signal }).then((response) => {
    if ((response.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
      streams.add(controller)
      controller.signal.addEventListener("abort", () => streams.delete(controller), { once: true })
    }
    return response
  })
}

export const closeStreamsOnBackForwardCache = (): void => {
  addEventListener("pagehide", (event) => {
    if (!event.persisted) return
    for (const controller of streams) controller.abort()
    streams.clear()
  })
  addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload()
  })
}

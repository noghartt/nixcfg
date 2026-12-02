// The in-process bus: what the SSE streams send (per artifact and for the list),
// and the wake-ups for claim long-polls when a delivery is queued for an agent.
import { Context, Effect, Layer, PubSub } from "effect"

export type ServerEvent =
  | {
    readonly scope: "artifact"
    readonly artifactId: string
    readonly event: "version" | "thread" | "message" | "agent" | "delivery"
    readonly data: unknown
  }
  | { readonly scope: "global"; readonly event: "artifact" | "agent"; readonly data: unknown }

export interface EventBus {
  readonly events: PubSub.PubSub<ServerEvent>
  /** Agent IDs, published when a delivery becomes claimable for that agent. */
  readonly queued: PubSub.PubSub<string>
  readonly emit: (event: ServerEvent) => void
  readonly wake: (agentId: string) => void
}

export class Events extends Context.Service<Events, EventBus>()("artifacts/Events") {
  static readonly layer = Layer.effect(
    Events,
    Effect.gen(function*() {
      // Sliding: a slow stream drops its oldest events rather than holding memory; the UI
      // reloads the whole artifact on any event, so a dropped one costs nothing.
      const events = yield* Effect.acquireRelease(PubSub.sliding<ServerEvent>(256), PubSub.shutdown)
      const queued = yield* Effect.acquireRelease(PubSub.unbounded<string>(), PubSub.shutdown)
      return Events.of({
        events,
        queued,
        emit: (event) => void PubSub.publishUnsafe(events, event),
        wake: (agentId) => void PubSub.publishUnsafe(queued, agentId)
      })
    })
  )
}

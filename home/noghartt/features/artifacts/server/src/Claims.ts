// The claim long-poll (Protocol v0, Agents and deliveries): answer at once when
// the agent has work, otherwise wait up to `wait` seconds for a delivery queued
// for it, woken through the Events bus. One waiting claim per agent: a newer
// one ends the older with no delivery.
import { Context, Deferred, Duration, Effect, Layer, PubSub } from "effect"
import type { NotFound } from "../../shared/src/Api.ts"
import type { Activity, Delivery } from "../../shared/src/Domain.ts"
import { MAX_WAIT_SECONDS } from "./Config.ts"
import { Events } from "./Events.ts"
import { Store } from "./Store.ts"

export class Claims extends Context.Service<Claims, {
  /** Ends the agent's waiting claim with no delivery (its session closed). */
  readonly end: (agentId: string) => Effect.Effect<void>
  readonly claim: (
    agentId: string,
    options: { readonly wait?: number | undefined; readonly activity?: Activity | undefined }
  ) => Effect.Effect<Delivery | undefined, NotFound>
}>()("artifacts/Claims") {
  static readonly layer = Layer.effect(
    Claims,
    Effect.gen(function*() {
      const store = yield* Store
      const bus = yield* Events
      const waiting = new Map<string, Deferred.Deferred<void>>()

      const claim = Effect.fn("Claims.claim")(function*(
        agentId: string,
        options: { readonly wait?: number | undefined; readonly activity?: Activity | undefined }
      ) {
        yield* store.touchAgent(agentId, options.activity)
        const seconds = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number.isFinite(options.wait) ? options.wait ?? 0 : 0))
        const superseded = yield* Deferred.make<void>()
        const previous = waiting.get(agentId)
        waiting.set(agentId, superseded)
        if (previous !== undefined) yield* Deferred.succeed(previous, undefined)

        return yield* Effect.scoped(Effect.gen(function*() {
          // Subscribe before looking, so a delivery queued in between still wakes us.
          const wakeups = yield* PubSub.subscribe(bus.queued)
          const first = yield* store.claimNext(agentId)
          if (first !== undefined || seconds === 0) return first
          const wokenForMe = Effect.gen(function*() {
            while ((yield* PubSub.take(wakeups)) !== agentId) {
              // another agent's delivery
            }
          })
          const deadline = Date.now() + seconds * 1000
          while (true) {
            const remaining = deadline - Date.now()
            if (remaining <= 0) return yield* store.claimNext(agentId)
            const outcome = yield* Effect.raceAll([
              Effect.as(wokenForMe, "woken" as const),
              Effect.as(Deferred.await(superseded), "superseded" as const),
              Effect.as(Effect.sleep(Duration.millis(remaining)), "timeout" as const)
            ])
            if (outcome === "superseded") return undefined
            const delivery = yield* store.claimNext(agentId)
            if (delivery !== undefined || outcome === "timeout") return delivery
          }
        })).pipe(
          Effect.ensuring(Effect.sync(() => {
            if (waiting.get(agentId) === superseded) waiting.delete(agentId)
          }))
        )
      })

      const end = (agentId: string) =>
        Effect.suspend(() => {
          const current = waiting.get(agentId)
          return current === undefined ? Effect.void : Deferred.succeed(current, undefined)
        }).pipe(Effect.asVoid)

      return Claims.of({ claim, end })
    })
  )
}

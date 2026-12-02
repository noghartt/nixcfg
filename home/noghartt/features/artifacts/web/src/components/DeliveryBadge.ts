import type { Html } from "@effect/ui/html"
import type { DeliveryRef } from "../../../shared/src/Domain.ts"

const labels = { queued: "queued", leased: "delivering", delivered: "delivered", failed: "not delivered" } as const

/** Where a comment or chat message stands on its way to the session. */
export const DeliveryBadge = <M>(h: Html.H<M>, delivery: DeliveryRef | null | undefined) =>
  delivery === undefined
    ? null
    : delivery === null
    ? h.span.class("badge", "badge-unsent").children("not sent")
    : h.span
      .class("badge", `badge-${delivery.state}`)
      .attr("title", delivery.reason ?? `${labels[delivery.state]} at ${new Date(delivery.at).toLocaleString()}`)
      .children(delivery.reason === undefined ? labels[delivery.state] : `${labels[delivery.state]}: ${delivery.reason}`)

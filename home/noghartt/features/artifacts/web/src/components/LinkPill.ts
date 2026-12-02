// The artifact's session link: who gets comments and chat, and whether it is
// there to take them.
import type { Html } from "@effect/ui/html"
import type { Link } from "../../../shared/src/Domain.ts"
import { sessionName, shortSessionId } from "../../../shared/src/Labels.ts"

export const linkStatus = (link: Link | null): "offline" | "working" | "idle" | "online" | "unlinked" => {
  if (link === null) return "unlinked"
  if (link.agent === null || !link.agent.online) return "offline"
  return link.agent.activity ?? "online"
}

export const LinkPill = <M>(h: Html.H<M>, link: Link | null) => {
  const status = linkStatus(link)
  if (link === null) {
    return h.span.class("pill", "pill-unlinked").attr("title", "Comments and chat wait until a session links this artifact").children(
      h.span.class("dot").attr("aria-hidden", "true"),
      h.span.class("pill-text").children("not linked")
    )
  }
  // An unnamed session shows as its short ID; the host follows either way.
  const name = link.agent === null
    ? link.agentId
    : sessionName(link.agent.sessionName) ?? shortSessionId(link.agent.sessionId)
  const where = link.agent === null ? "" : ` on ${link.agent.host}`
  const conversation = link.conversation === null ? "" : ` (#${link.conversation})`
  return h.span
    .class("pill", `pill-${status}`)
    .attr("title", `Linked to agent ${link.agentId}`)
    .children(
      h.span.class("dot").attr("aria-hidden", "true"),
      h.span.class("pill-text").children(`session ${name}${conversation}${where} · ${status}`)
    )
}

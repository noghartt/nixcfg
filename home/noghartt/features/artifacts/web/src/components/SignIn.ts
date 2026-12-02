// What a browser without a session sees: how to get one. The server trusts a
// browser only after it redeems a one-time login code that someone holding
// the agent token minted (`artifacts open`).
import type { Html } from "@effect/ui/html"

export const SignIn = <M>(h: Html.H<M>, slug?: string) =>
  h.section.class("empty", "sign-in").children(
    h.h1("Sign in"),
    h.p(
      "This browser is not signed in to the artifacts server. In a terminal on the machine that runs it, run:"
    ),
    h.pre.children(h.code.children(slug === undefined ? "artifacts open" : `artifacts open ${slug}`)),
    h.p.class("muted").children(
      "It opens a one-time sign-in link (valid for 2 minutes) that keeps this browser signed in for 30 days."
    )
  )

// An agent's message as Markdown (the same safe path as docs: marked +
// DOMPurify, raw HTML shown as text), in the serif the stream uses for prose.
import { Component, Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { renderMarkdown } from "../kinds/markdown.ts"

export const RenderProse = Mount.make(
  "RenderProse",
  { args: { markdown: Schema.String } },
  (node: HTMLElement, _args, changes) =>
    Effect.gen(function*() {
      yield* Stream.runForEach(changes, ({ markdown }) => Effect.sync(() => void (node.innerHTML = renderMarkdown(markdown))))
      return Component.noop
    })
)

export const Prose = <M>(h: Html.H<M>, markdown: string) =>
  h.div.class("prose").onMount(RenderProse({ markdown }))

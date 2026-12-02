// The colour theme: light by default whatever the OS says, dark by choice, or
// the system's. The preference is kept in localStorage (`artifacts.theme`) and
// applied as `data-theme` on <html>; the stylesheet does the rest. Charts, the
// one thing CSS cannot restyle, are drawn again with the resolved theme.
import { Command, Component, Subscription } from "@effect/ui"
import { Effect, Queue, Schema, Stream } from "effect"

export const ThemePreference = Schema.Literals(["light", "dark", "system"])
export type ThemePreference = typeof ThemePreference.Type

export const Theme = Schema.Literals(["light", "dark"])
export type Theme = typeof Theme.Type

export const THEME_KEY = "artifacts.theme"

/** A stored value as a preference; anything else (nothing stored, junk) is light. */
export const parsePreference = (stored: string | null | undefined): ThemePreference =>
  stored === "dark" || stored === "system" ? stored : "light"

export const resolveTheme = (preference: ThemePreference, systemDark: boolean): Theme =>
  preference === "system" ? (systemDark ? "dark" : "light") : preference

/** The theme button's cycle: Light → Dark → System → Light. */
export const nextPreference = (preference: ThemePreference): ThemePreference =>
  preference === "light" ? "dark" : preference === "dark" ? "system" : "light"

export const preferenceName: Record<ThemePreference, string> = { light: "Light", dark: "Dark", system: "System" }

/** The stored preference, read before the app mounts. */
export const storedPreference = (): ThemePreference => {
  try {
    return parsePreference(globalThis.localStorage?.getItem(THEME_KEY))
  } catch {
    return "light"
  }
}

/** Puts the preference on <html> (before mounting, and on every change). */
export const applyToDocument = (preference: ThemePreference): void => {
  document.documentElement.dataset.theme = preference
}

/** Applies a chosen preference and remembers it. */
export const ApplyTheme = Command.make("ApplyTheme", { args: { preference: ThemePreference } }, ({ preference }) =>
  Effect.sync(() => {
    applyToDocument(preference)
    try {
      localStorage.setItem(THEME_KEY, preference)
    } catch {
      // private mode: the choice lasts for this page only
    }
  }).pipe(Effect.as(Component.noop)))

/** Whether the OS asks for dark, now and on every change (only listened to for `system`). */
export const systemDark = <M>(toMessage: (dark: boolean) => M) =>
  Subscription.make(
    "system-theme",
    Stream.callback<M>(Effect.fnUntraced(function*(queue) {
      const media = globalThis.matchMedia?.("(prefers-color-scheme: dark)")
      if (media === undefined) return
      const report = () => void Queue.offerUnsafe(queue, toMessage(media.matches))
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          media.addEventListener("change", report)
          report()
        }),
        () => Effect.sync(() => media.removeEventListener("change", report))
      )
    }))
  )

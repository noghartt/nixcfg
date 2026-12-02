// @vitest-environment happy-dom
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { App, AppMessage } from "./App.ts"
import { AppRoute } from "./routes.ts"
import {
  ApplyTheme,
  applyToDocument,
  nextPreference,
  parsePreference,
  resolveTheme,
  storedPreference,
  THEME_KEY
} from "./theme.ts"

describe("theme preference", () => {
  it("is light unless dark or system was chosen; system follows the OS", () => {
    assert.strictEqual(parsePreference(null), "light")
    assert.strictEqual(parsePreference(undefined), "light")
    assert.strictEqual(parsePreference("purple"), "light")
    assert.strictEqual(parsePreference("dark"), "dark")
    assert.strictEqual(parsePreference("system"), "system")
    assert.strictEqual(resolveTheme("light", true), "light")
    assert.strictEqual(resolveTheme("dark", false), "dark")
    assert.strictEqual(resolveTheme("system", true), "dark")
    assert.strictEqual(resolveTheme("system", false), "light")
    assert.deepStrictEqual(
      [nextPreference("light"), nextPreference("dark"), nextPreference("system")],
      ["dark", "system", "light"]
    )
  })

  it.effect("is applied to <html> and remembered in localStorage", () =>
    Effect.gen(function*() {
      localStorage.removeItem(THEME_KEY)
      assert.strictEqual(storedPreference(), "light")
      applyToDocument(storedPreference())
      assert.strictEqual(document.documentElement.dataset.theme, "light")
      yield* ApplyTheme.make({ preference: "dark" }).effect
      assert.strictEqual(document.documentElement.dataset.theme, "dark")
      assert.strictEqual(localStorage.getItem(THEME_KEY), "dark")
      assert.strictEqual(storedPreference(), "dark")
      localStorage.setItem(THEME_KEY, "nonsense")
      assert.strictEqual(storedPreference(), "light")
      localStorage.removeItem(THEME_KEY)
    }))

  it.effect("story: the header button cycles Light → Dark → System → Light; System listens to the OS", () =>
    Effect.gen(function*() {
      const route = AppRoute.Index()
      const s = yield* Story.make(App, { route, initialTheme: "light" })
      assert.strictEqual(s.model.theme, "light")
      assert.isFalse(s.subscriptions.includes("system-theme"))
      s.send(AppMessage.ClickedTheme())
        .expectExact(ApplyTheme.make({ preference: "dark" }))
        .resolve(ApplyTheme, Component.noop)
      assert.strictEqual(s.model.theme, "dark")
      s.send(AppMessage.ClickedTheme())
        .expectExact(ApplyTheme.make({ preference: "system" }))
        .resolve(ApplyTheme, Component.noop)
      assert.strictEqual(s.model.theme, "system")
      assert.isTrue(s.subscriptions.includes("system-theme"))
      s.send(AppMessage.ChangedSystemTheme({ dark: true }))
      assert.isTrue(s.model.systemDark)
      s.send(AppMessage.ClickedTheme())
        .expectExact(ApplyTheme.make({ preference: "light" }))
        .resolve(ApplyTheme, Component.noop)
      assert.strictEqual(s.model.theme, "light")
      // A stored choice seeds the app (main.ts reads it before mounting).
      const stored = yield* Story.make(App, { route, initialTheme: "system" })
      assert.strictEqual(stored.model.theme, "system")
    }))
})

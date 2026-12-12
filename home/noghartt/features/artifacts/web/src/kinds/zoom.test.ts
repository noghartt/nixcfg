import { assert, describe, it } from "@effect/vitest"
import { type Box, clampView, fitScale, makeZoom, MAX_SCALE, wheelFactor, zoomAt } from "./zoom.ts"

const inline: Box = { width: 400, height: 200, left: 0, top: 0, viewWidth: 400, viewHeight: 200 }
const big: Box = { width: 400, height: 200, left: 0, top: 0, viewWidth: 1200, viewHeight: 800 }

describe("zoom math", () => {
  it("keeps the spot under the pointer when scaling", () => {
    const view = zoomAt({ scale: 1, x: 0, y: 0 }, 2, 100, 50, inline, 1)
    assert.deepStrictEqual(view, { scale: 2, x: -100, y: -50 })
    // Layer point under (100, 50) before and after: (100, 50).
    assert.strictEqual((100 - view.x) / view.scale, 100)
  })

  it("never scales an inline figure below 1 or anything past the maximum", () => {
    assert.deepStrictEqual(zoomAt({ scale: 1, x: 0, y: 0 }, 0.5, 100, 50, inline, 1), { scale: 1, x: 0, y: 0 })
    assert.strictEqual(zoomAt({ scale: 1, x: 0, y: 0 }, 100, 0, 0, inline, 1).scale, MAX_SCALE)
  })

  it("pans edge to edge, never past the content", () => {
    assert.deepStrictEqual(clampView({ scale: 2, x: 50, y: -500 }, inline), { scale: 2, x: 0, y: -200 })
  })

  it("centres content smaller than the viewport, counting the layer's own offset", () => {
    assert.deepStrictEqual(clampView({ scale: 1, x: 300, y: 0 }, { ...big, left: 20 }), { scale: 1, x: 380, y: 300 })
  })

  it("fits the layer into the window with a margin, up to 4x", () => {
    assert.strictEqual(fitScale(big), Math.min((1200 - 32) / 400, (800 - 32) / 200))
    assert.strictEqual(fitScale({ ...big, width: 10, height: 10 }), 4)
  })

  it("turns wheel deltas into gentle factors", () => {
    assert.isAbove(wheelFactor(-10, 0), 1)
    assert.isBelow(wheelFactor(10, 0), 1)
    assert.strictEqual(wheelFactor(4, 1), wheelFactor(1000, 0))
  })
})

describe("makeZoom", () => {
  const setup = () => {
    const host = document.createElement("figure")
    const controls = document.createElement("div")
    const viewport = document.createElement("div")
    const layer = document.createElement("div")
    viewport.append(layer)
    host.append(controls, viewport)
    document.body.append(host)
    let changes = 0
    const zoom = makeZoom({ host, viewport, layer, controls, noun: "diagram", onChange: () => changes++ })
    const press = (label: string) =>
      controls.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click()
    return { host, controls, viewport, layer, zoom, press, changes: () => changes }
  }

  it("adds the controls and zooms the layer from them, pins counter-scaled", () => {
    const { layer, press, viewport, zoom } = setup()
    press("Zoom in")
    assert.include(layer.style.transform, "scale(1.25)")
    assert.strictEqual(layer.style.getPropertyValue("--pin-scale"), String(1 / 1.25))
    assert.isTrue(viewport.classList.contains("zoomed"))
    press("Reset zoom")
    assert.strictEqual(layer.style.transform, "")
    assert.isFalse(viewport.classList.contains("zoomed"))
    zoom.dispose()
  })

  it("expands over the page and closes on Escape, giving back the inline width", () => {
    const { host, layer, press, zoom } = setup()
    press("Expand the diagram")
    assert.isTrue(host.classList.contains("zoom-expanded"))
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    assert.isFalse(host.classList.contains("zoom-expanded"))
    assert.strictEqual(layer.style.width, "")
    zoom.dispose()
  })

  it("zooms on Ctrl+wheel only while inline, leaving the page's scroll alone", () => {
    const { changes, viewport, zoom } = setup()
    const before = changes()
    const plain = new WheelEvent("wheel", { deltaY: -50, cancelable: true })
    viewport.dispatchEvent(plain)
    assert.isFalse(plain.defaultPrevented)
    assert.strictEqual(changes(), before)
    const pinch = new WheelEvent("wheel", { deltaY: -50, ctrlKey: true, cancelable: true })
    // happy-dom's WheelEvent drops the modifier keys.
    Object.defineProperty(pinch, "ctrlKey", { value: true })
    viewport.dispatchEvent(pinch)
    assert.isTrue(pinch.defaultPrevented)
    assert.strictEqual(changes(), before + 1)
    zoom.dispose()
  })

  it("removes its controls when disposed", () => {
    const { controls, zoom } = setup()
    zoom.dispose()
    assert.strictEqual(controls.querySelector(".zoom-controls"), null)
  })
})

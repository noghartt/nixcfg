import { assert, describe, it } from "@effect/vitest"
import { isSheet, place } from "./place.ts"

const viewport = { width: 1512, height: 900 }
const floating = { width: 320, height: 180 }
const inside = (p: { x: number; y: number }, size = floating, view = viewport, margin = 8) =>
  p.x >= margin && p.y >= margin && p.x + size.width <= view.width - margin && p.y + size.height <= view.height - margin

describe("place", () => {
  it("goes on the preferred side, centred on the anchor", () => {
    const p = place({ anchor: { x: 600, y: 300, width: 100, height: 20 }, floating, viewport, side: "bottom" })
    assert.deepStrictEqual(p, { x: 490, y: 328, side: "bottom" })
    const top = place({ anchor: { x: 600, y: 300, width: 100, height: 20 }, floating, viewport, side: "top" })
    assert.deepStrictEqual(top, { x: 490, y: 112, side: "top" })
  })

  it("flips when the preferred side has no room", () => {
    const nearBottom = place({ anchor: { x: 600, y: 820, width: 100, height: 20 }, floating, viewport, side: "bottom" })
    assert.strictEqual(nearBottom.side, "top")
    assert.isTrue(inside(nearBottom))
    const nearTop = place({ anchor: { x: 600, y: 20, width: 100, height: 20 }, floating, viewport, side: "top" })
    assert.strictEqual(nearTop.side, "bottom")
    assert.isTrue(inside(nearTop))
  })

  it("shifts along the edge near the left and right sides (the clipped composer)", () => {
    const left = place({ anchor: { x: 2, y: 300, width: 40, height: 20 }, floating, viewport })
    assert.strictEqual(left.x, 8)
    const right = place({ anchor: { x: 1490, y: 300, width: 20, height: 20 }, floating, viewport })
    assert.strictEqual(right.x, 1512 - 8 - 320)
    assert.isTrue(inside(left) && inside(right))
  })

  it("stays inside the artifact panel when it fits there", () => {
    const boundary = { x: 460, y: 60, width: 1040, height: 830 }
    const p = place({ anchor: { x: 470, y: 300, width: 30, height: 20 }, floating, viewport, boundary })
    assert.strictEqual(p.x, 468)
    const narrowPanel = { x: 1300, y: 60, width: 200, height: 830 }
    const q = place({ anchor: { x: 1310, y: 300, width: 30, height: 20 }, floating, viewport, boundary: narrowPanel })
    assert.isTrue(inside(q))
  })

  it("is always fully inside the viewport, even with no room anywhere or an anchor off screen", () => {
    const tiny = { width: 390, height: 300 }
    const cramped = place({ anchor: { x: 100, y: 140, width: 50, height: 20 }, floating: { width: 360, height: 250 }, viewport: tiny })
    assert.isTrue(inside(cramped, { width: 360, height: 250 }, tiny))
    const gone = place({ anchor: { x: -500, y: 4000, width: 10, height: 10 }, floating, viewport })
    assert.isTrue(inside(gone))
  })

  it("is a bottom sheet under 700 px", () => {
    assert.isTrue(isSheet(390))
    assert.isTrue(isSheet(699))
    assert.isFalse(isSheet(700))
    assert.isFalse(isSheet(1512))
  })
})

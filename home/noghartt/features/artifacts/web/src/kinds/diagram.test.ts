import { assert, describe, it } from "@effect/vitest"
import { diagramHit, diagramPin, edgeIds, findDiagramElement, markDiagram } from "./diagram.ts"

// The shape of Pele's output: nodes, edges and clusters carry their ids.
const drawing = (edgeId = "L_web_app_api_0") => {
  const canvas = document.createElement("div")
  canvas.innerHTML = `<svg>
    <g class="pele-cluster" data-id="Back"><rect/><text class="pele-cluster-label">Backend</text></g>
    <g class="pele-edge" data-id="${edgeId}"><path/><path class="pele-marker"/></g>
    <g class="pele-node" data-id="web_app"><rect/><text class="pele-label">Web</text></g>
    <g class="pele-node" data-id="api"><rect/><text class="pele-label">API</text></g>
  </svg>`
  return canvas
}

describe("diagram anchors", () => {
  it("splits an edge's Pele id into its ends, even when ids hold underscores", () => {
    assert.deepStrictEqual(edgeIds("L_web_app_api_0", ["web_app", "api"]), ["web_app", "api"])
    assert.isUndefined(edgeIds("L_x_y_0", ["web_app", "api"]))
    assert.isUndefined(edgeIds("A", ["A"]))
  })

  it("records an edge's ends, so the agent can find it in the source", () => {
    const canvas = drawing()
    const { anchor, label } = diagramHit(canvas, canvas.querySelector(".pele-edge")!, { x: 0.5, y: 0.5 })
    assert.deepStrictEqual(anchor, {
      element: "edge",
      point: { x: 0.5, y: 0.5 },
      nodeId: "L_web_app_api_0",
      label: "Web → API",
      from: "web_app",
      to: "api"
    })
    assert.strictEqual(label, "Edge 'Web → API'")
  })

  it("finds the element again by id, an edge by its ends when its id moved", () => {
    const canvas = drawing("L_web_app_api_1")
    assert.strictEqual(findDiagramElement(canvas, { element: "node", nodeId: "api" })?.getAttribute("data-id"), "api")
    assert.strictEqual(findDiagramElement(canvas, { element: "cluster", nodeId: "Back" })?.getAttribute("data-id"), "Back")
    // A node and a group may share an id; the element type keeps them apart.
    assert.isUndefined(findDiagramElement(canvas, { element: "cluster", nodeId: "api" }))
    assert.strictEqual(
      findDiagramElement(canvas, { element: "edge", nodeId: "L_web_app_api_0", from: "web_app", to: "api" })?.getAttribute("data-id"),
      "L_web_app_api_1"
    )
    assert.isUndefined(findDiagramElement(canvas, { element: "edge", nodeId: "L_web_app_api_0" }))
    assert.isUndefined(findDiagramElement(canvas, {}))
  })

  it("outlines the commented elements, the active one strongest, and clears old outlines", () => {
    const canvas = drawing()
    markDiagram(canvas, [{ id: "th_1", anchor: { nodeId: "api" } }, { id: "th_2", anchor: { element: "cluster", nodeId: "Back" } }], "th_2")
    const api = canvas.querySelector(`[data-id="api"]`)!
    const back = canvas.querySelector(`[data-id="Back"]`)!
    assert.isTrue(api.classList.contains("diagram-mark"))
    assert.isFalse(api.classList.contains("diagram-mark-active"))
    assert.isTrue(back.classList.contains("diagram-mark-active"))
    markDiagram(canvas, [], null)
    assert.strictEqual(canvas.querySelectorAll(".diagram-mark").length, 0)
  })

  it("keeps a pin at its point, flagging an element this version no longer has", () => {
    const canvas = drawing()
    const point = { x: 0.3, y: 0.4 }
    assert.deepStrictEqual(diagramPin(canvas, canvas, { nodeId: "api", point }), { point, missing: false })
    assert.deepStrictEqual(diagramPin(canvas, canvas, { nodeId: "gone", point }), { point, missing: true })
    assert.deepStrictEqual(diagramPin(canvas, canvas, { point }), { point, missing: false })
  })
})

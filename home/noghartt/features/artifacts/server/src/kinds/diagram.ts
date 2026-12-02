// `diagram`: Mermaid syntax in diagram.mmd, drawn by Pele in the browser;
// comments anchor to the node, edge or cluster under the click when there is
// one, else a point.
import { canonicalFile, DiagramAnchor } from "../../../shared/src/Anchors.ts"
import { clip, type Kind, percent, renameLone } from "./types.ts"

const canonical = canonicalFile.diagram

const words = { node: "node", edge: "edge", cluster: "group" } as const

/** `the node 'Auth service'`, `the edge 'Web → Auth service'`, `the group 'Backend'`, or a point. */
export const describeDiagramAnchor = (anchor: DiagramAnchor): string => {
  const name = anchor.label ?? anchor.nodeId
  return name !== undefined && name.trim() !== ""
    ? `the ${words[anchor.element ?? "node"]} '${clip(name, 80)}'`
    : `a point at ${percent(anchor.point.x)},${percent(anchor.point.y)} of the diagram`
}

export const diagram: Kind<DiagramAnchor> = {
  name: "diagram",
  canonical,
  anchor: DiagramAnchor,
  normalize: (files) => renameLone(files, canonical, [".mmd", ".mermaid"]),
  validate: (files) => {
    const source = files[canonical]
    if (source === undefined) return `a diagram needs ${canonical} (or a single .mmd file)`
    return source.trim() === "" ? `${canonical} is empty` : undefined
  },
  read: (files) => files.get(canonical) ?? "",
  describe: describeDiagramAnchor,
  quote: (anchor) => clip(anchor.label ?? anchor.nodeId ?? "", 300)
}

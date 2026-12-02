// `diagram`: Mermaid syntax in diagram.mmd, drawn by Pele in the browser;
// comments anchor to the node, edge or cluster under the click when there is
// one, else a point.
import { canonicalFile, DiagramAnchor } from "../../../shared/src/Anchors.ts"
import { clip, type Kind, percent, renameLone } from "./types.ts"

const canonical = canonicalFile.diagram

const words = { node: "node", edge: "edge", cluster: "group" } as const

const elementPhrase = (anchor: DiagramAnchor): string | undefined => {
  const name = anchor.label ?? anchor.nodeId
  return name !== undefined && name.trim() !== "" ? `the ${words[anchor.element ?? "node"]} '${clip(name, 80)}'` : undefined
}

/** `the node 'Auth service'`, `the edge 'Web → Auth service'`, `the group 'Backend'`, or a point. */
export const describeDiagramAnchor = (anchor: DiagramAnchor): string =>
  elementPhrase(anchor) ?? `a point at ${percent(anchor.point.x)},${percent(anchor.point.y)} of the diagram`

/** The same spot inside a doc's embedded diagram: `the node 'Auth service'`, or `a point at 40%,62%`. */
export const diagramPhrase = (anchor: DiagramAnchor): string =>
  elementPhrase(anchor) ?? `a point at ${percent(anchor.point.x)},${percent(anchor.point.y)}`

export const diagramQuote = (anchor: DiagramAnchor): string => clip(anchor.label ?? anchor.nodeId ?? "", 300)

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
  quote: diagramQuote
}

---
name: artifacts
description: How to write artifacts for the self-hosted artifacts server - Markdown docs with ```mermaid and ```vega-lite figures, dashboard docs (layout dashboard, {.wide} cards), standalone Mermaid diagrams and Vega-Lite charts, and the server's rules for them. Read before publishing a doc with figures, a dashboard, a diagram or a chart with the artifact tool or `artifacts publish`.
---

# Writing artifacts

Kinds and their files (publish infers the kind from the file; pass `kind` to override):

| Kind | File | Holds |
| --- | --- | --- |
| `doc` | `.md`, sent as `index.md` | GFM Markdown with frontmatter; may embed figures and use the dashboard layout |
| `diagram` | `.mmd` or `.mermaid`, sent as `diagram.mmd` | one Mermaid diagram |
| `chart` | `.vl.json`, sent as `chart.vl.json` | one Vega-Lite spec |

A directory publishes its text files (no hidden entries, symlinks, dependency trees or binaries). A new version keeps
the artifact's kind.

Footnotes: `[^label]` cites a `[^label]: text` definition (indented lines after it continue it), and the two link to
each other. Unlike GFM, a definition renders where it is written, so a reading list keeps its headings; a `[^label]`
without a definition stays plain text.

To present results, prefer one doc mixing prose, charts and diagrams (a dashboard, below) over many separate diagram or
chart artifacts. Standalone `.mmd` and `.vl.json` still work for a single figure.

## Figures in a doc

A fenced block whose info string's first word is exactly `mermaid` or `vega-lite` (lower case) is drawn as a figure at
the content's full width; any other fence stays code.

- ```` ```mermaid ````: drawn by Pele, which renders every Mermaid diagram type (flowchart, sequence, class, state, ER,
  gantt, ...). The server does not check Mermaid: a block that fails to parse shows Pele's error in its place while the
  rest of the doc renders, so check the syntax before publishing.
- ```` ```vega-lite ````: a Vega-Lite JSON spec with inline data only:
  - data in `data.values` (or `datasets`); never `data.url`, in any data source, layer or lookup;
  - no `usermeta.embedOptions`, no Vega `marks` or `signals`, no non-Vega-Lite `$schema`;
  - omit `width` on a single view (`mark` or `layer`) to fill the column.

  The server refuses a version with a bad block and names its line; fix that block and publish again.

Figure labels and sources are not part of the doc's text, so keep the point of a figure in the prose too.

## Dashboards

`layout: dashboard` in the frontmatter draws a doc as a grid of cards:

````markdown
---
layout: dashboard
---

# Title

Header text: everything before the first ## section.

## A card

Prose, a list, a table or a figure.

## A full-width card {.wide}

```vega-lite
{"data": {"values": [{"x": "a", "y": 3}, {"x": "b", "y": 5}]}, "mark": "bar",
 "encoding": {"x": {"field": "x", "type": "nominal"}, "y": {"field": "y", "type": "quantitative"}}}
```
````

- The H1 and the text before the first `##` are the header; each `##` section is a card (one column on narrow
  screens, two or three on wide ones).
- End a `##` heading with ` {.wide}` for a card spanning the full row; give one to every card holding a figure or a
  wide table. The marker is not part of the title.
- Without the frontmatter key the same doc renders as a plain page, with the same comment anchors.

## Comments on figures

Reviewers can comment on text, a whole block, or a node, edge or group of a Mermaid figure, or a mark of a chart; the
`[artifact …]` message says where. Keep Mermaid node ids stable across versions, so comments stay on their nodes.

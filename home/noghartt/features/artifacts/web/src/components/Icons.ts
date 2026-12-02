// Small stroke icons, drawn inline (no icon font, nothing remote). Decorative:
// every control that shows one also has a text label or an aria-label.
import type { Html } from "@effect/ui/html"

const paths = {
  send: ["M12 19V5", "M5 12l7-7 7 7"],
  bolt: ["M13 3L4 14h7l-1 7 9-11h-7l1-7z"],
  comment: ["M21 12a8 8 0 0 1-11.6 7.1L4 20l1.2-4.6A8 8 0 1 1 21 12z"],
  link: ["M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7", "M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"],
  download: ["M12 4v12", "M6 11l6 6 6-6", "M5 20h14"],
  close: ["M6 6l12 12", "M18 6L6 18"],
  left: ["M15 6l-6 6 6 6"],
  right: ["M9 6l6 6-6 6"],
  chat: ["M4 5h16v11H8l-4 4z"],
  sidebar: ["M4 5h16v14H4z", "M10 5v14"],
  sun: ["M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z", "M12 2v2", "M12 20v2", "M4.9 4.9l1.4 1.4", "M17.7 17.7l1.4 1.4", "M2 12h2", "M20 12h2", "M4.9 19.1l1.4-1.4", "M17.7 6.3l1.4-1.4"],
  moon: ["M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"],
  monitor: ["M3 5h18v12H3z", "M8 21h8", "M12 17v4"],
  quote: ["M7 7h4v4H7c0 3 1 4 3 5", "M14 7h4v4h-4c0 3 1 4 3 5"]
} as const

export type IconName = keyof typeof paths

export const Icon = <M>(h: Html.H<M>, name: IconName) =>
  h.svg
    .class("icon")
    .attrs({
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true"
    })
    .children(paths[name].map((d) => h.path.attr("d", d)))

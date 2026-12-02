import { assert, describe, it } from "@effect/vitest"
import { findQuote, quoteAnchor } from "./textQuote.ts"

const text = "Q3 planIntroRevenue grows 40% this quarter.RisksRevenue grows 40% only if churn holds."
const headings = [
  { level: 1, text: "Q3 plan", offset: 0 },
  { level: 2, text: "Intro", offset: 7 },
  { level: 2, text: "Risks", offset: 43 }
]

describe("TextQuote anchors", () => {
  it("records the quote, 32 characters of context and the heading path", () => {
    const start = text.lastIndexOf("Revenue")
    const anchor = quoteAnchor(text, start, start + "Revenue grows 40%".length, headings)
    assert.deepStrictEqual(anchor, {
      type: "text",
      exact: "Revenue grows 40%",
      prefix: text.slice(start - 32, start),
      suffix: " only if churn holds.",
      headingPath: ["Q3 plan", "Risks"]
    })
    assert.isUndefined(quoteAnchor(text, 3, 3, headings))
  })

  it("finds the occurrence whose context matches, after edits elsewhere", () => {
    const start = text.lastIndexOf("Revenue")
    const anchor = quoteAnchor(text, start, start + 17, headings)!
    const edited = `Preface. ${text}`
    assert.deepStrictEqual(findQuote(edited, anchor), [start + 9, start + 9 + 17])
    const first = quoteAnchor(text, text.indexOf("Revenue"), text.indexOf("Revenue") + 17, headings)!
    assert.deepStrictEqual(findQuote(text, first), [text.indexOf("Revenue"), text.indexOf("Revenue") + 17])
    assert.isUndefined(findQuote("nothing here", anchor))
  })
})

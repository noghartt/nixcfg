// Research tools: the pure pieces of src/research.ts. No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { test } from "node:test";
import { arxivFullText, numbersMissingFromQuote, openalexUrl, quoteCoverage } from "./research.ts";

test("openalexUrl sends api_key only when a key is set", () => {
	const keyless = new URL(openalexUrl('crdt "local-first"', 8));
	assert.equal(keyless.host, "api.openalex.org");
	assert.equal(keyless.pathname, "/works");
	assert.equal(keyless.searchParams.get("search"), 'crdt "local-first"');
	assert.equal(keyless.searchParams.get("per-page"), "8");
	assert.equal(keyless.searchParams.has("api_key"), false);

	const keyed = new URL(openalexUrl("crdt", 3, "k&y=1"));
	assert.equal(keyed.searchParams.get("api_key"), "k&y=1", "the key is encoded, not spliced into the query");
	assert.equal(keyed.searchParams.get("per-page"), "3");
});

test("openalexUrl walks the citation graph: cites: forward, references: backward, most cited first", () => {
	const forward = new URL(openalexUrl("cites:W2741809807", 5));
	assert.equal(forward.searchParams.get("filter"), "cites:W2741809807");
	assert.equal(forward.searchParams.get("sort"), "cited_by_count:desc");
	assert.equal(forward.searchParams.has("search"), false);

	const backward = new URL(openalexUrl("references: https://openalex.org/w123", 5));
	assert.equal(backward.searchParams.get("filter"), "cited_by:W123");

	assert.equal(new URL(openalexUrl("cites of CRDTs", 5)).searchParams.get("search"), "cites of CRDTs", "not an id: a plain search");
});

test("arxivFullText turns an abstract URL into the HTML full text", () => {
	assert.equal(arxivFullText("http://arxiv.org/abs/2509.13312v2"), "https://arxiv.org/html/2509.13312v2");
	assert.equal(arxivFullText("https://example.org/paper"), "https://example.org/paper");
});

test("numbersMissingFromQuote lists the claim's numbers its quote lacks, ignoring thousands separators", () => {
	const quote = "Token usage explains 80% of the variance across 1,642 traces.";
	assert.deepEqual(numbersMissingFromQuote("Token usage explains 80% of variance over 1642 traces", quote), []);
	assert.deepEqual(numbersMissingFromQuote("Multi-agent beat single-agent by 90.2%; tokens explain 80%", quote), ["90.2"]);
});

test("quoteCoverage scores verbatim quotes high and invented ones low", () => {
	const page = "Token usage by itself explains 80% of the variance, with the number of tool calls and the model choice.";
	assert.equal(quoteCoverage("Token usage by itself explains 80% of the variance", page), 1);
	assert.ok(quoteCoverage("Multi-agent systems always beat single agents on every benchmark", page) < 0.2);
});

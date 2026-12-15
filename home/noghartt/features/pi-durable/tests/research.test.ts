// Research tools: the pure pieces of src/research.ts. No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { test } from "node:test";
import { openalexUrl, quoteCoverage } from "./research.ts";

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

test("quoteCoverage scores verbatim quotes high and invented ones low", () => {
	const page = "Token usage by itself explains 80% of the variance, with the number of tool calls and the model choice.";
	assert.equal(quoteCoverage("Token usage by itself explains 80% of the variance", page), 1);
	assert.ok(quoteCoverage("Multi-agent systems always beat single agents on every benchmark", page) < 0.2);
});

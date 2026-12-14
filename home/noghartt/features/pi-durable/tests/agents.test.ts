// Answer contracts: every agent but `general` (a copy of main, whose task defines its answer) says what its final
// answer contains, since an answer that comes back vague or misread is where delegation usually fails. Covers the
// built-in agents and the agent files the feature ships (`agents/`, linked beside the tests by package.nix).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-durable-agents-agent-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const { Agents, DEFAULT_AGENT } = await import("./agents.ts");

/** Wording the agents use to define their final answer. */
const CONTRACT = /\b(Answer with|final (answer|message)|Finish with|End with|answer follows)\b/iu;

test("every agent but general defines its final answer; general's description says its task does", () => {
	const shipped = join(dirname(fileURLToPath(import.meta.url)), "agents");
	assert.ok(existsSync(shipped), `the shipped agents are linked at ${shipped}`);
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-agents-cwd-"));
	// The shipped files load as the user's agents, over the built-ins of the same name.
	const agents = new Agents({ agentDir: dirname(shipped), cwd, trusted: false }, undefined as never);
	assert.deepEqual(agents.diagnostics, []);
	const files = readdirSync(shipped).filter((file) => file.endsWith(".md"));
	assert.ok(files.length > 5);
	for (const agent of agents.all) {
		if (agent.name === DEFAULT_AGENT) continue;
		assert.match(agent.instructions, CONTRACT, `${agent.name} (${agent.source}) says what its answer contains`);
	}
	assert.match(agents.get("worker").instructions, /branch and its new commits \(short SHA and title\)/u);
	assert.match(agents.get(DEFAULT_AGENT).description, /its task says what to answer/u);
});

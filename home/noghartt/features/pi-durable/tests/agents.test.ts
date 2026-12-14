// Answer contracts: every agent but `general` (a copy of main, whose task defines its answer) says what its final
// answer contains, since an answer that comes back vague or misread is where delegation usually fails. Checks the
// built-in agents on their own (the shipped `explore` file shadows the built-in one) and then the agent files the
// feature ships (`agents/`, linked beside the tests by package.nix). Also the skills it ships (`skills/`, linked the
// same way): default.nix links every directory there into the agent dir, so each must be a skill Pi can load.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-durable-agents-agent-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const { Agents, DEFAULT_AGENT } = await import("./agents.ts");
const { parseFrontmatter } = await import("#pi/index.js");

/** How the agents open the sentence that defines their final answer: at the start of a sentence or line. */
const CONTRACT = /(?:^|\n|\. )(?:Answer with|Your final (?:answer|message) (?:is|follows)|Finish with|End with)\b/u;

const cwd = mkdtempSync(join(tmpdir(), "pi-durable-agents-cwd-"));

function checkContracts(agents: InstanceType<typeof Agents>, expected: number): void {
	const checked = agents.all.filter((agent) => agent.name !== DEFAULT_AGENT);
	assert.ok(checked.length >= expected, `${checked.length} agents`);
	for (const agent of checked) {
		assert.match(agent.instructions, CONTRACT, `${agent.name} (${agent.source}) says what its answer contains`);
	}
}

test("every built-in agent but general defines its final answer; general's description says its task does", () => {
	const builtIn = new Agents({ agentDir: AGENT_DIR, cwd, trusted: false }, undefined as never);
	assert.ok(builtIn.all.every((agent) => agent.source === "built-in"));
	checkContracts(builtIn, 3);
	assert.match(builtIn.get("explore").instructions, /Answer with the facts found/u, "the built-in explore itself");
	assert.match(builtIn.get("worker").instructions, /branch and its new commits \(short SHA and title\)/u);
	assert.equal(builtIn.get(DEFAULT_AGENT).instructions, "");
	assert.match(builtIn.get(DEFAULT_AGENT).description, /its task says what to answer/u);
});

test("every shipped agent file defines its final answer", () => {
	const shipped = join(dirname(fileURLToPath(import.meta.url)), "agents");
	assert.ok(existsSync(shipped), `the shipped agents are linked at ${shipped}`);
	// The shipped files load as the user's agents, over the built-ins of the same name.
	const agents = new Agents({ agentDir: dirname(shipped), cwd, trusted: false }, undefined as never);
	assert.deepEqual(agents.diagnostics, []);
	const files = readdirSync(shipped).filter((file) => file.endsWith(".md"));
	assert.ok(files.length > 5);
	for (const file of files) assert.ok(agents.all.some((agent) => agent.source.endsWith(`/${file}`)), `${file} loaded`);
	checkContracts(agents, files.length);
});

test("every shipped skill is a SKILL.md named after its directory, with a description; artifacts is one", () => {
	const shipped = join(dirname(fileURLToPath(import.meta.url)), "skills");
	assert.ok(existsSync(shipped), `the shipped skills are linked at ${shipped}`);
	const names = readdirSync(shipped, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
	assert.ok(names.includes("research") && names.includes("artifacts"), names.join(", "));
	for (const name of names) {
		const { frontmatter, body } = parseFrontmatter(readFileSync(join(shipped, name, "SKILL.md"), "utf-8")) as {
			frontmatter: Record<string, unknown>;
			body: string;
		};
		assert.equal(frontmatter.name, name, `${name}: its name is its directory's`);
		assert.ok(typeof frontmatter.description === "string" && frontmatter.description.length > 40, `${name} has a description`);
		assert.ok(body.trim().length > 0, `${name} has a body`);
	}
	// The authoring syntax the always-on artifacts section no longer carries.
	const artifacts = readFileSync(join(shipped, "artifacts", "SKILL.md"), "utf-8");
	for (const needed of ["```mermaid", "```vega-lite", "data.values", "data.url", "usermeta.embedOptions", "layout: dashboard", "{.wide}"]) {
		assert.ok(artifacts.includes(needed), `the artifacts skill covers ${needed}`);
	}
});

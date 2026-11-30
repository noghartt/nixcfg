// Session code mode (src/codemode.ts): on by default with `models.*`, off through pi's `defaultTools` (global and
// trusted project settings merged as pi merges them) or PI_DURABLE_CODEMODE=0; `codemode.inlineBudget` passed through;
// installed and removed in a registry as the setting changes; and a Harness turn where a script, with no MCP server at
// all, calls an ordinary tool and runs two calls in parallel.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { SettingsManager } from "#pi/core/settings-manager.js";
import { CODEMODE_ENV, defaultToolsSelectCodemode, readCodemodeSetting, SessionCodemode } from "./codemode.ts";

const context = BACKGROUND_CONTEXT;

test("defaultTools: unset keeps code mode; plain lists keep it only by name; +/- entries apply in order", () => {
	assert.equal(defaultToolsSelectCodemode(undefined), true);
	assert.equal(defaultToolsSelectCodemode(["-codemode"]), false);
	assert.equal(defaultToolsSelectCodemode(["+grep"]), true, "adding another tool is no opt-out");
	assert.equal(defaultToolsSelectCodemode(["+codemode"]), true);
	assert.equal(defaultToolsSelectCodemode(["read", "bash"]), false, "a plain list replaces the selection");
	assert.equal(defaultToolsSelectCodemode(["read", "codemode"]), true);
	assert.equal(defaultToolsSelectCodemode([]), false, "an empty list selects nothing, as in pi");
	assert.equal(defaultToolsSelectCodemode(["-codemode", "+codemode"]), true);
	assert.equal(defaultToolsSelectCodemode(["read", "+codemode"]), true);
	assert.equal(defaultToolsSelectCodemode("codemode"), false, "a malformed value is an empty list");
});

test("the setting: environment first, then defaultTools merged from global and trusted project settings; inlineBudget", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-durable-codemode-agent-"));
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-codemode-project-"));
	mkdirSync(join(cwd, ".pi"));
	const settings = (global: object, project: object, projectTrusted: boolean) => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(global));
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(project));
		return SettingsManager.create(cwd, agentDir, { projectTrusted });
	};
	assert.deepEqual(readCodemodeSetting(settings({}, {}, true), {}), { enabled: true });
	assert.deepEqual(readCodemodeSetting(settings({}, {}, true), { [CODEMODE_ENV]: "0" }), {
		enabled: false,
		disabledBy: `${CODEMODE_ENV}=0`,
	});
	assert.equal(readCodemodeSetting(settings({}, {}, true), { [CODEMODE_ENV]: "1" }).enabled, true);
	const off = readCodemodeSetting(settings({ defaultTools: ["-codemode"] }, {}, true), {});
	assert.deepEqual(off, { enabled: false, disabledBy: "the defaultTools setting" });
	assert.equal(readCodemodeSetting(settings({ defaultTools: ["-codemode"] }, { defaultTools: ["+codemode"] }, true), {}).enabled, true);
	assert.equal(
		readCodemodeSetting(settings({ defaultTools: ["-codemode"] }, { defaultTools: ["+codemode"] }, false), {}).enabled,
		false,
		"an untrusted project's settings are not read",
	);
	assert.equal(readCodemodeSetting(settings({}, { defaultTools: ["read", "bash"] }, true), {}).enabled, false);
	assert.deepEqual(readCodemodeSetting(settings({ codemode: { inlineBudget: 500 } }, {}, true), {}), { enabled: true, inlineBudget: 500 });
	assert.deepEqual(readCodemodeSetting(settings({ codemode: { inlineBudget: -1 } }, {}, true), {}), { enabled: true });
});

/** A tool scripts call: answers with what it was given. */
const ECHO = defineExtension({
	name: "echo",
	tools: [
		defineTool({
			name: "shout",
			description: "Answers with the text, upper-cased.",
			parameters: obj({ text: str() }),
			execute: async (args) => ({ output: [{ type: "text", text: args.text.toUpperCase() }] }),
		}),
	],
});

test("installed with models and no MCP, removed and put back as the setting changes; a script calls tools in parallel", async () => {
	const registry = createRegistry();
	registry.install(ECHO);
	let setting: { enabled: boolean; inlineBudget?: number } = { enabled: true };
	const codemode = new SessionCodemode(registry, () => setting);
	const names = () => registry.snapshot().tools().map((entry) => entry.tool.name);
	try {
		assert.equal(registry.snapshot().extension("codemode"), undefined, "nothing before apply()");
		codemode.apply();
		assert.ok(codemode.active);
		assert.ok(names().includes("codemode"));
		assert.ok(names().includes("pi.codemode.models.classify"), "models on");
		const installed = registry.snapshot().extension("codemode");
		codemode.apply();
		assert.equal(registry.snapshot().extension("codemode"), installed, "unchanged: not installed again");
		setting = { enabled: true, inlineBudget: 0 };
		codemode.apply();
		assert.notEqual(registry.snapshot().extension("codemode"), installed, "a new budget: installed again");
		setting = { enabled: false };
		codemode.apply();
		assert.equal(codemode.active, false);
		assert.ok(!names().includes("codemode"));
		assert.ok(!names().some((name) => name.startsWith("pi.codemode.")));
		assert.equal(codemode.forMcp().tools?.length, 1, "MCP's has no model tools");
		setting = { enabled: true };
		codemode.apply();

		const directory = mkdtempSync(join(tmpdir(), "pi-durable-codemode-"));
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const code = [
			"const [a, b] = await Promise.all([tools.shout({ text: 'one' }), tools.shout({ text: 'two' })]);",
			"return a + '+' + b;",
		].join("\n");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "s.sqlite")), { models, registry }, context);
		try {
			const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
			harness.resume();
			await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
			const results = (await root.entries({}, 50, undefined, context)).items
				.filter((entry) => entry.kind === "pi.tool-result")
				.map((entry) => JSON.stringify(entry.model));
			assert.match(results.join("\n"), /Script completed/u, results.join("\n"));
			assert.match(results.join("\n"), /ONE\+TWO/u);
		} finally {
			await harness.close(context);
		}
	} finally {
		await codemode.close();
	}
});

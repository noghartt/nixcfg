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
import { CODEMODE_ENV, DECLARED_NOTE, defaultToolsSelectCodemode, listedInCodemode, readCodemodeSetting, SessionCodemode } from "./codemode.ts";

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

/** A Harness turn on a kit of tools: the first request's messages and the script's results, `modelTools` as given. */
async function listingRun(modelTools?: { remove: string[] }) {
	const tool = (name: string, extra: object = {}) =>
		defineTool({
			name,
			description: `The ${name} tool.`,
			parameters: obj({ text: str() }),
			...extra,
			execute: async (args: { text: string }) => ({ output: [{ type: "text", text: `${name}:${args.text}` }] }),
		});
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "kit",
			tools: [
				tool("shout"),
				tool("shaped", { structuredOutputSchema: { type: "object", properties: { n: { type: "number" } } } }),
				tool("lookup"),
				tool("research_note"),
				tool("helper", { callers: ["tools"] }),
			],
		}),
	);
	const codemode = new SessionCodemode(registry, () => ({ enabled: true }));
	codemode.apply();
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-codemode-listing-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const prompts: string[] = [];
	const code = [
		"const called = [await tools.lookup({ text: 'a' }), await tools.research_note({ text: 'b' }), await tools.shout({ text: 'c' })].join(' ');",
		"const found = (await searchTools('lookup')).map((t) => t.name).join(',');",
		"const all = ALL_TOOLS.map((t) => t.name).join(',');",
		"return `called=${called} found=${found} all=${all}`;",
	].join("\n");
	faux.setResponses([
		(input) => {
			prompts.push(JSON.stringify(input.messages));
			return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
		},
		fauxAssistantMessage("done"),
	]);
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "s.sqlite")), { models, registry }, context);
	try {
		const agent = { cwd: directory, model: { provider: "faux", modelId: "faux-1" }, ...(modelTools === undefined ? {} : { modelTools: { remove: registry.snapshot().tools().map((entry) => entry.tool).filter((tool) => modelTools.remove.includes(tool.name)) } }) };
		const root = await harness.root(context, { agent });
		harness.resume();
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const results = (await root.entries({}, 50, undefined, context)).items
			.filter((entry) => entry.kind === "pi.tool-result")
			.map((entry) => JSON.stringify(entry.model))
			.join("\n");
		return { prompt: prompts[0]!, results };
	} finally {
		await harness.close(context);
		await codemode.close();
	}
}

test("the codemode listing leaves out tools declared to the model (bar structured ones) and occasional tools; scripts still call and find them", async () => {
	const { prompt, results } = await listingRun();
	assert.match(prompt, /### `helper`/u, "callable but not declared: listed");
	assert.match(prompt, /### `shaped`/u, "declared, but a script gets an object back: listed");
	assert.doesNotMatch(prompt, /### `shout`/u, "declared to the model: not listed again");
	assert.doesNotMatch(prompt, /### `lookup`|### `research_note`/u, "occasional: found with searchTools()");
	assert.match(prompt, /Your directly declared tools are callable too/u);
	assert.match(results, /called=lookup:a research_note:b shout:c/u, results);
	assert.match(results, /found=[^ ]*\blookup\b/u, "searchTools finds an unlisted tool");
	assert.match(results, /all=[^ ]*\bshout\b[^ ]*\blookup\b[^ ]*\bresearch_note\b/u, "ALL_TOOLS has every callable tool");
});

test("a tool a modelTools filter leaves undeclared is listed, since the model sees it nowhere else", async () => {
	const { prompt, results } = await listingRun({ remove: ["shout"] });
	assert.match(prompt, /### `shout`/u);
	assert.match(results, /called=lookup:a research_note:b shout:c/u, results);
});

test("a listing the narrowing leaves empty still says the declared tools are callable", async () => {
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "kit",
			tools: [
				defineTool({
					name: "shout",
					description: "Shouts.",
					parameters: obj({ text: str() }),
					execute: async () => ({ output: [{ type: "text", text: "" }] }),
				}),
			],
		}),
	);
	const codemode = new SessionCodemode(registry, () => ({ enabled: true }));
	codemode.apply();
	const section = registry.snapshot().extension("codemode")!.sections!.find((s) => s.key === "codemode")!;
	const shout = registry.snapshot().tools().find((entry) => entry.tool.name === "shout")!.tool;
	const text = await section.render({ agent: { tools: [shout], callable: [shout], extensions: [] } } as never, context);
	assert.equal(text, `Tools scripts can call (\`await tools.<name>(args)\`):\n${DECLARED_NOTE}`);
	assert.equal(await section.render({ agent: { tools: [], callable: [], extensions: [] } } as never, context), undefined);
	await codemode.close();
});

test("listedInCodemode keeps the rest; codemode.inlineBudget still bounds what is listed", async () => {
	const named = (name: string) => ({ name, description: `The ${name} tool.`, parameters: { type: "object", properties: {} } }) as never;
	const [shout, note, helper] = [named("shout"), named("research_note"), named("helper")];
	assert.deepEqual(
		listedInCodemode({ tools: [shout], callable: [shout, note, helper] }).map((tool) => (tool as { name: string }).name),
		["helper"],
	);
	const render = async (inlineBudget?: number) => {
		const registry = createRegistry();
		const codemode = new SessionCodemode(registry, () => ({ enabled: true, ...(inlineBudget === undefined ? {} : { inlineBudget }) }));
		codemode.apply();
		const section = registry.snapshot().extension("codemode")!.sections!.find((s) => s.key === "codemode")!;
		const agent = { tools: [shout], callable: [shout, note, helper], extensions: [] };
		return section.render({ agent } as never, context);
	};
	assert.match((await render()) ?? "", /### `helper`/u);
	const none = (await render(0)) ?? "";
	assert.doesNotMatch(none, /### `helper`/u, "a budget of 0 lists nothing");
	assert.match(none, /Some tools are not listed/u);
});

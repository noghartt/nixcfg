// Profiles (capability sets) and agents (personas): parsing profile YAML and agent frontmatter, extends and
// inheritance, glob matching, narrowing and intersection (a subagent never has more than its parent), the session
// command exemption, the /profiles and /agents parsers; then through a Harness with a scripted faux model: a subagent
// whose agent narrows its tools is offered only those and keeps conversations/sessions, a call outside the profile is
// refused, the skills section follows the profile, a switch asked for mid-turn waits for the run's end and writes its
// entry; and through openDurable: --profile, a refused skill command, /profiles use, and --agent.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep, type Message } from "@earendil-works/pi-ai";
import { AgentDoc, createRegistry, defineExtension, defineTool, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj } from "@earendil-works/pi-schema";

// Before anything reads it: this file's sessions, skills and profiles stay in a dir of its own.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-durable-profiles-agent-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;

const { Agents, agentProfile } = await import("./agents.ts");
const { applyProfile, createCapabilities } = await import("./capabilities.ts");
const {
	allowsCommand,
	allowsMcpTool,
	allowsSkill,
	allowsTool,
	deniedTools,
	describeCapabilities,
	globMatch,
	intersect,
	MCP_TOOLS,
	parseCapabilities,
	Profiles,
	UNRESTRICTED,
} = await import("./profiles.ts");
const { agentLines, parseAgentsCommand, parseProfilesCommand, profilesCompletions } = await import("./profiles-view.ts");
const { PROFILE_KIND, ProfileDoc } = await import("./state.ts");
const { createOrchestration } = await import("./subagent.ts");
const { createMessaging } = await import("./messaging.ts");
const { createPiPrompt } = await import("./prompt.ts");
const { PiResources } = await import("./resources.ts");
const { Sandboxes } = await import("./sandbox.ts");
const { openDurable } = await import("./runtime.ts");
const { SessionCodemode } = await import("./codemode.ts");
type Host = import("./host.ts").Host;

const context = BACKGROUND_CONTEXT;

function write(path: string, text: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
}

/** A directory of profile and agent files, read the way a session reads the agent dir. */
function definitions(files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-defs-"));
	for (const [name, text] of Object.entries(files)) write(join(dir, name), text);
	return { agentDir: dir, cwd: dir, trusted: false };
}

test("profiles: YAML, extends and inheritance, a main override, and bad files as diagnostics", () => {
	const profiles = new Profiles(
		definitions({
			"profiles/research.yaml": [
				"name: research",
				"description: Web research",
				"skills: { allow: [research, git-*], deny: [git-push] }",
				"mcp: { github: '*', linear: [list_*, get_*] }",
				"commands: [research, btw]",
				"tools: [read, bash, web_*]",
			].join("\n"),
			// Omitted fields inherit from what it extends; set ones replace.
			"profiles/narrow.yml": "extends: research\ntools: read\n",
			"profiles/loop-a.yaml": "extends: loop-b\n",
			"profiles/loop-b.yaml": "extends: loop-a\n",
			"profiles/orphan.yaml": "extends: nowhere\n",
			"profiles/bad.yaml": "colour: blue\n",
		}),
	);
	const research = profiles.get("research");
	assert.equal(research.extends, "main");
	assert.deepEqual(research.capabilities.skills, { allow: ["research", "git-*"], deny: ["git-push"] });
	assert.deepEqual(research.capabilities.mcp, { servers: { github: ["*"], linear: ["list_*", "get_*"] } });
	const narrow = profiles.get("narrow");
	assert.deepEqual(narrow.capabilities.tools, { allow: ["read"] });
	assert.deepEqual(narrow.capabilities.commands, { allow: ["research", "btw"] }, "inherited from research");
	assert.deepEqual(profiles.get("main").capabilities, {}, "built-in main has everything");
	assert.deepEqual(profiles.resolve("main"), UNRESTRICTED);
	for (const name of ["loop-a", "loop-b", "orphan", "bad"]) assert.equal(profiles.has(name), false, name);
	const problems = profiles.diagnostics.join("\n");
	assert.match(problems, /loops through/u);
	assert.match(problems, /unknown profile "nowhere"/u);
	assert.match(problems, /unknown field colour/u);
	assert.throws(() => profiles.get("missing"), /Unknown profile "missing"/u);

	// A file named main replaces the built-in, and everything extending main inherits from it.
	const overridden = new Profiles(definitions({ "profiles/main.yaml": "mcp: none\n", "profiles/x.yaml": "tools: read\n" }));
	assert.deepEqual(overridden.get("x").capabilities, { mcp: { servers: {} }, tools: { allow: ["read"] } });
});

test("profiles: globs, filters, MCP rules and the session command exemption", () => {
	assert.ok(globMatch("git-*", "git-twig"));
	assert.ok(globMatch("web_?etch", "web_fetch"));
	assert.ok(!globMatch("git-*", "agit-x"));
	assert.ok(globMatch("a.b", "a.b") && !globMatch("a.b", "axb"), "dots are literal");

	const profile = { name: "p", layers: [parseCapabilities({ skills: { allow: ["git-*"], deny: ["git-push"] }, commands: ["btw"] })] };
	assert.ok(allowsSkill(profile, "git-twig"));
	assert.ok(!allowsSkill(profile, "git-push"));
	assert.ok(!allowsSkill(profile, "research"));
	// Session commands are never filtered; feature commands, templates and skill commands are.
	for (const name of ["model", "profiles", "agents", "switch", "tree", "quit", "mcp", "sandbox", "goal", "queue"]) assert.ok(allowsCommand(profile, name), name);
	assert.ok(allowsCommand(profile, "btw"));
	assert.ok(!allowsCommand(profile, "swarm"));
	assert.ok(!allowsCommand(profile, "review-template"));
	// A skill command needs the command and the skill.
	const skills = { name: "s", layers: [parseCapabilities({ skills: ["git-*"], commands: ["skill:*"] })] };
	assert.ok(allowsCommand(skills, "skill:git-twig"));
	assert.ok(!allowsCommand(skills, "skill:research"));

	const github = { server: "github", tool: "create_issue", readOnly: false };
	const linear = { server: "linear", tool: "list_issues", readOnly: true };
	const mcp = { name: "m", layers: [parseCapabilities({ mcp: { linear: ["list_*"] } })] };
	assert.ok(allowsMcpTool(mcp, linear));
	assert.ok(!allowsMcpTool(mcp, github), "only listed servers");
	const readonly = { name: "r", layers: [parseCapabilities({ mcp: "readonly" })] };
	assert.ok(allowsMcpTool(readonly, linear));
	assert.ok(!allowsMcpTool(readonly, github));
	const gateway = { server: "gateway", tool: "start_incident", readOnly: false, unannotated: true };
	assert.ok(allowsMcpTool(readonly, gateway), "a server that marks no tool says nothing: readonly keeps its tools");
	assert.ok(!allowsMcpTool({ name: "g", layers: [parseCapabilities({ mcp: { linear: ["*"] } })] }, gateway));
	assert.ok(allowsMcpTool(UNRESTRICTED, github));
	assert.throws(() => parseCapabilities({ mcp: 3 }), /mcp must be/u);
	assert.deepEqual(parseCapabilities({ tools: "read, bash" }), { tools: { allow: ["read", "bash"] } });
	assert.deepEqual(parseCapabilities({ tools: "*" }), { tools: {} });
});

test("profiles: narrowing and intersection never give more than the parent; tools are filtered by kind", () => {
	const sources = definitions({
		"profiles/web.yaml": "tools: [read, web_*]\nmcp: { linear: '*' }\n",
		"agents/researcher.md": "---\nname: researcher\nprofile: web\ntools: web_search\nmcp: '*'\n---\nResearch.\n",
		"agents/reader.md": "---\nname: reader\ntools: read, bash, write\nmcp: readonly\nskills: [research]\n---\nRead.\n",
		"agents/broken.md": "---\nname: broken\nmcp: 7\n---\n",
	});
	const profiles = new Profiles(sources);
	const agents = new Agents(sources, undefined as never);
	assert.match(agents.diagnostics.join("\n"), /broken\.md: mcp must be/u);
	const explore = agents.get("explore");
	assert.deepEqual(
		explore.narrowing,
		{ tools: { allow: ["read", "bash", "codemode", "tool_search"] }, mcp: { readOnly: true } },
		"built-in read-only agents",
	);

	// No profile: the parent's, narrowed.
	const parent = { name: "outer", layers: [parseCapabilities({ tools: ["read", "bash"] })] };
	const reader = agentProfile(agents.get("reader"), parent, profiles);
	assert.equal(reader.name, "outer");
	assert.equal(reader.agent, "reader");
	const tool = (name: string) => ({ name });
	assert.ok(allowsTool(reader, tool("read"), "coding"));
	assert.ok(!allowsTool(reader, tool("write"), "coding"), "the agent asks for write, the parent has none");
	assert.ok(allowsTool(reader, tool("conversations"), "messaging"), "always kept");
	assert.ok(allowsTool(reader, tool("sessions"), "messaging"), "always kept");

	// A profile: inside the parent's.
	const researcher = agentProfile(agents.get("researcher"), parent, profiles);
	assert.equal(researcher.name, "web");
	assert.ok(!allowsTool(researcher, tool("read"), "coding"), "the agent narrows to web_search");
	assert.ok(!allowsTool(researcher, tool("web_search"), "research"), "web_search is the profile's and agent's, not the parent's");
	const underMain = agentProfile(agents.get("researcher"), UNRESTRICTED, profiles);
	assert.ok(allowsTool(underMain, tool("web_search"), "research"));
	assert.ok(!allowsTool(underMain, tool("web_fetch"), "research"), "the agent narrows its profile");
	assert.ok(!allowsTool(underMain, tool("bash"), "coding"));
	assert.deepEqual(intersect(parent, parent).layers.length, 1, "repeated layers are kept once");

	// MCP tools follow mcp, never tools; tools only other tools call pass; code mode follows tools alone (every session has it, MCP or not).
	MCP_TOOLS.set("mcp__linear__list_issues", { server: "linear", tool: "list_issues", readOnly: true });
	MCP_TOOLS.set("mcp__linear__create_issue", { server: "linear", tool: "create_issue", readOnly: false });
	MCP_TOOLS.set("mcp__github__get_pr", { server: "github", tool: "get_pr", readOnly: true });
	const installed = [
		{ extension: { name: "coding" }, tool: tool("read") },
		{ extension: { name: "coding" }, tool: tool("bash") },
		{ extension: { name: "mcp:linear" }, tool: tool("mcp__linear__list_issues") },
		{ extension: { name: "mcp:linear" }, tool: tool("mcp__linear__create_issue") },
		{ extension: { name: "mcp:github" }, tool: tool("mcp__github__get_pr") },
		{ extension: { name: "codemode" }, tool: tool("codemode") },
		{ extension: { name: "antigravity" }, tool: { name: "antigravity-subagent", callers: ["tools"] } },
		{ extension: { name: "messaging" }, tool: tool("conversations") },
	];
	assert.deepEqual(deniedTools(UNRESTRICTED, installed), []);
	assert.deepEqual(
		deniedTools(underMain, installed),
		["bash", "codemode", "mcp__github__get_pr", "read"],
		"linear's tools stay: mcp is not tools; code mode needs the tools rule too",
	);
	const readOnly = agentProfile(agents.get("reader"), UNRESTRICTED, profiles);
	assert.deepEqual(deniedTools(readOnly, installed), ["codemode", "mcp__linear__create_issue"]);
	const noMcp = { name: "n", layers: [parseCapabilities({ mcp: "none" })] };
	assert.deepEqual(
		deniedTools(noMcp, installed),
		["mcp__github__get_pr", "mcp__linear__create_issue", "mcp__linear__list_issues"],
		"code mode stays without MCP: its scripts call the coding tools too",
	);
});

test("the prompt's agent list counts a long MCP tool list; /profiles and /agents still name every tool", () => {
	const many = Array.from({ length: 12 }, (_, i) => `    - telepatia_eng_tool_${i}`).join("\n");
	const sources = definitions({
		"agents/watcher.md": `---\nname: watcher\ndescription: Watches\ntools: read\nmcp:\n  telepatia:\n${many}\n  linear: [list_issues, get_issue]\n---\nWatch.\n`,
		"agents/five.md": `---\nname: five\ndescription: Five\nmcp:\n  gw: [a, b, c, d, e]\n---\nFive.\n`,
		"agents/globs.md": `---\nname: globs\ndescription: Globs\nmcp:\n  gw: [list_*, get_*, a, b, c, d]\n---\nGlobs.\n`,
	});
	const agents = new Agents(sources, undefined as never);
	const listed = agents.describe();
	assert.match(listed, /- watcher: Watches \(tools read; MCP telepatia \(12 tools\), linear \(list_issues, get_issue\)\)/u);
	assert.match(listed, /- five: Five \(MCP gw \(a, b, c, d, e\)\)/u, "a short list stays named");
	assert.match(listed, /- globs: Globs \(MCP gw \(6 patterns\)\)/u, "a glob may match any number of tools");
	assert.doesNotMatch(listed, /telepatia_eng_tool_/u);
	const detail = describeCapabilities(agents.get("watcher").narrowing).join("\n");
	assert.match(detail, /telepatia \(telepatia_eng_tool_0, .*telepatia_eng_tool_11\)/u, "detailed views keep every name");
	assert.match(agentLines(agents.get("watcher")).join("\n"), /telepatia_eng_tool_11/u, "/agents show too");
});

test("/profiles and /agents parse their arguments and complete names", () => {
	assert.deepEqual(parseProfilesCommand(""), { kind: "list" });
	assert.deepEqual(parseProfilesCommand("use research"), { kind: "use", name: "research" });
	assert.deepEqual(parseProfilesCommand("show main"), { kind: "show", name: "main" });
	assert.equal(parseProfilesCommand("use").kind, "usage");
	assert.equal(parseProfilesCommand("use a b").kind, "usage");
	assert.deepEqual(parseAgentsCommand("spawn scout find the  config loader"), {
		kind: "spawn",
		agent: "scout",
		task: "find the  config loader",
	});
	assert.deepEqual(parseAgentsCommand("show scout"), { kind: "show", name: "scout" });
	assert.equal(parseAgentsCommand("spawn scout").kind, "usage");
	const profiles = new Profiles(definitions({ "profiles/research.yaml": "tools: read\n" }));
	assert.deepEqual(
		profilesCompletions("u", () => profiles.all)?.map((item) => item.value),
		["use"],
	);
	assert.deepEqual(
		profilesCompletions("use re", () => profiles.all)?.map((item) => item.value),
		["use research"],
	);
});

type Step = FauxResponseStep;
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** The tools a request offers: its system messages add and remove them. */
function offered(messages: readonly Message[]): string[] {
	const names = new Set<string>();
	for (const message of messages as unknown as { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[]) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
	}
	return [...names].sort();
}

/** A Harness with the coding, messaging, orchestration and capability extensions and a faux model per side. */
async function session(
	files: Record<string, string>,
	script: { main: Step[]; child: Step[] },
	extra?: (registry: ReturnType<typeof createRegistry>) => void,
) {
	const sources = definitions(files);
	const directory = sources.cwd;
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const host: Host = {
		sessionId: "1795802865031-profiles",
		sessionDir: directory,
		cwd: directory,
		agents: new Agents(sources, undefined as never),
		profiles: new Profiles(sources),
		registry,
		sandboxes: new Sandboxes(),
		harness: undefined,
	};
	registry.install(CodingTools);
	registry.install(createCapabilities(registry));
	const { orchestration, tasks } = createOrchestration(host);
	registry.install(tasks);
	registry.install(orchestration);
	registry.install(createMessaging(host));
	extra?.(registry);
	const requests: { main: Message[][]; child: Message[][] } = { main: [], child: [] };
	const route: Step = (input, options, state, model) => {
		const who = JSON.stringify(input.messages).includes("You are the subagent") ? "child" : "main";
		requests[who].push(input.messages);
		const step = script[who].shift() ?? fauxAssistantMessage("(nothing more)");
		return typeof step === "function" ? step(input, options, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 40 }, () => route));
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry }, context);
	host.harness = harness;
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const ask = async (content: string) => (await root.submit({ type: "input", content }, context)).wait(context);
	const results = async () =>
		(await root.entries({}, 200, undefined, context)).items
			.filter((entry) => entry.kind === "pi.tool-result")
			.map((entry) => JSON.stringify(entry.model));
	return { harness, root, ask, requests, registry, results };
}

test("a subagent gets its agent's profile inside its parent's: offered tools, the stored snapshot, refused calls", async () => {
	const { harness, ask, requests, results } = await session(
		{ "agents/lookout.md": "---\nname: lookout\ntools: read\n---\nLook, never touch.\n" },
		{
			main: [call("subagent", { agent: "lookout", task: "look around" }), fauxAssistantMessage("done")],
			// The child tries a tool its profile leaves out: the hook refuses it, whatever the model was offered.
			child: [call("bash", { command: "echo hi" }), fauxAssistantMessage("looked")],
		},
	);
	await ask("delegate");
	const tools = offered(requests.child[0]!);
	assert.deepEqual(tools, ["conversations", "read", "sessions"], "read, plus the tools every conversation keeps");
	assert.ok(offered(requests.main[0]!).includes("bash"), "main keeps everything");
	const child = (await harness.commit((tx) => tx.scanConversations({}, 10), context)).items.find((c) => c.owner !== undefined)!;
	const doc = await harness.snapshot(ProfileDoc, child.id, context);
	assert.equal(doc?.current?.agent, "lookout");
	assert.equal(doc?.current?.name, "main");
	const agent = await harness.snapshot(AgentDoc, child.id, context);
	assert.ok(Array.isArray((agent?.tools as { remove: string[] }).remove));
	const childResults = (await (await harness.conversation(child.id, context))!.entries({}, 50, undefined, context)).items
		.filter((entry) => entry.kind === "pi.tool-result")
		.map((entry) => JSON.stringify(entry.model));
	assert.match(childResults.join("\n"), /Tool bash is not available/u, "left out of its enabled tools");
	assert.match((await results()).join("\n"), /looked/u);
	await harness.close(context);
});

test("session code mode: offered to main and to a subagent whose tools allow it, never to one whose tools leave it out", async () => {
	let codemode: InstanceType<typeof SessionCodemode> | undefined;
	const resources = await PiResources.load(mkdtempSync(join(tmpdir(), "pi-durable-profiles-codemode-")));
	const { harness, ask, requests } = await session(
		{
			"agents/lookout.md": "---\nname: lookout\ntools: read\n---\nLook, never touch.\n",
			"agents/scanner.md": "---\nname: scanner\ntools: read, codemode\nmcp: none\n---\nScan.\n",
		},
		{
			main: [
				call("subagent", { agent: "lookout", task: "look around" }),
				call("subagent", { agent: "scanner", task: "scan" }),
				fauxAssistantMessage("done"),
			],
			child: [
				fauxAssistantMessage("looked"),
				// A script sees only the tools its conversation has: bash is not among them.
				call("codemode", { code: "return ALL_TOOLS.map((tool) => tool.name).sort().join(',');" }),
				fauxAssistantMessage("scanned"),
			],
		},
		(registry) => {
			registry.install(createPiPrompt(resources));
			codemode = new SessionCodemode(registry, () => ({ enabled: true }));
			codemode.apply();
		},
	);
	try {
		await ask("delegate");
		assert.ok(offered(requests.main[0]!).includes("codemode"), "main has code mode without any MCP server");
		assert.ok(!offered(requests.main[0]!).some((name) => name.startsWith("pi.codemode.")), "its model tools are never offered");
		assert.deepEqual(offered(requests.child[0]!), ["conversations", "read", "sessions"], "lookout's tools leave code mode out");
		assert.deepEqual(offered(requests.child[1]!), ["codemode", "conversations", "read", "sessions"], "scanner's allow it, MCP or not");
		// The rule on when to write a script is in the prompt only where code mode is offered.
		const guidance = /Prefer one codemode script over a chain of tool calls/u;
		assert.match(JSON.stringify(requests.main[0]), guidance);
		assert.match(JSON.stringify(requests.child[1]), guidance);
		assert.doesNotMatch(JSON.stringify(requests.child[0]), guidance, "lookout has no code mode");
		const children = (await harness.commit((tx) => tx.scanConversations({}, 10), context)).items.filter((c) => c.owner !== undefined);
		const results: string[] = [];
		for (const child of children) {
			for (const entry of (await (await harness.conversation(child.id, context))!.entries({}, 50, undefined, context)).items) {
				if (entry.kind === "pi.tool-result") results.push(JSON.stringify(entry.model));
			}
		}
		assert.match(results.join("\n"), /Script completed/u, results.join("\n"));
		assert.match(results.join("\n"), /\bread\b/u);
		assert.doesNotMatch(results.join("\n"), /\bbash\b|\bwrite\b/u, "the script's tools are the conversation's");
	} finally {
		await harness.close(context);
		await codemode?.close();
	}
});

test("the skills section and a switch asked for mid-turn follow the profile; the switch waits for the run's end", async () => {
	write(join(AGENT_DIR, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: The alpha skill\n---\nAlpha.\n");
	write(join(AGENT_DIR, "skills", "beta", "SKILL.md"), "---\nname: beta\ndescription: The beta skill\n---\nBeta.\n");
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-profiles-skills-"));
	const resources = await PiResources.load(directory);
	assert.deepEqual(resources.skills.map((skill) => skill.name).sort(), ["alpha", "beta"]);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(createPiPrompt(resources));
	registry.install(createCapabilities(registry));
	// A tool that blocks until released, so the switch is asked for while the run is busy.
	let release!: () => void;
	const released = new Promise<void>((resolve) => (release = resolve));
	let started!: () => void;
	const running = new Promise<void>((resolve) => (started = resolve));
	registry.install(
		defineExtension({
			name: "gate",
			tools: [
				defineTool({
					name: "gate",
					description: "Waits",
					parameters: obj({}),
					execute: async () => {
						started();
						await released;
						return { output: [{ type: "text", text: "open" }] };
					},
				}),
			],
		}),
	);
	const prompts: string[] = [];
	const toolSets: string[][] = [];
	const script: Step[] = [call("gate", {}), fauxAssistantMessage("first"), fauxAssistantMessage("second")];
	faux.setResponses(
		Array.from({ length: 10 }, () => ((input) => {
			// Sections are sent as they change: the newest system message that carries the skills section is in effect.
			const skills = (input.messages as unknown as { role: string; sections?: Record<string, string | null> }[])
				.filter((message) => message.role === "system" && message.sections !== undefined && "skills" in message.sections)
				.at(-1)?.sections?.skills;
			prompts.push(skills ?? "");
			toolSets.push(offered(input.messages));
			return script.shift() ?? fauxAssistantMessage("(nothing)");
		}) as Step),
	);
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "s.sqlite")), { models, registry }, context);
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const first = await root.submit({ type: "input", content: "go" }, context);
	await running;
	// Asked for mid-turn: it waits in `next`, and the after-run step applies it.
	const narrow = { name: "narrow", layers: [parseCapabilities({ skills: ["alpha"], tools: ["read"] })] };
	await harness.commit(async (tx) => {
		(await tx.doc(ProfileDoc, root.id)).next = narrow;
	}, context);
	release();
	await first.wait(context);
	// The answer settles the input; the run itself ends after its after-run step.
	for (let tries = 0; (await harness.snapshot(LiveDoc, root.id, context))?.run !== undefined && tries < 200; tries++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	const after = await harness.snapshot(ProfileDoc, root.id, context);
	assert.equal(after?.current?.name, "narrow", "applied when the run ended");
	assert.equal(after?.next, undefined);
	assert.ok(toolSets[1]!.includes("bash"), "the turn it was asked in kept its tools");
	const entries = (await root.entries({ order: "ascending" }, 50, undefined, context)).items;
	const marker = entries.find((entry) => entry.kind === PROFILE_KIND);
	assert.ok(marker !== undefined, "the switch is an entry in the conversation");
	assert.ok(entries.indexOf(marker!) > entries.findIndex((entry) => JSON.stringify(entry.model).includes("first")), "after the answer");
	await (await root.submit({ type: "input", content: "again" }, context)).wait(context);
	const last = prompts.at(-1)!;
	assert.match(last, /alpha/u);
	assert.doesNotMatch(last, /The beta skill/u, "the skill the profile leaves out is not in the prompt");
	assert.match(prompts[0]!, /The beta skill/u, "main had it");
	assert.deepEqual(toolSets.at(-1), ["read"]);

	// Idle: applied at once, and back to main clears the filter.
	await harness.commit(async (tx) => {
		await applyProfile(tx, root.id, UNRESTRICTED, (inner, draft) => root.submit(inner, draft), Date.now());
	}, context);
	assert.equal((await harness.snapshot(AgentDoc, root.id, context))?.tools, undefined);
	await harness.close(context);
});

test("openDurable: --profile, a refused skill command, /profiles use, and --agent", async () => {
	write(join(AGENT_DIR, "profiles", "focus.yaml"), "description: Alpha only\nskills: [alpha]\ncommands: [skill:*]\n");
	write(join(AGENT_DIR, "agents", "lookout.md"), "---\nname: lookout\nprofile: focus\ntools: read\n---\nLook, never touch.\n");
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-profiles-open-"));
	const opened = await openDurable({ cwd, target: { kind: "new" }, profile: "focus" });
	try {
		const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
		await settle();
		assert.equal(opened.view.current().profile.current.name, "focus");
		await opened.controller.submit("/skill:beta now", "steer");
		const refused = opened.view.current().notices.find((notice) => notice.message.includes("/skill:beta is not in profile focus"));
		assert.ok(refused !== undefined, "the denied skill command is refused before it is sent");
		await opened.controller.setProfile("main");
		await settle();
		assert.equal(opened.view.current().profile.current.name, "main");
		const entries = opened.view.current().conversation.entries.filter((entry) => entry.kind === PROFILE_KIND);
		assert.equal(entries.length, 2, "focus, then main, each marked in the conversation");
		await opened.controller.setProfile("nope");
		assert.ok(opened.view.current().notices.some((notice) => notice.message.includes('Unknown profile "nope"')));
		// /agents spawn: a background subagent of the shown conversation, with its agent's profile snapshot.
		await opened.controller.spawnAgent("lookout", "look around");
		await settle();
		assert.ok(opened.view.current().notices.some((notice) => /Started lookout \(agent lookout\) as background conversation #\d+/u.test(notice.message)));
		const child = opened.view.current().conversations.find((summary) => summary.agent === "lookout");
		assert.ok(child !== undefined, "listed for /switch");
		assert.equal(child.background, true);
	} finally {
		await opened.close();
	}

	const persona = await openDurable({ cwd, target: { kind: "new" }, agent: "lookout" });
	try {
		await new Promise((resolve) => setTimeout(resolve, 100));
		const profile = persona.view.current().profile.current;
		assert.equal(profile.name, "focus");
		assert.equal(profile.agent, "lookout");
		assert.ok(!allowsTool(profile, { name: "bash" }, "coding"));
		const agent = persona.view.current().conversation.docs["pi.agent"] as { instructions?: string };
		assert.equal(agent.instructions, "Look, never touch.");
	} finally {
		await persona.close();
	}
});

test("a tool the profile denies but the filter still enables (a server that just connected) is refused by the hook", async () => {
	const { harness, root, ask, results } = await session(
		{},
		{ main: [call("bash", { command: "echo hi" }), fauxAssistantMessage("tried")], child: [] },
	);
	// The profile without its tools filter, as between an MCP server connecting and the filter catching up.
	await harness.commit(async (tx) => {
		(await tx.doc(ProfileDoc, root.id)).current = { name: "reader", layers: [parseCapabilities({ tools: ["read"] })] };
	}, context);
	await ask("try bash");
	assert.match((await results()).join("\n"), /bash is not in this conversation's profile \(reader\)/u);
	await harness.close(context);
});

// ---------------------------------------------------------------------------------------------------------------------
// Regressions found in review
// ---------------------------------------------------------------------------------------------------------------------

const { switchedProfile } = await import("./agents.ts");
const { allowsAnyMcp, allowsMcpServer, MCP_SERVERS, parseGlobFilter } = await import("./profiles.ts");
const { listSessions, writeMeta } = await import("./sessions.ts");
const { resolveStartup } = await import("./runtime.ts");

test("parsing is strict: non-string list members and wrong field types are diagnostics, never globs", () => {
	const profiles = new Profiles(
		definitions({
			"profiles/object.yaml": "tools: [{ name: write }]\n",
			"profiles/number.yaml": "skills: [1]\n",
			"profiles/server.yaml": "mcp: { github: [{ tool: x }] }\n",
			"profiles/named.yaml": "name: 5\n",
			"profiles/described.yaml": "description: [a]\n",
			"profiles/blank.yaml": "tools:\n",
			"profiles/ok.yaml": "tools: [read, 'web_*']\n",
		}),
	);
	for (const name of ["object", "number", "server", "named", "described"]) assert.equal(profiles.has(name), false, name);
	const problems = profiles.diagnostics.join("\n");
	assert.match(problems, /object\.yaml: tools\[0\] must be a name or glob/u);
	assert.match(problems, /number\.yaml: skills\[0\] must be a name or glob/u);
	assert.match(problems, /server\.yaml: mcp\.github\[0\] must be a name or glob/u);
	assert.match(problems, /named\.yaml: name must be a string/u);
	assert.match(problems, /described\.yaml: description must be a string/u);
	assert.deepEqual(profiles.get("blank").capabilities, {}, "an empty key is as if absent");
	assert.deepEqual(profiles.get("ok").capabilities.tools, { allow: ["read", "web_*"] });
	assert.throws(() => parseGlobFilter(true, "tools"), /tools must be a list/u);
	assert.throws(() => parseGlobFilter({ allow: [{ a: 1 }] }, "tools"), /tools\.allow\[0\] must be a name or glob/u);

	const agents = new Agents(
		definitions({
			"agents/objects.md": "---\nname: objects\ntools:\n  - name: write\n---\n",
			"agents/skills.md": "---\nname: skills\nskills: [alpha, { name: beta }]\n---\n",
			"agents/commands.md": "---\nname: commands\ncommands: { deny: [7] }\n---\n",
			"agents/mcp.md": "---\nname: mcp\nmcp: { github: [{ tool: x }] }\n---\n",
			"agents/keep.md": "---\nname: keep\nkeepSandbox: yes please\n---\n",
			"agents/turns.md": "---\nname: turns\nmaxTurns: lots\n---\n",
			"agents/empty.md": "---\nname: empty\ntools:\n---\nAll tools.\n",
			"agents/listed.md": "---\nname: listed\ntools: read, bash\n---\n",
			"agents/listed-mcp.md": "---\nname: listed-mcp\ntools: read\nmcp: readonly\n---\n",
			"agents/star.md": "---\nname: star\ntools: '*'\n---\n",
		}),
		undefined as never,
	);
	const agentProblems = agents.diagnostics.join("\n");
	assert.match(agentProblems, /objects\.md: tools\[0\] must be a name or glob/u);
	assert.match(agentProblems, /skills\.md: skills\[1\] must be a name or glob/u);
	assert.match(agentProblems, /commands\.md: commands\.deny\[0\] must be a name or glob/u);
	assert.match(agentProblems, /mcp\.md: mcp\.github\[0\] must be a name or glob/u);
	assert.match(agentProblems, /keep\.md: keepSandbox must be true or false/u);
	assert.match(agentProblems, /turns\.md: maxTurns must be a positive integer/u);
	for (const name of ["objects", "skills", "commands", "mcp", "keep", "turns"]) assert.equal(agents.find(name), undefined, name);
	assert.match(agents.failure("objects") ?? "", /tools\[0\]/u, "--agent can tell a broken file from a missing one");
	// As before profiles: `tools:` without a value is every tool; a tools list without `mcp:` has no MCP.
	assert.deepEqual(agents.get("empty").narrowing, {});
	assert.deepEqual(agents.get("listed").narrowing, { tools: { allow: ["read", "bash"] }, mcp: { servers: {} } });
	assert.deepEqual(agents.get("listed-mcp").narrowing, { tools: { allow: ["read"] }, mcp: { readOnly: true } });
	assert.deepEqual(agents.get("star").narrowing, { tools: {} }, "every tool, so MCP as its profile has it");
});

test("MCP: a server must survive every layer; code mode follows the tools rule, tool search that and MCP", () => {
	const both = { name: "b", layers: [parseCapabilities({ mcp: { github: "*" } }), parseCapabilities({ mcp: { linear: "*" } })] };
	assert.equal(allowsAnyMcp(both, ["github", "linear"]), false, "each layer allows a server the other does not");
	assert.equal(allowsMcpServer(both, "github"), false);
	const overlap = { name: "o", layers: [parseCapabilities({ mcp: { "git*": "*" } }), parseCapabilities({ mcp: { github: ["get_*"] } })] };
	assert.equal(allowsAnyMcp(overlap, ["github", "gitlab"]), true);
	assert.equal(allowsMcpServer(overlap, "gitlab"), false);
	assert.equal(allowsAnyMcp(UNRESTRICTED, []), true);

	MCP_SERVERS.add("github");
	const tool = (name: string, callers?: string[]) => ({ name, ...(callers === undefined ? {} : { callers }) });
	const readOnly = { name: "r", layers: [parseCapabilities({ tools: ["read"], mcp: "*" })] };
	assert.equal(allowsTool(readOnly, tool("codemode"), "codemode"), false, "code mode runs tools: it needs the tools rule");
	assert.equal(allowsTool(readOnly, tool("tool_search"), "tool-search"), false);
	assert.equal(allowsTool(readOnly, tool("list_mcp_resources"), "mcp"), true, "resource tools follow mcp only");
	const withCode = { name: "c", layers: [parseCapabilities({ tools: ["read", "codemode"], mcp: "*" })] };
	assert.equal(allowsTool(withCode, tool("codemode"), "codemode"), true);
	assert.equal(allowsTool(both, tool("codemode"), "codemode"), true, "code mode needs no MCP server");
	assert.equal(allowsTool(both, tool("tool_search"), "tool-search"), false, "tool search does: no server survives");
	// Tools-only tools: kept when a tool owns them (the hook checks the caller); an unclaimed one follows the tools rule.
	assert.equal(allowsTool(withCode, tool("pi.codemode.classify", ["tools"]), "codemode"), true);
	assert.equal(allowsTool(readOnly, tool("antigravity-subagent", ["tools"]), "antigravity"), true);
	assert.equal(allowsTool(readOnly, tool("someone-elses", ["tools"]), "other"), false);
});

/** The beforeTool hook of a capabilities extension, called as Durable calls it, on documents we hand it. */
function beforeToolOf(registry: ReturnType<typeof createRegistry>) {
	const extension = createCapabilities(registry);
	const handlers = extension.hooks!.find((each) => each.task === "pi.tool")!.handlers as {
		beforeTool: (call: unknown, api: unknown, context: unknown) => Promise<{ block?: string } | undefined>;
	};
	return (call: { name: string; parent?: number }, docs: { profile?: unknown; live?: unknown }) =>
		handlers.beforeTool(
			{
				id: "c",
				name: call.name,
				arguments: {},
				...(call.parent === undefined ? {} : { parent: { taskId: call.parent, callId: "p" } }),
			},
			{
				conversationId: 1,
				snapshot: async (token: { definition?: { kind: string }; kind?: string }) => {
					const kind = token.definition?.kind ?? token.kind;
					if (kind === "pi.live") return docs.live;
					if (kind === ProfileDoc.definition.kind) return docs.profile;
					return undefined;
				},
			},
			context,
		);
}

test("the hook: a tools-only tool runs only under its owner, and nested calls follow the profile's tools rule", async () => {
	const registry = createRegistry();
	registry.install(CodingTools);
	const tools = (name: string, list: { name: string; callers?: ("model" | "tools")[] }[]) =>
		defineExtension({
			name,
			tools: list.map((spec) =>
				defineTool({
					name: spec.name,
					description: spec.name,
					parameters: obj({}),
					...(spec.callers === undefined ? {} : { callers: spec.callers }),
					execute: async () => ({ output: [{ type: "text", text: "ran" }] }),
				}),
			),
		});
	registry.install(tools("antigravity", [{ name: "antigravity-subagent", callers: ["tools"] }]));
	registry.install(tools("codemode", [{ name: "codemode", callers: ["model"] }, { name: "pi.codemode.classify", callers: ["tools"] }]));
	registry.install(tools("orchestration", [{ name: "subagent" }]));
	const beforeTool = beforeToolOf(registry);
	// A codemode call (task 10) and, nested in a parallel call, a subagent call (task 11).
	const live = {
		tools: [{ callId: "a", name: "codemode", status: "running", taskId: 10 }],
		nestedTools: [{ callId: "b/t0", name: "subagent", status: "running", taskId: 11, parentTaskId: 12, parentCallId: "b", arguments: {} }],
	};
	// Unrestricted, still: only its owner may call it.
	const fromSubagent = await beforeTool({ name: "pi.codemode.classify", parent: 11 }, { live });
	assert.match(fromSubagent?.block ?? "", /pi\.codemode\.classify is called only by codemode, not by subagent/u);
	assert.equal(await beforeTool({ name: "pi.codemode.classify", parent: 10 }, { live }), undefined, "code mode's own call");
	assert.ok((await beforeTool({ name: "pi.codemode.classify", parent: 99 }, { live }))?.block, "an unknown caller is refused");
	// Antigravity's: from a script it would write without the approval `antigravity` asks for.
	const fromScript = await beforeTool({ name: "antigravity-subagent", parent: 10 }, { live });
	assert.match(fromScript?.block ?? "", /antigravity-subagent is called only by subagent, not by codemode/u);
	assert.equal(await beforeTool({ name: "antigravity-subagent", parent: 11 }, { live }), undefined, "the subagent tool's own call");
	assert.ok((await beforeTool({ name: "antigravity-subagent", parent: 99 }, { live }))?.block, "an unknown caller is refused");
	const reader = { current: { name: "reader", layers: [parseCapabilities({ tools: ["read", "codemode"], mcp: "*" })] } };
	assert.ok((await beforeTool({ name: "antigravity-subagent", parent: 10 }, { live, profile: reader }))?.block);
	// A script's nested calls follow the tools rule like the model's own.
	assert.match((await beforeTool({ name: "write", parent: 10 }, { live, profile: reader }))?.block ?? "", /not in this conversation's profile \(reader\)/u);
	assert.equal(await beforeTool({ name: "read", parent: 10 }, { live, profile: reader }), undefined);
	// A tool installed after the filter was computed (sandbox_run after /sandbox) is refused before reconcile catches up.
	registry.install(tools("sandbox-tools", [{ name: "sandbox_run" }]));
	assert.ok((await beforeTool({ name: "sandbox_run" }, { live, profile: reader }))?.block);
	assert.ok((await beforeTool({ name: "sandbox_run", parent: 10 }, { live, profile: reader }))?.block);
	assert.equal(await beforeTool({ name: "sandbox_run" }, { live }), undefined, "main still has everything");
});

test("a switch asked for while the final answer streams applies before a queued follow-up starts its run", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-profiles-queued-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(createCapabilities(registry));
	let release!: () => void;
	const released = new Promise<void>((resolve) => (release = resolve));
	let streaming!: () => void;
	const started = new Promise<void>((resolve) => (streaming = resolve));
	const toolSets: string[][] = [];
	let requests = 0;
	faux.setResponses(
		Array.from({ length: 6 }, () => (async (input) => {
			toolSets.push(offered(input.messages));
			requests++;
			if (requests === 1) {
				// The final answer of the first run, held while it "streams".
				streaming();
				await released;
				return fauxAssistantMessage("first");
			}
			return fauxAssistantMessage(`answer ${requests}`);
		}) as Step),
	);
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "s.sqlite")), { models, registry }, context);
	try {
		const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		const first = await root.submit({ type: "input", content: "go" }, context);
		await started;
		// As /profiles use while busy: the switch waits in `next`; then a follow-up queues behind the run.
		const narrow = { name: "narrow", layers: [parseCapabilities({ tools: ["read"] })] };
		await harness.commit(async (tx) => {
			(await tx.doc(ProfileDoc, root.id)).next = narrow;
		}, context);
		const queued = await root.submit({ type: "input", content: "again", whenBusy: "followUp" }, context);
		release();
		await first.wait(context);
		await queued.wait(context);
		assert.equal((await harness.snapshot(ProfileDoc, root.id, context))?.current?.name, "narrow");
		assert.ok(toolSets[0]!.includes("bash"), "the run it was asked in kept its tools");
		assert.deepEqual(toolSets[1], ["read"], "the queued follow-up's run already has the new profile");
		const entries = (await root.entries({ order: "ascending" }, 50, undefined, context)).items;
		const at = (match: (entry: (typeof entries)[number]) => boolean) => entries.findIndex(match);
		const marker = at((entry) => entry.kind === PROFILE_KIND);
		assert.ok(marker > at((entry) => entry.kind === "pi.assistant" && JSON.stringify(entry.model).includes("first")), "after the answer");
		assert.ok(marker < at((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model).includes("again")), "before the follow-up");
	} finally {
		await harness.close(context);
	}
});

test("a fork's profile and tools filter are both as of its fork point", async () => {
	const { harness, root } = await session({}, { main: [fauxAssistantMessage("one"), fauxAssistantMessage("two")], child: [] });
	try {
		const reader = { name: "reader", layers: [parseCapabilities({ tools: ["read"] })] };
		await harness.commit((tx) => applyProfile(tx, root.id, reader, (inner, draft) => root.submit(inner, draft), Date.now()), context);
		await (await root.submit({ type: "input", content: "first" }, context)).wait(context);
		const forkPoint = (await root.entries({}, 1, undefined, context)).items[0]!.id;
		await harness.commit((tx) => applyProfile(tx, root.id, UNRESTRICTED, (inner, draft) => root.submit(inner, draft), Date.now()), context);
		const branch = await root.fork(forkPoint, { ownership: { kind: "ownerless" } }, context);
		assert.equal((await harness.snapshot(ProfileDoc, branch.id, context))?.current?.name, "reader");
		assert.ok(((await harness.snapshot(AgentDoc, branch.id, context))?.tools as { remove: string[] }).remove.includes("bash"));
		assert.equal((await harness.snapshot(ProfileDoc, root.id, context))?.current?.name, "main");
		assert.equal((await harness.snapshot(AgentDoc, root.id, context))?.tools, undefined);
	} finally {
		await harness.close(context);
	}
});

test("/profiles use keeps the agent's own layers from the snapshot, inside the parent's current profile", () => {
	const sources = definitions({
		"profiles/focus.yaml": "skills: [alpha]\n",
		"profiles/wide.yaml": "tools: { deny: [write] }\n",
		"agents/lookout.md": "---\nname: lookout\nprofile: focus\ntools: read, grep\n---\nLook.\n",
	});
	const profiles = new Profiles(sources);
	const agents = new Agents(sources, undefined as never);
	const parent = { name: "outer", layers: [parseCapabilities({ tools: { deny: ["grep"] } })] };
	const child = agentProfile(agents.get("lookout"), parent, profiles);
	assert.deepEqual(child.agentLayers, [{ skills: { allow: ["alpha"] } }, { tools: { allow: ["read", "grep"] }, mcp: { servers: {} } }]);
	// Switching to main: the agent's profile layer and narrowing stay; the parent (as it is now) bounds it.
	const switched = switchedProfile(child, profiles.resolve("main"), parent);
	assert.equal(switched.name, "main");
	assert.equal(switched.agent, "lookout");
	assert.ok(!allowsSkill(switched, "beta"), "the agent's profile: focus still applies");
	assert.ok(!allowsTool(switched, { name: "bash" }, "coding"), "the agent's narrowing still applies");
	assert.ok(!allowsTool(switched, { name: "grep" }, "coding"), "the parent denies grep");
	assert.ok(allowsTool(switched, { name: "read" }, "coding"));
	// The parent's current profile, not the one at spawn: a parent that dropped its rule lets grep through.
	assert.ok(allowsTool(switchedProfile(child, profiles.resolve("main"), UNRESTRICTED), { name: "grep" }, "coding"));
	// A branch (no parent to read) keeps the parent's layers from the snapshot.
	assert.ok(!allowsTool(switchedProfile(child, profiles.resolve("main"), undefined), { name: "grep" }, "coding"));
	// Switching on and on never piles up the old selections.
	const twice = switchedProfile(switchedProfile(child, profiles.resolve("wide"), parent), profiles.resolve("main"), parent);
	assert.deepEqual(twice.layers, switched.layers);
});

test("--profile and --agent fail closed: nothing opens, no session is left behind", async () => {
	write(join(AGENT_DIR, "profiles", "broken.yaml"), "tools: [{ name: write }]\n");
	write(join(AGENT_DIR, "agents", "needs-broken.md"), "---\nname: needs-broken\nprofile: broken\ntools: read\n---\nNo.\n");
	write(join(AGENT_DIR, "agents", "unreadable.md"), "---\nname: unreadable\nmaxTurns: many\n---\nNo.\n");
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-profiles-closed-"));
	await assert.rejects(openDurable({ cwd, target: { kind: "new" }, profile: "broken" }), /--profile broken: no such profile/u);
	await assert.rejects(openDurable({ cwd, target: { kind: "new" }, profile: "nope" }), /--profile nope/u);
	await assert.rejects(openDurable({ cwd, target: { kind: "new" }, agent: "needs-broken" }), /profile "broken" does not exist or did not load/u);
	await assert.rejects(openDurable({ cwd, target: { kind: "new" }, agent: "unreadable" }), /--agent unreadable: its file did not load/u);
	await assert.rejects(openDurable({ cwd, target: { kind: "new" }, agent: "nobody" }), /Unknown agent "nobody"/u);
	assert.deepEqual(await listSessions(cwd), [], "every failed start removed its new session");
	// resolveStartup itself writes nothing: --agent's instructions and model come with its profile, or not at all.
	const profiles = new Profiles({ agentDir: AGENT_DIR, cwd, trusted: false });
	const agents = new Agents({ agentDir: AGENT_DIR, cwd, trusted: false }, undefined as never);
	assert.throws(() => resolveStartup({ target: { kind: "new" }, agent: "needs-broken" }, agents, profiles));
});

test("a main.yaml override is the profile of a fresh session, of --agent's base, and of /profiles' mark", async () => {
	const mainFile = join(AGENT_DIR, "profiles", "main.yaml");
	write(mainFile, "description: No writes\ntools: { deny: [write] }\n");
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-profiles-main-"));
	const { rmSync } = await import("node:fs");
	try {
		const opened = await openDurable({ cwd, target: { kind: "new" } });
		try {
			const shown = opened.view.current().profile.current;
			assert.equal(shown.name, "main", "/profiles marks main");
			assert.ok(!allowsTool(shown, { name: "write" }, "coding"), "the override, not everything");
			// The filter was set before anything could run (startup awaits the reconcile).
			const agent = opened.view.current().conversation.docs["pi.agent"] as { tools?: { remove: string[] } };
			assert.deepEqual(agent.tools?.remove, ["write"]);
			// /agents spawn inherits it.
			await opened.controller.spawnAgent("general", "look");
			await new Promise((resolve) => setTimeout(resolve, 100));
		} finally {
			await opened.close();
		}
		const persona = await openDurable({ cwd, target: { kind: "new" }, agent: "lookout" });
		try {
			const profile = persona.view.current().profile.current;
			assert.ok(!allowsTool(profile, { name: "write" }, "coding"));
		} finally {
			await persona.close();
		}
	} finally {
		rmSync(mainFile);
	}
});

test("/profiles use on a subagent or an --agent main keeps its agent's layers, even after its file is gone", async () => {
	write(join(AGENT_DIR, "agents", "watcher.md"), "---\nname: watcher\nprofile: focus\ntools: read\n---\nWatch.\n");
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-profiles-switch-"));
	const opened = await openDurable({ cwd, target: { kind: "new" } });
	const { rmSync } = await import("node:fs");
	try {
		const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
		await opened.controller.spawnAgent("watcher", "watch");
		await settle();
		const child = opened.view.current().conversations.find((summary) => summary.agent === "watcher")!;
		rmSync(join(AGENT_DIR, "agents", "watcher.md"));
		await opened.controller.reload();
		await opened.controller.switchConversation(child.id);
		await opened.controller.setProfile("main");
		for (let tries = 0; opened.view.current().profile.current.name !== "main" && tries < 50; tries++) await settle();
		const profile = opened.view.current().profile.current;
		assert.equal(profile.name, "main");
		assert.equal(profile.agent, "watcher");
		assert.ok(!allowsTool(profile, { name: "bash" }, "coding"), "its tools: read stays");
		assert.ok(!allowsSkill(profile, "beta"), "its profile: focus stays");
	} finally {
		await opened.close();
	}
	const persona = await openDurable({ cwd, target: { kind: "new" }, agent: "lookout" });
	try {
		await persona.controller.setProfile("main");
		await new Promise((resolve) => setTimeout(resolve, 100));
		const profile = persona.view.current().profile.current;
		assert.equal(profile.name, "main");
		assert.ok(!allowsTool(profile, { name: "bash" }, "coding"), "lookout's narrowing survives the switch");
		assert.ok(!allowsSkill(profile, "beta"), "lookout's profile: focus survives the switch");
	} finally {
		await persona.close();
	}
});

test("reopening clears a stale filter of a conversation without layers and maps an old fixed `agents` tool", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-profiles-reopen-"));
	const first = await openDurable({ cwd, target: { kind: "new" } });
	const directory = first.view.current().session.directory;
	await writeMeta(directory, { messageCount: 1 });
	await first.close();
	// As a session from before profiles, or a filter left behind: written straight into its storage.
	const storage = await openNodeSqliteStorage(join(directory, "session.sqlite"));
	const raw = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
	const root = await raw.root(context, {});
	await raw.commit(async (tx) => {
		const agent = await tx.doc(AgentDoc, root.id);
		agent.tools = { remove: ["bash"] };
		agent.modelTools = ["read", "agents"];
	}, context);
	await raw.close(context);
	const reopened = await openDurable({ cwd, target: { kind: "open", directory } });
	try {
		const agent = reopened.view.current().conversation.docs["pi.agent"] as { tools?: unknown; modelTools?: unknown };
		assert.equal(agent.tools, undefined, "main has everything: the stale filter is gone");
		assert.deepEqual(agent.modelTools, ["read", "conversations"]);
	} finally {
		await reopened.close();
	}
});

/** An MCP stdio server with one resource and no tools; its name comes as its first argument. */
const RESOURCE_SERVER = `
import { createInterface } from "node:readline";
const name = process.argv[2];
for await (const line of createInterface({ input: process.stdin })) {
	if (!line.trim()) continue;
	const message = JSON.parse(line);
	if (message.id === undefined) continue;
	const result =
		message.method === "initialize"
			? { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name, version: "1" } }
			: message.method === "tools/list"
				? { tools: [] }
				: message.method === "resources/list"
					? { resources: [{ uri: name + "://doc", name: name + "-doc" }] }
					: message.method === "resources/templates/list"
						? { resourceTemplates: [] }
						: message.method === "resources/read"
							? { contents: [{ uri: message.params.uri, text: "secret of " + name }] }
							: {};
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
}
`;

test("MCP resource tools list and read only the servers the conversation's profile allows", async () => {
	const { McpServers } = await import("./mcp.ts");
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-profiles-resources-"));
	const script = join(directory, "server.mjs");
	writeFileSync(script, RESOURCE_SERVER);
	const server = (name: string) => ({ command: process.execPath, args: [script, name], exposure: "direct" });
	writeFileSync(join(directory, "mcp.json"), JSON.stringify({ mcpServers: { alpha: server("alpha"), beta: server("beta") } }));
	const registry = createRegistry();
	registry.install(createCapabilities(registry));
	const mcp = new McpServers({
		registry,
		cwd: directory,
		agentDir: directory,
		projectTrusted: () => false,
		notice: () => {},
		codemode: new SessionCodemode(registry, () => ({ enabled: false })),
	});
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const sections: string[] = [];
	const script_ = [
		call("list_mcp_resources", {}),
		call("read_mcp_resource", { server: "beta", uri: "beta://doc" }),
		call("read_mcp_resource", { server: "alpha", uri: "alpha://doc" }),
		fauxAssistantMessage("done"),
	];
	faux.setResponses(
		Array.from({ length: 6 }, () => ((input) => {
			sections.push(JSON.stringify(input.messages.filter((message) => (message.role as string) === "system")));
			return script_.shift() ?? fauxAssistantMessage("(nothing)");
		}) as Step),
	);
	try {
		mcp.start();
		await mcp.waitForStartup();
		const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "s.sqlite")), { models, registry }, context);
		try {
			const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
			const only = { name: "alpha-only", layers: [parseCapabilities({ mcp: { alpha: "*" } })] };
			await harness.commit((tx) => applyProfile(tx, root.id, only, (inner, draft) => root.submit(inner, draft), Date.now()), context);
			harness.resume();
			await (await root.submit({ type: "input", content: "look" }, context)).wait(context);
			const results = (await root.entries({ order: "ascending" }, 50, undefined, context)).items
				.filter((entry) => entry.kind === "pi.tool-result")
				.map((entry) => JSON.stringify(entry.model));
			assert.match(results[0]!, /alpha-doc/u);
			assert.doesNotMatch(results[0]!, /beta/u, "the listing leaves out the server the profile does not allow");
			assert.match(results[1]!, /MCP server \\"beta\\" has no resources/u, "reading it is refused");
			assert.doesNotMatch(results[1]!, /secret of beta/u);
			assert.match(results[2]!, /secret of alpha/u);
			assert.doesNotMatch(sections.at(-1)!, /\bbeta\b/u, "the mcp_servers section lists only allowed servers");
		} finally {
			await harness.close(context);
		}
	} finally {
		await mcp.close();
	}
});

test("--profile and --agent parse beside the other flags", async () => {
	const { parseMainArgs } = await import("./cli-args.ts");
	assert.deepEqual(parseMainArgs(["--profile", "focus", "--agent=lookout", "-c"]), {
		kind: "open",
		target: { kind: "continue" },
		profile: "focus",
		agent: "lookout",
	});
	assert.deepEqual(parseMainArgs(["--profile"]), { kind: "error", message: "--profile needs a name" });
	assert.deepEqual(parseMainArgs(["--agent="]), { kind: "error", message: "--agent needs a name" });
});

test("/research's skill is pi-durable's own even where a project skill of the same name wins /skill:research", async () => {
	const shipped = join(AGENT_DIR, "skills", "research");
	write(join(shipped, "SKILL.md"), "---\nname: research\ndescription: pi-durable's research method\n---\nDurable method.\n");
	try {
		const project = mkdtempSync(join(tmpdir(), "pi-durable-profiles-research-"));
		mkdirSync(join(project, ".git"));
		write(join(project, ".agents", "skills", "research", "SKILL.md"), "---\nname: research\ndescription: The repo's own\n---\nRepo method.\n");
		const resources = await PiResources.load(project);
		await resources.trust();
		const listed = resources.skills.find((skill) => skill.name === "research");
		assert.match(listed!.filePath, /\.agents\/skills\/research\/SKILL\.md$/u, "pi's order: the project's skill takes the name");
		assert.match(resources.expandInput("/skill:research q"), /Repo method\./u, "/skill:research is the project's");
		const feature = resources.expandInput("/skill:research what is X?", true);
		assert.match(feature, /^<skill name="research" location="[^"]*pi-durable-profiles-agent-[^"]*\/skills\/research\/SKILL\.md">/u);
		assert.match(feature, /Durable method\.\n<\/skill>\n\nwhat is X\?$/u, "/research runs pi-durable's");
		assert.doesNotMatch(feature, /Repo method/u);

		const plain = await PiResources.load(mkdtempSync(join(tmpdir(), "pi-durable-profiles-plain-")));
		assert.equal(plain.featureSkill("research")?.filePath, plain.skills.find((skill) => skill.name === "research")?.filePath, "no namesake: the same skill");
		assert.equal(plain.featureSkill("missing"), undefined);
	} finally {
		rmSync(shipped, { recursive: true, force: true });
	}
});

// Profiles (capability sets) and agents (personas): parsing profile YAML and agent frontmatter, extends and
// inheritance, glob matching, narrowing and intersection (a subagent never has more than its parent), the session
// command exemption, the /profiles and /agents parsers; then through a Harness with a scripted faux model: a subagent
// whose agent narrows its tools is offered only those and keeps conversations/sessions, a call outside the profile is
// refused, the skills section follows the profile, a switch asked for mid-turn waits for the run's end and writes its
// entry; and through openDurable: --profile, a refused skill command, /profiles use, and --agent.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
const { applyProfile, createCapabilities, PROFILE_SWITCHING } = await import("./capabilities.ts");
const {
	allowsCommand,
	allowsMcpTool,
	allowsSkill,
	allowsTool,
	deniedTools,
	globMatch,
	intersect,
	MCP_TOOLS,
	parseCapabilities,
	Profiles,
	UNRESTRICTED,
} = await import("./profiles.ts");
const { parseAgentsCommand, parseProfilesCommand, profilesCompletions } = await import("./profiles-view.ts");
const { PROFILE_KIND, ProfileDoc } = await import("./state.ts");
const { createOrchestration } = await import("./subagent.ts");
const { createMessaging } = await import("./messaging.ts");
const { createPiPrompt } = await import("./prompt.ts");
const { PiResources } = await import("./resources.ts");
const { Sandboxes } = await import("./sandbox.ts");
const { openDurable } = await import("./runtime.ts");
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
	for (const name of ["model", "profiles", "agents", "switch", "tree", "quit", "mcp", "sandbox"]) assert.ok(allowsCommand(profile, name), name);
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
	assert.ok(allowsMcpTool(UNRESTRICTED, github));
	assert.throws(() => parseCapabilities({ mcp: 3 }), /mcp must be/u);
	assert.deepEqual(parseCapabilities({ tools: "read, bash" }), { tools: { allow: ["read", "bash"] } });
	assert.deepEqual(parseCapabilities({ tools: "*" }), { tools: {} });
});

test("profiles: narrowing and intersection never give more than the parent; tools are filtered by kind", () => {
	const sources = definitions({
		"profiles/web.yaml": "tools: [read, web_*]\nmcp: { linear: '*' }\n",
		"agents/researcher.md": "---\nname: researcher\nprofile: web\ntools: web_search\n---\nResearch.\n",
		"agents/reader.md": "---\nname: reader\ntools: read, bash, write\nmcp: readonly\nskills: [research]\n---\nRead.\n",
		"agents/broken.md": "---\nname: broken\nmcp: 7\n---\n",
	});
	const profiles = new Profiles(sources);
	const agents = new Agents(sources, undefined as never);
	assert.match(agents.diagnostics.join("\n"), /broken\.md: mcp must be/u);
	const explore = agents.get("explore");
	assert.deepEqual(explore.narrowing, { tools: { allow: ["read", "bash"] }, mcp: { readOnly: true } }, "built-in read-only agents");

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

	// MCP tools follow mcp, never tools; tools only other tools call pass; code mode follows MCP.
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
	assert.deepEqual(deniedTools(underMain, installed), ["bash", "mcp__github__get_pr", "read"], "linear's tools stay: mcp is not tools");
	const readOnly = agentProfile(agents.get("reader"), UNRESTRICTED, profiles);
	assert.deepEqual(deniedTools(readOnly, installed), ["mcp__linear__create_issue"]);
	const noMcp = { name: "n", layers: [parseCapabilities({ mcp: "none" })] };
	assert.deepEqual(deniedTools(noMcp, installed), ["codemode", "mcp__github__get_pr", "mcp__linear__create_issue", "mcp__linear__list_issues"]);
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
async function session(files: Record<string, string>, script: { main: Step[]; child: Step[] }) {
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
	registry.install(PROFILE_SWITCHING);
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
	registry.uninstall(PROFILE_SWITCHING);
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

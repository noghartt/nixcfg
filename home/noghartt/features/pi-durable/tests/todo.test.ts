// The shared todo list: the tool's actions and claims, one list per root that subagents (a read-only one too) and swarm
// members edit along with it, concurrent edits that all land, a fork that starts with the list as of its fork point, a
// rerun after a reopen that adds nothing twice, the prompt section, /todo's parser, completions and host commands, and
// the profile keeping the tool. A Harness with a faux model scripted per conversation; no network.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	Harness,
	hook,
	LiveDoc,
	type Registry,
	ToolTask,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { Agents } from "./agents.ts";
import { createCapabilities } from "./capabilities.ts";
import type { Host } from "./host.ts";
import { allowsCommand, allowsTool, deniedTools, parseCapabilities, Profiles } from "./profiles.ts";
import { openDurable } from "./runtime.ts";
import { Sandboxes } from "./sandbox.ts";
import { readMeta } from "./sessions.ts";
import { Identity } from "./state.ts";
import { createOrchestration } from "./subagent.ts";
import { createSwarm, loadSwarmBoard, startSwarm, swarmInput } from "./swarm.ts";
import {
	applyTodo,
	commitTodo,
	createTodo,
	formatList,
	parseTodoCommand,
	rootOf,
	TodoDoc,
	todoCommand,
	todoCompletions,
	todoPanel,
	type TodoState,
	TODO_USAGE,
} from "./todo.ts";

const context = BACKGROUND_CONTEXT;

type Step = FauxResponseStep;
type Who = "main" | "child" | "member";
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

const Noop = defineExtension({
	name: "test-noop",
	tools: [
		defineTool({
			name: "noop",
			description: "Does nothing",
			parameters: obj({}),
			replay: "safe",
			execute: async () => ({ output: [{ type: "text" as const, text: "ok" }] }),
		}),
	],
});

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

/** A section as a request has it: the newest system message that sets it. */
function sectionOf(messages: readonly Message[], key: string): string | undefined {
	return (messages as unknown as { role: string; sections?: Record<string, string | null> }[])
		.filter((message) => message.role === "system" && message.sections !== undefined && key in message.sections)
		.at(-1)?.sections?.[key] ?? undefined;
}

/** A Harness with the todo, orchestration, swarm and capability extensions, and a faux model scripted per side. */
async function session(script: Partial<Record<Who, Step[]>>, options: { directory?: string; registry?: (registry: Registry) => void } = {}) {
	const directory = options.directory ?? mkdtempSync(join(tmpdir(), "pi-durable-todo-"));
	const sources = { agentDir: directory, cwd: directory, trusted: false };
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const profiles = new Profiles(sources);
	const host: Host = {
		sessionId: "1795802865031-todo",
		sessionDir: directory,
		cwd: directory,
		agents: new Agents(sources, undefined as never),
		profiles,
		registry,
		sandboxes: new Sandboxes(),
		harness: undefined,
	};
	registry.install(createCapabilities(registry, profiles));
	const { orchestration, tasks } = createOrchestration(host);
	registry.install(tasks);
	registry.install(orchestration);
	const swarm = createSwarm(host, orchestration);
	registry.install(swarm.extension);
	registry.install(Noop);
	registry.install(createTodo());
	options.registry?.(registry);
	const requests: Record<Who, Message[][]> = { main: [], child: [], member: [] };
	const route: Step = (input, opts, state, model) => {
		const text = JSON.stringify(input.messages);
		const who: Who = text.includes("a member of a swarm") ? "member" : text.includes("You are the subagent") ? "child" : "main";
		requests[who].push(input.messages);
		const step = script[who]?.shift() ?? fauxAssistantMessage("(nothing more)");
		return typeof step === "function" ? step(input, opts, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 80 }, () => route));
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry }, context);
	host.harness = harness;
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const ask = async (content: string) => (await root.submit({ type: "input", content }, context)).wait(context);
	return { directory, harness, root, ask, requests, swarm };
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** Every conversation idle for good. */
async function settled(harness: Harness): Promise<void> {
	for (let round = 0; round < 3; round++) {
		const ids = (await harness.commit((tx) => tx.scanConversations({}, 50), context)).items.map((record) => record.id);
		for (const id of ids) await until(async () => (await harness.snapshot(LiveDoc, id, context))?.run === undefined, `conversation ${id} to settle`);
		await harness.waitForIdle(context);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function entriesOf(harness: Harness, id: ConversationId): Promise<readonly EntryRecord[]> {
	const conversation = (await harness.conversation(id, context))!;
	return (await conversation.entries({ order: "ascending" }, 500, undefined, context)).items;
}

/** Tool results of a conversation's own calls, as text, with whether each is an error. */
async function results(harness: Harness, id: ConversationId, tool = "todo"): Promise<{ text: string; error: boolean }[]> {
	return (await entriesOf(harness, id))
		.filter((entry) => entry.kind === "pi.tool-result" && entry.conversationId === id)
		.map((entry) => entry.model![0] as { toolName: string; isError: boolean; content: { type: string; text?: string }[] })
		.filter((message) => message.toolName === tool)
		.map((message) => ({ text: message.content.map((part) => part.text ?? "").join(""), error: message.isError }));
}

const list = async (harness: Harness, id: ConversationId): Promise<Readonly<TodoState> | undefined> => harness.snapshot(TodoDoc, id, context);

async function childOf(harness: Harness): Promise<ConversationId> {
	const records = (await harness.commit((tx) => tx.scanConversations({}, 50), context)).items;
	return records.find((record) => record.owner !== undefined)!.id;
}

test("the todo tool plans, claims and closes items, refuses a taken item, and every result shows the list", async () => {
	const s = await session({
		main: [
			call("todo", { action: "add", items: [{ text: "parse the input" }, { text: "write the tool" }, { text: "tidy up" }] }),
			call("todo", { action: "update", id: 1, status: "in_progress" }),
			call("todo", { action: "update", id: 1, status: "done", note: "unit tests pass" }),
			call("todo", { action: "update", id: 2, status: "in_progress", owner: "worker-1" }),
			call("todo", { action: "update", id: 2, status: "in_progress" }),
			call("todo", { action: "remove", id: 3 }),
			call("todo", { action: "list" }),
			fauxAssistantMessage("planned"),
		],
	});
	try {
		assert.equal((await s.ask("plan it")).status, "done");
		const out = await results(s.harness, s.root.id);
		assert.equal(out.length, 7);
		assert.match(out[0]!.text, /^Added #1–#3\./u);
		assert.match(out[0]!.text, /Todo list: 0\/3 done, 3 pending\.\n#1 \[ \] parse the input\n#2 \[ \] write the tool\n#3 \[ \] tidy up/u);
		assert.match(out[1]!.text, /Updated #1: in_progress \(main\)\./u, "starting an unowned item claims it");
		assert.match(out[1]!.text, /#1 \[>\] parse the input \(main\)/u);
		assert.match(out[2]!.text, /#1 \[x\] parse the input \(main\) — unit tests pass/u);
		assert.equal(out[4]!.error, true, "an item someone else has in progress is not taken without owner");
		assert.match(out[4]!.text, /^Nothing changed: #2 is in progress by worker-1/u);
		assert.match(out[4]!.text, /#2 \[>\] write the tool \(worker-1\)/u, "a refusal still shows the list");
		assert.match(out[5]!.text, /^Removed #3\./u);
		assert.doesNotMatch(out[6]!.text, /tidy up/u);
		const doc = await list(s.harness, s.root.id);
		assert.deepEqual(
			doc?.items.map((item) => [item.id, item.status, item.owner, item.createdBy]),
			[
				[1, "done", "main", "main"],
				[2, "in_progress", "worker-1", "main"],
			],
		);
		assert.equal(doc?.next, 4, "ids are never reused");
		// The section is static but for whether the list has open items: none at first, then a line once it has some.
		const first = sectionOf(s.requests.main[0]!, "todo")!;
		assert.match(first, /Keep one item in_progress per owner/u);
		assert.match(first, /In the list you are "main"/u);
		assert.doesNotMatch(first, /open items now/u);
		assert.match(sectionOf(s.requests.main.at(-1)!, "todo")!, /The list has open items now/u);
		assert.doesNotMatch(sectionOf(s.requests.main.at(-1)!, "todo")!, /write the tool/u, "items never go into the prompt");
		const changes = s.requests.main.at(-1)!.filter(
			(message) => (message as unknown as { role: string; sections?: Record<string, unknown> }).role === "system" && "todo" in ((message as unknown as { sections?: Record<string, unknown> }).sections ?? {}),
		);
		assert.equal(changes.length, 2, "the section changed once in the whole run");
		assert.deepEqual(todoPanel(doc?.items), { head: "☐ 1/2 · ▸ #2 write the tool (worker-1)", rows: [] });
	} finally {
		await s.harness.close(context);
	}
});

test("a parent and its subagents edit one list at once and no edit is lost; one claim wins", async () => {
	const s = await session({
		main: [
			call("subagent", { agent: "general", name: "helper", background: true, task: "add your steps" }),
			call("todo", { action: "add", text: "main one" }),
			call("todo", { action: "add", text: "main two" }),
			fauxAssistantMessage("waiting"),
		],
		child: [call("todo", { action: "add", text: "child one" }), call("todo", { action: "add", text: "child two" }), fauxAssistantMessage("added")],
	});
	try {
		await s.ask("go");
		await until(async () => (await list(s.harness, s.root.id))?.items.length === 4, "four items");
		await settled(s.harness);
		const child = await childOf(s.harness);
		assert.equal(await rootOf(s.harness, child, context), s.root.id, "the subagent's list is its root's");
		const doc = (await list(s.harness, s.root.id))!;
		assert.deepEqual(doc.items.map((item) => item.id), [1, 2, 3, 4]);
		assert.deepEqual(doc.items.map((item) => item.createdBy).sort(), ["helper", "helper", "main", "main"]);
		assert.equal(await list(s.harness, child), undefined, "the subagent has no list of its own");

		// Straight at the document: many edits from both at once, each its own commit, all land with distinct ids.
		const edits = Array.from({ length: 30 }, (_, index) =>
			commitTodo(s.harness, s.root.id, { kind: "add", items: [{ text: `edit ${index}` }] }, { name: index % 2 === 0 ? "main" : "helper", now: index }, context),
		);
		assert.ok((await Promise.all(edits)).every((outcome) => outcome.ok));
		const after = (await list(s.harness, s.root.id))!;
		assert.equal(after.items.length, 34);
		assert.equal(new Set(after.items.map((item) => item.id)).size, 34);
		// Two agents starting the same item at once: the second sees the first's claim.
		const claims = await Promise.all(
			["main", "helper"].map((name) => commitTodo(s.harness, s.root.id, { kind: "update", ids: [5], status: "in_progress" }, { name, now: 1 }, context)),
		);
		assert.deepEqual(claims.map((claim) => claim.ok).sort(), [false, true]);
		assert.match(claims.find((claim) => !claim.ok)!.message, /in progress by (main|helper)/u);
	} finally {
		await s.harness.close(context);
	}
});

test("a read-only subagent sees its root's list, is offered todo, and closes the item it verified", async () => {
	const s = await session({
		main: [
			call("todo", { action: "add", items: [{ text: "parse" }, { text: "verify the parser", owner: "explore" }] }),
			call("subagent", { agent: "explore", task: "verify item 2" }),
			fauxAssistantMessage("delegated"),
		],
		child: [call("todo", { action: "list" }), call("todo", { action: "update", id: 2, status: "done", note: "read the parser" }), fauxAssistantMessage("verified")],
	});
	try {
		assert.equal((await s.ask("go")).status, "done");
		const tools = offered(s.requests.child[0]!);
		assert.ok(tools.includes("todo"), `todo is kept for a read-only agent: ${tools.join(", ")}`);
		assert.ok(!tools.includes("noop"), "its profile still narrows everything else");
		const child = await childOf(s.harness);
		const out = await results(s.harness, child);
		assert.match(out[0]!.text, /#1 \[ \] parse\n#2 \[ \] verify the parser \(explore\)/u, "the subagent reads main's list");
		assert.match(sectionOf(s.requests.child[0]!, "todo")!, /In the list you are "explore"/u);
		assert.match(sectionOf(s.requests.child[0]!, "todo")!, /The list has open items now/u, "a new subagent learns the list has open items");
		const item = (await list(s.harness, s.root.id))!.items[1]!;
		assert.equal(item.status, "done");
		assert.equal(item.note, "read the parser");
		assert.equal(item.updatedBy, "explore");
	} finally {
		await s.harness.close(context);
	}
	// The rule itself: todo, like conversations and sessions, passes any tools rule, and /todo any commands rule.
	const readOnly = { name: "reader", layers: [parseCapabilities({ tools: ["read"], commands: "none" })] };
	assert.ok(allowsTool(readOnly, { name: "todo" }, "pi-durable-todo"));
	assert.deepEqual(
		deniedTools(readOnly, [
			{ extension: { name: "pi-durable-todo" }, tool: { name: "todo" } },
			{ extension: { name: "test-noop" }, tool: { name: "noop" } },
		]),
		["noop"],
	);
	assert.ok(allowsCommand(readOnly, "todo"), "a session command");
});

test("swarm members and the coordinator share the coordinator's list; status and the board count it", async () => {
	const s = await session({
		main: [
			call("todo", { action: "add", items: [{ text: "build the thing", owner: "w" }, { text: "write the notes" }] }),
			call("swarm", { action: "add", name: "w", brief: "build the thing (todo #1)", agent: "general" }),
			call("swarm_wait", {}),
			call("swarm", { action: "status" }),
			fauxAssistantMessage("landed"),
		],
		member: [
			call("todo", { action: "update", id: 1, status: "in_progress" }),
			call("todo", { action: "update", id: 1, status: "done", note: "built and ran it" }),
			call("post_message", { text: "@coordinator [done] #1 built", wait: true }),
		],
	});
	try {
		await startSwarm(s.harness, s.root.id, "build it", s.swarm.tools);
		await s.root.submit({ type: "input", content: swarmInput("build it") }, context);
		await until(async () => (await results(s.harness, s.root.id, "swarm")).length === 2, "the coordinator's status call");
		await settled(s.harness);
		const member = await childOf(s.harness);
		assert.equal((await s.harness.snapshot(Identity, member, context))?.swarm, true);
		assert.equal(await rootOf(s.harness, member, context), s.root.id);
		const claimed = (await results(s.harness, member))[0]!;
		assert.match(claimed.text, /Updated #1: in_progress \(w\)/u, "the member claims the item assigned to it");
		assert.match(sectionOf(s.requests.member[0]!, "todo")!, /In the list you are "w"/u);
		assert.match(sectionOf(s.requests.member[0]!, "todo")!, /Claim the items you take on and keep them up to date/u, "the todo section's, not repeated in the swarm guide");
		assert.doesNotMatch(sectionOf(s.requests.member[0]!, "swarm")!, /todo/u);
		assert.match(sectionOf(s.requests.main[0]!, "swarm")!, /break the task into todo items with owners/u);
		const item = (await list(s.harness, s.root.id))!.items[0]!;
		assert.deepEqual([item.status, item.owner, item.updatedBy, item.note], ["done", "w", "w", "built and ran it"]);
		assert.equal(item.ownerId, member, "its claim bound the item to the member's conversation");
		const status = (await results(s.harness, s.root.id, "swarm"))[1]!.text;
		assert.match(status, /Shared todo 1\/2 done, 1 open; todo list shows the items\./u);
		const board = await loadSwarmBoard(s.harness);
		assert.deepEqual(board?.todo.map((entry) => entry.id), [1, 2]);
	} finally {
		await s.harness.close(context);
	}
});

test("a fork starts with the list as of its fork point and goes its own way", async () => {
	const s = await session({
		main: [
			call("todo", { action: "add", items: [{ text: "a" }, { text: "b" }] }),
			fauxAssistantMessage("planned"),
			call("todo", { action: "update", id: 1, status: "done" }),
			call("todo", { action: "add", text: "c" }),
			fauxAssistantMessage("moved on"),
		],
	});
	try {
		await s.ask("plan");
		const forkPoint = (await entriesOf(s.harness, s.root.id)).at(-1)!;
		await s.ask("go on");
		const doc = (await list(s.harness, s.root.id))!;
		assert.deepEqual(doc.items.map((item) => [item.text, item.status]), [["a", "done"], ["b", "pending"], ["c", "pending"]]);
		assert.deepEqual(
			(await s.harness.snapshotAsOf(TodoDoc, s.root.id, forkPoint.id, context))?.items.map((item) => [item.text, item.status]),
			[["a", "pending"], ["b", "pending"]],
			"the root's list as of the entry",
		);
		const branch = await s.root.fork(forkPoint.id, { ownership: { kind: "ownerless" } }, context);
		assert.equal(await rootOf(s.harness, branch.id, context), branch.id, "a branch is a root of its own");
		const copied = (await list(s.harness, branch.id))!;
		assert.deepEqual(copied.items.map((item) => [item.text, item.status]), [["a", "pending"], ["b", "pending"]]);
		assert.equal(copied.next, 3);
		await commitTodo(s.harness, branch.id, { kind: "add", items: [{ text: "d" }] }, { name: "main", now: 1 }, context);
		assert.deepEqual((await list(s.harness, branch.id))!.items.map((item) => `${item.id}:${item.text}`), ["1:a", "2:b", "3:d"]);
		assert.equal((await list(s.harness, s.root.id))!.items.length, 3, "the root's list is untouched");
	} finally {
		await s.harness.close(context);
	}
});

test("a rerun after a reopen finds the items its add made instead of adding them twice", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-todo-replay-"));
	let reached!: () => void;
	const atResult = new Promise<void>((resolve) => (reached = resolve));
	// Holds the call between its effect (the commit that added the items) and its result, until the Harness closes: a
	// crash at the worst moment.
	const Crash = defineExtension({
		name: "test-crash",
		hooks: [
			hook(ToolTask, {
				afterTool: async (toolCall, _result, _api, hookContext) => {
					if (toolCall.name !== "todo") return undefined;
					reached();
					await new Promise((_resolve, reject) => {
						const signal = hookContext.abortSignal;
						if (signal?.aborted) return reject(signal.reason);
						signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					});
					return undefined;
				},
			}),
		],
	});
	const first = await session(
		{ main: [call("todo", { action: "add", items: [{ text: "one" }, { text: "two" }] }), fauxAssistantMessage("never seen")] },
		{ directory, registry: (registry) => registry.install(Crash) },
	);
	await first.root.submit({ type: "input", content: "plan" }, context);
	await atResult;
	assert.equal((await list(first.harness, first.root.id))?.items.length, 2, "the items were committed before the cut");
	await first.harness.close(context);

	const second = await session({ main: [fauxAssistantMessage("planned")] }, { directory });
	try {
		await settled(second.harness);
		const doc = (await list(second.harness, second.root.id))!;
		assert.deepEqual(doc.items.map((item) => `${item.id}:${item.text}`), ["1:one", "2:two"], "nothing added twice");
		const out = await results(second.harness, second.root.id);
		assert.equal(out.length, 1);
		assert.match(out[0]!.text, /^Added #1–#2\./u, "the rerun reports what the first run added");
	} finally {
		await second.harness.close(context);
	}
});

test("/todo parses its subcommands, completes them and their ids, and edits the shown conversation's root list", async () => {
	assert.deepEqual(parseTodoCommand(""), { kind: "list" });
	assert.deepEqual(parseTodoCommand("list"), { kind: "list" });
	assert.deepEqual(parseTodoCommand("add  write the  docs "), { kind: "add", text: "write the  docs" });
	assert.deepEqual(parseTodoCommand("done 3 #5,6"), { kind: "done", ids: [3, 5, 6] });
	assert.deepEqual(parseTodoCommand("rm 2"), { kind: "remove", ids: [2] });
	assert.deepEqual(parseTodoCommand("remove #2"), { kind: "remove", ids: [2] });
	assert.deepEqual(parseTodoCommand("clear"), { kind: "clear", all: false });
	assert.deepEqual(parseTodoCommand("clear all"), { kind: "clear", all: true });
	for (const bad of ["add", "done", "done x", "rm", "clear some", "frob", "list 2"]) assert.equal(parseTodoCommand(bad).kind, "usage", bad);

	const items = [
		{ id: 1, text: "first", status: "done" as const, createdBy: "main", created: 0, updated: 0 },
		{ id: 2, text: "second", status: "pending" as const, createdBy: "main", created: 0, updated: 0 },
		{ id: 12, text: "twelfth", status: "in_progress" as const, owner: "w", createdBy: "w", created: 0, updated: 0 },
	];
	assert.deepEqual(todoCompletions("d", () => items)?.map((item) => item.value), ["done "]);
	assert.deepEqual(todoCompletions("done ", () => items)?.map((item) => item.value), ["done 2", "done 12"], "done offers open items");
	assert.deepEqual(todoCompletions("rm 1", () => items)?.map((item) => item.value), ["rm 1", "rm 12"]);
	assert.deepEqual(todoCompletions("done 2 1", () => items)?.map((item) => item.value), ["done 2 12"], "later ids after earlier ones");
	assert.deepEqual(todoCompletions("clear ", () => items)?.map((item) => item.value), ["clear all"]);
	assert.equal(todoCompletions("add x", () => items), null);

	const s = await session({});
	try {
		// A subagent's conversation shown: /todo acts on its root's list, as the user.
		const child = await s.harness.commit(async (tx) => {
			const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
			Object.assign(await tx.doc(Identity, created.id), { name: "helper", parent: s.root.id });
			return created.id;
		}, context);
		assert.equal(await todoCommand(s.harness, child, "add write the docs", 1, context), "Added #1.");
		assert.equal(await todoCommand(s.harness, s.root.id, "add ship it", 2, context), "Added #2.");
		assert.equal(await todoCommand(s.harness, child, "done 1", 3, context), "Updated #1: done.");
		assert.equal(await todoCommand(s.harness, child, "done 7", 3, context), "No item #7 in the list.");
		assert.match(await todoCommand(s.harness, child, "", 3, context), /#1 \[x\] write the docs\n#2 \[ \] ship it/u);
		assert.equal((await list(s.harness, s.root.id))?.items[0]?.updatedBy, "user");
		assert.equal(await todoCommand(s.harness, s.root.id, "clear", 4, context), "Cleared 1 finished item.");
		assert.equal(await todoCommand(s.harness, s.root.id, "rm 2", 4, context), "Removed #2.");
		assert.equal(await todoCommand(s.harness, s.root.id, "clear all", 4, context), "The todo list is empty.");
		assert.equal(formatList(await list(s.harness, s.root.id)), "The todo list is empty.");
		assert.equal((await list(s.harness, s.root.id))?.next, 3);
	} finally {
		await s.harness.close(context);
	}
});

test("openDurable: /todo edits the shown root's list, the view follows it, and the dashboard counts it", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-todo-open-"));
	const opened = await openDurable({ cwd, target: { kind: "new" } });
	try {
		const view = () => opened.view.current();
		await opened.controller.todo("add write the docs");
		await until(() => view().todo?.items.length === 1, "the view to follow the list");
		assert.ok(view().notices.some((notice) => notice.message === "Added #1."));
		await until(async () => (await readMeta(view().session.directory)).live?.activity?.startsWith("☐ 0/1") === true, "the dashboard's count");
		await opened.controller.todo("done 1");
		await until(() => view().todo?.items[0]?.status === "done", "the item done");
		await opened.controller.todo("frob");
		assert.ok(view().notices.some((notice) => notice.message === TODO_USAGE));
	} finally {
		await opened.close();
	}
});

test("results stay bounded on a long list, open items first", () => {
	const items = Array.from({ length: 80 }, (_, index) => ({
		id: index + 1,
		text: `step ${index + 1}`,
		status: (index < 60 ? "done" : "pending") as "done" | "pending",
		createdBy: "main",
		created: index,
		updated: index,
	}));
	const text = formatList({ items, next: 81 });
	const lines = text.split("\n");
	assert.equal(lines[0], "Todo list: 60/80 done, 20 pending.");
	assert.equal(lines.length, 1 + 30 + 1);
	assert.ok(lines.includes("#61 [ ] step 61") && lines.includes("#80 [ ] step 80"), "every open item is shown");
	assert.ok(lines.includes("#60 [x] step 60") && !lines.includes("#1 [x] step 1"), "the newest done ones fill the rest");
	assert.equal(lines.at(-1), "… 50 more not shown (todo list shows them all)");
});

test("claims are by conversation, not name: a second subagent of the same name cannot take the first's item", () => {
	const doc: TodoState = { items: [], next: 1 };
	const main = { name: "main", now: 1 };
	const first = { name: "general", now: 2, id: 5 };
	const second = { name: "general", now: 3, id: 9 };
	applyTodo(doc, { kind: "add", items: [{ text: "parser" }, { text: "docs", owner: "general" }, { text: "release" }] }, main);
	assert.match(applyTodo(doc, { kind: "update", ids: [1], status: "in_progress" }, first), /\(general\)/u);
	assert.deepEqual([doc.items[0]!.owner, doc.items[0]!.ownerId], ["general", 5]);
	assert.throws(
		() => applyTodo(doc, { kind: "update", ids: [1], status: "in_progress" }, second),
		/#1 is in progress by general \(conversation #5\); leave it, or pass owner to take it over/u,
	);
	assert.match(applyTodo(doc, { kind: "update", ids: [1], status: "done" }, first), /Updated #1: done/u, "the owner itself still closes it");
	// An item assigned by name goes to the first of that name to start it, and is then its alone.
	applyTodo(doc, { kind: "update", ids: [2], status: "in_progress" }, second);
	assert.equal(doc.items[1]!.ownerId, 9);
	assert.throws(() => applyTodo(doc, { kind: "update", ids: [2], status: "in_progress" }, first), /in progress by general \(conversation #9\)/u);
	assert.match(applyTodo(doc, { kind: "update", ids: [2], owner: "general", status: "in_progress" }, first), /owner general/u, "taken over explicitly");
	assert.equal(doc.items[1]!.ownerId, 5);
	// The list's own conversation has no id: `main` is unique in its list, also in a branch that carries the items on.
	applyTodo(doc, { kind: "update", ids: [3], status: "in_progress" }, main);
	assert.deepEqual([doc.items[2]!.owner, doc.items[2]!.ownerId], ["main", undefined]);
	assert.match(applyTodo(doc, { kind: "update", ids: [3], status: "in_progress" }, { name: "main", now: 4 }), /Updated #3/u);
	assert.throws(() => applyTodo(doc, { kind: "update", ids: [3], status: "in_progress" }, first), /in progress by main;/u);
	assert.doesNotMatch(formatList(doc), /conversation/u, "the list shows names only");
});

test("the todo section goes only into requests that offer the todo tool", async () => {
	const section = createTodo().sections!.find((entry) => entry.key === "todo")!;
	const noop = Noop.tools![0]!;
	// Gated before anything is read: a request without the tool needs no session at all.
	assert.equal(await section.render({ agent: { tools: [noop], callable: [noop], extensions: [] } } as never, context), undefined);
	assert.equal(await section.render({ agent: { tools: [], callable: [], extensions: [] } } as never, context), undefined);
});

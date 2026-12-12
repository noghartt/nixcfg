// How subagents wait and talk: a subagent's prompt tells it to wait in one blocking bash call (main's tells it to end
// its turn on a watcher), its watchers are stopped when it answers (a foreground call's result and a background
// subagent's report say which), and the line after a message says whether to reply: not to a sender its answer reaches
// on its own, nothing for an FYI (`expectReply: false`), and how to everyone else. A Harness with a faux model scripted
// per side; no network.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, type EntryRecord, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Agents } from "./agents.ts";
import { createCapabilities } from "./capabilities.ts";
import { SessionCodemode } from "./codemode.ts";
import type { Host } from "./host.ts";
import { createMessaging, replyNote, sendToSession, startInbox } from "./messaging.ts";
import { Profiles } from "./profiles.ts";
import { createPiPrompt } from "./prompt.ts";
import { PiResources } from "./resources.ts";
import { Sandboxes } from "./sandbox.ts";
import { answersToParent, Background, MESSAGE_KIND, REPORT_KIND } from "./state.ts";
import { createOrchestration } from "./subagent.ts";
import { createWatchExtension } from "./watch.ts";

const context = BACKGROUND_CONTEXT;

type Step = FauxResponseStep;
type Who = "main" | "child";
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** A Harness with the coding, watch, messaging, orchestration, prompt and code mode extensions; faux model per side. */
async function session(script: Partial<Record<Who, Step[]>>) {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-subagent-"));
	process.env.PI_DURABLE_WATCH_LOGS = join(directory, "logs");
	const sources = { agentDir: directory, cwd: directory, trusted: false };
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const profiles = new Profiles(sources);
	const host: Host = {
		sessionId: "1795802865031-subagent",
		sessionDir: directory,
		cwd: directory,
		agents: new Agents(sources, undefined as never),
		profiles,
		registry,
		sandboxes: new Sandboxes(),
		harness: undefined,
	};
	registry.install(CodingTools);
	registry.install(createCapabilities(registry, profiles));
	const { orchestration, tasks } = createOrchestration(host);
	registry.install(tasks);
	registry.install(orchestration);
	registry.install(createMessaging(host));
	registry.install(createWatchExtension(directory));
	registry.install(createPiPrompt(await PiResources.load(directory)));
	const codemode = new SessionCodemode(registry, () => ({ enabled: true }));
	codemode.apply();
	const requests: Record<Who, Message[][]> = { main: [], child: [] };
	const route: Step = (input, opts, state, model) => {
		const who: Who = JSON.stringify(input.messages).includes("You are the subagent") ? "child" : "main";
		requests[who].push(input.messages);
		const step = script[who]?.shift() ?? fauxAssistantMessage("(nothing more)");
		return typeof step === "function" ? step(input, opts, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 60 }, () => route));
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry }, context);
	host.harness = harness;
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const ask = async (content: string) => (await root.submit({ type: "input", content }, context)).wait(context);
	const close = async () => {
		await harness.close(context);
		await codemode.close();
		delete process.env.PI_DURABLE_WATCH_LOGS;
	};
	return { harness, root, ask, requests, close };
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function entriesOf(harness: Harness, id: ConversationId): Promise<readonly EntryRecord[]> {
	const conversation = (await harness.conversation(id, context))!;
	return (await conversation.entries({ order: "ascending" }, 500, undefined, context)).items;
}

/** The text of a conversation's own tool results for `tool`. */
async function results(harness: Harness, id: ConversationId, tool: string): Promise<string[]> {
	return (await entriesOf(harness, id))
		.filter((entry) => entry.kind === "pi.tool-result" && entry.conversationId === id)
		.map((entry) => entry.model![0] as { toolName: string; content: { type: string; text?: string }[] })
		.filter((message) => message.toolName === tool)
		.map((message) => message.content.map((part) => part.text ?? "").join(""));
}

/** What the model read for each input of a kind in a conversation (its user message, footer included). */
async function inputs(harness: Harness, id: ConversationId, kind: string): Promise<string[]> {
	return (await entriesOf(harness, id))
		.filter((entry) => entry.kind === kind && entry.conversationId === id)
		.map((entry) => JSON.stringify(entry.model));
}

async function reports(harness: Harness, id: ConversationId): Promise<string[]> {
	return (await entriesOf(harness, id))
		.filter((entry) => entry.kind === REPORT_KIND && entry.conversationId === id)
		.map((entry) => (entry.data as { text: string }).text);
}

async function childOf(harness: Harness): Promise<ConversationId> {
	const records = (await harness.commit((tx) => tx.scanConversations({}, 50), context)).items;
	return records.find((record) => record.owner !== undefined)!.id;
}

/** Every watcher the conversation started, by name, with whether its task has ended. */
async function watcherStates(harness: Harness, id: ConversationId): Promise<Record<string, boolean>> {
	const states: Record<string, boolean> = {};
	for (const watcher of Object.values((await harness.snapshot(Background, id, context))?.watchers ?? {})) {
		states[watcher.name] = (await harness.getTask(watcher.taskId, context))?.state.status === "terminal";
	}
	return states;
}

test("a subagent's prompt says to wait in one blocking bash call; main's keeps ending the turn on a watcher", async () => {
	const s = await session({
		main: [call("subagent", { agent: "general", name: "fg", task: "look around" }), fauxAssistantMessage("main done")],
		child: [fauxAssistantMessage("looked")],
	});
	try {
		await s.ask("delegate");
		const main = JSON.stringify(s.requests.main[0]);
		const child = JSON.stringify(s.requests.child[0]);
		// Main: end the turn and act on the report; a codemode loop may poll.
		assert.match(main, /Use watch for long-running commands \(test suites, builds, servers\) instead of blocking bash; end your turn/u);
		assert.match(main, /you poll \(loop over a bash sleep and a check/u);
		assert.doesNotMatch(main, /your turn ending is your answer/u);
		// A subagent: one blocking bash call with the log's tail and the exit status, watch only beside its work.
		assert.match(child, /You are a subagent: your turn ending is your answer/u);
		assert.match(child, /one blocking bash call with a timeout that fits it/u);
		assert.match(child, /tail -n 80 \/tmp\/<name>\.log; exit \$s/u);
		assert.match(child, /Use watch only for what runs beside your work/u);
		assert.match(child, /Never poll in a script/u);
		assert.match(child, /Prefer one codemode script over a chain of tool calls/u, "the rest of the code mode rule stays");
		assert.doesNotMatch(child, /end your turn and act on the report/u);
		assert.doesNotMatch(child, /you poll \(loop over a bash sleep/u);
		// Its preamble asks for no progress notes, only what it cannot go on without.
		assert.match(child, /send it no progress notes or acknowledgements/u);
		assert.doesNotMatch(child, /report progress/u);
		// The agents section tells main that subagents cannot fan out.
		assert.match(main, /Subagents have no orchestration tools: they cannot start subagents, parallel runs or swarms/u);
	} finally {
		await s.close();
	}
	// Swarm members wait on the board and keep main's guidance; branches have no identity.
	assert.equal(answersToParent({ parent: 1 }), true);
	assert.equal(answersToParent({ parent: 1, background: true }), true);
	assert.equal(answersToParent({ parent: 1, swarm: true }), false);
	assert.equal(answersToParent({}), false);
	assert.equal(answersToParent(undefined), false);
});

test("a foreground subagent's answer stops the watchers it left running, and its result says which", async () => {
	const s = await session({
		main: [call("subagent", { agent: "general", name: "fg", task: "start watchers" }), fauxAssistantMessage("main done")],
		child: [
			call("watch", { kind: "timer", name: "reminder", seconds: 3600 }),
			call("watch", { kind: "command", name: "server", command: "sleep 30" }),
			fauxAssistantMessage("child done"),
		],
	});
	try {
		await s.ask("delegate");
		const result = (await results(s.harness, s.root.id, "subagent")).join("\n");
		assert.match(result, /child done/u);
		assert.match(result, /Stopped its watchers still running: reminder, server\.\n\n\[subagent fg \(conversation #\d+\)\]$/u, result);
		const child = await childOf(s.harness);
		await until(async () => Object.values(await watcherStates(s.harness, child)).every(Boolean), "the watchers to end");
		assert.deepEqual(await watcherStates(s.harness, child), { reminder: true, server: true });
	} finally {
		await s.close();
	}
});

test("a background subagent's report stops its watchers, again at each later answer; the footer says its answer comes back", async () => {
	const s = await session({
		main: [
			call("subagent", { agent: "general", name: "helper", background: true, task: "watch and answer" }),
			fauxAssistantMessage("started"),
			call("conversations", { action: "send", target: "helper", message: "one more thing" }),
			fauxAssistantMessage("sent"),
			call("conversations", { action: "send", target: "helper", message: "fyi: fixed already", expectReply: false }),
			fauxAssistantMessage("fyi sent"),
		],
		child: [
			call("watch", { kind: "timer", name: "tick", seconds: 3600 }),
			fauxAssistantMessage("first answer"),
			call("watch", { kind: "timer", name: "tock", seconds: 3600 }),
			fauxAssistantMessage("second answer"),
			fauxAssistantMessage("noted"),
		],
	});
	try {
		await s.ask("go");
		await until(async () => (await reports(s.harness, s.root.id)).length === 3, "three reports");
		const child = await childOf(s.harness);
		const [first, second, third] = await reports(s.harness, s.root.id);
		assert.match(first!, /first answer\n\nStopped its watchers still running: tick\.$/u, first);
		assert.match(second!, /second answer\n\nStopped its watchers still running: tock\.$/u, second);
		assert.doesNotMatch(third!, /Stopped/u, "nothing was running");
		await until(async () => Object.values(await watcherStates(s.harness, child)).every(Boolean), "the watchers to end");
		assert.deepEqual(await watcherStates(s.harness, child), { tick: true, tock: true });

		const messages = await inputs(s.harness, child, MESSAGE_KIND);
		assert.equal(messages.length, 2);
		assert.match(messages[0]!, /one more thing\\n\\n\(Your answer reaches #1 on its own; send nothing back for this\.\)/u, messages[0]);
		assert.match(messages[1]!, /fyi: fixed already\\n\\n\(No reply needed\.\)/u, messages[1]);
		assert.doesNotMatch(messages.join("\n"), /Reply with the conversations tool/u);
		// The card shows the message without the footer.
		const cards = (await entriesOf(s.harness, child)).filter((entry) => entry.kind === MESSAGE_KIND).map((entry) => (entry.data as { text: string }).text);
		assert.deepEqual(cards, ["one more thing", "fyi: fixed already"]);
		await until(async () => (await s.harness.snapshot(LiveDoc, s.root.id, context))?.run === undefined, "main to settle");
	} finally {
		await s.close();
	}
});

test("a subagent writing to its parent is asked for a reply; footers for peers, FYIs and other sessions", async () => {
	const s = await session({
		main: [call("subagent", { agent: "general", name: "asker", task: "ask, then answer" }), fauxAssistantMessage("main done")],
		child: [call("conversations", { action: "send", target: "parent", message: "which branch?" }), fauxAssistantMessage("asked")],
	});
	try {
		await s.ask("delegate");
		const child = await childOf(s.harness);
		await until(async () => (await inputs(s.harness, s.root.id, MESSAGE_KIND)).length === 1, "the question");
		const [question] = await inputs(s.harness, s.root.id, MESSAGE_KIND);
		assert.match(question!, new RegExp(`which branch\\?\\\\n\\\\n\\(Reply with the conversations tool: send to \\\\"#${child}\\\\"\\.\\)`, "u"), question);
	} finally {
		await s.close();
	}

	const sender = 1 as ConversationId;
	const answers = "(Your answer reaches #1 on its own; send nothing back for this.)";
	const reply = '(Reply with the conversations tool: send to "#1".)';
	assert.equal(replyNote({ parent: 1 }, sender, true), answers, "its own foreground subagent: the call's result");
	assert.equal(replyNote({ parent: 3, background: true }, sender, true), answers, "any background subagent: reported to the sender");
	assert.equal(replyNote({ parent: 3 }, sender, true), reply, "a peer: another conversation's subagent");
	assert.equal(replyNote({ parent: 1, swarm: true }, sender, true), reply, "a swarm member's answers go nowhere");
	assert.equal(replyNote(undefined, 2 as ConversationId, true), '(Reply with the conversations tool: send to "#2".)', "main, from a subagent");
	assert.equal(replyNote({ parent: 1 }, sender, false), "(No reply needed.)");
	assert.equal(replyNote(undefined, sender, false), "(No reply needed.)");

	// Another session's message: a reply asked for by default, none for an FYI.
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-subagent-inbox-"));
	const from = { session: "1795802865031-other", cwd: "/tmp/other", conversation: 4, label: "main" };
	await sendToSession(directory, { from, text: "a question" });
	await sendToSession(directory, { from, text: "just so you know", expectReply: false });
	const delivered: string[] = [];
	const conversation = { submit: async (input: { content: string }) => void delivered.push(input.content) };
	const fake = { conversation: async () => conversation, root: async () => conversation } as unknown as Harness;
	const stop = startInbox(directory, fake, (error) => assert.fail(String(error)));
	try {
		await until(() => delivered.length === 2, "both inbox messages");
	} finally {
		stop();
	}
	// Sent in the same millisecond, they may arrive in either order.
	const question = delivered.find((text) => text.includes("a question"))!;
	const fyi = delivered.find((text) => text.includes("just so you know"))!;
	assert.match(question, /a question\n\n\(Reply with the sessions tool: send to session 1795802865031-other, conversation 4\.\)$/u);
	assert.match(fyi, /just so you know\n\n\(No reply needed\.\)$/u);
});

test("conversations stop on a background subagent stops its watchers too, and says which", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	const s = await session({
		main: [
			call("subagent", { agent: "general", name: "helper", background: true, task: "watch and work" }),
			fauxAssistantMessage("started"),
			call("conversations", { action: "stop", target: "helper" }),
			fauxAssistantMessage("stopped it"),
		],
		child: [
			call("watch", { kind: "timer", name: "tick", seconds: 3600 }),
			// Busy until stopped: the model request ends with the abort.
			async (_input, options) => {
				await Promise.race([gate, new Promise((resolve) => options?.signal?.addEventListener("abort", resolve))]);
				return fauxAssistantMessage("late");
			},
		],
	});
	try {
		await s.ask("go");
		const child = await childOf(s.harness);
		await until(async () => (await watcherStates(s.harness, child)).tick === false, "the watcher to run");
		await s.ask("stop it");
		const [stopped] = await results(s.harness, s.root.id, "conversations");
		assert.match(stopped!, /^Stopped the current work of .*helper.*\nStopped its watchers still running: tick\.$/su, stopped);
		await until(async () => (await watcherStates(s.harness, child)).tick === true, "the watcher to end");
	} finally {
		release();
		await s.close();
	}
});

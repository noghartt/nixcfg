// How subagents wait and talk: a subagent's prompt tells it to wait in one blocking bash call (main's tells it to end
// its turn on a watcher), its watchers are stopped when it answers (a foreground call's result and a background
// subagent's report say which), and the line after a message says whether to reply: not to a sender its answer reaches
// on its own, nothing for an FYI (`expectReply: false`), and how to everyone else. A Harness with a faux model scripted
// per side; no network.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	type FauxResponseStep,
	fauxProvider,
	fauxToolCall,
	type Message,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type ConversationId,
	createRegistry,
	type EntryRecord,
	Harness,
	LiveDoc,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Agents, agySubagentModel, isLightModel, MIN_TECHNICAL_MODEL, parseThinking, subagentFloor } from "./agents.ts";
import { createCapabilities } from "./capabilities.ts";
import { SessionCodemode } from "./codemode.ts";
import type { Host } from "./host.ts";
import { createMessaging, replyNote, sendToSession, startInbox } from "./messaging.ts";
import { Profiles } from "./profiles.ts";
import { createPiPrompt, SUBAGENT_CODEMODE_GUIDELINE } from "./prompt.ts";
import { PiResources } from "./resources.ts";
import { Sandboxes } from "./sandbox.ts";
import { answersToParent, Background, Identity, MESSAGE_KIND, REPORT_KIND } from "./state.ts";
import { createOrchestration, cutAnswer, fitAnswers, stopSubagentWatchers } from "./subagent.ts";
import { createWatchExtension, stopWatchers } from "./watch.ts";

const context = BACKGROUND_CONTEXT;

type Step = FauxResponseStep;
/** main (and its branches), a subagent with a script of its own name, or any other subagent (`child`). */
type Who = string;
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/**
 * A Harness with the coding, watch, messaging, orchestration, prompt and code mode extensions; faux model per side: a
 * subagent whose name has a script runs that one, so subagents working at once each keep their order.
 */
async function session(script: Record<Who, Step[]>, thinkingLevel?: ModelThinkingLevel) {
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
	const requests: Record<"main" | "child", Message[][]> & Record<Who, Message[][]> = { main: [], child: [] };
	const route: Step = (input, opts, state, model) => {
		const name = /You are the subagent \\"([^"\\]+)\\"/u.exec(JSON.stringify(input.messages))?.[1];
		const who: Who = name === undefined ? "main" : script[name] !== undefined ? name : "child";
		(requests[who] ??= []).push(input.messages);
		const step = script[who]?.shift() ?? fauxAssistantMessage("(nothing more)");
		return typeof step === "function" ? step(input, opts, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 200 }, () => route));
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry }, context);
	host.harness = harness;
	const root = await harness.root(context, {
		agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" }, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) },
	});
	harness.resume();
	const ask = async (content: string) => (await root.submit({ type: "input", content }, context)).wait(context);
	const close = async () => {
		await harness.close(context);
		await codemode.close();
		delete process.env.PI_DURABLE_WATCH_LOGS;
	};
	return { harness, host, root, ask, requests, script, close };
}

/** A model step that waits for `gate` (or the request's abort) before it answers with `then`. */
function gated(gate: Promise<void>, then: ReturnType<typeof fauxAssistantMessage>): Step {
	return async (_input, options) => {
		await Promise.race([gate, new Promise((resolve) => options?.signal?.addEventListener("abort", resolve))]);
		return then;
	};
}

function gate(): { promise: Promise<void>; open: () => void } {
	let open!: () => void;
	const promise = new Promise<void>((resolve) => (open = resolve));
	return { promise, open };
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
		// Main: end the turn and act on the report; never a polling script, which would contradict that.
		assert.match(main, /Use watch for long-running commands \(test suites, builds, servers\) instead of blocking bash; end your turn/u);
		assert.match(main, /Never poll in a script \(scripts have no timers\): to wait, use watch, or in a swarm call swarm_wait alone\./u);
		assert.doesNotMatch(main, /you poll|loop over a bash sleep/u, "no codemode polling recipe");
		assert.doesNotMatch(main, /your turn ending is your answer/u);
		// A subagent: one blocking bash call with the log's tail and the exit status, watch only beside its work.
		assert.match(child, /You are a subagent: your turn ending is your answer/u);
		assert.match(child, /one blocking bash call with a timeout that fits it/u);
		assert.match(child, /tail -n 80 \/tmp\/<name>\.log; exit \$s/u);
		assert.match(child, /Use watch only for what runs beside your work/u);
		assert.match(child, /Use plain tool calls for a single simple call\. Never poll in a script\./u, "short: SUBAGENT_WAIT says where to wait");
		assert.match(child, /Prefer one codemode script over a chain of tool calls/u, "the rest of the code mode rule stays");
		assert.match(child, /`set -o pipefail` for a pipeline; never a trailing `; echo EXIT=\$\?`/u);
		assert.doesNotMatch(child, /swarm_wait alone/u, "main's waiting is not a subagent's");
		assert.doesNotMatch(child, /instead of blocking bash; end your turn and act on the report/u);
		// The watch description is the same for everyone: it covers branches and swarm members, not only main.
		assert.match(main, /keep working, or, unless you are a subagent, end your turn and act on the report when it arrives/u);
		assert.doesNotMatch(main, /in the main conversation end your turn/u);
		// Its preamble asks for no progress notes, only what it cannot go on without.
		assert.match(child, /send it no progress notes or acknowledgements/u);
		assert.doesNotMatch(child, /report progress/u);
		// The agents section tells main that subagents cannot fan out.
		assert.match(main, /Subagents have no orchestration tools: they cannot start subagents, parallel runs or swarms/u);
		// When to delegate (breadth, a fresh mind, output kept out) and the task's answer contract: main's only.
		assert.match(main, /Delegate for breadth \(independent pieces at once/u);
		assert.match(main, /for a fresh mind \(reviewing or verifying your own work/u);
		assert.match(main, /Do it yourself when a few direct tool calls would do/u);
		assert.match(main, /say what its answer must contain and in what shape/u);
		assert.match(main, /Every task is a full agent run, so group small steps into one task/u);
		assert.match(main, /an isolated subagent's work comes back as a branch for you to review and merge/u);
		assert.doesNotMatch(child, /Delegate for breadth|say what its answer must contain/u, "a subagent cannot delegate");
		// Each delegation rule once: the tool descriptions keep to their parameters' mechanics.
		for (const rule of [/never ask (?:one|a subagent) to\b/gu, /review and merge/gu, /group small steps/gu, /isolation worktree/gu]) {
			assert.equal(main.match(rule)?.length ?? 0, 1, `${rule} once in main's request`);
		}
		// The subagent's side of that contract.
		assert.match(child, /Answer with what the task \(or your agent's instructions\) asks for, in that shape/u);
	} finally {
		await s.close();
	}
	// Swarm members wait on the board and keep main's guidance; branches have no identity.
	assert.equal(answersToParent({ parent: 1 }), true);
	assert.equal(answersToParent({ parent: 1, background: true }), true);
	assert.equal(answersToParent({ parent: 1, swarm: true }), false);
	assert.equal(answersToParent({}), false);
	assert.equal(answersToParent(undefined), false);
	// Without bash (the research agents) the rule never sends it to a bash call it cannot make.
	assert.match(SUBAGENT_CODEMODE_GUIDELINE, /Never poll in a script\.$/u);
	assert.doesNotMatch(SUBAGENT_CODEMODE_GUIDELINE, /bash|watch|swarm_wait/u);
});

test("inside Rex, watch's pane is suggested once, in the rex section; a subagent's says nothing of how it waits", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-subagent-rex-"));
	const bin = join(dir, "rex");
	// A stand-in `rex`: its session-start text is one line, to which the tab-naming paragraph is appended.
	writeFileSync(bin, "#!/bin/sh\necho \"You're running in a Rex terminal.\"\n");
	chmodSync(bin, 0o755);
	const before = { REX_BLOCK: process.env.REX_BLOCK, REX_SESSION: process.env.REX_SESSION, PI_DURABLE_REX: process.env.PI_DURABLE_REX };
	Object.assign(process.env, { REX_BLOCK: "block:test", PI_DURABLE_REX: bin });
	delete process.env.REX_SESSION;
	try {
		const s = await session({
			main: [call("subagent", { agent: "general", name: "fg", task: "look around" }), fauxAssistantMessage("main done")],
			child: [fauxAssistantMessage("looked")],
		});
		try {
			await s.ask("delegate");
			const main = JSON.stringify(s.requests.main[0]);
			const child = JSON.stringify(s.requests.child[0]);
			assert.match(main, /You're running in a Rex terminal\./u, "the rex section");
			assert.equal(main.match(/pane: true/gu)?.length, 1, "main hears of pane once");
			assert.match(main, /Reuse the name for a rerun: the finished tab of the same name is replaced/u, "in watch's own parameter");
			assert.equal(child.match(/pane: true/gu)?.length, 1, "so does a subagent");
			assert.match(child, /You run inside Rex, as a subagent/u);
			assert.match(child, /Open\\nnothing else in Rex unless your task asks/u);
			assert.doesNotMatch(child, /never in a watcher|Wait for tests and builds/u, "waiting is SUBAGENT_WAIT's, said once");
		} finally {
			await s.close();
		}
	} finally {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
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
	assert.equal(replyNote({ parent: 1 }, sender, true), reply, "its own foreground subagent: its call has returned, nothing brings an answer back");
	assert.equal(replyNote({ parent: 3, background: true }, sender, true), answers, "any background subagent: reported to the sender");
	assert.equal(replyNote({ parent: 1, background: true }, sender, true), answers, "its own background subagent");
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

test("a foreground subagent messaged after its call returned is asked to reply: nothing brings that answer back", async () => {
	const s = await session({
		main: [call("subagent", { agent: "general", name: "fg", task: "look around" }), fauxAssistantMessage("main done")],
		child: [fauxAssistantMessage("looked"), fauxAssistantMessage("noted")],
	});
	try {
		await s.ask("delegate");
		const child = await childOf(s.harness);
		s.script.main!.push(call("conversations", { action: "send", target: "fg", message: "one more question" }), fauxAssistantMessage("sent"));
		await s.ask("ask it more");
		await until(async () => (await inputs(s.harness, child, MESSAGE_KIND)).length === 1, "the message");
		const [message] = await inputs(s.harness, child, MESSAGE_KIND);
		assert.match(message!, /one more question\\n\\n\(Reply with the conversations tool: send to \\"#1\\"\.\)/u, message);
		await until(async () => (await s.harness.snapshot(LiveDoc, child, context))?.run === undefined, "the subagent to settle");
	} finally {
		await s.close();
	}
});

test("a name resolves in the caller's own namespace first; one two other conversations use is refused; task #N is a task ID", async () => {
	const step = gate();
	const hold = gate();
	const s = await session({
		main: [
			call("subagent", { agent: "general", name: "h1", background: true, task: "serve, then stop yours" }),
			call("subagent", { agent: "general", name: "h2", background: true, task: "serve" }),
			fauxAssistantMessage("started"),
		],
		h1: [
			call("watch", { kind: "timer", name: "server", seconds: 3600 }),
			gated(step.promise, call("conversations", { action: "stop", target: "server" })),
			gated(hold.promise, fauxAssistantMessage("h1 done")),
		],
		h2: [call("watch", { kind: "timer", name: "server", seconds: 3600 }), gated(hold.promise, fauxAssistantMessage("h2 done"))],
	});
	try {
		await s.ask("go");
		const agents = (await s.harness.snapshot(Background, s.root.id, context))!.agents;
		const h1 = agents.h1!.conversationId!;
		const h2 = agents.h2!.conversationId!;
		await until(async () => (await watcherStates(s.harness, h1)).server === false, "h1's server");
		await until(async () => (await watcherStates(s.harness, h2)).server === false, "h2's server");

		// Main has no "server" of its own, and two of its subagents do: refused, both listed.
		s.script.main!.push(call("conversations", { action: "stop", target: "server" }), fauxAssistantMessage("refused"));
		await s.ask("stop the server");
		const refused = (await results(s.harness, s.root.id, "conversations")).at(-1)!;
		assert.match(refused, /"server" names more than one agent or watcher; give its #id or task #N instead:/u, refused);
		assert.match(refused, new RegExp(`- watch server \\(task #\\d+\\) of subagent h1 \\(#${h1}\\), running`, "u"), refused);
		assert.match(refused, new RegExp(`- watch server \\(task #\\d+\\) of subagent h2 \\(#${h2}\\), running`, "u"), refused);
		assert.equal((await watcherStates(s.harness, h1)).server, false);
		assert.equal((await watcherStates(s.harness, h2)).server, false);

		// Main starts one of its own; h1 stops "server": its own, not main's nor h2's.
		s.script.main!.push(call("watch", { kind: "timer", name: "server", seconds: 3600 }), fauxAssistantMessage("mine"));
		await s.ask("start yours");
		step.open();
		await until(async () => (await watcherStates(s.harness, h1)).server === true, "h1's server to end");
		assert.match((await results(s.harness, h1, "conversations")).at(-1)!, /^Stopped watch server \(task #\d+\)\.$/u);
		assert.equal((await watcherStates(s.harness, s.root.id)).server, false, "main's runs on");
		assert.equal((await watcherStates(s.harness, h2)).server, false, "h2's runs on");

		// Main's "server" is its own, before h2's.
		s.script.main!.push(call("conversations", { action: "stop", target: "server" }), fauxAssistantMessage("stopped mine"));
		await s.ask("stop yours");
		assert.match((await results(s.harness, s.root.id, "conversations")).at(-1)!, /^Stopped watch server \(task #\d+\)\.$/u);
		assert.equal((await watcherStates(s.harness, s.root.id)).server, true);
		assert.equal((await watcherStates(s.harness, h2)).server, false, "h2's runs on");

		// "task #1" is task 1 (there is none: 1 is main), never the watcher named so.
		s.script.main!.push(
			call("watch", { kind: "timer", name: "task #1", seconds: 3600 }),
			call("conversations", { action: "stop", target: "task #1" }),
			fauxAssistantMessage("done"),
		);
		await s.ask("try a task");
		assert.match((await results(s.harness, s.root.id, "conversations")).at(-1)!, /No Antigravity subagent or watcher is task #1/u);
		assert.equal((await watcherStates(s.harness, s.root.id))["task #1"], false, "the watcher named task #1 runs on");
	} finally {
		step.open();
		hold.open();
		await s.close();
	}
});

test("a stop is replay-stable: the target it resolved is its memo, so a rerun never reaches a run that took the name since", async () => {
	const s = await session({
		main: [
			call("watch", { kind: "timer", name: "server", seconds: 3600 }),
			fauxAssistantMessage("one"),
			call("watch", { kind: "timer", name: "server", seconds: 3600 }),
			fauxAssistantMessage("two"),
		],
	});
	try {
		await s.ask("start one");
		const [first] = Object.values((await s.harness.snapshot(Background, s.root.id, context))!.watchers);
		// The conversations tool as a stop call runs it, with its memos in memory: a rerun is the same call again.
		const tool = createMessaging(s.host).tools!.find((candidate) => candidate.name === "conversations")!;
		const memos = new Map<string, unknown>();
		const written: { name: string; firstRunning: boolean }[] = [];
		const api = {
			conversationId: s.root.id,
			memo: async (name: string, ...rest: unknown[]) => {
				if (rest.length === 2 && !memos.has(name)) {
					memos.set(name, rest[0]);
					written.push({ name, firstRunning: (await watcherStates(s.harness, s.root.id)).server === false });
				}
				return memos.get(name);
			},
		} as unknown as ToolExecutionApi;
		const stop = async () =>
			(await tool.execute({ action: "stop", target: "server" } as never, api, context)) as { output: { text: string }[] };
		assert.equal((await stop()).output[0]!.text, `Stopped watch server (task #${first!.taskId}).`);
		assert.deepEqual(written, [{ name: "target", firstRunning: true }], "kept before anything was stopped");
		assert.deepEqual(memos.get("target"), { kind: "watcher", taskId: first!.taskId, label: `watch server (task #${first!.taskId})` });

		// A new "server" takes the name; the rerun after a crash stops what the call meant, not it.
		await s.ask("start another");
		const second = Object.values((await s.harness.snapshot(Background, s.root.id, context))!.watchers).find(
			(watcher) => watcher.taskId !== first!.taskId,
		)!;
		assert.equal((await stop()).output[0]!.text, `watch server (task #${first!.taskId}) has already ended.`);
		assert.equal((await s.harness.getTask(second.taskId, context))?.state.status === "terminal", false, "the new one runs on");
		// A new call resolves the name afresh: the one still running.
		memos.clear();
		assert.equal((await stop()).output[0]!.text, `Stopped watch server (task #${second.taskId}).`);
	} finally {
		await s.close();
	}
});

test("stopping a branch from another conversation leaves the branch's watchers alone: only a subagent's go with its work", async () => {
	let branchId = 0;
	const s = await session({
		main: [call("watch", { kind: "timer", name: "main-tick", seconds: 3600 }), fauxAssistantMessage("started")],
	});
	try {
		await s.ask("go");
		const last = (await entriesOf(s.harness, s.root.id)).at(-1)!;
		const branch = await s.root.fork(last.id, { ownership: { kind: "ownerless" } }, context);
		branchId = branch.id;
		s.script.main!.push(call("watch", { kind: "timer", name: "branch-tick", seconds: 3600 }), fauxAssistantMessage("branch started"));
		await (await branch.submit({ type: "input", content: "start yours" }, context)).wait(context);
		assert.equal((await watcherStates(s.harness, branch.id))["branch-tick"], false);

		s.script.main!.push(call("conversations", { action: "stop", target: `#${branchId}` }), fauxAssistantMessage("stopped it"));
		await s.ask("stop the branch");
		const stopped = (await results(s.harness, s.root.id, "conversations")).at(-1)!;
		assert.match(stopped, new RegExp(`^Stopped the current work of branch #${branchId}; it keeps its transcript and takes new messages\\.$`, "u"), stopped);
		// The stop left an empty Identity document on the branch; that does not make it a subagent.
		assert.deepEqual(await s.harness.snapshot(Identity, branch.id, context), {});
		assert.equal((await watcherStates(s.harness, branch.id))["branch-tick"], false, "the branch's watcher runs on");
		assert.equal((await watcherStates(s.harness, s.root.id))["main-tick"], false, "and so does main's");
		// The helper /stop uses too (with the Harness as reader, as the TUI has no tool call).
		assert.deepEqual(await stopSubagentWatchers(s.harness, s.harness, branch.id, {}, {}, context), []);
		assert.equal((await watcherStates(s.harness, branch.id))["branch-tick"], false);
	} finally {
		await s.close();
	}
});

test("a Reporter stops only the watchers of the work it reports, also when it runs late, and waits for the Harness", async () => {
	const answer = gate();
	const hold = gate();
	const s = await session({
		main: [call("subagent", { agent: "general", name: "helper", background: true, task: "watch and answer" }), fauxAssistantMessage("started")],
		helper: [
			call("watch", { kind: "timer", name: "tick", seconds: 3600 }),
			gated(answer.promise, fauxAssistantMessage("first answer")),
			call("watch", { kind: "timer", name: "tock", seconds: 3600 }),
			gated(hold.promise, fauxAssistantMessage("second answer")),
		],
	});
	const harness = s.harness;
	try {
		await s.ask("go");
		const child = (await harness.snapshot(Background, s.root.id, context))!.agents.helper!.conversationId!;
		await until(async () => (await watcherStates(harness, child)).tick === false, "tick");
		// Its Reporter finds no Harness (as before a reopened session sets it): it waits instead of stopping nothing.
		s.host.harness = undefined;
		answer.open();
		await until(
			async () =>
				(await harness.commit((tx) => tx.scanTasks({ kind: "pi-durable.subagent-reporter", status: "sleeping" }, 10), context)).items.some(
					(task) => (task.state as { checkpoint?: { waits?: number } }).checkpoint?.waits !== undefined,
				),
			"the Reporter to wait for the Harness",
		);
		// Meanwhile a later message starts more work, and a watcher of its own.
		await (await harness.conversation(child, context))!.submit({ type: "input", content: "one more thing", whenBusy: "followUp" }, context);
		await until(async () => (await watcherStates(harness, child)).tock === false, "tock");
		s.host.harness = harness;
		await until(async () => (await reports(harness, s.root.id)).length === 1, "the first report");
		const [first] = await reports(harness, s.root.id);
		assert.match(first!, /first answer\n\nStopped its watchers still running: tick\.$/u, first);
		assert.deepEqual(await watcherStates(harness, child), { tick: true, tock: false }, "the later message's watcher runs on");
	} finally {
		s.host.harness = harness;
		answer.open();
		hold.open();
		await s.close();
	}
});

test("stopWatchers names only the watchers it stopped, and leaves those at or above its bound", async () => {
	const watchers = {
		"10": { taskId: 10, name: "old", kind: "timer", description: "" },
		"12": { taskId: 12, name: "stuck", kind: "timer", description: "" },
		"20": { taskId: 20, name: "new", kind: "timer", description: "" },
	};
	const caller = {
		snapshot: async () => ({ agents: {}, watchers }),
		getTask: async () => ({ state: { status: "running" } }),
	} as unknown as Parameters<typeof stopWatchers>[0];
	const aborted: number[] = [];
	const abort = async (taskId: number) => {
		if (taskId === 12) throw new Error("cannot stop");
		aborted.push(taskId);
	};
	assert.deepEqual(await stopWatchers(caller, abort as never, 5 as ConversationId, { before: 15 }, context), ["old"]);
	assert.deepEqual(aborted, [10], "12 failed, 20 is newer than the bound");
	assert.deepEqual(await stopWatchers(caller, abort as never, 5 as ConversationId, {}, context), ["old", "new"]);
});

test("subagent thinking: never below medium; agy variants follow it; unknown levels fail", () => {
	assert.equal(subagentFloor("off"), "medium");
	assert.equal(subagentFloor("low"), "medium");
	assert.equal(subagentFloor("high"), "high");
	assert.equal(parseThinking(undefined), undefined);
	assert.equal(parseThinking(" XHigh "), "xhigh");
	assert.throws(() => parseThinking("huge"), /Unknown thinking level/u);
	assert.equal(agySubagentModel("gemini-4-neon-high", undefined), "gemini-4-neon-high", "the agent's own variant");
	assert.equal(agySubagentModel("gemini-4-neon-low", undefined), "gemini-4-neon-medium");
	assert.equal(agySubagentModel("gemini-4-neon-high", "low"), "gemini-4-neon-medium");
	assert.equal(agySubagentModel("claude-opus-5-5-medium", "xhigh"), "claude-opus-5-5-high");
	assert.equal(agySubagentModel("claude-sonnet-5-5-high", undefined), "claude-opus-5-5-high", "technical work on Opus");
	assert.equal(agySubagentModel("claude-sonnet-5-5-low", undefined), "claude-opus-5-5-medium");
	assert.equal(agySubagentModel("claude-sonnet-5-5-low", undefined, true), "claude-sonnet-5-5-medium", "a light agent");
});

test("technical work never runs below Opus 5.5: Sonnet and Haiku only for light agents", () => {
	assert.ok(isLightModel("claude-sonnet-5-5") && isLightModel("anthropic.claude-haiku-4-5-v1") && isLightModel("Claude-Sonnet-4"));
	assert.ok(!isLightModel("claude-opus-5-5") && !isLightModel("gpt-6.3-astra") && !isLightModel("gemini-4-neon-high"));
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-light-"));
	mkdirSync(join(dir, "agents"));
	writeFileSync(join(dir, "agents", "lookup.md"), "---\nname: lookup\ndescription: lookups\nlight: true\n---\nAnswer with it.\n");
	const agents = new Agents({ agentDir: dir, cwd: dir, trusted: false }, undefined as never);
	const sonnet = { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, thinkingLevel: "low" as const };
	assert.deepEqual(agents.subagentModel(agents.get("general"), undefined, sonnet), {
		model: MIN_TECHNICAL_MODEL,
		thinkingLevel: "medium",
	});
	assert.deepEqual(agents.subagentModel(agents.get("lookup"), undefined, sonnet), { thinkingLevel: "medium" }, "keeps its parent's");
	assert.match(agents.describe(), /- lookup: lookups \(light: simple tasks only\)/u);
	const opus = { model: { provider: "openai-codex", modelId: "gpt-6.3-astra" } };
	assert.deepEqual(agents.subagentModel(agents.get("worker"), "high", opus), { thinkingLevel: "high" });
});

test("a subagent runs at the level its task asks, else its parent's, never below medium", async () => {
	const s = await session(
		{
			main: [
				call("subagent", { agent: "general", name: "plain", task: "look" }),
				call("subagent", { agent: "general", name: "deep", task: "think", thinking: "xhigh" }),
				call("subagent", { agent: "general", name: "bad", task: "think", thinking: "huge" }),
				fauxAssistantMessage("main done"),
			],
			child: [fauxAssistantMessage("done"), fauxAssistantMessage("done")],
		},
		"low",
	);
	try {
		await s.ask("delegate");
		const levels: Record<string, string | undefined> = {};
		for (const record of (await s.harness.commit((tx) => tx.scanConversations({}, 50), context)).items) {
			const name = (await s.harness.snapshot(Identity, record.id, context))?.name;
			if (name !== undefined) levels[name] = (await s.harness.snapshot(AgentDoc, record.id, context))?.thinkingLevel;
		}
		assert.deepEqual(levels, { plain: "medium", deep: "xhigh" });
		assert.match((await results(s.harness, s.root.id, "subagent")).join("\n"), /Unknown thinking level "huge"/u);
	} finally {
		await s.close();
	}
});

test("parallel answers share one budget: short ones stay whole, long ones split the rest, none below the floor", () => {
	assert.deepEqual(fitAnswers([100, 200, 300], 1000, 50), [100, 200, 300]);
	// The short answer keeps its 100; the two long ones split the 900 left.
	assert.deepEqual(fitAnswers([5000, 100, 5000], 1000, 50), [450, 100, 450]);
	// Many tasks: each gets the floor even past the budget.
	assert.deepEqual(fitAnswers(new Array(10).fill(1000), 1000, 300), new Array(10).fill(300));
	assert.deepEqual(fitAnswers([], 1000, 50), []);
});

test("a cut answer ends at a near line break and says where the whole answer is", () => {
	assert.equal(cutAnswer("short", 100, "x"), "short");
	const text = `${"a".repeat(90)}\n${"b".repeat(50)}`;
	assert.equal(cutAnswer(text, 100, "read #3"), `${"a".repeat(90)}\n\n[… cut at 90 of 141 characters; read #3]`);
	assert.equal(cutAnswer("c".repeat(200), 100, "read #3"), `${"c".repeat(100)}\n\n[… cut at 100 of 200 characters; read #3]`);
});

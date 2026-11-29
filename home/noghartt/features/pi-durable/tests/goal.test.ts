// /goal and /queue: an evaluator after every run that answered sends the agent back to work until the goal is met (or
// judged impossible, or stalls), and queued prompts run one per run end once the goal and the run are done. A Harness
// with a faux model scripted by the request: the evaluator's (its system prompt) and the agent's (its last message).
// No network: package.nix runs this in the install check with PI_CODING_AGENT_DIR on a temp dir.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry, defineExtension, defineTool, type EntryRecord, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	clearGoal,
	createGoals,
	describeGoal,
	describeQueue,
	editQueue,
	enqueue,
	parseVerdict,
	runNext,
	setGoal,
	STALL_RUNS,
} from "./goals.ts";
import { GOAL_KIND, GOAL_RESULT_KIND, Goal, type GoalNoteData, Queue } from "./state.ts";

const context = BACKGROUND_CONTEXT;
const WHOLE = { min: 1_000_000, max: 1_000_000 };

type Step = FauxResponseStep;
const verdict = (value: string, reason: string) => fauxAssistantMessage(JSON.stringify({ verdict: value, reason }));
const call = (name: string) => fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: "toolUse" });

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

/** A Harness with the goals extension; the agent's replies come from `agent` (by last message), the evaluator's in order. */
async function session(script: { agent: (last: string) => Step; evaluator: Step[] }) {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-goal-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const evaluated: string[] = [];
	const route: Step = (input, options, state, model) => {
		let step: Step;
		const message = input.messages.at(-1);
		if (message?.role === "user" && typeof message.content === "string" && message.content.startsWith("<session>")) {
			evaluated.push(message.content);
			step = script.evaluator.shift() ?? verdict("not_met", "(script ran out)");
		} else {
			const last = input.messages.at(-1);
			const text =
				last?.role === "user"
					? typeof last.content === "string"
						? last.content
						: last.content.map((part) => (part.type === "text" ? part.text : "")).join("")
					: last?.role === "toolResult"
						? "<tool result>"
						: "";
			step = script.agent(text);
		}
		return typeof step === "function" ? step(input, options, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 60 }, () => route));
	const registry = createRegistry();
	registry.install(Noop);
	registry.install(createGoals());
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry }, context);
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	return { harness, root, evaluated };
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** Idle for good: no run, and none starting from a queued input. */
async function settled(harness: Harness, root: Conversation): Promise<void> {
	for (let round = 0; round < 3; round++) {
		await until(async () => (await harness.snapshot(LiveDoc, root.id, context))?.run === undefined, "the run to end");
		await harness.waitForIdle(context);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function entries(root: Conversation): Promise<EntryRecord[]> {
	const watch = await root.watch(context, WHOLE);
	await watch.stop();
	return [...watch.value.entries];
}

const inputText = (entry: EntryRecord): string => {
	const message = entry.model?.[0];
	if (message?.role !== "user") return "";
	return typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
};

test("parseVerdict reads JSON, fenced or loose, and treats anything else as not_met", () => {
	assert.deepEqual(parseVerdict('{"verdict":"met","reason":"tests pass"}'), { verdict: "met", reason: "tests pass" });
	assert.deepEqual(parseVerdict('```json\n{"verdict": "Not Met", "reason": "two failures"}\n```'), {
		verdict: "not_met",
		reason: "two failures",
	});
	assert.equal(parseVerdict('verdict: impossible, reason: "no network"').verdict, "impossible");
	const unreadable = parseVerdict("I think so?");
	assert.equal(unreadable.verdict, "not_met");
	assert.match(unreadable.reason, /could not be read/u);
});

test("a goal not met once and then met runs twice, records the achievement and clears", async () => {
	const s = await session({
		agent: (last) => (last.startsWith("[goal]") ? call("noop") : last === "<tool result>" ? fauxAssistantMessage("first pass") : fauxAssistantMessage("fixed it")),
		evaluator: [verdict("not_met", "the docs are missing"), verdict("met", "everything is there")],
	});
	try {
		assert.equal((await setGoal(s.root, s.harness, "ship the feature", 1000, context)).message, "Goal set: ship the feature");
		await until(async () => (await s.harness.snapshot(Goal, s.root.id, context))?.status === "achieved", "the goal to be achieved");
		await settled(s.harness, s.root);
		const all = await entries(s.root);
		const goals = all.filter((entry) => entry.kind === GOAL_KIND);
		assert.equal(goals.length, 2, "the directive and one continuation");
		assert.equal((goals[0]!.data as GoalNoteData).title, "goal set");
		assert.match(inputText(goals[1]!), /the docs are missing/u);
		assert.match(inputText(goals[1]!), /ship the feature/u, "the continuation restates the condition");
		const result = all.find((entry) => entry.kind === GOAL_RESULT_KIND);
		assert.equal((result?.data as GoalNoteData).title, "goal achieved");
		assert.equal((result?.data as GoalNoteData).text, "everything is there");
		const goal = await s.harness.snapshot(Goal, s.root.id, context);
		assert.equal(goal?.turns, 2);
		assert.equal(goal?.verdict, "met");
		assert.equal(s.evaluated.length, 2);
		assert.match(s.evaluated[0]!, /<condition>\nship the feature\n<\/condition>/u);
		assert.match(describeGoal(goal, 0, 2000), /^No goal set\. Last goal \(achieved/u);
		assert.equal(await clearGoal(s.root, 3000, context), "No goal set");
	} finally {
		await s.harness.close(context);
	}
});

test("an impossible goal ends with a failed entry carrying the reason", async () => {
	const s = await session({
		agent: () => fauxAssistantMessage("cannot do that"),
		evaluator: [verdict("impossible", "the API does not exist")],
	});
	try {
		await setGoal(s.root, s.harness, "use the v9 API", 1000, context);
		await until(async () => (await s.harness.snapshot(Goal, s.root.id, context))?.status === "impossible", "the verdict");
		await settled(s.harness, s.root);
		const result = (await entries(s.root)).find((entry) => entry.kind === GOAL_RESULT_KIND);
		assert.equal((result?.data as GoalNoteData).title, "goal failed");
		assert.equal((result?.data as GoalNoteData).text, "the API does not exist");
		assert.equal((await entries(s.root)).filter((entry) => entry.kind === GOAL_KIND).length, 1, "no continuation");
	} finally {
		await s.harness.close(context);
	}
});

test("the stall guard pauses a goal after runs without tools, and a user message resumes it", async () => {
	const s = await session({
		agent: () => fauxAssistantMessage("thinking about it"),
		evaluator: [
			...Array.from({ length: STALL_RUNS }, () => verdict("not_met", "nothing done")),
			verdict("met", "done after all"),
		],
	});
	try {
		await setGoal(s.root, s.harness, "do the thing", 1000, context);
		await until(async () => (await s.harness.snapshot(Goal, s.root.id, context))?.status === "paused", "the pause");
		await settled(s.harness, s.root);
		let goal = await s.harness.snapshot(Goal, s.root.id, context);
		assert.equal(goal?.turns, STALL_RUNS);
		assert.equal(goal?.streak, STALL_RUNS);
		const paused = (await entries(s.root)).find((entry) => entry.kind === GOAL_RESULT_KIND);
		assert.equal((paused?.data as GoalNoteData).title, "goal paused");
		assert.equal((await entries(s.root)).filter((entry) => entry.kind === GOAL_KIND).length, STALL_RUNS, "directive and two continuations");
		assert.match(describeGoal(goal, 0, 2000), /^Goal \(paused/u);
		await s.root.submit({ type: "input", content: "try again" }, context);
		await until(async () => (await s.harness.snapshot(Goal, s.root.id, context))?.status === "achieved", "the resumed goal to end");
		goal = await s.harness.snapshot(Goal, s.root.id, context);
		assert.equal(goal?.turns, STALL_RUNS + 1);
	} finally {
		await s.harness.close(context);
	}
});

test("queued prompts wait for the run and the goal, then run one per run end", async () => {
	const s = await session({
		agent: (last) => fauxAssistantMessage(`answer to ${last.slice(0, 20)}`),
		evaluator: [verdict("not_met", "one more pass"), verdict("met", "done")],
	});
	try {
		await setGoal(s.root, s.harness, "finish", 1000, context);
		assert.equal(await enqueue(s.root, s.harness, "first", "first queued", 1001, context), false);
		assert.equal(await enqueue(s.root, s.harness, "second", "second queued", 1002, context), false);
		assert.match(describeQueue(await s.harness.snapshot(Queue, s.root.id, context), false), /^2 queued:\n1\. first\n2\. second$/u);
		await until(async () => (await s.harness.snapshot(Queue, s.root.id, context))?.items.length === 0, "the queue to drain");
		await settled(s.harness, s.root);
		const all = await entries(s.root);
		const kinds = all.map((entry) => (entry.kind === GOAL_RESULT_KIND ? "result" : entry.kind === GOAL_KIND ? "goal" : inputText(entry))).filter(Boolean);
		assert.deepEqual(kinds, ["goal", "goal", "result", "first queued", "second queued"]);
		const answers = all.filter((entry) => entry.kind === "pi.assistant").length;
		assert.equal(answers, 4, "two goal runs, then one run per queued prompt");
		// Idle with no goal: a queued prompt goes in at once.
		assert.equal(await enqueue(s.root, s.harness, "third", "third queued", 1003, context), true);
		await settled(s.harness, s.root);
		assert.equal((await entries(s.root)).filter((entry) => inputText(entry) === "third queued").length, 1);
	} finally {
		await s.harness.close(context);
	}
});

test("/queue drop, run and clear edit the queue", async () => {
	const s = await session({ agent: () => fauxAssistantMessage("ok"), evaluator: [] });
	try {
		// An active goal keeps prompts queued.
		await s.root.commit(async (tx) => {
			Object.assign(await tx.doc(Goal, s.root.id), { id: 1, condition: "wait", status: "active", setAt: 1 });
		}, context);
		for (const text of ["a", "b", "c"]) assert.equal(await enqueue(s.root, s.harness, text, text, 1, context), false);
		assert.equal(await editQueue(s.root, { drop: 2 }, context), "Dropped queued message 2: b");
		assert.match(await editQueue(s.root, { drop: 5 }, context), /^No queued message 5/u);
		assert.deepEqual((await s.harness.snapshot(Queue, s.root.id, context))?.items.map((item) => item.text), ["a", "c"]);
		assert.equal(await clearGoal(s.root, 2, context), "Goal cleared: wait");
		assert.equal(await runNext(s.root, s.harness, context), "a");
		await settled(s.harness, s.root);
		// The run "a" started drained "c" at its end: the goal is gone and nothing else works.
		assert.deepEqual((await s.harness.snapshot(Queue, s.root.id, context))?.items, []);
		assert.deepEqual(
			(await entries(s.root)).map(inputText).filter(Boolean),
			["a", "c"],
		);
		for (const text of ["x", "y"]) {
			await s.root.commit(async (tx) => {
				(await tx.doc(Queue, s.root.id)).items.push({ id: 10, text, content: text, added: 1 });
			}, context);
		}
		assert.equal(await editQueue(s.root, "clear", context), "Cleared 2 queued messages");
		assert.equal(await editQueue(s.root, "clear", context), "The queue is empty");
	} finally {
		await s.harness.close(context);
	}
});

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
import {
	type Conversation,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	Harness,
	type HarnessSettings,
	LiveDoc,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	clearGoal,
	createGoals,
	describeGoal,
	describeQueue,
	drainIdle,
	editQueue,
	enqueue,
	continuation,
	EVALUATOR_TOKENS,
	evaluatorRequest,
	goalDirective,
	type GoalOptions,
	parseLimit,
	parseVerdict,
	runNext,
	setGoal,
	STALL_RUNS,
	totalCost,
	UNREADABLE_RUNS,
} from "./goals.ts";
import { GOAL_KIND, GOAL_RESULT_KIND, Goal, type GoalNoteData, Queue } from "./state.ts";
import { commitTodo, evaluatorTodo, type TodoItem } from "./todo.ts";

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
async function session(script: {
	agent: (last: string) => Step;
	evaluator: Step[];
	goals?: GoalOptions;
	settings?: HarnessSettings;
	/** Model costs (USD per million tokens): the agent's faux-1 and the evaluator's judge. */
	cost?: number;
}) {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-goal-"));
	const cost = { input: script.cost ?? 0, output: script.cost ?? 0, cacheRead: 0, cacheWrite: 0 };
	const faux = fauxProvider({ models: [{ id: "faux-1", cost }, { id: "judge", cost }] });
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
	registry.install(createGoals(script.goals));
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(directory, "session.sqlite")),
		{ models, registry, ...(script.settings === undefined ? {} : { settings: script.settings }) },
		context,
	);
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
		assert.equal(await editQueue(s.root, s.harness, { drop: 2 }, context), "Dropped queued message 2: b");
		assert.match(await editQueue(s.root, s.harness, { drop: 5 }, context), /^No queued message 5/u);
		assert.deepEqual((await s.harness.snapshot(Queue, s.root.id, context))?.items.map((item) => item.text), ["a", "c"]);
		assert.equal(await clearGoal(s.root, 2, context), "Goal cleared: wait");
		assert.equal(await runNext(s.root, context), "a");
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
		assert.equal(await editQueue(s.root, s.harness, "clear", context), "Cleared 2 queued messages");
		assert.equal(await editQueue(s.root, s.harness, "clear", context), "The queue is empty");
	} finally {
		await s.harness.close(context);
	}
});

const judge = { provider: "faux", modelId: "judge" } as const;
/** Every run uses a tool, then answers: the stall guard never fires. */
const toolThenAnswer = (last: string): Step => (last === "<tool result>" ? fauxAssistantMessage("did some") : call("noop"));
const goalOf = (s: { harness: Harness; root: Conversation }) => s.harness.snapshot(Goal, s.root.id, context);

test("unreadable verdicts three in a row pause the goal, as evaluator errors do", async () => {
	const s = await session({
		agent: toolThenAnswer,
		evaluator: Array.from({ length: UNREADABLE_RUNS }, () => fauxAssistantMessage("hmm, hard to say")),
	});
	try {
		await setGoal(s.root, s.harness, "make it work", 1000, context);
		await until(async () => (await goalOf(s))?.status === "paused", "the pause");
		await settled(s.harness, s.root);
		const goal = await goalOf(s);
		assert.equal(goal?.turns, UNREADABLE_RUNS);
		assert.equal(goal?.unreadable, UNREADABLE_RUNS);
		assert.match(goal?.paused ?? "", /could not be read/u);
		const paused = (await entries(s.root)).find((entry) => entry.kind === GOAL_RESULT_KIND);
		assert.match((paused?.data as GoalNoteData).text, /could not be read as a verdict/u);
	} finally {
		await s.harness.close(context);
	}
});

test("PI_DURABLE_GOAL_MAX_TURNS pauses a goal still not met, and a message resumes it with fresh limits", async () => {
	const s = await session({
		agent: toolThenAnswer,
		evaluator: [verdict("not_met", "more"), verdict("not_met", "still more"), verdict("met", "done")],
		goals: { maxTurns: () => 2 },
	});
	try {
		await setGoal(s.root, s.harness, "bounded", 1000, context);
		await until(async () => (await goalOf(s))?.status === "paused", "the turn limit");
		await settled(s.harness, s.root);
		let goal = await goalOf(s);
		assert.equal(goal?.turns, 2);
		assert.match(goal?.paused ?? "", /PI_DURABLE_GOAL_MAX_TURNS \(2 turns\)/u);
		const result = (await entries(s.root)).find((entry) => entry.kind === GOAL_RESULT_KIND);
		assert.match((result?.data as GoalNoteData).text, /PI_DURABLE_GOAL_MAX_TURNS=2/u);
		await s.root.submit({ type: "input", content: "keep going" }, context);
		await until(async () => (await goalOf(s))?.status === "achieved", "the resumed goal to end");
		goal = await goalOf(s);
		assert.equal(goal?.limitTurns, 2, "the limit counts from the resume");
	} finally {
		await s.harness.close(context);
	}
});

test("PI_DURABLE_GOAL_MAX_COST pauses a goal once its spend since set reaches the limit", async () => {
	let s!: Awaited<ReturnType<typeof session>>;
	// The faux model charges nothing: each evaluation books $0.40 of spend on the conversation, as a run would.
	const spend = async () => {
		await s.root.commit(async (tx) => {
			const models = (await tx.doc(UsageDoc, s.root.id)).models as Record<string, { cost: { total: number } }>;
			models["test/spend"] = { cost: { total: (models["test/spend"]?.cost.total ?? 0) + 0.4 } };
		}, context);
		return verdict("not_met", "more");
	};
	s = await session({
		agent: toolThenAnswer,
		evaluator: Array.from({ length: 10 }, () => spend),
		goals: { maxCost: () => 1 },
	});
	try {
		await setGoal(s.root, s.harness, "cheap", 1000, context);
		await until(async () => (await goalOf(s))?.status === "paused", "the cost limit");
		await settled(s.harness, s.root);
		const goal = await goalOf(s);
		assert.equal(goal?.turns, 3, "$0.80 after two turns, $1.20 after the third");
		assert.match(goal?.paused ?? "", /PI_DURABLE_GOAL_MAX_COST \(\$1\)/u);
		const result = (await entries(s.root)).find((entry) => entry.kind === GOAL_RESULT_KIND);
		assert.match((result?.data as GoalNoteData).text, /^\$1\.200 spent on it/u);
	} finally {
		await s.harness.close(context);
	}
});

test("limits parse as positive numbers, and the evaluator sees at most its token budget", () => {
	assert.equal(parseLimit("X", undefined, true), undefined);
	assert.equal(parseLimit("X", " 12 ", true), 12);
	assert.equal(parseLimit("X", "0.5", false), 0.5);
	assert.throws(() => parseLimit("X", "1.5", true), /positive whole number/u);
	assert.throws(() => parseLimit("X", "-1", false), /positive number/u);
	const long = [{ role: "user" as const, content: "x".repeat(2_000_000), timestamp: 0 }];
	const request = evaluatorRequest(long, "c", 1_000_000);
	assert.ok(request.length < EVALUATOR_TOKENS * 4 + 200, "the 60k-token budget, not 75% of a 1M window");
	assert.match(request, /earlier part of the session omitted/u);
	assert.ok(evaluatorRequest(long, "c", 8_000).length < 8_000 * 0.75 * 4 + 200, "75% of a small window");
});

test("the evaluator sees the todo list, open and done apart, and a continuation lists the open items", async () => {
	const s = await session({
		agent: toolThenAnswer,
		evaluator: [verdict("not_met", "item 2 is still open"), verdict("met", "all there")],
	});
	try {
		const todo = (action: Parameters<typeof commitTodo>[2]) => commitTodo(s.harness, s.root.id, action, { name: "main", now: 1 }, context);
		await todo({ kind: "add", items: [{ text: "write the parser" }, { text: "document it" }] });
		await todo({ kind: "update", ids: [1], status: "done", note: "tests pass" });
		await setGoal(s.root, s.harness, "parser shipped", 1000, context);
		await until(async () => (await goalOf(s))?.status === "achieved", "the goal");
		await settled(s.harness, s.root);
		assert.match(s.evaluated[0]!, /<\/session>\n\n<todo>\n1\/2 done, 1 pending\.\nOpen:\n#2 \[ \] document it\nDone or cancelled:\n#1 \[x\] write the parser — tests pass\n<\/todo>\n\n<condition>/u);
		const goals = (await entries(s.root)).filter((entry) => entry.kind === GOAL_KIND);
		assert.match(inputText(goals[0]!), /plan it first as items with the todo tool/u, "the directive suggests a plan");
		assert.match(inputText(goals[1]!), /item 2 is still open\n\nOpen todo items:\n#2 \[ \] document it\n\nThe goal: parser shipped/u);
		// The verdict, not the list, ends it: the item is still open when the evaluator says met.
		assert.equal((await goalOf(s))?.verdict, "met");
	} finally {
		await s.harness.close(context);
	}
	// Without a list nothing changes, and the prompt's own parts say what the list is for.
	assert.doesNotMatch(evaluatorRequest([], "c", 100_000), /<todo>/u);
	assert.equal(continuation("c", "r"), "[goal not met yet] r\n\nThe goal: c\n\nKeep working toward it.");
	assert.match(goalDirective("c"), /todo tool/u);
});

test("a verdict for a goal cleared while it was asked is dropped, and its spend still recorded", async () => {
	let s!: Awaited<ReturnType<typeof session>>;
	s = await session({
		agent: () => fauxAssistantMessage("did it"),
		evaluator: [
			async () => {
				await clearGoal(s.root, 2000, context);
				return verdict("not_met", "never applied");
			},
		],
		goals: { evaluator: () => judge },
		cost: 1,
	});
	try {
		await setGoal(s.root, s.harness, "vanishing", 1000, context);
		await until(async () => s.evaluated.length === 1, "the evaluation");
		await settled(s.harness, s.root);
		const goal = await goalOf(s);
		assert.equal(goal?.status, "cleared");
		assert.equal(goal?.turns, 0, "the verdict was not applied");
		const usage = await s.harness.snapshot(UsageDoc, s.root.id, context);
		const judged = usage?.models["faux/judge"] as { totalTokens?: number } | undefined;
		// A model new to the ledger used to land as an empty record: the bucket was filled after the document took it.
		assert.ok((judged?.totalTokens ?? 0) > 0, `the evaluator's usage is in pi.usage: ${JSON.stringify(judged)}`);
		assert.equal((await entries(s.root)).filter((entry) => entry.kind === GOAL_KIND).length, 1, "no continuation");
	} finally {
		await s.harness.close(context);
	}
});

test("a goal set while the evaluator ran holds the queue until it ends", async () => {
	let s!: Awaited<ReturnType<typeof session>>;
	s = await session({
		agent: (last) => fauxAssistantMessage(`answer to ${last.slice(0, 12)}`),
		evaluator: [
			async () => {
				await setGoal(s.root, s.harness, "second goal", 2000, context);
				return verdict("met", "first one done");
			},
			verdict("met", "second one done"),
		],
	});
	try {
		await s.root.commit(async (tx) => {
			(await tx.doc(Queue, s.root.id)).items.push({ id: 1, text: "later", content: "later", added: 1 });
		}, context);
		await setGoal(s.root, s.harness, "first goal", 1000, context);
		await until(async () => (await goalOf(s))?.condition === "second goal" && (await goalOf(s))?.status === "achieved", "the second goal");
		await until(async () => (await s.harness.snapshot(Queue, s.root.id, context))?.items.length === 0, "the queue to drain");
		await settled(s.harness, s.root);
		const all = await entries(s.root);
		const order = all
			.map((entry) => (entry.kind === GOAL_KIND ? `goal:${(entry.data as GoalNoteData).text}` : entry.kind === "pi.assistant" ? "answer" : inputText(entry)))
			.filter(Boolean);
		assert.deepEqual(order, ["goal:first goal", "answer", "goal:second goal", "answer", "later", "answer"]);
	} finally {
		await s.harness.close(context);
	}
});

test("a queued prompt does not share a run with the user's own follow-ups", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	const s = await session({
		agent: (last) => async () => {
			if (last === "first") await gate;
			return fauxAssistantMessage(`answer to ${last}`);
		},
		evaluator: [],
		settings: { followUpMode: "all" },
	});
	try {
		await s.root.commit(async (tx) => {
			(await tx.doc(Queue, s.root.id)).items.push({ id: 1, text: "queued", content: "queued", added: 1 });
		}, context);
		await s.root.submit({ type: "input", content: "first" }, context);
		await until(async () => (await s.harness.snapshot(LiveDoc, s.root.id, context))?.run !== undefined, "the run");
		await s.root.submit({ type: "input", content: "second", whenBusy: "followUp" }, context);
		release();
		await until(async () => (await s.harness.snapshot(Queue, s.root.id, context))?.items.length === 0, "the queue to drain");
		await settled(s.harness, s.root);
		const order = (await entries(s.root)).map((entry) => (entry.kind === "pi.assistant" ? "answer" : inputText(entry))).filter(Boolean);
		assert.deepEqual(order, ["first", "answer", "second", "answer", "queued", "answer"]);
	} finally {
		await s.harness.close(context);
	}
});

test("an idle conversation sends a queued prompt that missed its run end, but not after an abort", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	const s = await session({
		agent: (last) => async (_input, options) => {
			if (last === "stuck") {
				await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
				return fauxAssistantMessage("", { stopReason: "aborted" });
			}
			if (last === "wait") await gate;
			return fauxAssistantMessage(`answer to ${last}`);
		},
		evaluator: [],
	});
	const push = (id: number, text: string) =>
		s.root.commit(async (tx) => {
			(await tx.doc(Queue, s.root.id)).items.push({ id, text, content: text, added: 1 });
		}, context);
	try {
		// Missed: queued straight into the document of an idle conversation, as after the afterRun hook looked.
		await push(1, "missed");
		assert.equal(await drainIdle(s.root, s.harness, context), "missed");
		assert.equal(await drainIdle(s.root, s.harness, context), undefined, "busy now, and the queue is empty");
		await settled(s.harness, s.root);
		// A run going: nothing is sent.
		await s.root.submit({ type: "input", content: "wait" }, context);
		await until(async () => (await s.harness.snapshot(LiveDoc, s.root.id, context))?.run !== undefined, "the run");
		await s.root.commit(async (tx) => {
			(await tx.doc(Queue, s.root.id)).items.push({ id: 2, text: "behind", content: "behind", added: 1 });
		}, context);
		assert.equal(await drainIdle(s.root, s.harness, context), undefined);
		release();
		await until(async () => (await s.harness.snapshot(Queue, s.root.id, context))?.items.length === 0, "the run end to send it");
		await settled(s.harness, s.root);
		// An aborted run pauses the queue: the idle drain leaves it.
		await s.root.submit({ type: "input", content: "stuck" }, context);
		await until(async () => (await s.harness.snapshot(LiveDoc, s.root.id, context))?.run !== undefined, "the stuck run");
		await s.root.abort(context);
		await push(3, "paused");
		assert.equal((await s.harness.snapshot(LiveDoc, s.root.id, context))?.runFailure?.reason, "aborted");
		assert.equal(await drainIdle(s.root, s.harness, context), undefined);
		assert.equal((await s.harness.snapshot(Queue, s.root.id, context))?.items.length, 1);
		assert.deepEqual(
			(await entries(s.root)).map(inputText).filter(Boolean),
			["missed", "wait", "behind", "stuck"],
		);
	} finally {
		await s.harness.close(context);
	}
});

test("/queue drop removes the item the user saw, even when the head was sent meanwhile", async () => {
	const s = await session({ agent: () => fauxAssistantMessage("ok"), evaluator: [] });
	try {
		await s.root.commit(async (tx) => {
			Object.assign(await tx.doc(Goal, s.root.id), { id: 1, condition: "wait", status: "active", setAt: 1 });
		}, context);
		for (const text of ["a", "b", "c"]) await enqueue(s.root, s.harness, text, text, 1, context);
		// The snapshot the command reads, then the head leaves before its commit (a run end sending it).
		const reader = {
			snapshot: (async (...args: Parameters<Harness["snapshot"]>) => {
				const value = await s.harness.snapshot(...args);
				await s.root.commit(async (tx) => void (await tx.doc(Queue, s.root.id)).items.shift(), context);
				return value;
			}) as Harness["snapshot"],
		};
		assert.equal(await editQueue(s.root, reader as never, { drop: 2 }, context), "Dropped queued message 2: b");
		assert.deepEqual((await s.harness.snapshot(Queue, s.root.id, context))?.items.map((item) => item.text), ["c"]);
	} finally {
		await s.harness.close(context);
	}
});

test("the todo block is at most a quarter of what the evaluator is sent: done items go first, then the end of the plan", () => {
	const item = (id: number, status: "pending" | "done"): TodoItem => ({
		id,
		text: `step ${id} ${"x".repeat(290)}`,
		status,
		note: "n".repeat(290),
		createdBy: "main",
		created: id,
		updated: id,
	});
	// The largest list the tool allows: 60 open and 60 done items of ~600 characters each are shown, ~75 KB.
	const todo = { items: Array.from({ length: 200 }, (_, index) => item(index + 1, index % 2 === 0 ? "pending" : "done")), next: 201 };
	const block = (request: string) => /<todo>\n([\s\S]*)\n<\/todo>/u.exec(request)![1]!;
	const full = evaluatorTodo(todo)!;
	assert.ok(full.length > 70_000, `${full.length}`);
	assert.ok(block(evaluatorRequest([], "c", 1_000_000, todo)).length <= EVALUATOR_TOKENS, "a quarter of the 60k-token budget");
	assert.match(full, /… 40 more not shown\nDone or cancelled:/u, "beyond 60 open, a count");
	const small = 8_000;
	const quarter = (small * 0.75 * 4) / 4;
	const request = evaluatorRequest([{ role: "user", content: "y".repeat(100_000), timestamp: 0 }], "c", small, todo);
	assert.ok(request.length < small * 0.75 * 4 + 200, `the whole request fits: ${request.length}`);
	const cut = block(request);
	assert.ok(cut.length <= quarter, `${cut.length} > ${quarter}`);
	assert.match(cut, /^100\/200 done, 100 pending\.\nOpen:\n#1 \[ \] step 1 /u, "the counts and the top of the plan stay");
	assert.match(cut, /Done or cancelled:\n… 100 more not shown$/u, "done items went first");
	assert.match(cut, /\n… \d+ more not shown\nDone/u);
	assert.match(request, /<session>\n\[earlier part of the session omitted\]\n\ny{1000}/u, "the session keeps the rest");
});

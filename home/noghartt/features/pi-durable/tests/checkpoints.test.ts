// File checkpoints and /rewind: a Harness with the coding tools, the orchestration and the checkpoint hooks, a faux
// model scripted in order (a subagent's requests apart), and a temp checkout. Edits across two prompts and a code-only
// rewind to each, a file the agent created removed again, a code-and-conversation rewind onto a branch with the
// message as its draft, a fork inheriting the file state of its fork point, an outside change refused without a dialog
// (then kept, overwritten, cancelled), a hand edit between two prompts surviving a rewind, a non-isolated subagent's
// edit restored by main's rewind, a file too large to keep, a restore cut off mid-way and finished on reopen, a call cut
// off after its write and a leftover capture, capture inside an sbx sandbox (the fake provider), and the capture
// seeing the arguments an earlier hook rewrote. Then what a restore must not get wrong: a file saved while the dialog was
// open, a write a crash cut short, a damaged blob, a run that starts during the dialog, a pre-image a crashed attempt
// left behind a refused call, a FIFO in a tracked file's place, and prompts a hook added context to.
// No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	type Conversation,
	createRegistry,
	defineExtension,
	type EntryId,
	type EntryRecord,
	type Extension,
	Harness,
	hook,
	LiveDoc,
	ToolTask,
} from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { parseConfig, Sbx } from "#sbx/index.ts";
import { type FakeProvider, fakeProvider } from "#sbx/testing.ts";
import type { Agents } from "./agents.ts";
import { Approvals, type ChoiceRequest } from "./approvals.ts";
import {
	Captures,
	captureReset,
	Checkpoints,
	Files,
	pointsTree,
	Restore,
	REWIND_KIND,
	sharers,
	UNKNOWN,
	workingInCheckout,
} from "./checkpoints.ts";
import { ExecutionEnvs } from "./harness-setup.ts";
import type { Host } from "./host.ts";
import { Profiles, SESSION_COMMANDS } from "./profiles.ts";
import { openDurable } from "./runtime.ts";
import { Sandboxes, sandboxName } from "./sandbox.ts";
import type { EnvBuilder } from "./spill.ts";
import { Identity, SessionSandbox } from "./state.ts";
import { createOrchestration } from "./subagent.ts";

const context = BACKGROUND_CONTEXT;

type Step = FauxResponseStep;
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const write = (path: string, content: string) => call("write", { path, content });
const say = (text: string) => fauxAssistantMessage(text);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A checkout with one file, at its real path (macOS's temp dir is a symlink, and tracked paths are canonical). */
function checkout(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-durable-checkpoints-")));
	writeFileSync(join(dir, "b.txt"), "orig\n");
	return dir;
}

interface SessionOptions {
	readonly work: string;
	readonly directory?: string;
	readonly main?: Step[];
	readonly child?: Step[];
	readonly maxBytes?: number;
	/** Answers a restore's dialog; without it there is no dialog at all. */
	readonly choose?: (request: ChoiceRequest) => string | undefined | Promise<string | undefined>;
	/** Extensions installed before everything of the checkpoints, the capture reset included. */
	readonly first?: Extension[];
	/** Extensions installed before the checkpoints (after the capture reset, as the host's hooks are). */
	readonly before?: Extension[];
	readonly sandboxes?: Sandboxes;
	/** Wraps the environments the checkpoints (not the tools) use. */
	readonly wrapEnv?: (env: EnvBuilder) => EnvBuilder;
	/** Wraps the environments the tools (not the checkpoints) use. */
	readonly wrapToolEnv?: (env: EnvBuilder) => EnvBuilder;
}

async function session(options: SessionOptions) {
	const directory = options.directory ?? mkdtempSync(join(tmpdir(), "pi-durable-checkpoints-session-"));
	const sandboxes = options.sandboxes ?? new Sandboxes();
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const script = { main: [...(options.main ?? [])], child: [...(options.child ?? [])] };
	const requests: string[] = [];
	const route: Step = (input, opts, state, model) => {
		const text = JSON.stringify(input.messages);
		const who = text.includes("You are the subagent") ? "child" : "main";
		if (who === "main") requests.push(text);
		const step = script[who].shift() ?? say("(nothing more)");
		return typeof step === "function" ? step(input, opts, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 60 }, () => route));
	const profile = { name: "general", description: "", narrowing: {}, isolation: "none", instructions: "", source: "built-in" };
	const host: Host = {
		sessionId: "1795802865031-test",
		sessionDir: directory,
		cwd: options.work,
		agents: { get: () => profile, resolveModel: () => ({}), subagentModel: () => ({ thinkingLevel: "medium" }), describe: () => "", all: [profile] } as unknown as Agents,
		profiles: new Profiles({ agentDir: tmpdir(), cwd: tmpdir(), trusted: false }),
		sandboxes,
		harness: undefined,
	};
	const envs = new ExecutionEnvs(options.work, options.sandboxes);
	const approvals = new Approvals();
	const asked: ChoiceRequest[] = [];
	if (options.choose !== undefined) {
		approvals.handle(
			async () => false,
			async (request) => {
				asked.push(request);
				return options.choose!(request);
			},
		);
	}
	const checkpoints = new Checkpoints({
		directory,
		env: options.wrapEnv?.(envs.env) ?? envs.env,
		harness: () => host.harness!,
		approvals,
		working: (source, inside) => workingInCheckout(host.harness!, source, inside),
		...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
	});
	const notices: string[] = [];
	checkpoints.notice = (_level, message) => void notices.push(message);
	const registry = createRegistry();
	registry.install(CodingTools);
	const { orchestration, tasks } = createOrchestration(host);
	registry.install(tasks);
	registry.install(orchestration);
	for (const extension of options.first ?? []) registry.install(extension);
	registry.install(captureReset(() => host.harness));
	for (const extension of options.before ?? []) registry.install(extension);
	registry.install(checkpoints.extension);
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(directory, "session.sqlite")),
		{ models, registry, env: options.wrapToolEnv?.(envs.env) ?? envs.env },
		context,
	);
	host.harness = harness;
	const root = await harness.root(context, { agent: { cwd: options.work, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const file = (name: string): string | undefined => {
		const path = join(options.work, name);
		return existsSync(path) ? readFileSync(path, "utf8") : undefined;
	};
	return {
		harness,
		root,
		checkpoints,
		directory,
		work: options.work,
		notices,
		asked,
		/** Main's model requests, as JSON of their messages. */
		requests,
		envs,
		file,
		/** Send a prompt and wait for its answer. */
		prompt: async (text: string, to: Conversation = root) => {
			const settled = await (await to.submit({ type: "input", content: text }, context)).wait(context);
			assert.equal(settled.status, "done", JSON.stringify(settled));
		},
		tracked: async (conversation: Conversation = root) => {
			const files = (await harness.snapshot(Files, conversation.id, context))?.files ?? {};
			return Object.fromEntries(Object.values(files).map((entry) => [entry.name, entry]));
		},
		close: async () => {
			await harness.close(context);
			await envs.cleanup(context);
		},
	};
}

async function entries(conversation: Conversation): Promise<EntryRecord[]> {
	return [...(await conversation.entries({ order: "ascending" }, 500, undefined, context)).items];
}

/** As /fork and /rewind branch: a fork at the entry just before a user message. */
async function forkBefore(conversation: Conversation, at: EntryId): Promise<Conversation> {
	const before = (await conversation.entries({ maxEntryId: (at - 1) as EntryId, order: "descending" }, 1, undefined, context)).items[0]!;
	return conversation.fork(before.id, { ownership: { kind: "ownerless" } }, context);
}

/** Two prompts: the first writes a.txt and edits b.txt, the second rewrites a.txt and adds c.txt. */
const TWO_PROMPTS: Step[] = [
	write("a.txt", "one"),
	call("edit", { path: "b.txt", edits: [{ oldText: "orig", newText: "first" }] }),
	say("first done"),
	write("a.txt", "two"),
	write("c.txt", "new"),
	say("second done"),
];

test("edits across two prompts: a code-only rewind restores each earlier state and removes what the agent created", async () => {
	const s = await session({ work: checkout(), main: TWO_PROMPTS });
	try {
		await s.prompt("first");
		await s.prompt("second");
		assert.deepEqual([s.file("a.txt"), s.file("b.txt"), s.file("c.txt")], ["two", "first\n", "new"]);
		const tracked = await s.tracked();
		assert.deepEqual(tracked["a.txt"], { env: "node:local", path: join(s.work, "a.txt"), name: "a.txt", before: [null, sha("one")], current: sha("two") });
		assert.deepEqual([tracked["b.txt"]?.before, tracked["b.txt"]?.current], [[sha("orig\n")], sha("first\n")]);
		// Every version is a blob in the session directory, named by its hash.
		const blobs = readdirSync(s.checkpoints.history.directory);
		for (const text of ["one", "two", "orig\n", "first\n", "new"]) assert.ok(blobs.includes(sha(text)), `blob of ${JSON.stringify(text)}`);
		assert.deepEqual((await s.harness.snapshot(Captures, s.root.id, context))?.pending, {}, "no capture left pending");

		const points = await s.checkpoints.points(s.root, context);
		assert.deepEqual(points.map((point) => [point.text, [...point.changed].sort()]), [
			["first", ["a.txt", "b.txt", "c.txt"]],
			["second", ["a.txt", "c.txt"]],
		]);
		const tree = pointsTree(points);
		assert.equal(tree.tree[0]?.label, "3 files changed");
		assert.equal(tree.tree[0]?.children[0]?.label, "2 files changed");
		assert.equal(tree.leafId, String(points[1]!.entry));

		const second = await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(second.status, "done");
		assert.deepEqual([s.file("a.txt"), s.file("b.txt"), s.file("c.txt")], ["one", "first\n", undefined]);
		assert.match(second.message, /Restored 2 files to before “second”: a\.txt, c\.txt \(removed\)\./u);
		assert.match(second.message, /bash or ! commands are not tracked/u);
		// The conversation goes on, told what changed under it.
		const note = (await entries(s.root)).at(-1)!;
		assert.equal(note.kind, REWIND_KIND);
		const told = note.model?.[0];
		assert.ok(told?.role === "user" && typeof told.content === "string" && /^\[files restored\].*a\.txt.*read a file again/su.test(told.content));
		assert.equal((await s.harness.snapshot(Restore, context))?.pending, undefined);
		// The history follows: nothing is left to restore for that message, and the first one's count shrank.
		const after = await s.checkpoints.points(s.root, context);
		assert.deepEqual(after.map((point) => [...point.changed].sort()), [["a.txt", "b.txt"], []]);
		const again = await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(again.status, "nothing");

		const first = await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context);
		assert.equal(first.status, "done");
		assert.deepEqual([s.file("a.txt"), s.file("b.txt"), s.file("c.txt")], [undefined, "orig\n", undefined]);
		// A restore is part of the history too: forward again to the second message's state.
		const forward = await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(forward.status, "done");
		assert.deepEqual([s.file("a.txt"), s.file("b.txt"), s.file("c.txt")], ["one", "first\n", undefined]);
		// The next request carries the notes: the model's context says what changed under it.
		await s.prompt("third");
		assert.equal(s.requests.at(-1)?.match(/\[files restored\]/gu)?.length, 3);
	} finally {
		await s.close();
	}
});

test("what changed a file outside before a message (the user's own edit) is part of the state a rewind to it restores", async () => {
	const s = await session({ work: checkout(), main: [write("a.txt", "one"), say("first done"), write("a.txt", "two"), say("second done")] });
	try {
		await s.prompt("first");
		writeFileSync(join(s.work, "a.txt"), "one, fixed by hand");
		await s.prompt("second");
		assert.equal(s.file("a.txt"), "two");
		const points = await s.checkpoints.points(s.root, context);
		// No dialog is needed: the file is as the agent left it, and the hand edit was the pre-image of its next change.
		const result = await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(result.status, "done");
		assert.equal(s.file("a.txt"), "one, fixed by hand");
		assert.equal((await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context)).status, "done");
		assert.equal(s.file("a.txt"), undefined);
	} finally {
		await s.close();
	}
});

test("code and conversation: a branch just before the message with its text as the draft, and forks inherit their fork point's files", async () => {
	const s = await session({ work: checkout(), main: [...TWO_PROMPTS, write("a.txt", "three"), say("third done")] });
	try {
		await s.prompt("first");
		await s.prompt("second");
		const points = await s.checkpoints.points(s.root, context);
		const at = points[1]!.entry;
		// A plain fork (/fork, /tree) already starts with the file state of its fork point.
		const plain = await forkBefore(s.root, at);
		const inherited = await s.tracked(plain);
		assert.deepEqual(Object.keys(inherited).sort(), ["a.txt", "b.txt"]);
		assert.deepEqual([inherited["a.txt"]?.current, inherited["b.txt"]?.current], [sha("one"), sha("first\n")]);

		let branch: Conversation | undefined;
		const result = await s.checkpoints.rewind(
			{
				conversation: s.root,
				at,
				mode: "both",
				branch: async () => {
					branch = await forkBefore(s.root, at);
					return { next: branch, text: "second" };
				},
			},
			context,
		);
		assert.equal(result.status, "done");
		assert.ok(result.status === "done" && result.next === branch && result.text === "second", "the branch and its draft come back");
		assert.deepEqual([s.file("a.txt"), s.file("b.txt"), s.file("c.txt")], ["one", "first\n", undefined]);
		// The original keeps its history (and gets no entry); the branch has the state rewound to.
		assert.equal((await entries(s.root)).some((entry) => entry.kind === REWIND_KIND), false);
		assert.equal((await s.tracked())["c.txt"]?.current, sha("new"));
		assert.deepEqual(Object.keys(await s.tracked(branch!)).sort(), ["a.txt", "b.txt"]);
		assert.equal((await entries(branch!)).some((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model).includes("second")), false);

		// The branch goes on from there, and rewinds through its inherited history as through its own.
		await s.prompt("third", branch!);
		assert.equal(s.file("a.txt"), "three");
		const own = await s.checkpoints.points(branch!, context);
		assert.deepEqual(own.map((point) => [point.text, [...point.changed].sort()]), [
			["first", ["a.txt", "b.txt"]],
			["third", ["a.txt"]],
		]);
		assert.equal((await s.checkpoints.rewind({ conversation: branch!, at: own[1]!.entry, mode: "code" }, context)).status, "done");
		assert.equal(s.file("a.txt"), "one");
		assert.equal((await s.checkpoints.rewind({ conversation: branch!, at: own[0]!.entry, mode: "code" }, context)).status, "done");
		assert.deepEqual([s.file("a.txt"), s.file("b.txt")], [undefined, "orig\n"]);
	} finally {
		await s.close();
	}
});

test("a file changed outside the conversation: refused without a dialog, then cancelled, kept, or overwritten as the user chooses", async () => {
	const work = checkout();
	let answer: string | undefined;
	const silent = await session({ work, main: TWO_PROMPTS });
	const directory = silent.directory;
	let points: Awaited<ReturnType<Checkpoints["points"]>>;
	try {
		await silent.prompt("first");
		await silent.prompt("second");
		writeFileSync(join(work, "a.txt"), "mine");
		points = await silent.checkpoints.points(silent.root, context);
		const refused = await silent.checkpoints.rewind({ conversation: silent.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(refused.status, "refused");
		assert.match(refused.message, /a\.txt changed outside this conversation.*Nothing was changed/u);
		assert.deepEqual([silent.file("a.txt"), silent.file("c.txt")], ["mine", "new"], "nothing was touched");
		assert.equal((await silent.harness.snapshot(Restore, context))?.pending, undefined);
	} finally {
		await silent.close();
	}

	// The same session with a dialog.
	const s = await session({ work, directory, choose: () => answer });
	try {
		answer = "cancel";
		const cancelled = await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(cancelled.status, "cancelled");
		assert.deepEqual([s.file("a.txt"), s.file("c.txt")], ["mine", "new"]);
		assert.match(s.asked[0]?.title ?? "", /1 file changed outside this conversation/u);
		assert.match(s.asked[0]?.message ?? "", /a\.txt/u);
		assert.deepEqual(s.asked[0]?.choices.map((choice) => choice.value), ["overwrite", "skip", "cancel"]);

		answer = "skip";
		const kept = await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(kept.status, "done");
		assert.deepEqual([s.file("a.txt"), s.file("c.txt")], ["mine", undefined], "the others are restored, the changed one kept");
		assert.match(kept.message, /Not restored: a\.txt \(changed outside, kept\)/u);

		answer = "overwrite";
		const overwritten = await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context);
		assert.equal(overwritten.status, "done");
		assert.deepEqual([s.file("a.txt"), s.file("b.txt")], [undefined, "orig\n"]);
		assert.ok(await s.checkpoints.history.has(sha("mine")), "what the overwrite replaced is kept as a blob");
	} finally {
		await s.close();
	}
});

test("a non-isolated subagent's edit is in its parent's history: main's rewind restores it", async () => {
	const s = await session({
		work: checkout(),
		main: [call("subagent", { task: "write s.txt" }), say("delegated"), write("m.txt", "main"), say("done")],
		child: [write("s.txt", "from the child"), say("wrote it")],
	});
	try {
		await s.prompt("delegate");
		await s.prompt("more");
		assert.deepEqual([s.file("s.txt"), s.file("m.txt")], ["from the child", "main"]);
		const tracked = await s.tracked();
		assert.deepEqual([tracked["s.txt"]?.before, tracked["s.txt"]?.current], [[null], sha("from the child")]);
		const child = (await s.harness.commit((tx) => tx.scanConversations({}, 10), context)).items.find((record) => record.owner !== undefined)!;
		assert.deepEqual(await sharers(s.harness, child.id, context), [child.id, s.root.id]);
		assert.equal((await s.harness.snapshot(Files, child.id, context))?.files[`node:local|${tracked["s.txt"]!.path}`]?.current, sha("from the child"));

		const points = await s.checkpoints.points(s.root, context);
		assert.deepEqual(points.map((point) => [...point.changed].sort()), [["m.txt", "s.txt"], ["m.txt"]]);
		assert.equal((await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context)).status, "done");
		assert.deepEqual([s.file("s.txt"), s.file("m.txt")], [undefined, undefined]);

		// One in its own worktree or sandbox keeps its edits to itself: they come back through git.
		const isolated = await s.harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		await s.harness.commit(async (tx) => {
			Object.assign(await tx.doc(Identity, isolated.id), { parent: s.root.id, worktree: { path: "/w", branch: "b", base: "c" } });
		}, context);
		assert.deepEqual(await sharers(s.harness, isolated.id, context), [isolated.id]);
	} finally {
		await s.close();
	}
});

test("a file too large to keep is recorded as untracked, said once, and left alone by a rewind", async () => {
	const s = await session({
		work: checkout(),
		maxBytes: 32,
		main: [
			write("big.txt", "x".repeat(100)),
			write("small.txt", "ok"),
			write("big.txt", "y".repeat(100)),
			say("done"),
			write("later.txt", "later"),
			say("done"),
		],
	});
	try {
		await s.prompt("go");
		await s.prompt("more");
		const tracked = await s.tracked();
		assert.match(tracked["big.txt"]?.untracked ?? "", /^larger than /u);
		assert.equal(tracked["big.txt"]?.uncounted, 1, "the call after it was given up on is counted");
		assert.equal(tracked["small.txt"]?.current, sha("ok"));
		assert.equal(s.notices.filter((notice) => /big\.txt is not checkpointed \(larger than/u.test(notice)).length, 1);
		assert.equal(await s.checkpoints.history.has(sha("x".repeat(100))), false);

		const points = await s.checkpoints.points(s.root, context);
		assert.deepEqual([...points[0]!.changed].sort(), ["later.txt", "small.txt"]);
		// Nothing happened to it after the second message: a rewind to there does not bring it up.
		const later = await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(later.status, "done");
		assert.doesNotMatch(later.message, /big\.txt/u);
		assert.equal(s.file("later.txt"), undefined);
		const result = await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context);
		assert.equal(result.status, "done");
		assert.match(result.message, /Not restored: big\.txt \(not checkpointed: larger than/u);
		assert.deepEqual([s.file("small.txt"), s.file("big.txt")], [undefined, "y".repeat(100)]);
	} finally {
		await s.close();
	}
});

test("a restore cut off mid-way is finished on reopen, and a file changed meanwhile is reported, not overwritten", async () => {
	const work = checkout();
	const abort = new AbortController();
	let writes = 0;
	// The checkpoints' environment stops the restore after its first write, as a crash would.
	const wrapEnv = (build: EnvBuilder): EnvBuilder => async (target, ctx) => {
		const env = (await build(target, ctx))!;
		return new Proxy(env, {
			get(inner, property, receiver) {
				const value = Reflect.get(inner, property, receiver) as unknown;
				if (typeof value !== "function") return value;
				if (property !== "writeFile" && property !== "remove") return value.bind(inner);
				return async (...args: unknown[]) => {
					const result = await (value as (...rest: unknown[]) => Promise<unknown>).apply(inner, args);
					if (++writes === 1) abort.abort(new Error("killed"));
					return result;
				};
			},
		});
	};
	const first = await session({ work, main: TWO_PROMPTS, wrapEnv });
	const directory = first.directory;
	let at: EntryId;
	try {
		await first.prompt("first");
		await first.prompt("second");
		at = (await first.checkpoints.points(first.root, context))[0]!.entry;
		await assert.rejects(first.checkpoints.rewind({ conversation: first.root, at, mode: "code" }, withAbortSignal(abort.signal, context)), /killed/u);
		const plan = (await first.harness.snapshot(Restore, context))?.pending;
		assert.deepEqual(plan?.items.map((item) => item.name), ["a.txt", "b.txt", "c.txt"], "the plan was committed before the first write");
		assert.deepEqual([first.file("a.txt"), first.file("b.txt"), first.file("c.txt")], [undefined, "first\n", "new"], "half applied");
	} finally {
		await first.close();
	}

	writeFileSync(join(work, "b.txt"), "edited while it was down\n");
	const second = await session({ work, directory });
	try {
		const report = await second.checkpoints.recover(context);
		assert.match(report ?? "", /A file restore was interrupted and has been finished\. Restored 2 files to before “first”: a\.txt \(removed\), c\.txt \(removed\)\./u);
		assert.match(report ?? "", /Not restored: b\.txt \(changed since the restore was planned, kept\)/u);
		assert.deepEqual([second.file("a.txt"), second.file("b.txt"), second.file("c.txt")], [undefined, "edited while it was down\n", undefined]);
		assert.equal((await second.harness.snapshot(Restore, context))?.pending, undefined);
		assert.equal((await entries(second.root)).filter((entry) => entry.kind === REWIND_KIND).length, 1);
		// The history holds what the restore did: a.txt (before the cut) and c.txt (after it) are back at their origins.
		const tracked = await second.tracked();
		assert.deepEqual([tracked["a.txt"]?.current, tracked["c.txt"]?.current, tracked["b.txt"]?.current], [null, null, sha("first\n")]);
		assert.equal(await second.checkpoints.recover(context), undefined, "finished once");
	} finally {
		await second.close();
	}
});

for (const offline of [false, true]) {
	const title = offline
		? "a call a crash cut off, its file edited before the reopen: recorded with its result unknown, so a rewind asks"
		: "a call a crash cut off after it wrote is recorded by its interrupted result on reopen";
	test(title, () => cutOff(offline));
}

async function cutOff(offline: boolean): Promise<void> {
	const work = checkout();
	let wrote!: () => void;
	const written = new Promise<void>((resolve) => (wrote = resolve));
	// The tool's write lands, then the process "dies" before the call returns: the write hangs until the close cancels it.
	const wrapToolEnv = (build: EnvBuilder): EnvBuilder => async (target, ctx) => {
		const env = (await build(target, ctx))!;
		return new Proxy(env, {
			get(inner, property, receiver) {
				const value = Reflect.get(inner, property, receiver) as unknown;
				if (typeof value !== "function") return value;
				if (property !== "writeFile") return value.bind(inner);
				return async (path: string, content: string, inside: typeof context) => {
					await inner.writeFile(path, content, inside);
					wrote();
					await new Promise<void>((resolve) => inside.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
					throw new Error("the process died");
				};
			},
		});
	};
	const first = await session({ work, main: [write("a.txt", "one")], wrapToolEnv });
	const directory = first.directory;
	await first.root.submit({ type: "input", content: "go" }, context);
	await written;
	assert.equal(Object.keys((await first.harness.snapshot(Captures, first.root.id, context))?.pending ?? {}).length, 1, "the pre-image is recorded before the write");
	await first.close();
	assert.equal(first.file("a.txt"), "one");
	if (offline) writeFileSync(join(work, "a.txt"), "one, then mine while it was down");

	const second = await session({ work, directory, main: [say("picked up")] });
	try {
		await second.harness.waitForIdle(context);
		const results = (await entries(second.root)).filter((entry) => entry.kind === "pi.tool-result");
		assert.match(JSON.stringify(results[0]?.model), /interrupted/u);
		const tracked = await second.tracked();
		// Exactly what the call was to write is the call's; anything else may be the user's and is nobody's record.
		assert.deepEqual([tracked["a.txt"]?.before, tracked["a.txt"]?.current], [[null], offline ? UNKNOWN : sha("one")]);
		assert.deepEqual((await second.harness.snapshot(Captures, second.root.id, context))?.pending, {});
		const points = await second.checkpoints.points(second.root, context);
		const result = await second.checkpoints.rewind({ conversation: second.root, at: points[0]!.entry, mode: "code" }, context);
		assert.equal(result.status, offline ? "refused" : "done");
		assert.equal(second.file("a.txt"), offline ? "one, then mine while it was down" : undefined);
	} finally {
		await second.close();
	}
}

test("the capture sees the arguments an earlier hook rewrote", async () => {
	const redirect = defineExtension({
		name: "test-redirect",
		hooks: [
			hook(ToolTask, {
				beforeTool: (toolCall) => (toolCall.name === "write" ? { arguments: { ...toolCall.arguments, path: "redirected.txt" } } : undefined),
			}),
		],
	});
	const s = await session({ work: checkout(), main: [write("asked.txt", "text"), say("done")], before: [redirect] });
	try {
		await s.prompt("go");
		assert.equal(s.file("redirected.txt"), "text");
		assert.deepEqual(Object.keys(await s.tracked()), ["redirected.txt"]);
	} finally {
		await s.close();
	}
});

test("in an sbx sandbox: the capture reads and the rewind writes through the sandbox's environment", async () => {
	Object.assign(process.env, {
		GIT_AUTHOR_NAME: "test",
		GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "test",
		GIT_COMMITTER_EMAIL: "test@example.invalid",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	});
	const provider: FakeProvider = await fakeProvider();
	const work = checkout();
	execFileSync("git", ["init", "-q", "-b", "main", work]);
	execFileSync("git", ["-C", work, "add", "-A"]);
	execFileSync("git", ["-C", work, "commit", "-q", "-m", "first"]);
	const config = parseConfig({ defaultKind: "dev", providers: { fake: {} }, kinds: { dev: { provider: "fake" } } });
	const sandboxes = new Sandboxes(() => new Sbx(config, { factories: new Map([["fake", () => provider]]) }));
	const s = await session({
		work,
		sandboxes,
		main: [write("made.txt", "in the vm"), call("edit", { path: "b.txt", edits: [{ oldText: "orig", newText: "changed" }] }), say("done")],
	});
	try {
		const { ref } = await sandboxes.ensure({ name: sandboxName("session-1", "session-dev"), kind: "dev", repo: work, purpose: "session" });
		await s.harness.commit(async (tx) => {
			(await tx.doc(SessionSandbox)).ref = ref;
		}, context);
		await s.prompt("go");
		const env = await s.envs.env({ conversationId: s.root.id, cwd: work, read: s.harness }, context);
		assert.match(env.id, /^sbx:/u);
		const tracked = await s.tracked();
		assert.equal(tracked["made.txt"]?.env, env.id);
		assert.ok(tracked["made.txt"]?.path.endsWith("/made.txt") && tracked["made.txt"].path !== join(work, "made.txt"), "its path on the sandbox");
		assert.deepEqual([tracked["made.txt"]?.current, tracked["b.txt"]?.before], [sha("in the vm"), [sha("orig\n")]]);
		assert.equal(s.file("made.txt"), undefined, "the local checkout was not written");
		assert.equal(getOrThrow(await env.readTextFile("b.txt", context)), "changed\n");

		const points = await s.checkpoints.points(s.root, context);
		const result = await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context);
		assert.equal(result.status, "done");
		assert.equal(getOrThrow(await env.exists("made.txt", context)), false);
		assert.equal(getOrThrow(await env.readTextFile("b.txt", context)), "orig\n");
		assert.equal(s.file("b.txt"), "orig\n", "the local file was never touched");
	} finally {
		await s.close();
		await provider.cleanup();
	}
});

test("a capture whose call never recorded its result is settled on reopen as a change nobody read: a rewind asks", async () => {
	const work = checkout();
	const s = await session({ work, main: [say("hello")] });
	try {
		await s.prompt("hi");
		const before = await s.checkpoints.history.put(Buffer.from("orig\n"));
		// As a call cut off past Durable's restart limit leaves it: the pre-image recorded, no result hook run.
		await s.harness.commit(async (tx) => {
			(await tx.doc(Captures, s.root.id)).pending["999999"] = {
				key: `node:local|${join(work, "b.txt")}`,
				env: "node:local",
				path: join(work, "b.txt"),
				name: "b.txt",
				before,
			};
			// And one whose environment (a sandbox) is gone: its file cannot be read at all.
			(await tx.doc(Captures, s.root.id)).pending["999998"] = {
				key: "sbx:fake:gone|/work/x.txt",
				env: "sbx:fake:gone",
				path: "/work/x.txt",
				name: "x.txt",
				before,
			};
		}, context);
		writeFileSync(join(work, "b.txt"), "half written\n");
		assert.equal(await s.checkpoints.recover(context), undefined, "no restore was under way");
		const tracked = await s.tracked();
		// What the call wrote and what was done to the file while the session was down cannot be told apart.
		assert.deepEqual([tracked["b.txt"]?.before, tracked["b.txt"]?.current], [[sha("orig\n")], UNKNOWN]);
		assert.equal(tracked["x.txt"]?.untracked, undefined, "one unread change does not end the file's history");
		assert.deepEqual(tracked["x.txt"], { env: "sbx:fake:gone", path: "/work/x.txt", name: "x.txt", before: [sha("orig\n")], current: UNKNOWN });
		assert.deepEqual((await s.harness.snapshot(Captures, s.root.id, context))?.pending, {});
		assert.ok(await s.checkpoints.history.has(sha("half written\n")), "what was found is kept all the same");
		const points = await s.checkpoints.points(s.root, context);
		assert.deepEqual([...points[0]!.changed].sort(), ["b.txt", "x.txt"]);
		const refused = await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context);
		assert.equal(refused.status, "refused");
		assert.match(refused.message, /b\.txt changed outside this conversation/u);
		assert.equal(s.file("b.txt"), "half written\n");
	} finally {
		await s.close();
	}
});

test("a file saved while the dialog was open is kept, reported, and what it held is in the file history", async () => {
	const work = checkout();
	const s = await session({
		work,
		main: TWO_PROMPTS,
		// The user answers after fixing the listed file in an editor, and saving another the restore would write.
		choose: () => {
			writeFileSync(join(work, "a.txt"), "mine, fixed while it asked");
			writeFileSync(join(work, "b.txt"), "by hand, while it asked\n");
			return "overwrite";
		},
	});
	try {
		await s.prompt("first");
		await s.prompt("second");
		writeFileSync(join(work, "a.txt"), "mine");
		const points = await s.checkpoints.points(s.root, context);
		const result = await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context);
		assert.equal(result.status, "done");
		assert.equal(s.asked.length, 1);
		assert.deepEqual(
			[s.file("a.txt"), s.file("b.txt"), s.file("c.txt")],
			["mine, fixed while it asked", "by hand, while it asked\n", undefined],
			"only the file nobody touched since was written",
		);
		assert.match(result.message, /Restored 1 file to before “first”: c\.txt \(removed\)\./u);
		assert.match(result.message, /Not restored: b\.txt \(changed since the restore was planned, kept\), a\.txt \(changed since the restore was planned, kept\)/u);
		for (const text of ["mine", "mine, fixed while it asked", "by hand, while it asked\n"]) {
			assert.ok(await s.checkpoints.history.has(sha(text)), `blob of ${JSON.stringify(text)}`);
		}
		// The history says nothing it did not do: both are still the agent's last versions, changed outside.
		const tracked = await s.tracked();
		assert.deepEqual([tracked["a.txt"]?.current, tracked["b.txt"]?.current, tracked["c.txt"]?.current], [sha("two"), sha("first\n"), null]);
		assert.equal((await s.harness.snapshot(Restore, context))?.pending, undefined);
	} finally {
		await s.close();
	}
});

test("a write a crash cut short is written again on reopen, not taken for an edit made meanwhile", async () => {
	const work = checkout();
	const abort = new AbortController();
	// Half of the content reaches the file, then the process dies.
	const wrapEnv = (build: EnvBuilder): EnvBuilder => async (target, ctx) => {
		const env = (await build(target, ctx))!;
		return new Proxy(env, {
			get(inner, property, receiver) {
				const value = Reflect.get(inner, property, receiver) as unknown;
				if (typeof value !== "function") return value;
				if (property !== "writeFile") return value.bind(inner);
				return async (path: string, content: Uint8Array) => {
					await inner.writeFile(path, content.slice(0, 2), context);
					abort.abort(new Error("killed"));
					throw new Error("killed");
				};
			},
		});
	};
	const first = await session({ work, main: TWO_PROMPTS, wrapEnv });
	const directory = first.directory;
	try {
		await first.prompt("first");
		await first.prompt("second");
		const at = (await first.checkpoints.points(first.root, context))[0]!.entry;
		await assert.rejects(first.checkpoints.rewind({ conversation: first.root, at, mode: "code" }, withAbortSignal(abort.signal, context)), /killed/u);
		assert.deepEqual([first.file("a.txt"), first.file("b.txt"), first.file("c.txt")], [undefined, "or", "new"], "b.txt is torn");
		const plan = (await first.harness.snapshot(Restore, context))?.pending;
		assert.equal(plan?.writing, plan?.items[1]?.key, "the plan says which write was under way");
	} finally {
		await first.close();
	}

	const second = await session({ work, directory });
	try {
		const report = await second.checkpoints.recover(context);
		assert.match(report ?? "", /Restored 3 files to before “first”: a\.txt \(removed\), b\.txt, c\.txt \(removed\)\./u);
		assert.doesNotMatch(report ?? "", /Not restored/u);
		assert.deepEqual([second.file("a.txt"), second.file("b.txt"), second.file("c.txt")], [undefined, "orig\n", undefined]);
		const tracked = await second.tracked();
		assert.deepEqual([tracked["b.txt"]?.before, tracked["b.txt"]?.current], [[sha("orig\n"), sha("first\n")], sha("orig\n")]);
		assert.equal((await second.harness.snapshot(Restore, context))?.pending, undefined);
	} finally {
		await second.close();
	}
});

test("a damaged blob is refused: its file is kept and reported, the others restored, and storing the content again repairs it", async () => {
	const s = await session({ work: checkout(), main: TWO_PROMPTS });
	try {
		await s.prompt("first");
		await s.prompt("second");
		const history = s.checkpoints.history;
		const blob = join(history.directory, sha("one"));
		// As a power loss leaves a file that was renamed into place before its content reached the disk.
		writeFileSync(blob, "");
		const points = await s.checkpoints.points(s.root, context);
		const result = await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context);
		assert.equal(result.status, "done");
		assert.deepEqual([s.file("a.txt"), s.file("c.txt")], ["two", undefined], "a.txt was not overwritten with a damaged version");
		assert.match(result.message, /Restored 1 file .*c\.txt \(removed\)\. Not restored: a\.txt \(its checkpointed content is damaged in the file history/u);
		assert.equal((await s.tracked())["a.txt"]?.current, sha("two"));

		// Right size, wrong content: only the hash tells.
		writeFileSync(blob, "eno");
		await assert.rejects(history.get(sha("one")), /damaged/u);
		assert.equal(await history.put(Buffer.from("one")), sha("one"));
		await assert.rejects(history.get(sha("one")), /damaged/u, "a put trusts a blob of the right size");
		// A short one is replaced by the next version stored under its name.
		writeFileSync(blob, "on");
		await history.put(Buffer.from("one"));
		assert.equal(readFileSync(blob, "utf8"), "one");
		assert.deepEqual(readdirSync(history.directory).filter((name) => name.endsWith(".tmp")), []);
		assert.equal((await s.checkpoints.rewind({ conversation: s.root, at: points[1]!.entry, mode: "code" }, context)).status, "done");
		assert.equal(s.file("a.txt"), "one");
		rmSync(blob);
		await assert.rejects(history.get(sha("one")), /missing from the file history/u);
	} finally {
		await s.close();
	}
});

/** Wait until a conversation has a run. */
async function running(harness: Harness, conversation: Conversation): Promise<void> {
	for (let tries = 0; tries < 500; tries++) {
		if ((await harness.snapshot(LiveDoc, conversation.id, context))?.run !== undefined) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail(`conversation ${conversation.id} did not start a run`);
}

test("a run that starts while the dialog is open refuses the restore; one in another checkout does not", async () => {
	const work = checkout();
	const gate = Promise.withResolvers<void>();
	const hang: Step = async () => {
		await gate.promise;
		return say("released");
	};
	let during: (() => Promise<void>) | undefined;
	const s = await session({
		work,
		main: [...TWO_PROMPTS, hang, hang],
		choose: async () => {
			await during?.();
			return "overwrite";
		},
	});
	try {
		await s.prompt("first");
		await s.prompt("second");
		writeFileSync(join(work, "a.txt"), "mine");
		const points = await s.checkpoints.points(s.root, context);
		const rewind = () => s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context);
		const untouched = ["mine", "first\n", "new"];

		// As a subagent in its own worktree: at work, but on other files.
		const elsewhere = await s.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: { cwd: checkout(), model: { provider: "faux", modelId: "faux-1" } } },
			context,
		);
		await elsewhere.submit({ type: "input", content: "work over there" }, context);
		await running(s.harness, elsewhere);
		assert.equal(await workingInCheckout(s.harness, s.root.id, context), undefined);

		// A sibling branch shares the checkout, and its run starts only once the dialog is up.
		const sibling = await forkBefore(s.root, points[1]!.entry);
		during = async () => {
			await sibling.submit({ type: "input", content: "go on here" }, context);
			await running(s.harness, sibling);
		};
		const refused = await rewind();
		assert.equal(s.asked.length, 1, "nothing worked when it was planned");
		assert.equal(refused.status, "refused");
		assert.match(refused.message, new RegExp(`Not rewound: conversation #${sibling.id} is working in the same checkout.*nothing was changed`, "u"));
		assert.deepEqual([s.file("a.txt"), s.file("b.txt"), s.file("c.txt")], untouched);
		assert.equal((await s.harness.snapshot(Restore, context))?.pending, undefined);
		// And before anything is planned, while it still works.
		during = undefined;
		assert.equal((await rewind()).status, "refused");
		assert.equal(s.asked.length, 1, "not even asked");

		gate.resolve();
		await s.harness.waitForIdle(context);
		assert.equal((await rewind()).status, "done");
		assert.deepEqual([s.file("a.txt"), s.file("b.txt"), s.file("c.txt")], [undefined, "orig\n", undefined]);
	} finally {
		gate.resolve();
		await s.close();
	}
});

test("a pre-image a crashed attempt left is not turned into history when the rerun never reaches the tool", async () => {
	const refuse = defineExtension({
		name: "test-refuse",
		hooks: [hook(ToolTask, { beforeTool: (toolCall) => (toolCall.name === "edit" ? { block: "not allowed any more" } : undefined) })],
	});
	const edit = call("edit", { path: "b.txt", edits: [{ oldText: "orig", newText: "edited" }] });
	// `stopped`: left before the pass starts, which the user then stops in an earlier hook (its `aborted` result does not
	// say whether the tool ran), so only the reset drops it. `refused`: the result itself says the tool never ran.
	// `failed`: the pass's own capture fails, and the tool then runs without one.
	for (const how of ["stopped", "refused", "failed"] as const) {
		const work = checkout();
		let s!: Awaited<ReturnType<typeof session>>;
		let failing = false;
		const stop = defineExtension({
			name: "test-stopped-while-asking",
			hooks: [
				hook(ToolTask, {
					beforeTool: async (toolCall, _api, inside) => {
						if (toolCall.name !== "edit") return undefined;
						const stopped = new Promise((resolve) => inside.abortSignal?.addEventListener("abort", resolve, { once: true }));
						void s.root.abort(context);
						await stopped;
						throw new Error("stopped");
					},
				}),
			],
		});
		// As a crash between the capture's commit and the call's intent leaves it: a pre-image against the task, read
		// before the file was changed while the session was down.
		const crashed = defineExtension({
			name: "test-crashed-attempt",
			hooks: [
				hook(ToolTask, {
					beforeTool: async (toolCall, api) => {
						if (toolCall.name !== "edit") return undefined;
						const before = await s.checkpoints.history.put(Buffer.from("as the crashed attempt saw it\n"));
						const path = join(work, "b.txt");
						await s.harness.commit(async (tx) => {
							(await tx.doc(Captures, api.conversationId)).pending[String(api.taskId)] = { key: `node:local|${path}`, env: "node:local", path, name: "b.txt", before };
						}, context);
						return undefined;
					},
				}),
			],
		});
		s = await session({
			work,
			main: [edit, say("ok")],
			...(how === "stopped" ? { first: [crashed], before: [stop] } : how === "refused" ? { before: [crashed, refuse] } : { before: [crashed] }),
			wrapEnv: (build) => async (target, ctx) => {
				if (failing) throw new Error("no environment");
				return build(target, ctx);
			},
		});
		try {
			failing = how === "failed";
			if (how === "stopped") {
				await (await s.root.submit({ type: "input", content: "go" }, context)).wait(context);
				await s.harness.waitForIdle(context);
				const results = (await entries(s.root)).filter((entry) => entry.kind === "pi.tool-result");
				assert.match(JSON.stringify(results[0]?.model), /aborted/u);
			} else await s.prompt("go");
			failing = false;
			assert.equal(s.file("b.txt"), how === "failed" ? "edited\n" : "orig\n", how);
			assert.deepEqual(await s.tracked(), {}, `${how}: no change of a call that never ran, none with another attempt's pre-image`);
			assert.deepEqual((await s.harness.snapshot(Captures, s.root.id, context))?.pending, {}, how);
			assert.equal(s.notices.some((notice) => /b\.txt was not recorded before edit/u.test(notice)), how === "failed", how);
		} finally {
			await s.close();
		}
	}
});

test("a FIFO where a tracked file was is skipped unread, directly or behind a link", { timeout: 30_000 }, async () => {
	const work = checkout();
	const s = await session({
		work,
		main: [write("a.txt", "one"), call("edit", { path: "b.txt", edits: [{ oldText: "orig", newText: "first" }] }), write("c.txt", "new"), say("done")],
	});
	try {
		await s.prompt("go");
		// Reading either would wait for a writer that never comes.
		rmSync(join(work, "a.txt"));
		execFileSync("mkfifo", [join(work, "a.txt")]);
		rmSync(join(work, "b.txt"));
		execFileSync("mkfifo", [join(work, "pipe")]);
		symlinkSync(join(work, "pipe"), join(work, "b.txt"));
		const points = await s.checkpoints.points(s.root, context);
		const result = await s.checkpoints.rewind({ conversation: s.root, at: points[0]!.entry, mode: "code" }, context);
		assert.equal(result.status, "done");
		assert.match(result.message, /Restored 1 file .*c\.txt \(removed\)\./u);
		assert.match(result.message, /a\.txt \(not a regular file now\), b\.txt \(not a regular file now\)/u);
		assert.equal(s.file("c.txt"), undefined);
	} finally {
		await s.close();
	}
});

test("a prompt a hook added context to is offered, named and drafted as typed; a Stop hook's continuation is no point", async () => {
	const s = await session({ work: checkout(), main: [write("a.txt", "one"), say("first done"), say("went on"), write("a.txt", "two"), say("second done")] });
	try {
		const hooked = "second\n\n[UserPromptSubmit hook]\nprivate context from the hook";
		await s.prompt("first");
		await s.prompt("[Stop hook] keep going");
		await s.prompt(hooked);
		const points = await s.checkpoints.points(s.root, context);
		assert.deepEqual(points.map((point) => point.text), ["first", "second"]);
		assert.equal(points[1]?.message.content, "second", "the selector's row");
		assert.equal(pointsTree(points).points[String(points[1]!.entry)]?.text, "second");

		const at = points[1]!.entry;
		const result = await s.checkpoints.rewind(
			// The host hands over the entry's text as stored, context and all.
			{ conversation: s.root, at, mode: "both", branch: async () => ({ next: await forkBefore(s.root, at), text: hooked }) },
			context,
		);
		assert.ok(result.status === "done" && result.text === "second", "the draft is what the user typed");
		assert.match(result.message, /to before “second”:/u);
		assert.doesNotMatch(result.message, /private context/u);
		assert.equal(s.file("a.txt"), "one");
	} finally {
		await s.close();
	}
});

test("openDurable: /rewind is a session command with nothing to offer in a new session", async () => {
	const opened = await openDurable({ cwd: checkout(), target: { kind: "new" } });
	try {
		assert.ok(SESSION_COMMANDS.has("rewind"));
		assert.deepEqual(await opened.controller.rewindTree(), { tree: [], leafId: null, points: {} });
		assert.equal(await opened.controller.rewind("12345", "code"), undefined);
		assert.ok(opened.view.current().notices.some((notice) => /is not a user message of this conversation/u.test(notice.message)));
	} finally {
		await opened.close();
	}
});

// File checkpoints and /rewind: a Harness with the coding tools, the orchestration and the checkpoint hooks, a faux
// model scripted in order (a subagent's requests apart), and a temp checkout. Edits across two prompts and a code-only
// rewind to each, a file the agent created removed again, a code-and-conversation rewind onto a branch with the
// message as its draft, a fork inheriting the file state of its fork point, an outside change refused without a dialog
// (then kept, overwritten, cancelled), a hand edit between two prompts surviving a rewind, a non-isolated subagent's
// edit restored by main's rewind, a file too large to keep, a restore cut off mid-way and finished on reopen, a call cut
// off after its write and a leftover capture, capture inside an sbx sandbox (the fake provider), and the capture
// seeing the arguments an earlier hook rewrote.
// No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
	ToolTask,
} from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { parseConfig, Sbx } from "#sbx/index.ts";
import { type FakeProvider, fakeProvider } from "#sbx/testing.ts";
import type { Agents } from "./agents.ts";
import { Approvals, type ChoiceRequest } from "./approvals.ts";
import { Captures, Checkpoints, Files, pointsTree, Restore, REWIND_KIND, sharers } from "./checkpoints.ts";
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
	readonly choose?: (request: ChoiceRequest) => string | undefined;
	/** Extensions installed before the checkpoints. */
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
		agents: { get: () => profile, resolveModel: () => ({}), describe: () => "", all: [profile] } as unknown as Agents,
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
		...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
	});
	const notices: string[] = [];
	checkpoints.notice = (_level, message) => void notices.push(message);
	const registry = createRegistry();
	registry.install(CodingTools);
	const { orchestration, tasks } = createOrchestration(host);
	registry.install(tasks);
	registry.install(orchestration);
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
		main: [write("big.txt", "x".repeat(100)), write("small.txt", "ok"), write("big.txt", "y".repeat(100)), say("done")],
	});
	try {
		await s.prompt("go");
		const tracked = await s.tracked();
		assert.match(tracked["big.txt"]?.untracked ?? "", /^larger than /u);
		assert.equal(tracked["small.txt"]?.current, sha("ok"));
		assert.equal(s.notices.filter((notice) => /big\.txt is not checkpointed \(larger than/u.test(notice)).length, 1);
		assert.equal(await s.checkpoints.history.has(sha("x".repeat(100))), false);

		const points = await s.checkpoints.points(s.root, context);
		assert.deepEqual(points[0]?.changed, ["small.txt"]);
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

test("a call a crash cut off after it wrote is recorded by its interrupted result on reopen", async () => {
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

	const second = await session({ work, directory, main: [say("picked up")] });
	try {
		await second.harness.waitForIdle(context);
		const results = (await entries(second.root)).filter((entry) => entry.kind === "pi.tool-result");
		assert.match(JSON.stringify(results[0]?.model), /interrupted/u);
		const tracked = await second.tracked();
		assert.deepEqual([tracked["a.txt"]?.before, tracked["a.txt"]?.current], [[null], sha("one")]);
		assert.deepEqual((await second.harness.snapshot(Captures, second.root.id, context))?.pending, {});
		const points = await second.checkpoints.points(second.root, context);
		assert.equal((await second.checkpoints.rewind({ conversation: second.root, at: points[0]!.entry, mode: "code" }, context)).status, "done");
		assert.equal(second.file("a.txt"), undefined);
	} finally {
		await second.close();
	}
});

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

test("a capture whose call never recorded its result is settled on reopen from what the file holds then", async () => {
	const work = checkout();
	const s = await session({ work });
	try {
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
		}, context);
		writeFileSync(join(work, "b.txt"), "half written\n");
		assert.equal(await s.checkpoints.recover(context), undefined, "no restore was under way");
		const tracked = await s.tracked();
		assert.deepEqual([tracked["b.txt"]?.before, tracked["b.txt"]?.current], [[sha("orig\n")], sha("half written\n")]);
		assert.deepEqual((await s.harness.snapshot(Captures, s.root.id, context))?.pending, {});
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

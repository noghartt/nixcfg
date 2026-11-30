// /btw's tool loop and its Rex tools: a scripted faux model calls a tool and answers, the rex tool runs a stand-in
// `rex` (PI_DURABLE_REX), spawn_session opens `pi-durable --prompt-file` in a tab, and the main command parses
// --draft and --prompt-file. No network: package.nix runs this in the install check with PI_CODING_AGENT_DIR on a temp dir.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { type BtwProgress, btwForkDraft, runBtw } from "./btw.ts";
import { createBtwTools, READ_BYTES, rexArgv, rexReadOnly, spawnSessionCommand, tabLabel } from "./btw-tools.ts";
import type { ApprovalRequest } from "./approvals.ts";
import { parseMainArgs } from "./cli-args.ts";
import { isHandoff, rexOpenArgs, takeHandoff, writeHandoff } from "./rex.ts";

/** A stand-in `rex` that logs its arguments, one per line, then a blank line, and prints `rex ok`. */
function fakeRex(dir: string): { bin: string; log: string } {
	const bin = join(dir, "rex");
	const log = join(dir, "rex.log");
	writeFileSync(bin, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg" >> '${log}'; done\necho >> '${log}'\necho "rex ok"\n`);
	chmodSync(bin, 0o755);
	return { bin, log };
}

function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
	const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	Object.assign(process.env, values);
	return run().finally(() => {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

test("the btw loop runs a tool the model calls and streams the answer after it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	writeFileSync(join(dir, "notes.txt"), "line one\nthe answer is 42\n");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	let sawResult = "";
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" })], { stopReason: "toolUse" }),
		(context) => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult") sawResult = last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			return fauxAssistantMessage("It is 42.");
		},
	]);
	const tools = createBtwTools({ cwd: dir, sessionId: "s1", sessionDirectory: dir, rex: false });
	assert.deepEqual(
		tools.map((tool) => tool.definition.name),
		["read"],
	);
	const seen: BtwProgress[] = [];
	await runBtw(models, faux.getModel() as never, undefined, [], "what is the answer?", new AbortController().signal, (p) => seen.push(p), tools);
	const final = seen.at(-1)!;
	assert.equal(final.done, true);
	assert.equal(final.error, undefined);
	assert.equal(final.text, "It is 42.");
	assert.deepEqual(final.steps, [{ line: "read notes.txt", status: "done" }]);
	assert.match(sawResult, /the answer is 42/u);
	assert.ok(seen.some((p) => p.steps?.some((step) => step.status === "running")));
});

test("the btw loop stops after its rounds when the model keeps calling tools, offering none on the last request", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	writeFileSync(join(dir, "a.txt"), "a");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: { last: string }[] = [];
	faux.setResponses(
		Array.from({ length: 10 }, () => (context: { messages: { role: string; content: unknown }[] }) => {
			const last = context.messages.at(-1)!;
			requests.push({ last: typeof last.content === "string" ? last.content : last.role });
			return fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })], { stopReason: "toolUse" });
		}) as never,
	);
	const seen: BtwProgress[] = [];
	const tools = createBtwTools({ cwd: dir, sessionId: "s1", sessionDirectory: dir, rex: false });
	// What each request offered: the faux model does not see tool definitions, so they are read on the way in.
	const offered: number[] = [];
	const watched = Object.create(models) as typeof models;
	watched.streamSimple = ((model, request, options) => {
		offered.push(request.tools?.length ?? 0);
		return models.streamSimple(model, request, options);
	}) as typeof models.streamSimple;
	await runBtw(watched, faux.getModel() as never, undefined, [], "loop", new AbortController().signal, (p) => seen.push(p), tools);
	assert.match(seen.at(-1)!.error ?? "", /Stopped after 8 requests/u);
	assert.equal(requests.length, 8);
	assert.deepEqual(offered, [1, 1, 1, 1, 1, 1, 1, 0], "no tools on the last request");
	assert.match(requests[7]!.last, /<side_work>[\s\S]*a\.txt[\s\S]*<\/side_work>[\s\S]*without calling tools/u, "the calls so far go in as text");
	assert.equal(seen.at(-1)!.steps?.length, 7, "every call that ran had its result seen");
});

test("the rex tool runs reads at once, asks before anything else, and passes --autostart=false", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	const { bin, log } = fakeRex(dir);
	assert.deepEqual(rexArgv(["ls"]), ["ls", "--autostart=false"]);
	assert.deepEqual(rexArgv(["window", "new", "x", "--", "tail", "-f", "a"]), ["window", "new", "x", "--autostart=false", "--", "tail", "-f", "a"]);
	for (const read of [["ls"], ["list", "--json"], ["capture", "-b", "blk"], ["block", "ls"], ["window", "list"], ["whoami", "--json"], ["block", "capture"], ["send", "--help"]]) {
		assert.equal(rexReadOnly(read), true, read.join(" "));
	}
	for (const act of [
		["window", "new", "x", "--", "rm", "-rf", "/"],
		["send", "blk", "ls"],
		["kill"],
		["window", "close", "w1"],
		["split"],
		["ls", "-S", "remote"],
		["ls", "--server=remote"],
		["ls", "-C", "phone"],
		["capture", "--autostart"],
		["frobnicate"],
		["session"],
		[],
	]) {
		assert.equal(rexReadOnly(act), false, act.join(" "));
	}
	const asked: ApprovalRequest[] = [];
	let answer = true;
	const env = {
		cwd: dir,
		sessionId: "s1",
		sessionDirectory: dir,
		rex: true,
		sandbox: "pi-s1-session-job",
		ask: async (request: ApprovalRequest) => (asked.push(request), answer),
	};
	await withEnv({ PI_DURABLE_REX: bin }, async () => {
		const rex = createBtwTools(env).find((tool) => tool.definition.name === "rex")!;
		assert.equal(rex.summary({ args: ["window", "new", "logs"] }), "rex window new logs");
		assert.match(await rex.execute({ args: ["ls"] }, new AbortController().signal), /^exit code 0/u);
		assert.equal(asked.length, 0, "a read does not ask");
		const result = await rex.execute({ args: ["window", "new", "logs", "--", "tail", "-f", "app.log"] }, new AbortController().signal);
		assert.match(result, /^exit code 0\nstdout:\nrex ok/u);
		assert.equal(asked.length, 1);
		assert.match(asked[0]!.message, /^rex window new logs -- tail -f app\.log/u);
		assert.match(asked[0]!.message, /sandbox pi-s1-session-job; it runs on this machine/u);
		assert.equal(readFileSync(log, "utf-8"), "ls\n--autostart=false\n\nwindow\nnew\nlogs\n--autostart=false\n--\ntail\n-f\napp.log\n\n");
		answer = false;
		await assert.rejects(rex.execute({ args: ["send", "blk", "rm -rf ~\n"] }, new AbortController().signal), /declined/u);
		assert.doesNotMatch(readFileSync(log, "utf-8"), /send/u, "a refused call does not run");
		await assert.rejects(rex.execute({ args: "ls" }, new AbortController().signal), /array of strings/u);
		// No dialog at all: refused.
		const bare = createBtwTools({ ...env, ask: undefined }).find((tool) => tool.definition.name === "rex")!;
		await assert.rejects(bare.execute({ args: ["kill"] }, new AbortController().signal), /declined/u);
	});
});

test("spawn_session asks first, then opens pi-durable --prompt-file in a Rex tab, the prompt referencing this session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	const { bin, log } = fakeRex(dir);
	const asked: ApprovalRequest[] = [];
	let answer = false;
	const env = {
		cwd: dir,
		sessionId: "1795970025827-abc",
		sessionDirectory: join(dir, "session"),
		rex: true,
		ask: async (request: ApprovalRequest) => (asked.push(request), answer),
	};
	await withEnv({ PI_DURABLE_REX: bin, PI_DURABLE_BIN: "pi-durable", REX_BLOCK: "blk-1", REX_SESSION: "" }, async () => {
		const spawn = createBtwTools(env).find((tool) => tool.definition.name === "spawn_session")!;
		assert.equal(spawn.summary({ prompt: "x", label: "fix-tests" }), 'spawn_session "fix-tests"');
		const args = { prompt: "Fix the flaky test", label: "fix-tests", reference: true, cwd: "sub" };
		await assert.rejects(spawn.execute(args, new AbortController().signal), /declined/u);
		assert.equal(existsSync(log), false, "refused: rex never ran");
		assert.equal(existsSync(join(dir, "session", "drafts")), false, "and no handoff was written");
		assert.equal(asked[0]!.message, `a Rex tab "fix-tests" in ${join(dir, "sub")}, reading this session: "Fix the flaky test"`);
		answer = true;
		const result = await spawn.execute(args, new AbortController().signal);
		assert.match(result, /Rex tab "fix-tests"/u);
		const logged = readFileSync(log, "utf-8").trimEnd().split("\n");
		const file = logged.at(-1)!;
		assert.deepEqual(logged, ["window", "new", "-s", "blk-1", "fix-tests", "-c", join(dir, "sub"), "--autostart=false", "--", "pi-durable", "--prompt-file", file]);
		assert.ok(file.startsWith(join(dir, "session", "drafts")));
		assert.equal(statSync(file).mode & 0o777, 0o600, "only the user reads a handoff");
		assert.equal(await takeHandoff(file), "@session:1795970025827-abc\n\nFix the flaky test");
		assert.equal(existsSync(file), false);

		const split = await spawnSessionCommand(env, { prompt: "Run the benchmarks", placement: "split" });
		assert.equal(split.placement, "split");
		assert.equal(split.label, "run-the-benchmarks");
		assert.equal(split.cwd, dir);
		assert.equal(readFileSync(split.file, "utf-8"), "Run the benchmarks");
		assert.deepEqual(rexOpenArgs("split", { cwd: dir, label: "btw", command: split.command }).slice(0, 8), [
			"split",
			"-b",
			"blk-1",
			"--split=right",
			"-c",
			dir,
			"--label",
			"btw",
		]);
		// Where Rex sets REX_SESSION, a tab opens in it: those builds reject a block ID in `-s`.
		await withEnv({ REX_SESSION: "ses-1" }, async () =>
			assert.deepEqual(rexOpenArgs("tab", { cwd: dir, label: "btw", command: ["pi-durable"] }).slice(0, 4), ["window", "new", "-s", "ses-1"]),
		);
		// A label is a positional argument of `rex window new`: never a flag.
		assert.equal(tabLabel("--server=evil host", "x"), "server-evil-host");
		assert.equal(tabLabel("-", "Deploy the app"), "deploy-the-app");
		assert.equal(tabLabel(undefined, "!!!"), "side-task");
		// The sandbox the session runs in is named: the new session does not run there.
		const sandboxed = createBtwTools({ ...env, sandbox: "pi-x-session-job" }).find((tool) => tool.definition.name === "spawn_session")!;
		await sandboxed.execute({ prompt: "x" }, new AbortController().signal);
		assert.match(asked.at(-1)!.message, /sandbox pi-x-session-job; the new session runs on this machine, outside it/u);
	});
	// Rex failing to open the pane: the handoff is removed.
	const failing = join(dir, "rex-fail");
	writeFileSync(failing, "#!/bin/sh\necho no >&2\nexit 1\n");
	chmodSync(failing, 0o755);
	await withEnv({ PI_DURABLE_REX: failing, REX_BLOCK: "blk-1" }, async () => {
		const spawn = createBtwTools(env).find((tool) => tool.definition.name === "spawn_session")!;
		const before = readdirSync(join(dir, "session", "drafts")).length;
		await assert.rejects(spawn.execute({ prompt: "x" }, new AbortController().signal), /could not open/u);
		assert.equal(readdirSync(join(dir, "session", "drafts")).length, before);
	});
});

test("read takes files under the session's directory unasked, asks outside it, and reads only regular files, bounded", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	const cwd = join(root, "project");
	mkdirSync(join(cwd, "src"), { recursive: true });
	writeFileSync(join(cwd, "src", "a.ts"), "one\ntwo\nthree\n");
	writeFileSync(join(root, "secret.txt"), "outside");
	symlinkSync(join(root, "secret.txt"), join(cwd, "link.txt"));
	writeFileSync(join(cwd, "big.txt"), "x".repeat(READ_BYTES + 10));
	const asked: ApprovalRequest[] = [];
	let answer = false;
	const read = createBtwTools({
		cwd,
		sessionId: "s",
		sessionDirectory: root,
		rex: false,
		ask: async (request) => (asked.push(request), answer),
	})[0]!;
	const signal = new AbortController().signal;
	assert.equal(await read.execute({ path: "src/a.ts", offset: 2, limit: 1 }, signal), "two\n[lines 3-4 not shown]");
	assert.equal(asked.length, 0);
	// A symlink inside pointing outside, and a path outside: both ask.
	await assert.rejects(read.execute({ path: "link.txt" }, signal), /declined/u);
	await assert.rejects(read.execute({ path: "../secret.txt" }, signal), /declined/u);
	assert.equal(asked.length, 2);
	assert.equal(asked[0]!.message, realpathSync(join(root, "secret.txt")));
	answer = true;
	assert.equal(await read.execute({ path: join(root, "secret.txt") }, signal), "outside");
	await assert.rejects(read.execute({ path: "src" }, signal), /not a regular file/u);
	await assert.rejects(read.execute({ path: "missing.txt" }, signal), /ENOENT/u);
	assert.match(await read.execute({ path: "big.txt", limit: 1 }, signal), new RegExp(`only the first ${READ_BYTES} bytes`, "u"));
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(read.execute({ path: "src/a.ts" }, aborted.signal));
});

test("outside Rex btw offers only read", () => {
	const tools = createBtwTools({ cwd: "/", sessionId: "s", sessionDirectory: "/tmp", rex: false });
	assert.deepEqual(
		tools.map((tool) => tool.definition.name),
		["read"],
	);
});

test("a btw fork drafts a session reference, the question and the answer", async () => {
	const draft = btwForkDraft("1795-x", "why is it slow?", "Because of N+1 queries.\n");
	assert.equal(draft, "@session:1795-x\n\nA side question (/btw) I asked about that session: why is it slow?\n\nIts answer:\n\nBecause of N+1 queries.\n\n");
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	const file = await writeHandoff(dir, draft);
	assert.equal(await takeHandoff(file), draft);
	assert.equal(await takeHandoff(file), undefined);
});

test("--draft and --prompt-file delete only the handoffs pi-durable wrote, and refuse what is not a file", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	const ours = await writeHandoff(dir, "ours");
	assert.equal(isHandoff(ours), true);
	const mine = join(dir, "notes.txt");
	writeFileSync(mine, "the user's own file");
	assert.equal(isHandoff(mine), false);
	assert.equal(await takeHandoff(mine), "the user's own file");
	assert.equal(existsSync(mine), true, "a user's file is read, never deleted");
	// Named like one, but not in a drafts/ directory: kept.
	const lookalike = join(dir, "00000000-0000-0000-0000-000000000000.txt");
	writeFileSync(lookalike, "x");
	await takeHandoff(lookalike);
	assert.equal(existsSync(lookalike), true);
	await assert.rejects(takeHandoff(dir), /not a regular file/u);
	await assert.rejects(takeHandoff(join(dir, "drafts")), /not a regular file/u);
	assert.equal(await takeHandoff(ours), "ours");
	assert.equal(existsSync(ours), false);
});

test("the main command parses --draft and --prompt-file", () => {
	assert.deepEqual(parseMainArgs([]), { kind: "open", target: { kind: "new" } });
	assert.deepEqual(parseMainArgs(["--draft", "/tmp/d.txt"]), { kind: "open", target: { kind: "new" }, draft: "/tmp/d.txt" });
	assert.deepEqual(parseMainArgs(["--prompt-file", "/tmp/p.txt", "-c"]), {
		kind: "open",
		target: { kind: "continue" },
		prompt: "/tmp/p.txt",
	});
	assert.deepEqual(parseMainArgs(["-s", "/x", "--sandbox=job"]), { kind: "open", target: { kind: "open", directory: "/x" }, sandbox: "job" });
	assert.equal(parseMainArgs(["--draft"]).kind, "error");
	assert.deepEqual(parseMainArgs(["--bogus"]), { kind: "error", message: "Unknown argument: --bogus" });
	assert.deepEqual(parseMainArgs(["agents"]), { kind: "agents" });
	assert.deepEqual(parseMainArgs(["-h"]), { kind: "help" });
});

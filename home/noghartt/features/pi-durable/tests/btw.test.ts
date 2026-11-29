// /btw's tool loop and its Rex tools: a scripted faux model calls a tool and answers, the rex tool runs a stand-in
// `rex` (PI_DURABLE_REX), spawn_session opens `pi-durable --prompt-file` in a tab, and the main command parses
// --draft and --prompt-file. No network: package.nix runs this in the install check with PI_CODING_AGENT_DIR on a temp dir.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { type BtwProgress, btwForkDraft, runBtw } from "./btw.ts";
import { createBtwTools, rexArgv, spawnSessionCommand } from "./btw-tools.ts";
import { parseMainArgs } from "./cli-args.ts";
import { rexOpenArgs, takeHandoff, writeHandoff } from "./rex.ts";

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

test("the btw loop stops after its rounds when the model keeps calling tools", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	writeFileSync(join(dir, "a.txt"), "a");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })], { stopReason: "toolUse" })));
	const seen: BtwProgress[] = [];
	const tools = createBtwTools({ cwd: dir, sessionId: "s1", sessionDirectory: dir, rex: false });
	await runBtw(models, faux.getModel() as never, undefined, [], "loop", new AbortController().signal, (p) => seen.push(p), tools);
	assert.match(seen.at(-1)!.error ?? "", /Stopped after 8 requests/u);
	assert.equal(seen.at(-1)!.steps?.length, 8);
});

test("the rex tool runs rex with --autostart=false before the command and returns its output", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	const { bin, log } = fakeRex(dir);
	assert.deepEqual(rexArgv(["ls"]), ["ls", "--autostart=false"]);
	assert.deepEqual(rexArgv(["window", "new", "x", "--", "tail", "-f", "a"]), ["window", "new", "x", "--autostart=false", "--", "tail", "-f", "a"]);
	await withEnv({ PI_DURABLE_REX: bin }, async () => {
		const rex = createBtwTools({ cwd: dir, sessionId: "s1", sessionDirectory: dir, rex: true }).find((tool) => tool.definition.name === "rex")!;
		assert.equal(rex.summary({ args: ["window", "new", "logs"] }), "rex window new logs");
		const result = await rex.execute({ args: ["window", "new", "logs", "--", "tail", "-f", "app.log"] }, new AbortController().signal);
		assert.match(result, /^exit code 0\nstdout:\nrex ok/u);
		assert.equal(readFileSync(log, "utf-8"), "window\nnew\nlogs\n--autostart=false\n--\ntail\n-f\napp.log\n\n");
		await assert.rejects(rex.execute({ args: "ls" }, new AbortController().signal), /array of strings/u);
	});
});

test("spawn_session opens pi-durable --prompt-file in a Rex tab, the prompt referencing this session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-btw-"));
	const { bin, log } = fakeRex(dir);
	const env = { cwd: dir, sessionId: "1795970025827-abc", sessionDirectory: join(dir, "session"), rex: true };
	await withEnv({ PI_DURABLE_REX: bin, PI_DURABLE_BIN: "pi-durable", REX_BLOCK: "blk-1" }, async () => {
		const spawn = createBtwTools(env).find((tool) => tool.definition.name === "spawn_session")!;
		assert.equal(spawn.summary({ prompt: "x", label: "fix-tests" }), 'spawn_session "fix-tests"');
		const result = await spawn.execute({ prompt: "Fix the flaky test", label: "fix-tests", reference: true, cwd: "sub" }, new AbortController().signal);
		assert.match(result, /Rex tab "fix-tests"/u);
		const args = readFileSync(log, "utf-8").trimEnd().split("\n");
		const file = args.at(-1)!;
		assert.deepEqual(args, ["window", "new", "-s", "blk-1", "fix-tests", "-c", join(dir, "sub"), "--autostart=false", "--", "pi-durable", "--prompt-file", file]);
		assert.ok(file.startsWith(join(dir, "session", "drafts")));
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
	});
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

// Background Antigravity subagents (`subagent` with background: true, `/agents spawn` for a `runner: antigravity`
// agent): through a Harness with a scripted faux model and a stand-in agy on PI_DURABLE_AGY. The call returns at once,
// agy's answer and the worktree summary come back as a report, the queue waits for it and `conversations` lists it
// as working while send and read refuse it; a stop kills agy's whole process group and reports it stopped; a restart
// while agy runs reports it stopped without starting agy again, and after a crash (a pi-durable killed with SIGKILL, in a
// child process) first kills the agy group still running; a failed run is reported as failed. No network.

import assert from "node:assert/strict";
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, Harness, UsageDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Agents } from "./agents.ts";
import { backgroundBusy, createGoals, enqueue } from "./goals.ts";
import type { Host } from "./host.ts";
import { createMessaging } from "./messaging.ts";
import { Profiles } from "./profiles.ts";
import { Background, REPORT_KIND } from "./state.ts";
import { createOrchestration } from "./subagent.ts";

const context = BACKGROUND_CONTEXT;
const KNOBS = ["PI_DURABLE_AGY", "PI_DURABLE_TWIG"];

afterEach(() => {
	for (const name of KNOBS) delete process.env[name];
});

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args], { encoding: "utf-8" });

/**
 * A stand-in agy: logs its arguments and each start, then acts on words in its prompt (after `-p`): SLEEP starts a child
 * `sleep` (as agy starts commands), writes its pid to `child` and its own to `pid`, and waits on it (so killing agy
 * alone would leave the child); WAIT waits for a `release` file, WRITE commits a file in its cwd (before a SLEEP), FAIL
 * answers with status ERROR; otherwise it answers "agy says hi" after one step.
 */
// Bash from PATH: the Linux Nix build sandbox has no /bin/bash (or /usr/bin/env).
const BASH = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf-8" }).trim();

function fakeAgy(dir: string): string {
	const bin = join(dir, "agy");
	writeFileSync(
		bin,
		`#!${BASH}
d=${JSON.stringify(dir)}
prompt=""
while [ $# -gt 0 ]; do
	case "$1" in
	-p) prompt="$2"; shift 2 ;;
	*) echo "$1" >> "$d/args"; shift ;;
	esac
done
echo "start $$" >> "$d/starts"
echo '{"event":"init","conversation_id":"agy-c1"}'
case "$prompt" in *WAIT*) while [ ! -f "$d/release" ]; do sleep 0.05; done ;; esac
case "$prompt" in *WRITE*) echo hello > made.txt; git add made.txt; git -c user.name=t -c user.email=t@example.com commit -qm "agy: made" ;; esac
case "$prompt" in *SLEEP*) sleep 30 & echo $! > "$d/child"; echo $$ > "$d/pid"; wait; exit 0 ;; esac
case "$prompt" in *FAIL*)
	echo '{"event":"result","result":{"status":"ERROR","response":"agy could not","conversation_id":"agy-c1"}}'
	exit 1 ;;
esac
echo '{"event":"step_update","step_update":{"step_type":"tool","step_index":0,"tool_name":"run_command","state":"DONE","tool_info":{"parameters":{"CommandLine":"git status"}}}}'
echo '{"event":"result","result":{"status":"SUCCESS","response":"agy says hi","conversation_id":"agy-c1","usage":{"input_tokens":10,"output_tokens":5}}}'
`,
	);
	chmodSync(bin, 0o755);
	return bin;
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** A git repository, agent files (`gw` writes in its own worktree, `gr` reads), and the stand-in agy. */
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-agy-bg-"));
	const repo = join(dir, "repo");
	mkdirSync(repo);
	git(repo, "init", "-q");
	writeFileSync(join(repo, "README"), "hi\n");
	git(repo, "add", "README");
	git(repo, "commit", "-qm", "init");
	const agentDir = join(dir, "agent");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	writeFileSync(
		join(agentDir, "agents", "gw.md"),
		"---\nname: gw\ndescription: Gemini worker\nrunner: antigravity\nmodel: gemini-test\nisolation: worktree\nallowWrites: true\n---\nDo the work.\n",
	);
	writeFileSync(join(agentDir, "agents", "gr.md"), "---\nname: gr\ndescription: Gemini reader\nrunner: antigravity\nmodel: gemini-test\n---\nRead only.\n");
	process.env.PI_DURABLE_AGY = fakeAgy(dir);
	// Plain `git worktree add`: the test needs no `git twig`.
	process.env.PI_DURABLE_TWIG = "0";
	return { dir, repo, agentDir, sessionDir: join(dir, "session") };
}

type Fixture = ReturnType<typeof fixture>;

/** A Harness on the fixture's database with orchestration, messaging and goals; the faux model answers from `script`. */
async function session(fx: Fixture, script: FauxResponseStep[]) {
	mkdirSync(fx.sessionDir, { recursive: true });
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const route: FauxResponseStep = (input, options, state, model) => {
		const step = script.shift() ?? fauxAssistantMessage("ok");
		return typeof step === "function" ? step(input, options, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 40 }, () => route));
	const registry = createRegistry();
	const sources = { agentDir: fx.agentDir, cwd: fx.repo, trusted: false };
	const host: Host = {
		sessionId: "1797000000000-agybg",
		sessionDir: fx.sessionDir,
		cwd: fx.repo,
		agents: new Agents(sources, undefined as never),
		profiles: new Profiles(sources),
		registry,
		harness: undefined,
	};
	const { orchestration, tasks, spawn } = createOrchestration(host);
	registry.install(tasks);
	registry.install(orchestration);
	registry.install(createMessaging(host));
	registry.install(createGoals());
	const harness = await Harness.open(await openNodeSqliteStorage(join(fx.sessionDir, "session.sqlite")), { models, registry }, context);
	host.harness = harness;
	const root = await harness.root(context, { agent: { cwd: fx.repo, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const ask = async (content: string) => (await root.submit({ type: "input", content }, context)).wait(context);
	const entries = async () => (await root.entries({}, 500, undefined, context)).items;
	const results = async () =>
		(await entries()).filter((entry) => entry.kind === "pi.tool-result").map((entry) => JSON.stringify(entry.model));
	const reports = async () =>
		(await entries()).filter((entry) => entry.kind === REPORT_KIND).map((entry) => (entry.data as { text: string }).text);
	/** The first report matching `pattern`, waiting up to 10 s for it. */
	const report = async (pattern: RegExp) => {
		for (let attempt = 0; attempt < 400; attempt++) {
			const found = (await reports()).find((text) => pattern.test(text));
			if (found !== undefined) return found;
			await sleep(25);
		}
		assert.fail(`no report matching ${pattern}; reports: ${(await reports()).join("\n---\n")}`);
	};
	const agy = async (name: string) => (await harness.snapshot(Background, root.id, context))?.agents[name]?.agy;
	return { harness, root, ask, entries, results, reports, report, agy, spawn: (agent: string, task: string) => spawn(root.id as ConversationId, agent, task, context) };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(path: string): Promise<string> {
	for (let attempt = 0; attempt < 400 && !existsSync(path); attempt++) await sleep(25);
	assert.ok(existsSync(path), `${path} never appeared`);
	return readFileSync(path, "utf-8");
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitDead(pid: number): Promise<boolean> {
	for (let attempt = 0; attempt < 200 && alive(pid); attempt++) await sleep(25);
	return !alive(pid);
}

const starts = (fx: Fixture) => readFileSync(join(fx.dir, "starts"), "utf-8").trim().split("\n").length;

test("a background Antigravity subagent returns at once; its answer and worktree summary come back as a report", async () => {
	const fx = fixture();
	const script: FauxResponseStep[] = [call("subagent", { agent: "gw", task: "WRITE WAIT the change", background: true }), fauxAssistantMessage("started")];
	const s = await session(fx, script);
	try {
		await s.ask("delegate to gemini");
		const started = (await s.results()).join("\n");
		assert.match(started, /Started background subagent gw-1 \(agent gw, Antigravity gemini-test, task #\d+\)\. It works in worktree /u);
		assert.match(started, /conversations send and read do not reach it; conversations stop gw-1 ends it/u);
		assert.equal(existsSync(join(fx.dir, "release")), false, "the call ended while agy still worked");
		assert.equal(await backgroundBusy(s.harness, s.root.id, context), true, "a goal check and the queue wait for it");
		assert.equal(await enqueue(s.root, s.harness, "later", "later please", Date.now(), context), false, "/queue holds the prompt");

		script.push(
			call("conversations", { action: "list" }),
			call("conversations", { action: "send", target: "gw-1", message: "also this" }),
			call("conversations", { action: "read", target: "gw-1" }),
			fauxAssistantMessage("checked"),
		);
		await s.ask("check on it");
		const checked = (await s.results()).join("\n");
		assert.match(checked, /- subagent gw-1 \(Antigravity, task #\d+\): working; agent gw; background of main; branch pi-durable\/\S+; antigravity\/gemini-test/u);
		assert.match(checked, /subagent gw-1 \(Antigravity, task #\d+\) runs agy once and has no conversation, so it can be neither read nor messaged/u);
		assert.equal((checked.match(/can be neither read nor messaged/gu) ?? []).length, 2, "send and read both refuse");

		// Esc in the conversation leaves its background work alone.
		await s.root.abort(context);
		assert.equal((await s.agy("gw-1"))?.ended, undefined);
		writeFileSync(join(fx.dir, "release"), "");
		const report = await s.report(/answered/u);
		assert.match(report, /^\[subagent gw-1 \(agent gw, Antigravity\) answered\]\nagy says hi\n\n--- agy steps ---\n✓ run_command git status/u);
		assert.match(report, /\[agy model=gemini-test status=SUCCESS conversationId=agy-c1\]/u);
		assert.match(report, /Changes are on branch pi-durable\/1797000000000-bg\d+ \(1 commit since /u, "the worktree summary");
		const report_entry = (await s.entries()).find((entry) => entry.kind === REPORT_KIND)!;
		assert.deepEqual((report_entry.data as { from: string }).from, "subagent gw-1");

		assert.equal((await s.agy("gw-1"))?.ended, true);
		assert.equal(await backgroundBusy(s.harness, s.root.id, context), false);
		const usage = (await s.harness.snapshot(UsageDoc, s.root.id, context))?.tools["antigravity-subagent"];
		assert.deepEqual([usage?.input, usage?.output, usage?.cost.total], [10, 5, 0], "agy's tokens, where a foreground run's go");
		// The report's run ends with nothing left in the background: the queued prompt goes in then.
		for (let attempt = 0; attempt < 400; attempt++) {
			if ((await s.entries()).some((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model).includes("later please"))) break;
			await sleep(25);
		}
		assert.ok((await s.entries()).some((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model).includes("later please")));
		const args = readFileSync(join(fx.dir, "args"), "utf-8");
		assert.match(args, /--dangerously-skip-permissions/u, "an allowWrites agent writes in its own worktree");
		assert.match(args, /^gemini-test$/mu);
		assert.equal(starts(fx), 1);
	} finally {
		await s.harness.close(context);
	}
});

test("/agents spawn starts an Antigravity agent in the background; a stop kills agy's process group and reports it stopped", async () => {
	const fx = fixture();
	const script: FauxResponseStep[] = [];
	const s = await session(fx, script);
	try {
		const notice = await s.spawn("gw", "SLEEP for a while");
		assert.match(notice, /^Started gw \(agent gw, Antigravity gemini-test\) as background task #\d+; its answer comes back here as a report\.$/u);
		const pid = Number((await waitFor(join(fx.dir, "pid"))).trim());
		const child = Number(readFileSync(join(fx.dir, "child"), "utf-8").trim());
		assert.ok(alive(pid) && alive(child));
		const worktree = (await s.agy("gw"))?.worktree;
		assert.ok(worktree !== undefined && existsSync(worktree.path));

		script.push(call("conversations", { action: "stop", target: "gw" }), fauxAssistantMessage("stopped it"));
		await s.ask("stop gw");
		assert.match((await s.results()).join("\n"), /Stopped subagent gw \(Antigravity, task #\d+\): its agy process is killed/u);
		const report = await s.report(/stopped/u);
		assert.match(report, /^\[subagent gw \(agent gw, Antigravity\) stopped\]\n\nNo changes were made; its worktree was removed\.$/u);
		assert.ok(await waitDead(pid), "agy was killed");
		assert.ok(await waitDead(child), "and so was the command it started");
		assert.ok(!existsSync(worktree.path), "a stopped run's empty worktree goes, as a finished one's does");
		assert.equal((await s.agy("gw"))?.ended, true);
		assert.equal(await backgroundBusy(s.harness, s.root.id, context), false);

		// A second spawn of the same agent gets a name of its own.
		const second = await s.spawn("gw", "say hi");
		assert.match(second, /^Started gw-1 /u);
		assert.match(await s.report(/subagent gw-1 .* answered/u), /agy says hi/u);
	} finally {
		await s.harness.close(context);
	}
});

test("a restart while agy runs reports it stopped and never starts agy again for that call", async () => {
	const fx = fixture();
	const first = await session(fx, [call("subagent", { agent: "gw", task: "SLEEP long", background: true }), fauxAssistantMessage("started")]);
	let pid: number;
	let child: number;
	try {
		await first.ask("delegate");
		pid = Number((await waitFor(join(fx.dir, "pid"))).trim());
		child = Number(readFileSync(join(fx.dir, "child"), "utf-8").trim());
	} finally {
		await first.harness.close(context);
	}
	assert.ok(await waitDead(pid), "closing pi-durable killed agy");
	assert.ok(await waitDead(child), "and its child");

	const second = await session(fx, []);
	try {
		const report = await second.report(/stopped/u);
		assert.match(report, /^\[subagent gw-1 \(agent gw, Antigravity\) stopped: pi-durable closed while agy ran, and it was not started again\]/u);
		assert.match(report, /No changes were made; its worktree was removed\./u);
		assert.equal((await second.agy("gw-1"))?.ended, true);
		await sleep(200);
		assert.equal(starts(fx), 1, "agy ran once");
	} finally {
		await second.harness.close(context);
	}
});

test("a failed agy run is reported as failed; a read-only agent gets no worktree and no write permission", async () => {
	const fx = fixture();
	const s = await session(fx, []);
	try {
		await s.spawn("gr", "FAIL please");
		const report = await s.report(/failed/u);
		assert.match(report, /^\[subagent gr \(agent gr, Antigravity\) failed\]\nagy could not\n\n/u);
		assert.match(report, /\[agy model=gemini-test status=ERROR conversationId=agy-c1\]$/u, "no worktree summary after it");
		assert.equal((await s.agy("gr"))?.worktree, undefined);
		assert.doesNotMatch(readFileSync(join(fx.dir, "args"), "utf-8"), /--dangerously-skip-permissions/u);
	} finally {
		await s.harness.close(context);
	}
});

test("an Antigravity record whose task ended without reporting (faulted, abandoned, gone) holds neither /goal nor /queue", async () => {
	const fx = fixture();
	const s = await session(fx, []);
	try {
		await s.spawn("gr", "say hi");
		await s.report(/subagent gr .* answered/u);
		const task = (await s.agy("gr"))!.task;
		assert.equal((await s.harness.getTask(task, context))?.state.status, "terminal");
		// As a run that faulted before its report leaves it: the task is over, `ended` was never set.
		await s.harness.commit(async (tx) => {
			const agents = (await tx.doc(Background, s.root.id)).agents;
			delete agents.gr!.agy!.ended;
			agents.lost = { profile: "gr", createdBy: task, reported: [], agy: { task: 999_999 as never, model: "gemini-test" } };
		}, context);
		assert.equal(await backgroundBusy(s.harness, s.root.id, context), false, "a terminal or missing task is no work in the background");
		assert.equal(await enqueue(s.root, s.harness, "now", "go now", Date.now(), context), true, "/queue sends at once");
	} finally {
		await s.harness.close(context);
	}
});

test("a stopped Antigravity run that changed something keeps its worktree for the parent", async () => {
	const fx = fixture();
	const s = await session(fx, []);
	try {
		await s.spawn("gw", "WRITE then SLEEP");
		const pid = Number((await waitFor(join(fx.dir, "pid"))).trim());
		const agy = (await s.agy("gw"))!;
		await s.harness.abortTask(agy.task, context);
		const report = await s.report(/stopped/u);
		assert.match(report, /^\[subagent gw \(agent gw, Antigravity\) stopped\]\n\nChanges are on branch pi-durable\/\S+ \(1 commit since /u);
		assert.ok(existsSync(agy.worktree!.path), "its work stays where it is");
		assert.ok(await waitDead(pid));
	} finally {
		await s.harness.close(context);
	}
});

test("after a crash while agy ran, the reopened session kills agy's process group before it reports the run stopped", async () => {
	const fx = fixture();
	mkdirSync(fx.sessionDir, { recursive: true });
	// The session that crashes runs in a child process, killed with SIGKILL once the run has recorded agy's pid: nothing
	// signals agy then, as after a real crash. Same extensions as `session`, so the reopen reads the same tasks.
	const at = (specifier: string) => JSON.stringify(import.meta.resolve(specifier));
	const local = (file: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, file)).href);
	const script = join(fx.dir, "crashing-session.mjs");
	writeFileSync(
		script,
		`import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from ${at("@earendil-works/chord/context")};
import { createModels } from ${at("@earendil-works/pi-ai")};
import { createRegistry, Harness } from ${at("@earendil-works/pi-durable")};
import { openNodeSqliteStorage } from ${at("@earendil-works/pi-durable/storage/sqlite/node")};
import { Agents } from ${local("agents.ts")};
import { createGoals } from ${local("goals.ts")};
import { createMessaging } from ${local("messaging.ts")};
import { Profiles } from ${local("profiles.ts")};
import { createOrchestration } from ${local("subagent.ts")};
const [sessionDir, repo, agentDir] = process.argv.slice(2);
const registry = createRegistry();
const sources = { agentDir, cwd: repo, trusted: false };
const host = { sessionId: "1797000000000-agybg", sessionDir, cwd: repo, agents: new Agents(sources, undefined), profiles: new Profiles(sources), registry, harness: undefined };
const { orchestration, tasks, spawn } = createOrchestration(host);
registry.install(tasks);
registry.install(orchestration);
registry.install(createMessaging(host));
registry.install(createGoals());
const harness = await Harness.open(await openNodeSqliteStorage(join(sessionDir, "session.sqlite")), { models: createModels(), registry }, context);
host.harness = harness;
const root = await harness.root(context, { agent: { cwd: repo, model: { provider: "faux", modelId: "faux-1" } } });
harness.resume();
const task = Number(/task #(\\d+)/u.exec(await spawn(root.id, "gw", "SLEEP until the crash", context))[1]);
while ((await harness.getTask(task, context))?.memos?.process === undefined) await new Promise((done) => setTimeout(done, 25));
console.log("ready");
setInterval(() => {}, 1000);
`,
	);
	const crashing = spawnProcess(process.execPath, ["--disable-warning=ExperimentalWarning", script, fx.sessionDir, fx.repo, fx.agentDir], {
		env: process.env,
		stdio: ["ignore", "pipe", "inherit"],
	});
	let out = "";
	crashing.stdout.setEncoding("utf8");
	const ready = new Promise<void>((done, fail) => {
		crashing.stdout.on("data", (chunk: string) => {
			out += chunk;
			if (out.includes("ready")) done();
		});
		crashing.on("exit", (code) => fail(new Error(`the session exited (${code}) before agy started: ${out}`)));
	});
	const exited = new Promise((done) => crashing.once("exit", done));
	// Whatever fails below, the crashing session must not outlive the test: its interval would keep the file running.
	const timeout = setTimeout(() => crashing.kill("SIGKILL"), 20_000);
	let pid = 0;
	let child = 0;
	try {
		await ready;
		// The run records agy's pid as it spawns; the fake writes its files once its child runs, a moment later.
		const written = (file: string) => existsSync(join(fx.dir, file)) && readFileSync(join(fx.dir, file), "utf-8").trim() !== "";
		for (let attempt = 0; attempt < 200 && !(written("pid") && written("child")); attempt++) await sleep(25);
		pid = Number(readFileSync(join(fx.dir, "pid"), "utf-8").trim());
		child = Number(readFileSync(join(fx.dir, "child"), "utf-8").trim());
	} finally {
		clearTimeout(timeout);
		crashing.kill("SIGKILL");
		await exited;
	}
	await sleep(200);
	assert.ok(alive(pid) && alive(child), "the crash left agy and its child running");

	const s = await session(fx, []);
	try {
		const report = await s.report(/stopped/u);
		assert.ok(!alive(pid) && !alive(child), "agy's whole group was gone before the run was reported stopped");
		assert.match(report, /^\[subagent gw \(agent gw, Antigravity\) stopped: pi-durable closed while agy ran, and it was not started again\]/u);
		assert.equal((await s.agy("gw"))?.ended, true);
		assert.equal(starts(fx), 1, "agy ran once");
	} finally {
		await s.harness.close(context);
		for (const leftover of [pid, child]) if (alive(leftover)) process.kill(leftover, "SIGKILL");
	}
});

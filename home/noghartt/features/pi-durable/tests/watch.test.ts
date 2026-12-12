// `watch` with `pane: true`: the command runs in a Rex tab of its own (a stand-in `rex` on PI_DURABLE_REX runs it in
// the background and answers `wait` and `format` from its files), matching lines and the exit come back as reports,
// the environment is the scrubbed one, and outside Rex the watcher runs hidden as before. No network.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ExecutionEnvs } from "./harness-setup.ts";
import { REPORT_KIND } from "./state.ts";
import { createWatchExtension, resumeAt, watcherOutput } from "./watch.ts";

const context = BACKGROUND_CONTEXT;
const KNOBS = [
	"PI_DURABLE_REX",
	"PI_DURABLE_WATCH_LOGS",
	"PI_DURABLE_ENV_SCRUB",
	"PI_DURABLE_GIT_DEFAULTS",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_KEY_0",
	"GIT_CONFIG_VALUE_0",
	"REX_BLOCK",
	"REX_SESSION",
	"PD_TEST_API_KEY",
	"PD_TEST_VISIBLE",
];

afterEach(() => {
	for (const name of KNOBS) delete process.env[name];
});

/**
 * A stand-in `rex`: `window new … -- PROGRAM…` runs the program in the background (`/usr/bin/env` from PATH, which a
 * build sandbox may lack) into `out`, its status into `exit`; `wait` blocks on `exit`; `block call … format` returns
 * `out` as Rex's JSON; `block close` is logged. Every call's argv goes to `calls`, one per line.
 */
function fakeRex(dir: string): string {
	const bin = join(dir, "rex");
	writeFileSync(
		bin,
		`#!/bin/sh
d=${JSON.stringify(dir)}
echo "$*" >> "$d/calls"
case "$1 $2" in
"window new")
	while [ "$1" != "--" ]; do shift; done; shift
	if [ "$1" = /usr/bin/env ]; then shift; set -- env "$@"; fi
	( "$@" > "$d/out" 2>&1; echo $? > "$d/exit.tmp"; mv "$d/exit.tmp" "$d/exit" ) &
	echo '{"window_id":"window:w1","block_ids":["block:b1"]}' ;;
"block call")
	${JSON.stringify(process.execPath)} -e 'const fs = require("fs"); const f = process.argv[1]; console.log(JSON.stringify({ content: fs.existsSync(f) ? fs.readFileSync(f, "utf8").trimEnd() : "" }))' "$d/out" ;;
"block close"|"block rename") ;;
"block ls") echo '{"blocks":[]}' ;;
wait*)
	while [ ! -f "$d/exit" ]; do sleep 0.05; done
	code=$(cat "$d/exit"); echo "{\\"exit_code\\":$code}"; exit "$code" ;;
esac
`,
	);
	chmodSync(bin, 0o755);
	return bin;
}

const call = (args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall("watch", args), { stopReason: "toolUse" });

/** A Harness with `watch` whose faux model calls it once with `args`, then answers "done"; resolves with its reports. */
async function watchOnce(directory: string, args: Parameters<typeof fauxToolCall>[1], until: RegExp) {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([call(args), fauxAssistantMessage("done"), ...Array.from({ length: 5 }, () => fauxAssistantMessage("ok"))]);
	const registry = createRegistry();
	registry.install(createWatchExtension(directory));
	const envs = new ExecutionEnvs(directory);
	const harness = await Harness.open(await openNodeSqliteStorage(join(directory, "session.sqlite")), { models, registry, env: envs.env }, context);
	try {
		const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		await (await root.submit({ type: "input", content: "watch it" }, context)).wait(context);
		const entries = async () => (await root.entries({}, 200, undefined, context)).items;
		let reports: string[] = [];
		for (let attempt = 0; attempt < 400 && !reports.some((text) => until.test(text)); attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			reports = (await entries()).filter((entry) => entry.kind === REPORT_KIND).map((entry) => (entry.data as { text: string }).text);
		}
		const result = (await entries()).filter((entry) => entry.kind === "pi.tool-result").map((entry) => JSON.stringify(entry.model)).join("\n");
		return { reports, result };
	} finally {
		await harness.close(context);
		await envs.cleanup(context);
	}
}

test("a pane watcher runs its command in a Rex tab of this session and reports matches and the exit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-watch-pane-"));
	Object.assign(process.env, { PI_DURABLE_REX: fakeRex(dir), REX_BLOCK: "block:me", REX_SESSION: "session:s1" });
	Object.assign(process.env, { PD_TEST_API_KEY: "s3cret", PD_TEST_VISIBLE: "shown" });
	const command = `printf '%s|%s|%s\\n' "\${PD_TEST_API_KEY-unset}" "\${PD_TEST_VISIBLE-unset}" "\${REX_BLOCK-unset}"; echo READY; exit 3`;
	const { reports, result } = await watchOnce(dir, { kind: "command", name: "tests", command, pattern: "READY", pane: true }, /exited/u);
	assert.match(result, /in a Rex tab named tests/u);
	const calls = readFileSync(join(dir, "calls"), "utf-8");
	assert.match(calls, /^window new -s session:s1 tests -c \S+ --keep-open --focus=false --shell=none --json --autostart=false -- \/usr\/bin\/env -i /mu);
	assert.match(calls, /^wait block:b1 --json --autostart=false$/mu, "a full block ID, without a session that may not be this one");
	assert.match(calls, /^block rename block:b1 watch:tests --autostart=false$/mu);
	assert.ok(reports.includes("output matched /READY/: READY"), reports.join("\n"));
	const exit = reports.find((text) => text.includes("exited"))!;
	assert.match(exit, /exited with code 3 in its Rex tab "tests" \(pane block:b1, still open/u);
	assert.match(exit, /unset\|shown\|unset/u, "the scrubbed environment, without this pane's Rex identity");
	assert.doesNotMatch(calls, /^block close/mu, "a finished job's pane stays open");
});

/** A pane watcher printing what git makes of its environment; the config of this machine stays out of it. */
async function paneGit(extra: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-watch-pane-git-"));
	Object.assign(process.env, { PI_DURABLE_REX: fakeRex(dir), REX_BLOCK: "block:me", REX_SESSION: "session:s1" }, extra);
	const command = `printf 'git:%s|%s|%s|%s\\n' "$(git config --get pi-durable.mine)" "$(git config --get gc.auto)" "$(git config --get maintenance.auto)" "$GIT_PAGER/$PAGER/$MANPAGER"`;
	const { reports } = await watchOnce(dir, { kind: "command", name: "git", command, pane: true }, /exited/u);
	return { argv: readFileSync(join(dir, "calls"), "utf-8"), exit: reports.find((text) => text.includes("exited")) ?? reports.join("\n") };
}

test("a pane watcher's git has the defaults on top of the config already in the environment, the scrub on or off", async () => {
	const base = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "pi-durable.mine", GIT_CONFIG_VALUE_0: "yes" };
	const scrubbed = await paneGit(base);
	assert.match(scrubbed.argv, /--shell=none --json --autostart=false -- \/usr\/bin\/env -i /u, "the scrubbed environment carries them");
	assert.match(scrubbed.exit, /git:yes\|0\|false\|cat\/cat\/cat/u);
	// Rex's login shell is the pane's environment, which only its own bash can count.
	const login = await paneGit({ ...base, PI_DURABLE_ENV_SCRUB: "0" });
	assert.doesNotMatch(login.argv, /\/usr\/bin\/env -i/u);
	assert.match(login.argv, /-- bash -c export GIT_PAGER=cat PAGER=cat MANPAGER=cat; /u);
	assert.match(login.exit, /git:yes\|0\|false\|cat\/cat\/cat/u);
	const off = await paneGit({ ...base, PI_DURABLE_ENV_SCRUB: "0", PI_DURABLE_GIT_DEFAULTS: "0" });
	assert.match(off.argv, /-- bash -c printf /u, "the knob: the command as given");
	assert.match(off.exit, /git:yes\|\|\|\//u);
});

test("outside Rex a pane watcher runs hidden, and says so", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-watch-pane-"));
	Object.assign(process.env, { PI_DURABLE_REX: fakeRex(dir), PI_DURABLE_WATCH_LOGS: join(dir, "logs") });
	const { reports, result } = await watchOnce(dir, { kind: "command", name: "quiet", command: "echo hi", pane: true }, /exited/u);
	assert.match(result, /in the background \(pane: needs a Rex terminal/u);
	assert.match(reports.find((text) => text.includes("exited"))!, /exited with code 0 \(whole output in \S+\)\. Last output:\nhi/u);
	assert.equal(existsSync(join(dir, "calls")), false, "rex never ran");
});

test("a pane scan resumes after the lines it read, also once the scrollback cap drops lines at the front", () => {
	assert.equal(resumeAt(["a", "b", "c"], [], 0), 0, "nothing read yet");
	assert.equal(resumeAt(["a", "b", "c", "d"], ["b", "c"], 3), 3, "appended");
	assert.equal(resumeAt(["c", "d", "e", "f"], ["b", "c"], 3), 0, "the anchor scrolled off: everything is new");
	assert.equal(resumeAt(["b", "c", "d", "e"], ["b", "c"], 3), 2, "two lines dropped at the front");
	assert.equal(resumeAt(["x", "x", "x", "x", "x"], ["x", "x"], 3), 3, "repeated lines: not past where it was");
	assert.equal(resumeAt(["new"], ["b", "c"], 3), 0, "cleared");
});

test("a hidden command keeps its whole output in a log, and watcherOutput shows its tail like a background shell", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-watch-log-"));
	process.env.PI_DURABLE_WATCH_LOGS = join(dir, "logs");
	const command = "for i in $(seq 1 60); do echo line $i; done; echo oops >&2";
	const { reports, result } = await watchOnce(dir, { kind: "command", name: "server", command }, /exited/u);
	const log = /whole log: (\S+?\.log)\)/u.exec(result)?.[1];
	assert.ok(log?.startsWith(join(dir, "logs", "server-")), result);
	assert.match(result, /conversations read server/u);
	const exit = reports.find((text) => text.includes("exited"))!;
	assert.ok(exit.includes(`exited with code 0 (whole output in ${log})`), exit);
	const written = readFileSync(log!, "utf-8");
	assert.match(written, /^line 1\n/u, "every line, not just the last 40");
	assert.match(written, /line 60\noops\n$/u, "stderr too");

	const input = { name: "server", kind: "command", cwd: dir, command, once: true, restartOnResume: false, log };
	const shown = await watcherOutput({ input, state: { status: "running" } }, 30);
	assert.match(shown, /^watch server \(running\): `for i/u);
	assert.match(shown, new RegExp(`last 30 characters of ${log}`, "u"));
	assert.match(shown, /line 60\noops$/u);
	assert.doesNotMatch(shown, /line 1\n/u);
	const all = await watcherOutput({ input, state: { status: "terminal" } }, 100_000);
	assert.match(all, /\(ended\)/u);
	assert.match(all, /Output \(\S+\):\nline 1\n/u, "a short log whole, from its first line");
	await assert.rejects(watcherOutput({ input: { ...input, kind: "timer" }, state: { status: "running" } }, 10), /no output/u);
});

test("watcherOutput reads a pane watcher's Rex pane", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-watch-pane-out-"));
	Object.assign(process.env, { PI_DURABLE_REX: fakeRex(dir), REX_BLOCK: "block:me", REX_SESSION: "session:s1" });
	writeFileSync(join(dir, "out"), "listening on :8080\n");
	const input = { name: "web", kind: "command", cwd: dir, command: "serve", once: true, restartOnResume: false, pane: true };
	const shown = await watcherOutput({ input, memos: { block: "block:b1" }, state: { status: "running" } }, 1000);
	assert.match(shown, /Rex pane block:b1:\nlistening on :8080$/u);
});

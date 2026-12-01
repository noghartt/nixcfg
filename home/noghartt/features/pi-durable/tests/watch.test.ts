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
import { createWatchExtension, resumeAt } from "./watch.ts";

const context = BACKGROUND_CONTEXT;
const KNOBS = ["PI_DURABLE_REX", "REX_BLOCK", "REX_SESSION", "PD_TEST_API_KEY", "PD_TEST_VISIBLE"];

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

test("outside Rex a pane watcher runs hidden, and says so", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-watch-pane-"));
	process.env.PI_DURABLE_REX = fakeRex(dir);
	const { reports, result } = await watchOnce(dir, { kind: "command", name: "quiet", command: "echo hi", pane: true }, /exited/u);
	assert.match(result, /in the background \(pane: needs a Rex terminal/u);
	assert.match(reports.find((text) => text.includes("exited"))!, /exited with code 0\. Last output:\nhi/u);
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

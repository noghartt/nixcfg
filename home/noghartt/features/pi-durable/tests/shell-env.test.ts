// Secrets stay out of model-run commands: the bash tool's local environment and `watch` commands start without the
// variables that look like secrets, with the PI_DURABLE_ENV_* knobs; the same commands, and the helpers' git, start with
// git's unattended defaults (no automatic gc, no pagers), with PI_DURABLE_GIT_DEFAULTS. A Harness with the coding tools
// on ExecutionEnvs and a faux model that calls bash and watch. No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { ExecutionEnvs } from "./harness-setup.ts";
import {
	envPolicy,
	gitConfigCount,
	gitDefaultsPolicy,
	gitDefaultsPrelude,
	helperEnv,
	isScrubbed,
	resolveShell,
	ScrubbedExecutionEnv,
	scrubbedEnv,
	userCommand,
	withGitDefaults,
} from "./shell-env.ts";
import { REPORT_KIND } from "./state.ts";
import { createWatchExtension } from "./watch.ts";
import { ensureWorktree, summarizeWorktree } from "./worktrees.ts";

const context = BACKGROUND_CONTEXT;
const KNOBS = ["PI_DURABLE_ENV_SCRUB", "PI_DURABLE_ENV_KEEP", "PI_DURABLE_ENV_EXCLUDE", "PD_TEST_API_KEY", "PD_TEST_VISIBLE", "PD_TEST_KEPT_TOKEN"];
const PROBE = `printf '%s|%s' "\${PD_TEST_API_KEY-unset}" "\${PD_TEST_VISIBLE-unset}"`;

const restores: Array<() => void> = [];

afterEach(() => {
	for (const name of KNOBS) delete process.env[name];
	while (restores.length > 0) restores.pop()!();
});

/** Set (or, with undefined, unset) variables of this process until the test ends. */
function setEnv(vars: Record<string, string | undefined>): void {
	for (const [name, value] of Object.entries(vars)) {
		const before = process.env[name];
		restores.push(() => (before === undefined ? delete process.env[name] : (process.env[name] = before)));
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}

/** No git config of this machine decides what a test asks git. */
const ISOLATED_GIT = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", PI_DURABLE_GIT_DEFAULTS: undefined };

function secrets(): void {
	process.env.PD_TEST_API_KEY = "s3cret";
	process.env.PD_TEST_VISIBLE = "shown";
}

test("the default policy drops secret-looking names, case-insensitively, and keeps what tooling needs", () => {
	const policy = envPolicy({});
	assert.equal(policy.enabled, true);
	assert.deepEqual(policy.problems, []);
	for (const name of ["EXA_API_KEY", "my_api_key", "GITHUB_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN", "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD", "SMB_PASSWD", "GOOGLE_APPLICATION_CREDENTIALS"]) {
		assert.ok(isScrubbed(name, policy), name);
	}
	for (const name of ["PATH", "HOME", "SSH_AUTH_SOCK", "GPG_TTY", "GPG_AGENT_INFO", "NIX_PATH", "NIX_SSL_CERT_FILE", "TERM", "TERM_PROGRAM", "TERMINFO_DIRS", "REX_BLOCK", "REX_SERVER", "PI_CODING_AGENT_DIR", "PI_DURABLE_ENV_KEEP", "GIT_ASKPASS", "TOKENIZERS_PARALLELISM", "GIT_CONFIG_KEY_0"]) {
		assert.ok(!isScrubbed(name, policy), name);
	}
	assert.deepEqual(Object.keys(scrubbedEnv({ PATH: "/bin", EXA_API_KEY: "x", HOME: "/h" })).sort(), ["HOME", "PATH"]);
	// Git's config names are kept only as git spells them: a secret sharing the prefix is not.
	for (const name of ["GIT_CONFIG_KEY_1", "GIT_CONFIG_KEY_42"]) assert.ok(!isScrubbed(name, policy), name);
	for (const name of ["GIT_CONFIG_KEY_BACKUP_TOKEN", "GIT_CONFIG_KEY_", "GIT_CONFIG_KEY_1_SECRET", "GIT_CONFIG_KEY_X"]) assert.ok(isScrubbed(name, policy), name);
});

test("the knobs: keep wins, exclude adds, 0 turns it off, malformed values are ignored and reported", () => {
	const keep = envPolicy({ PI_DURABLE_ENV_KEEP: "EXA_API_KEY, GH_*", PI_DURABLE_ENV_EXCLUDE: "*SOCK*,MY_?" });
	assert.ok(!isScrubbed("EXA_API_KEY", keep));
	assert.ok(!isScrubbed("GH_TOKEN", keep));
	assert.ok(isScrubbed("GITHUB_TOKEN", keep));
	assert.ok(isScrubbed("SSH_AUTH_SOCK", keep));
	assert.ok(isScrubbed("MY_X", keep) && !isScrubbed("MY_XY", keep));
	const off = envPolicy({ PI_DURABLE_ENV_SCRUB: "0" });
	assert.equal(off.enabled, false);
	assert.ok(!isScrubbed("EXA_API_KEY", off));
	const bad = envPolicy({ PI_DURABLE_ENV_SCRUB: "maybe", PI_DURABLE_ENV_KEEP: "FOO BAR,OK", PI_DURABLE_ENV_EXCLUDE: "a=b" });
	assert.equal(bad.enabled, true, "an unclear switch keeps the scrub on");
	assert.equal(bad.problems.length, 3);
	assert.match(bad.problems.join("\n"), /PI_DURABLE_ENV_SCRUB.*maybe[\s\S]*FOO BAR[\s\S]*a=b/u);
	assert.ok(!isScrubbed("OK_TOKEN", envPolicy({ PI_DURABLE_ENV_KEEP: "FOO BAR,OK_TOKEN" })), "the valid entries still apply");
});

/** Run a command on the scrubbed local environment and return its output. */
async function run(env: ScrubbedExecutionEnv, command: string, options: { env?: Record<string, string>; inheritEnv?: boolean; user?: boolean } = {}) {
	let output = "";
	const { user, ...rest } = options;
	const exec = { ...rest, onOutput: (text: string) => (output += text) };
	const result = await env.exec(command, user ? userCommand(exec) : exec, context);
	assert.ok(result.ok);
	return output;
}

test("the local environment scrubs at each call, keeps a caller's own env, and leaves inheritEnv: false alone", async () => {
	const env = new ScrubbedExecutionEnv({ cwd: tmpdir() });
	secrets();
	assert.equal(await run(env, PROBE), "unset|shown");
	assert.equal(await run(env, PROBE, { env: { PD_TEST_API_KEY: "mine" } }), "mine|shown", "a caller's env reaches the command");
	assert.equal(await run(env, PROBE, { env: { PD_TEST_VISIBLE: "only" }, inheritEnv: false }), "unset|only");
	process.env.PI_DURABLE_ENV_KEEP = "PD_TEST_*";
	assert.equal(await run(env, PROBE), "s3cret|shown", "computed per call: a knob set at runtime counts");
	delete process.env.PI_DURABLE_ENV_KEEP;
	process.env.PI_DURABLE_ENV_SCRUB = "0";
	assert.equal(await run(env, PROBE), "s3cret|shown");
	await env.cleanup(context);
});

type Step = FauxResponseStep;
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** A Harness on ExecutionEnvs with the coding tools and `watch`; the model's steps come from `script`, then "done". */
async function session(script: Step[]) {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-shell-env-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const route: Step = (input, options, state, model) => {
		const step = script.shift() ?? fauxAssistantMessage("done");
		return typeof step === "function" ? step(input, options, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 20 }, () => route));
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(createWatchExtension(directory));
	const envs = new ExecutionEnvs(directory);
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(directory, "session.sqlite")),
		{ models, registry, env: envs.env },
		context,
	);
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const entries = async () => (await root.entries({}, 200, undefined, context)).items;
	const close = async () => {
		await harness.close(context);
		await envs.cleanup(context);
	};
	return { root, entries, close };
}

const bashOutput = async (entries: Awaited<ReturnType<Awaited<ReturnType<typeof session>>["entries"]>>) =>
	entries.filter((entry) => entry.kind === "pi.tool-result").map((entry) => JSON.stringify(entry.model)).join("\n");

test("the model's bash sees no secret but a kept one, and everything with the scrub off", async () => {
	secrets();
	const h = await session([call("bash", { command: PROBE })]);
	try {
		assert.equal((await (await h.root.submit({ type: "input", content: "probe" }, context)).wait(context)).status, "done");
		assert.match(await bashOutput(await h.entries()), /unset\|shown/u);
		process.env.PI_DURABLE_ENV_KEEP = "PD_TEST_API_KEY";
		const again = await session([call("bash", { command: PROBE })]);
		await (await again.root.submit({ type: "input", content: "probe" }, context)).wait(context);
		assert.match(await bashOutput(await again.entries()), /s3cret\|shown/u, "PI_DURABLE_ENV_KEEP");
		await again.close();
		delete process.env.PI_DURABLE_ENV_KEEP;
		process.env.PI_DURABLE_ENV_SCRUB = "0";
		const off = await session([call("bash", { command: PROBE })]);
		await (await off.root.submit({ type: "input", content: "probe" }, context)).wait(context);
		assert.match(await bashOutput(await off.entries()), /s3cret\|shown/u, "PI_DURABLE_ENV_SCRUB=0");
		await off.close();
	} finally {
		await h.close();
	}
});

test("a watch command sees no secret, and a kept one", async () => {
	secrets();
	process.env.PD_TEST_KEPT_TOKEN = "kept";
	process.env.PI_DURABLE_ENV_KEEP = "PD_TEST_KEPT_*";
	const probe = `printf '%s|%s|%s' "\${PD_TEST_API_KEY-unset}" "\${PD_TEST_KEPT_TOKEN-unset}" "\${PD_TEST_VISIBLE-unset}"`;
	const h = await session([call("watch", { kind: "command", name: "probe", command: probe })]);
	try {
		await (await h.root.submit({ type: "input", content: "watch it" }, context)).wait(context);
		let report: string | undefined;
		for (let attempt = 0; attempt < 200 && report === undefined; attempt++) {
			report = (await h.entries())
				.filter((entry) => entry.kind === REPORT_KIND)
				.map((entry) => (entry.data as { text: string }).text)
				.find((text) => text.includes("exited"));
			if (report === undefined) await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.ok(report !== undefined, "the watcher reported the exit");
		assert.match(report, /unset\|kept\|shown/u);
	} finally {
		await h.close();
	}
});

test("git's hooks see no secret when pi-durable makes and removes a subagent's worktree, and git config from the environment still works", async () => {
	const top = mkdtempSync(join(tmpdir(), "pi-durable-worktree-env-"));
	const repo = join(top, "repo");
	const log = join(top, "hooks.log");
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	git("commit", "-q", "--allow-empty", "-m", "first");
	// The model can write these: a hook runs in whatever environment pi-durable gives git.
	for (const hook of ["reference-transaction", "post-checkout"]) {
		writeFileSync(join(repo, ".git", "hooks", hook), `#!/bin/sh\necho "${hook} \${PD_TEST_API_KEY-unset} \${PD_TEST_VISIBLE-unset}" >> '${log}'\n`, {
			mode: 0o755,
		});
	}
	secrets();
	// git refuses to start when a GIT_CONFIG_COUNT entry lacks its key, which `*KEY*` would drop.
	Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "pi-durable.test", GIT_CONFIG_VALUE_0: "yes" });
	try {
		const { worktree } = await ensureWorktree(repo, join(top, "session"), "1795968931933-test", "t1");
		assert.ok(existsSync(join(worktree.path, ".git")));
		assert.match(await summarizeWorktree(worktree, true), /its worktree was removed/u);
		const lines = readFileSync(log, "utf8").trim().split("\n");
		assert.ok(lines.some((line) => line.startsWith("reference-transaction ")), lines.join("\n"));
		for (const line of lines) assert.match(line, / unset shown$/u);
	} finally {
		for (const name of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete process.env[name];
	}
});

test("the shell is pi's shellPath, else /bin/bash, else the first executable bash on an absolute PATH entry, found without spawning", async () => {
	const top = mkdtempSync(join(tmpdir(), "pi-durable-shell-path-"));
	const [empty, plain, bin] = ["empty", "plain", "bin"].map((name) => join(top, name));
	for (const dir of [empty, plain, bin]) mkdirSync(dir);
	writeFileSync(join(plain, "bash"), "not executable");
	writeFileSync(join(bin, "bash"), `#!/bin/sh\necho "fake bash $*"\n`, { mode: 0o755 });
	mkdirSync(join(empty, "bash"), { mode: 0o755 });
	const missing = join(top, "no-bash");
	const path = ["relative", empty, plain, bin].join(delimiter);
	assert.equal(resolveShell("/opt/bash", path, missing), "/opt/bash", "pi's setting wins");
	assert.equal(resolveShell(undefined, path, join(bin, "bash")), join(bin, "bash"), "the fixed path comes first");
	assert.equal(resolveShell(undefined, path, missing), join(bin, "bash"), "a directory or a file without x is no shell");
	assert.equal(resolveShell(undefined, [empty, plain].join(delimiter), missing), undefined);
	// Through ExecutionEnvs, a command runs in the resolved shell.
	const envs = new ExecutionEnvs(top);
	envs.shellSetting = () => join(bin, "bash");
	let output = "";
	getOrThrow(await envs.local(top).exec("true", { onOutput: (text) => (output += text) }, context));
	assert.equal(output.trim(), "fake bash -c true");
	await envs.cleanup(context);
});

test("the git defaults: config entries append after the counted ones, pagers are replaced, the knob turns them off, unclear values are reported", () => {
	const plain = withGitDefaults({ PATH: "/bin" }, { enabled: true, problems: [] });
	assert.deepEqual(plain, {
		PATH: "/bin",
		GIT_PAGER: "cat",
		PAGER: "cat",
		MANPAGER: "cat",
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "gc.auto",
		GIT_CONFIG_VALUE_0: "0",
		GIT_CONFIG_KEY_1: "maintenance.auto",
		GIT_CONFIG_VALUE_1: "false",
	});
	const counted = withGitDefaults(
		{ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "1", GIT_CONFIG_KEY_1: "c.d", GIT_CONFIG_VALUE_1: "2", PAGER: "less" },
		{ enabled: true, problems: [] },
	);
	assert.equal(counted.GIT_CONFIG_COUNT, "4");
	assert.deepEqual([counted.GIT_CONFIG_KEY_0, counted.GIT_CONFIG_KEY_1, counted.GIT_CONFIG_KEY_2, counted.GIT_CONFIG_KEY_3], ["a.b", "c.d", "gc.auto", "maintenance.auto"]);
	assert.deepEqual([counted.GIT_CONFIG_VALUE_0, counted.GIT_CONFIG_VALUE_1, counted.GIT_CONFIG_VALUE_2, counted.GIT_CONFIG_VALUE_3], ["1", "2", "0", "false"]);
	assert.equal(counted.PAGER, "cat", "the user's pager is replaced");
	// A count git cannot read stays as it is (git refuses it with or without these entries); the pagers still apply.
	const bogus = withGitDefaults({ GIT_CONFIG_COUNT: "many" }, { enabled: true, problems: [] });
	assert.equal(bogus.GIT_CONFIG_COUNT, "many");
	assert.equal(bogus.GIT_CONFIG_KEY_0, undefined);
	assert.equal(bogus.GIT_PAGER, "cat");
	// Read as git's strtoul reads it: a sign and leading zeros are a count, trailing whitespace is not, nothing is repaired.
	const readAs = (count: string) => withGitDefaults({ GIT_CONFIG_COUNT: count }, { enabled: true, problems: [] });
	for (const [count, start] of [["+1", 1], ["01", 1], [" 1", 1], ["", 0], ["-0", 0]] as const) {
		assert.equal(readAs(count).GIT_CONFIG_COUNT, String(start + 2), JSON.stringify(count));
		assert.equal(readAs(count)[`GIT_CONFIG_KEY_${start}`], "gc.auto", JSON.stringify(count));
	}
	for (const count of ["1 ", " ", "+", "-1", "0x1", "2147483648", "2147483646"]) {
		assert.equal(readAs(count).GIT_CONFIG_COUNT, count, `${JSON.stringify(count)} stays as it was`);
		assert.equal(Object.keys(readAs(count)).filter((name) => name.startsWith("GIT_CONFIG_KEY_")).length, 0, JSON.stringify(count));
	}
	assert.deepEqual(
		["+1", "1 ", "01", " 1", "", "-0", "-1", " ", "2147483647", "2147483648"].map(gitConfigCount),
		[1, undefined, 1, 1, 0, 0, undefined, undefined, 2147483647, undefined],
	);
	// And git agrees with each verdict.
	for (const count of ["+1", "1 ", "01", " 1", "-1", " "]) {
		const git = spawnSync("git", ["config", "--get", "a.b"], {
			env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: count, GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" },
			encoding: "utf8",
		});
		assert.equal(git.status === 0, gitConfigCount(count) !== undefined, `git on ${JSON.stringify(count)}: ${git.stderr}`);
	}
	const input = { PAGER: "less" };
	assert.equal(withGitDefaults(input, { enabled: false, problems: [] }), input, "off: the environment itself");
	assert.equal(gitDefaultsPolicy({}).enabled, true);
	for (const off of ["0", "false", "off", "no", " OFF "]) assert.equal(gitDefaultsPolicy({ PI_DURABLE_GIT_DEFAULTS: off }).enabled, false, off);
	for (const on of ["", "1", "true", "on", "yes"]) assert.deepEqual(gitDefaultsPolicy({ PI_DURABLE_GIT_DEFAULTS: on }), { enabled: true, problems: [] }, on);
	const unclear = gitDefaultsPolicy({ PI_DURABLE_GIT_DEFAULTS: "maybe" });
	assert.equal(unclear.enabled, true, "an unclear value keeps them on");
	assert.match(unclear.problems.join("\n"), /PI_DURABLE_GIT_DEFAULTS.*maybe/u);
});

test("the local environment gives the model's commands the git defaults after the call's own config, and the user's own commands none", async () => {
	setEnv({ ...ISOLATED_GIT, PAGER: "less", GIT_PAGER: "less -R", MANPAGER: "most" });
	const env = new ScrubbedExecutionEnv({ cwd: tmpdir() });
	const probe = `printf '%s|%s|%s|%s' "$(git config --get gc.auto)" "$(git config --get maintenance.auto)" "$(git config --get pi-durable.mine)" "$GIT_PAGER/$PAGER/$MANPAGER"`;
	const mine = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "pi-durable.mine", GIT_CONFIG_VALUE_0: "yes" };
	assert.equal(await run(env, probe), "0|false||cat/cat/cat");
	assert.equal(await run(env, probe, { env: mine }), "0|false|yes|cat/cat/cat", "the call's entries stay, the defaults follow them");
	assert.equal(await run(env, probe, { env: mine, user: true }), "||yes|less -R/less/most", "a `!` command keeps the user's pager and config");
	// The caller's own environment carries PATH: without it sh falls back to /bin:/usr/bin, which has no git in the Nix sandbox.
	assert.equal(await run(env, probe, { env: { ...mine, PATH: process.env.PATH ?? "" }, inheritEnv: false }), "||yes|//", "a caller that built its own environment is left alone");
	assert.equal(
		await run(env, probe, { env: { ...mine, GIT_PAGER: "less -FRX", MANPAGER: "col -b" } }),
		"0|false|yes|less -FRX/cat/col -b",
		"a pager the call asks for by name wins; the config entries still follow the call's own",
	);
	setEnv({ PI_DURABLE_GIT_DEFAULTS: "0" });
	assert.equal(await run(env, probe), "|||less -R/less/most", "the knob, read at each call");
	setEnv({ PI_DURABLE_GIT_DEFAULTS: "1", PI_DURABLE_ENV_SCRUB: "0", PD_TEST_API_KEY: "s3cret" });
	assert.equal(await run(env, `${probe}; printf '|%s' "$PD_TEST_API_KEY"`), "0|false||cat/cat/cat|s3cret", "with the scrub off the defaults still apply");
	await env.cleanup(context);
});

test("the model's bash, in a repository, runs git with no automatic gc or maintenance and no pager", async () => {
	setEnv(ISOLATED_GIT);
	const command = `git init -q repo && cd repo && printf '%s|%s|%s' "$(git config --get gc.auto)" "$(git config --get maintenance.auto)" "$GIT_PAGER/$PAGER/$MANPAGER"`;
	const h = await session([call("bash", { command })]);
	try {
		await (await h.root.submit({ type: "input", content: "probe" }, context)).wait(context);
		assert.match(await bashOutput(await h.entries()), /0\|false\|cat\/cat\/cat/u);
	} finally {
		await h.close();
	}
});

test("the model's bash counts GIT_CONFIG_COUNT entries already in the environment, and PI_DURABLE_GIT_DEFAULTS=0 leaves git as it was", async () => {
	setEnv({ ...ISOLATED_GIT, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "pi-durable.mine", GIT_CONFIG_VALUE_0: "yes", PAGER: "less" });
	const command = `printf '%s|%s|%s|%s|%s' "$(git config --get pi-durable.mine)" "$(git config --get gc.auto)" "$(git config --get maintenance.auto)" "$GIT_CONFIG_COUNT" "$PAGER"`;
	const on = await session([call("bash", { command })]);
	try {
		await (await on.root.submit({ type: "input", content: "probe" }, context)).wait(context);
		assert.match(await bashOutput(await on.entries()), /yes\|0\|false\|3\|cat/u);
	} finally {
		await on.close();
	}
	setEnv({ PI_DURABLE_GIT_DEFAULTS: "0" });
	const off = await session([call("bash", { command })]);
	try {
		await (await off.root.submit({ type: "input", content: "probe" }, context)).wait(context);
		assert.match(await bashOutput(await off.entries()), /yes\|\|\|1\|less/u, "the knob");
	} finally {
		await off.close();
	}
});

test("helperEnv carries the git defaults, with the scrub on or off and the knob off", () => {
	setEnv({ ...ISOLATED_GIT, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "pi-durable.mine", GIT_CONFIG_VALUE_0: "yes", PAGER: "less", PD_TEST_API_KEY: "s3cret" });
	const scrubbed = helperEnv();
	assert.equal(scrubbed.GIT_CONFIG_COUNT, "3");
	assert.deepEqual([scrubbed.GIT_CONFIG_KEY_0, scrubbed.GIT_CONFIG_KEY_1, scrubbed.GIT_CONFIG_KEY_2], ["pi-durable.mine", "gc.auto", "maintenance.auto"]);
	assert.equal(scrubbed.PAGER, "cat");
	assert.equal(scrubbed.PD_TEST_API_KEY, undefined);
	// The programs it starts are git itself: it reads these as config.
	const config = (name: string) => execFileSync("git", ["config", "--get", name], { env: scrubbed, encoding: "utf8" }).trim();
	assert.deepEqual([config("pi-durable.mine"), config("gc.auto"), config("maintenance.auto")], ["yes", "0", "false"]);
	setEnv({ PI_DURABLE_ENV_SCRUB: "0" });
	const unscrubbed = helperEnv();
	assert.equal(unscrubbed.GIT_CONFIG_COUNT, "3");
	assert.equal(unscrubbed.PD_TEST_API_KEY, "s3cret");
	assert.equal(process.env.GIT_CONFIG_COUNT, "1", "this process's own environment is not changed");
	setEnv({ PI_DURABLE_GIT_DEFAULTS: "0" });
	assert.equal(helperEnv(), process.env, "off: what it was");
	assert.equal(helperEnv().PAGER, "less");
});

test("a watch command starts with the git defaults", async () => {
	setEnv(ISOLATED_GIT);
	const probe = `printf '%s|%s|%s' "$(git config --get gc.auto)" "$(git config --get maintenance.auto)" "$GIT_PAGER/$PAGER/$MANPAGER"`;
	const h = await session([call("watch", { kind: "command", name: "probe", command: probe })]);
	try {
		await (await h.root.submit({ type: "input", content: "watch it" }, context)).wait(context);
		let report: string | undefined;
		for (let attempt = 0; attempt < 200 && report === undefined; attempt++) {
			report = (await h.entries())
				.filter((entry) => entry.kind === REPORT_KIND)
				.map((entry) => (entry.data as { text: string }).text)
				.find((text) => text.includes("exited"));
			if (report === undefined) await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.ok(report !== undefined, "the watcher reported the exit");
		assert.match(report, /0\|false\|cat\/cat\/cat/u);
	} finally {
		await h.close();
	}
});

test("the prelude of a command in someone else's shell appends to that shell's own count, and leaves an unreadable one alone", () => {
	const probe = 'printf "%s|%s|%s|%s|%s|%s" "$(git config --get pi-durable.mine)" "$(git config --get gc.auto)" "$(git config --get maintenance.auto)" "$GIT_CONFIG_COUNT" "$PAGER" "${__pd_n-gone}"';
	const base = { PATH: process.env.PATH ?? "", HOME: tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	const run = (script: string, env: Record<string, string>) => execFileSync("bash", ["-c", script], { env: { ...base, ...env }, encoding: "utf8" });
	const prelude = gitDefaultsPrelude({ enabled: true, problems: [] });
	assert.ok(!prelude.includes("\n"), "one line: the command after it keeps its line numbers");
	assert.equal(run(prelude + probe, {}), "|0|false|2|cat|gone");
	const mine = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "pi-durable.mine", GIT_CONFIG_VALUE_0: "yes", PAGER: "less" };
	assert.equal(run(prelude + probe, mine), "yes|0|false|3|cat|gone");
	assert.equal(run(prelude + probe, { ...mine, GIT_CONFIG_COUNT: "01" }), "yes|0|false|3|cat|gone", "a leading zero is still a decimal count");
	assert.match(run(prelude + 'printf "%s|%s" "$GIT_CONFIG_COUNT" "$PAGER"', { GIT_CONFIG_COUNT: "many" }), /^many\|cat$/u);
	// The rule of gitConfigCount, in bash: a count git reads gets the entries after it, one git refuses stays as it was.
	assert.equal(run(prelude + probe, { ...mine, GIT_CONFIG_COUNT: "+1" }), "yes|0|false|3|cat|gone", "a sign is a count");
	for (const count of ["1 ", " ", "-1", "\\1", "2147483646"]) {
		assert.equal(
			run(prelude + 'printf "%s|%s|%s" "$GIT_CONFIG_COUNT" "${GIT_CONFIG_KEY_0-}${GIT_CONFIG_KEY_1-}${GIT_CONFIG_KEY_2-}" "${__pd_re-gone}"', { GIT_CONFIG_COUNT: count }),
			`${count}||gone`,
			JSON.stringify(count),
		);
	}
	assert.equal(run(prelude + 'printf "%s|%s" "$GIT_CONFIG_COUNT" "$GIT_CONFIG_KEY_1"', { GIT_CONFIG_COUNT: " 1" }), "3|gc.auto", "leading whitespace, as strtoul skips it");
	assert.equal(gitDefaultsPrelude({ enabled: false, problems: [] }), "");
});

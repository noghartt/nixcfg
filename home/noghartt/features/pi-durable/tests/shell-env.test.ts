// Secrets stay out of model-run commands: the bash tool's local environment and `watch` commands start without the
// variables that look like secrets, with the PI_DURABLE_ENV_* knobs. A Harness with the coding tools on ExecutionEnvs and
// a faux model that calls bash and watch. No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { envPolicy, isScrubbed, resolveShell, ScrubbedExecutionEnv, scrubbedEnv } from "./shell-env.ts";
import { REPORT_KIND } from "./state.ts";
import { createWatchExtension } from "./watch.ts";
import { ensureWorktree, summarizeWorktree } from "./worktrees.ts";

const context = BACKGROUND_CONTEXT;
const KNOBS = ["PI_DURABLE_ENV_SCRUB", "PI_DURABLE_ENV_KEEP", "PI_DURABLE_ENV_EXCLUDE", "PD_TEST_API_KEY", "PD_TEST_VISIBLE", "PD_TEST_KEPT_TOKEN"];
const PROBE = `printf '%s|%s' "\${PD_TEST_API_KEY-unset}" "\${PD_TEST_VISIBLE-unset}"`;

afterEach(() => {
	for (const name of KNOBS) delete process.env[name];
});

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
async function run(env: ScrubbedExecutionEnv, command: string, options: { env?: Record<string, string>; inheritEnv?: boolean } = {}) {
	let output = "";
	const result = await env.exec(command, { ...options, onOutput: (text) => (output += text) }, context);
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

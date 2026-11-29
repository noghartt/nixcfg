// Secrets stay out of model-run commands: the bash tool's local environment and `watch` commands start without the
// variables that look like secrets, with the PI_DURABLE_ENV_* knobs. A Harness with the coding tools on ExecutionEnvs and
// a faux model that calls bash and watch. No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { ExecutionEnvs } from "./harness-setup.ts";
import { envPolicy, isScrubbed, ScrubbedExecutionEnv, scrubbedEnv } from "./shell-env.ts";
import { REPORT_KIND } from "./state.ts";
import { createWatchExtension } from "./watch.ts";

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
	for (const name of ["PATH", "HOME", "SSH_AUTH_SOCK", "GPG_TTY", "GPG_AGENT_INFO", "NIX_PATH", "NIX_SSL_CERT_FILE", "TERM", "TERM_PROGRAM", "TERMINFO_DIRS", "REX_BLOCK", "REX_SERVER", "PI_CODING_AGENT_DIR", "PI_DURABLE_ENV_KEEP", "GIT_ASKPASS", "TOKENIZERS_PARALLELISM"]) {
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

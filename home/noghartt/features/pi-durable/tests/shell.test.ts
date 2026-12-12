// `!` and `!!` commands: run in the conversation's environment (scrubbed), recorded as an entry that the model reads at
// its next request (`!`) or never (`!!`), without a run of its own. A Harness on ExecutionEnvs with a faux model that
// records each request. No network: package.nix runs this in the install check.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry, defineExtension, defineTool, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { setKeybindings } from "@earendil-works/pi-tui";
import { initTheme } from "#pi/index.js";
import { KeybindingsManager } from "#pi/core/keybindings.js";
import { ExecutionEnvs } from "./harness-setup.ts";
import { openDurable } from "./runtime.ts";
import { parseShellInput, SHELL_KIND, ShellCards, shellCard, ShellCommands, type ShellData, shellContextText } from "./shell.ts";
import { DurableTui } from "./tui.ts";

const context = BACKGROUND_CONTEXT;
type Step = FauxResponseStep;

afterEach(() => {
	delete process.env.PD_SHELL_API_KEY;
});

/**
 * A Harness on ExecutionEnvs, a `block` tool that holds the run until released, and the `!` runner. The model calls
 * `block` when the prompt says so and otherwise answers "ok"; every request's messages are kept.
 */
async function session(options: { prefix?: string } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-shell-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: Message[][] = [];
	let release: () => void = () => {};
	let blocked: () => void = () => {};
	const running = new Promise<void>((resolve) => (blocked = resolve));
	const route: Step = (input) => {
		requests.push(input.messages);
		const last = input.messages.at(-1);
		const asked = last?.role === "user" && JSON.stringify(last.content).includes("block please");
		return asked ? fauxAssistantMessage(fauxToolCall("block", {}), { stopReason: "toolUse" }) : fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 20 }, () => route));
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "test-block",
			tools: [
				defineTool({
					name: "block",
					description: "Waits until the test releases it",
					parameters: obj({}),
					replay: "safe",
					execute: async () => {
						await new Promise<void>((resolve) => {
							release = resolve;
							blocked();
						});
						return { output: [{ type: "text" as const, text: "released" }] };
					},
				}),
			],
		}),
	);
	const envs = new ExecutionEnvs(directory);
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(directory, "session.sqlite")),
		{ models, registry, env: envs.env },
		context,
	);
	const root = await harness.root(context, { agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const notices: string[] = [];
	const shells = new ShellCommands(
		{
			env: (to, signalled) => envs.env({ conversationId: to.id, cwd: directory, read: harness }, signalled),
			prefix: () => options.prefix,
			notify: (level, message) => notices.push(`${level}: ${message}`),
			now: () => Date.now(),
		},
		() => {},
	);
	const entries = async () => (await root.entries({ order: "ascending" }, 200, undefined, context)).items;
	const shellEntries = async () => (await entries()).filter((entry) => entry.kind === SHELL_KIND);
	const ask = async (content: string) => (await root.submit({ type: "input", content }, context)).wait(context);
	const idle = async () => (await harness.snapshot(LiveDoc, root.id, context))?.run === undefined;
	const close = async () => {
		await shells.close();
		await harness.close(context);
		await envs.cleanup(context);
	};
	return { directory, harness, root, shells, requests, notices, entries, shellEntries, ask, idle, running, release: () => release(), close };
}

const said = (messages: Message[]) => JSON.stringify(messages);

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
}

test("parsing: ! and !! with a command; a bare ! is a prompt, as in pi", () => {
	assert.deepEqual(parseShellInput("!git status"), { command: "git status", excludeFromContext: false });
	assert.deepEqual(parseShellInput("!! ls -la "), { command: "ls -la", excludeFromContext: true });
	assert.equal(parseShellInput("!"), undefined);
	assert.equal(parseShellInput("!!  "), undefined);
	assert.equal(parseShellInput("ls"), undefined);
});

test("! output reaches the next request's context without starting a run; !! output never does", async () => {
	const h = await session();
	try {
		const shown = await h.shells.run(h.root, "echo from-bang", false);
		assert.equal(shown?.output.trim(), "from-bang");
		assert.equal(shown?.exitCode, 0);
		const hidden = await h.shells.run(h.root, "echo from-double-bang", true);
		assert.equal(hidden?.excludeFromContext, true);
		await until(async () => (await h.shellEntries()).length === 2, "both entries");
		assert.equal(h.requests.length, 0, "no run started");
		assert.ok(await h.idle());
		const [bang, double] = await h.shellEntries();
		assert.equal(bang!.model?.[0]?.role, "user");
		assert.equal(double!.model, undefined, "!! is display-only");
		assert.equal((double!.data as ShellData).command, "echo from-double-bang");
		assert.equal((await h.ask("next")).status, "done");
		const request = said(h.requests[0]!);
		assert.match(request, /Ran `echo from-bang`/u);
		assert.match(request, /from-bang/u);
		assert.doesNotMatch(request, /from-double-bang/u);
		assert.equal(shellContextText(bang!.data as ShellData), "Ran `echo from-bang`\n```\nfrom-bang\n\n```", "pi's text");
	} finally {
		await h.close();
	}
});

test("the command sees the scrubbed environment, runs in the conversation's directory, after the prefix", async () => {
	process.env.PD_SHELL_API_KEY = "s3cret";
	const h = await session({ prefix: "PD_PREFIXED=yes" });
	try {
		const data = await h.shells.run(h.root, `printf '%s|%s|%s' "\${PD_SHELL_API_KEY-unset}" "$PD_PREFIXED" "$PWD"`, false);
		const [key, prefixed, cwd] = data!.output.split("|");
		assert.equal(key, "unset");
		assert.equal(prefixed, "yes");
		assert.ok(cwd?.endsWith(h.directory.split("/").at(-1)!), cwd);
		assert.equal(data!.command.includes("PD_PREFIXED=yes"), false, "the entry keeps the command as typed");
	} finally {
		await h.close();
	}
});

test("the user's own command keeps its pager and git config, which the model's commands do not", async () => {
	const before = { PAGER: process.env.PAGER, GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT };
	process.env.PAGER = "less -R";
	delete process.env.GIT_CONFIG_COUNT;
	const h = await session();
	try {
		const data = await h.shells.run(h.root, `printf '%s|%s' "$PAGER" "\${GIT_CONFIG_COUNT-unset}"`, false);
		assert.equal(data!.output, "less -R|unset");
	} finally {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await h.close();
	}
});

test("a non-zero exit is shown and recorded; an aborted command is reported as cancelled", async () => {
	const h = await session();
	try {
		const failed = await h.shells.run(h.root, "echo oops; exit 3", false);
		assert.equal(failed?.exitCode, 3);
		assert.equal(failed?.cancelled, false);
		assert.match(shellContextText(failed!), /Command exited with code 3/u);
		assert.ok(h.shells.start(h.root, "echo started; sleep 30", false));
		assert.equal(h.shells.start(h.root, "echo second", false), false, "one at a time");
		await until(() => h.shells.views(h.root.id).some((run) => run.text.includes("started")), "the output to stream");
		assert.ok(h.shells.abort(h.root.id));
		await until(async () => (await h.shellEntries()).length === 2, "the cancelled entry");
		const cancelled = (await h.shellEntries())[1]!.data as ShellData;
		assert.equal(cancelled.cancelled, true);
		assert.equal(cancelled.exitCode, undefined);
		assert.match(cancelled.output, /started/u);
		await h.ask("next");
		assert.match(said(h.requests[0]!), /command cancelled/u);
		assert.match(said(h.requests[0]!), /Command exited with code 3/u);
	} finally {
		await h.close();
	}
});

test("while the agent works, the command runs at once and its entry waits for the turn boundary", async () => {
	const h = await session();
	try {
		const settled = h.ask("block please");
		await h.running;
		const data = await h.shells.run(h.root, "echo during-run", false);
		assert.equal(data?.output.trim(), "during-run");
		assert.equal((await h.shellEntries()).length, 0, "queued, not placed mid-round");
		assert.ok(h.shells.views(h.root.id).some((run) => run.result !== undefined), "its card stays meanwhile");
		h.release();
		assert.equal((await settled).status, "done");
		assert.equal((await h.shellEntries()).length, 1);
		assert.equal(h.requests.length, 2, "no run of its own");
		assert.match(said(h.requests[1]!), /during-run/u, "the run's next request reads it");
	} finally {
		await h.close();
	}
});

test("long output keeps the bash tool's tail and the complete output in a file", async () => {
	const h = await session();
	try {
		const data = await h.shells.run(h.root, "seq 1 5000", false);
		assert.equal(data?.truncated, true);
		assert.equal(data!.output.trim().split("\n").length, 2000);
		assert.ok(data!.output.trim().endsWith("5000"));
		assert.ok(data!.fullOutputPath !== undefined);
		assert.equal(readFileSync(data!.fullOutputPath!, "utf8").trim().split("\n").length, 5000);
		assert.match(shellContextText(data!), /\[Output truncated\. Full output: /u);
	} finally {
		await h.close();
	}
});

test("a command that cannot start is a notice and records nothing; closing records a running one as cancelled", async () => {
	const h = await session();
	try {
		const gone = new ExecutionEnvs(join(h.directory, "missing"));
		const failing = (env: () => Promise<never> | ReturnType<ExecutionEnvs["local"]>) =>
			new ShellCommands(
				{
					env: async () => env(),
					prefix: () => undefined,
					notify: (level, message) => h.notices.push(`${level}: ${message}`),
					now: () => Date.now(),
				},
				() => {},
			);
		assert.equal(await failing(() => gone.local(join(h.directory, "missing"))).run(h.root, "echo never", false), undefined);
		assert.match(h.notices.join("\n"), /error: Shell command failed: Working directory does not exist/u);
		const blocked = failing(async () => {
			throw new Error("the session's sandbox failed");
		});
		assert.equal(await blocked.run(h.root, "echo never", false), undefined);
		assert.match(h.notices.join("\n"), /error: Shell command not run: the session's sandbox failed/u);
		assert.equal((await h.shellEntries()).length, 0, "neither is recorded");
		const before = (await h.shellEntries()).length;
		assert.ok(h.shells.start(h.root, "sleep 30", false));
		await until(() => h.shells.running !== undefined, "the command to start");
		await h.shells.close();
		const entries = await h.shellEntries();
		assert.equal(entries.length, before + 1);
		assert.equal((entries.at(-1)!.data as ShellData).cancelled, true);
	} finally {
		await h.close();
	}
});

test("openDurable: the controller's ! lands in the transcript and /tree, and Esc kills a running one", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-shell-open-"));
	const opened = await openDurable({ cwd, target: { kind: "new" } });
	const recorded = () => opened.view.current().conversation.entries.filter((entry) => entry.kind === SHELL_KIND);
	try {
		assert.ok(opened.controller.shell("echo via-controller", false));
		await until(() => recorded().length === 1, "the entry");
		assert.match(JSON.stringify(recorded()[0]!.model), /Ran `echo via-controller`/u);
		const tree = await opened.controller.tree();
		assert.match(JSON.stringify(tree.tree), /"role":"bashExecution","command":"echo via-controller"/u, "pi's [bash] node");
		assert.ok(opened.controller.shell("echo started; sleep 30", false));
		await until(() => (opened.view.current().shells ?? []).some((run) => run.text.includes("started")), "the live card");
		await opened.controller.abort();
		await until(() => recorded().length === 2, "the cancelled entry");
		assert.equal((recorded()[1]!.data as ShellData).cancelled, true);
	} finally {
		await opened.close();
	}
});

test("cards: a recorded command renders as pi's bash card; a live card streams and goes once its entry shows", () => {
	initTheme();
	const ui = { requestRender() {} } as never;
	const data: ShellData = { id: "a", command: "make", output: "boom", exitCode: 2, cancelled: false, truncated: false, timestamp: 0 };
	const text = shellCard(data, ui, false).render(80).join("\n");
	assert.match(text, /\$ make/u);
	assert.match(text, /boom/u);
	assert.match(text, /exit 2/u);
	const cards = new ShellCards(ui);
	const live = { id: "b", conversationId: 1 as never, command: "tail -f log", excludeFromContext: false };
	cards.sync([{ ...live, text: "one\n", total: 4 }], []);
	cards.sync([{ ...live, text: "one\ntwo\n", total: 8 }], []);
	const streamed = cards.container.render(80).join("\n");
	assert.match(streamed, /one[\s\S]*two/u);
	assert.equal((streamed.match(/one/gu) ?? []).length, 1, "only the new output is appended");
	assert.deepEqual([...cards.ids()], ["b"]);
	cards.sync([{ ...live, text: "one\ntwo\n", total: 8 }], [{ id: 9, conversationId: 1, kind: SHELL_KIND, data: { id: "b" } } as never]);
	assert.deepEqual([...cards.ids()], []);
	assert.equal(cards.container.render(80).length, 0);
	cards.dispose();
});

test("the follow-up key sends a ! or !! command where Enter does, never to the model as text", () => {
	initTheme();
	const keybindings = KeybindingsManager.create();
	setKeybindings(keybindings);
	// alt+enter, the default.
	const key = "\x1b\r";
	assert.ok(keybindings.matches(key, "app.message.followUp"));
	const calls: string[] = [];
	const quiet = (): void => {};
	const handlers = {
		submit: (text: string) => void calls.push(`submit ${text}`),
		followUp: (text: string) => void calls.push(`followUp ${text}`),
		abort: quiet,
		exit: quiet,
		selectModel: quiet,
		cycleThinking: quiet,
		editorCommand: () => "",
		warn: quiet,
	};
	// The main pane and a follow pane: each routes it to its own submit, which runs it or refuses it there.
	for (const follower of [false, true]) {
		calls.length = 0;
		const tui = new DurableTui(tmpdir(), handlers, { follower });
		for (const text of ["!!cat ~/.netrc", "! ls", "hello", "!"]) {
			tui.editor.setText(text);
			tui.editor.handleInput(key);
		}
		assert.deepEqual(calls, ["submit !!cat ~/.netrc", "submit ! ls", "followUp hello", "followUp !"], `follower: ${follower}`);
	}
});

test("closing waits for a command that has ended but whose entry is not submitted yet", async () => {
	const h = await session();
	try {
		let admit: () => void = () => {};
		const gate = new Promise<void>((resolve) => (admit = resolve));
		let submitting = false;
		// The durable write of a command that just ended, held back: closing must not let the session go under it.
		const slow = {
			id: h.root.id,
			submit: async (...args: Parameters<Conversation["submit"]>) => {
				submitting = true;
				await gate;
				return h.root.submit(...args);
			},
		} as unknown as Conversation;
		assert.ok(h.shells.start(slow, "echo finished", false));
		await until(() => submitting, "the command to end and submit its entry");
		assert.equal(h.shells.running, undefined, "no longer running");
		let closed = false;
		const closing = h.shells.close().then(() => (closed = true));
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(closed, false, "close waits for the write");
		admit();
		await closing;
		const [entry] = await h.shellEntries();
		assert.equal((entry!.data as ShellData).cancelled, false);
		assert.match((entry!.data as ShellData).output, /finished/u);
	} finally {
		await h.close();
	}
});

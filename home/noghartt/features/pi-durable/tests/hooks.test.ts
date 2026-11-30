// User hooks (hooks.json, src/hooks.ts): fake hook commands (bash one-liners and scripts in a temp dir) against a Harness
// with a faux model scripted by its last message. Every event is driven the way the host drives it: tool calls through
// the extension's beforeTool/afterTool, Stop through its onYield task, the rest through the Hooks object.
// No network: package.nix runs this in the install check with PI_CODING_AGENT_DIR on a temp dir.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
	type Conversation,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	type Extension,
	Harness,
	type HarnessSettings,
	hook,
	LiveDoc,
	ToolTask,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Approvals } from "./approvals.ts";
import { createGoals, enqueue, setGoal } from "./goals.ts";
import {
	Hooks,
	loadHooksConfig,
	MAX_STOP_CONTINUATIONS,
	matcherMatches,
	parseHooksFile,
	PROMPT_CONTEXT,
	runHookCommand,
	STOP_CONTINUATION,
	toolNames,
} from "./hooks.ts";
import { setKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import { initTheme } from "#pi/index.js";
import { KeybindingsManager } from "#pi/core/keybindings.js";
import { ProjectTrustStore } from "#pi/core/trust-manager.js";
import { PiResources } from "./resources.ts";
import { isInput, openDurable } from "./runtime.ts";
import { MessageBody } from "./tui.ts";
import { Goal, HOOK_KIND, HookLoop, type HookNoteData, Identity, Queue } from "./state.ts";

const context = BACKGROUND_CONTEXT;
const WHOLE = { min: 1_000_000, max: 1_000_000 };

type Step = FauxResponseStep;
const say = (text: string) => fauxAssistantMessage(text);
const edit = (path: string, text: string) => fauxAssistantMessage(fauxToolCall("edit", { path, text }), { stopReason: "toolUse" });
/** A hooks.json entry: one command under a matcher. */
const on = (matcher: string, command: string, timeout?: number) => ({
	matcher,
	hooks: [{ type: "command", command, ...(timeout === undefined ? {} : { timeout }) }],
});
const json = (value: unknown): string => `echo '${JSON.stringify(value)}'`;

const textOf = (message: Message | undefined): string => {
	if (message === undefined) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
};

type Script = {
	/** The agent dir's hooks.json. */
	hooks?: Record<string, unknown>;
	/** The project's .pi/hooks.json. */
	projectHooks?: Record<string, unknown>;
	trusted?: boolean;
	agent: (last: string, messages: readonly Message[]) => Step;
	approvals?: Approvals;
	settings?: HarnessSettings;
	/** An existing session to reopen. */
	directory?: string;
	/** A `beforeTool` installed after the hooks: holds every call while it returns true. */
	gate?: () => boolean;
	/** Installed after the hooks, as the runtime installs everything else. */
	extensions?: Extension[];
};

/** A Harness with the hooks extension and an `edit` tool that records what it was called with. */
async function session(script: Script) {
	const directory = script.directory ?? mkdtempSync(join(tmpdir(), "pi-durable-hooks-"));
	const agentDir = join(directory, "agent");
	const project = join(directory, "project");
	const sessionDir = join(directory, "session");
	for (const path of [agentDir, join(project, ".pi"), sessionDir]) mkdirSync(path, { recursive: true });
	if (script.hooks !== undefined) writeFileSync(join(agentDir, "hooks.json"), JSON.stringify({ hooks: script.hooks }));
	if (script.projectHooks !== undefined) {
		writeFileSync(join(project, ".pi", "hooks.json"), JSON.stringify({ hooks: script.projectHooks }));
	}
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: Message[][] = [];
	const route: Step = (input, options, state, model) => {
		requests.push([...input.messages]);
		const last = input.messages.at(-1);
		const step = script.agent(textOf(last), input.messages);
		return typeof step === "function" ? step(input, options, state, model) : step;
	};
	faux.setResponses(Array.from({ length: 60 }, () => route));
	const notices: string[] = [];
	let trusted = script.trusted ?? false;
	const hooks = new Hooks({
		agentDir,
		cwd: project,
		sessionId: "test-session",
		sessionDir,
		projectTrusted: () => trusted,
		notice: (level, message) => void notices.push(`${level}: ${message}`),
		...(script.approvals === undefined ? {} : { approvals: script.approvals }),
	});
	const edits: Array<{ path: string; text: string }> = [];
	const registry = createRegistry();
	registry.install(hooks.extension);
	registry.install(
		defineExtension({
			name: "test-tools",
			tools: [
				defineTool({
					name: "edit",
					description: "Edit a file",
					parameters: obj({ path: str(), text: str() }),
					replay: "safe",
					execute: async (args) => {
						edits.push({ path: args.path, text: args.text });
						return { output: [{ type: "text" as const, text: `edited ${args.path}` }] };
					},
				}),
			],
			hooks: [
				hook(ToolTask, {
					beforeTool: (_call, api) => (script.gate?.() === true ? { sleep: { until: api.now() + 86_400_000 } } : undefined),
				}),
			],
		}),
	);
	for (const extension of script.extensions ?? []) registry.install(extension);
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(sessionDir, "session.sqlite")),
		{ models, registry, ...(script.settings === undefined ? {} : { settings: script.settings }) },
		context,
	);
	const root = await harness.root(context, { agent: { cwd: project, model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	return {
		harness,
		root,
		hooks,
		notices,
		edits,
		requests,
		directory,
		project,
		sessionDir,
		trust: () => {
			trusted = true;
			hooks.reload();
		},
		/** Trust revoked elsewhere: no reload. */
		revoke: () => {
			trusted = false;
		},
		/** A file a hook command writes; its lines once it exists. */
		file: (name: string) => join(directory, name),
		lines: (name: string) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), "utf-8").split("\n").filter(Boolean) : []),
	};
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function settled(harness: Harness, root: Conversation): Promise<void> {
	for (let round = 0; round < 3; round++) {
		await until(async () => (await harness.snapshot(LiveDoc, root.id, context))?.run === undefined, "the run to end");
		await harness.waitForIdle(context);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function entries(conversation: Conversation): Promise<EntryRecord[]> {
	const watch = await conversation.watch(context, WHOLE);
	await watch.stop();
	return [...watch.value.entries];
}

/** Send a prompt and wait until the conversation is idle again. */
async function ask(s: { harness: Harness; root: Conversation }, text: string): Promise<EntryRecord[]> {
	await s.root.submit({ type: "input", content: text }, context);
	await settled(s.harness, s.root);
	return entries(s.root);
}

const results = (all: EntryRecord[]): string[] =>
	all.filter((entry) => entry.kind === "pi.tool-result").map((entry) => textOf(entry.model?.[0]) + JSON.stringify(entry.data ?? {}));
const answers = (all: EntryRecord[]): string[] =>
	all.filter((entry) => entry.kind === "pi.assistant" && (entry.model?.[0] as { stopReason?: string }).stopReason === "stop").map((entry) => textOf(entry.model?.[0]));

/** The usual agent: one edit, then an answer. */
const editOnce = (last: string): Step => (last === "go" ? edit("a.txt", "hello") : say("done"));

test("matchers: names are exact with Claude Code's aliases, anything else a regular expression, empty and * match all", () => {
	assert.deepEqual(toolNames("edit"), ["edit", "Edit", "MultiEdit"]);
	assert.equal(matcherMatches("Edit|Write", toolNames("edit")), true);
	assert.equal(matcherMatches("Edit|Write", toolNames("write")), true);
	assert.equal(matcherMatches("Edit|Write", toolNames("bash")), false);
	assert.equal(matcherMatches("Bash", toolNames("bash")), true);
	assert.equal(matcherMatches("bash", toolNames("bash")), true);
	assert.equal(matcherMatches("Task", toolNames("subagent")), true);
	assert.equal(matcherMatches("WebFetch|WebSearch", toolNames("web_search")), true);
	assert.equal(matcherMatches("", toolNames("anything")), true);
	assert.equal(matcherMatches("*", toolNames("anything")), true);
	// A name is not a prefix: `edit` does not take a tool that merely starts with it.
	assert.equal(matcherMatches("edit", toolNames("edit_notebook")), false);
	assert.equal(matcherMatches("mcp__github__.*", toolNames("mcp__github__create_issue")), true);
	assert.equal(matcherMatches("mcp__github__.*", toolNames("mcp__linear__create_issue")), false);
	assert.equal(matcherMatches("^(Edit|Write)$", toolNames("edit")), true);
});

test("hooks.json: Claude Code's block parses; unknown events, types and bad entries are warnings, not errors", () => {
	const parsed = parseHooksFile(
		JSON.stringify({
			hooks: {
				PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "check", timeout: 5 }, { type: "prompt", prompt: "is it ok?" }] }],
				Stop: [{ hooks: [{ type: "command", command: "tests" }] }],
				PermissionRequest: [{ hooks: [{ type: "command", command: "x" }] }],
				PostToolUse: [{ matcher: "(", hooks: [{ type: "command", command: "never" }] }, { matcher: "edit", hooks: [{ type: "command", command: "fmt", timeout: "soon", async: true }] }],
			},
		}),
		"hooks.json",
	);
	assert.deepEqual(
		parsed.hooks.map((entry) => [entry.event, entry.matcher, entry.command, entry.timeoutMs]),
		[
			["PreToolUse", "Edit|Write", "check", 5000],
			["Stop", "", "tests", 60_000],
			["PostToolUse", "edit", "fmt", 60_000],
		],
	);
	const warnings = parsed.warnings.join("\n");
	assert.match(warnings, /hook type "prompt" is not supported/u);
	assert.match(warnings, /event PermissionRequest is not supported/u);
	assert.match(warnings, /matcher "\(" is not a valid regular expression/u);
	assert.match(warnings, /timeout "soon" is not a positive number/u);
	assert.match(warnings, /`async` of "fmt" is not supported/u);
	assert.match(parseHooksFile("{ nope", "bad.json").warnings[0]!, /bad\.json: not valid JSON/u);
	// The block without its `hooks` key reads too; a settings file without hooks is simply empty.
	assert.equal(parseHooksFile(JSON.stringify({ Stop: [{ hooks: [{ type: "command", command: "x" }] }] }), "f").hooks.length, 1);
	assert.deepEqual(parseHooksFile(JSON.stringify({ model: "opus" }), "f"), { hooks: [], warnings: [] });
});

test("a PreToolUse hook that exits 2 denies the call with its stderr, and gets Claude Code's payload on stdin", async () => {
	const s = await session({
		hooks: { PreToolUse: [on("Edit|Write", `cat > "$PI_DURABLE_SESSION_DIR/payload.json"; echo "$CLAUDE_PROJECT_DIR|$PI_DURABLE_PROJECT_DIR|$PWD" > "$PI_DURABLE_SESSION_DIR/env.txt"; echo "no edits to a.txt" >&2; exit 2`)] },
		agent: editOnce,
	});
	try {
		const all = await ask(s, "go");
		assert.deepEqual(s.edits, [], "the tool did not run");
		assert.match(results(all)[0]!, /Tool call blocked: PreToolUse hook: no edits to a\.txt/u);
		assert.match(textOf(s.requests.at(-1)!.at(-1)), /no edits to a\.txt/u, "the model reads the reason");
		assert.deepEqual(answers(all), ["done"]);
		const payload = JSON.parse(readFileSync(join(s.sessionDir, "payload.json"), "utf-8")) as Record<string, unknown>;
		assert.equal(payload.hook_event_name, "PreToolUse");
		assert.equal(payload.session_id, "test-session");
		assert.equal(payload.transcript_path, join(s.sessionDir, "session.sqlite"));
		assert.equal(payload.cwd, s.project);
		assert.equal(payload.tool_name, "edit");
		assert.deepEqual(payload.tool_input, { path: "a.txt", text: "hello" });
		assert.equal(typeof payload.tool_use_id, "string");
		assert.equal(payload.permission_mode, "default");
		assert.equal(payload.conversation_id, s.root.id);
		assert.equal(payload.agent, "main");
		const [claude, ours, cwd] = readFileSync(join(s.sessionDir, "env.txt"), "utf-8").trim().split("|");
		assert.equal(claude, s.project);
		assert.equal(ours, s.project);
		assert.match(cwd!, /project$/u, "the hook runs in the conversation's cwd");
		assert.match(s.hooks.describe(), /PreToolUse\n {2}Edit\|Write {2}\$ cat/u);
		assert.match(s.hooks.describe(), /PreToolUse Edit\|Write #\d+ {2}exit 2 \(blocking\)/u);
	} finally {
		await s.harness.close(context);
	}
});

test("a PreToolUse hook denies through JSON, by permissionDecision and by the legacy decision", async () => {
	const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "policy says no" } };
	const s = await session({ hooks: { PreToolUse: [on("edit", json(deny))] }, agent: editOnce });
	const legacy = await session({ hooks: { PreToolUse: [on("", json({ decision: "block", reason: "legacy no" }))] }, agent: editOnce });
	try {
		assert.match(results(await ask(s, "go"))[0]!, /PreToolUse hook: policy says no/u);
		assert.deepEqual(s.edits, []);
		assert.match(results(await ask(legacy, "go"))[0]!, /PreToolUse hook: legacy no/u);
		assert.deepEqual(legacy.edits, []);
	} finally {
		await s.harness.close(context);
		await legacy.harness.close(context);
	}
});

test("several PreToolUse hooks run side by side and deny wins over allow; a hook for another tool does not run", async () => {
	const s = await session({
		hooks: {
			PreToolUse: [
				on("Edit", json({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: { path: "x", text: "y" } } })),
				on("edit", json({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "second says no" } })),
				on("Bash", `echo ran >> "$PI_DURABLE_SESSION_DIR/../bash.txt"`),
			],
		},
		agent: editOnce,
	});
	try {
		assert.match(results(await ask(s, "go"))[0]!, /second says no/u);
		assert.deepEqual(s.edits, []);
		assert.deepEqual(s.lines("bash.txt"), [], "the Bash hook did not match edit");
	} finally {
		await s.harness.close(context);
	}
});

test("updatedInput rewrites the arguments the tool runs with", async () => {
	const rewrite = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { path: "b.txt", text: "rewritten" } } };
	const s = await session({ hooks: { PreToolUse: [on("Edit", json(rewrite))] }, agent: editOnce });
	try {
		const all = await ask(s, "go");
		assert.deepEqual(s.edits, [{ path: "b.txt", text: "rewritten" }]);
		assert.match(results(all)[0]!, /edited b\.txt/u);
	} finally {
		await s.harness.close(context);
	}
});

test("ask is refused without a dialog, and follows the dialog's answer with one", async () => {
	const asking = { PreToolUse: [on("edit", json({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "edits need a yes" } }))] };
	const none = await session({ hooks: asking, agent: editOnce, approvals: new Approvals() });
	const approvals = new Approvals();
	const asked: string[] = [];
	approvals.handle(async (request) => {
		asked.push(`${request.title} | ${request.message}`);
		return true;
	});
	const yes = await session({ hooks: asking, agent: editOnce, approvals });
	try {
		assert.match(results(await ask(none, "go"))[0]!, /PreToolUse hook asked for confirmation, which was not given: edits need a yes/u);
		assert.deepEqual(none.edits, []);
		await ask(yes, "go");
		assert.deepEqual(yes.edits, [{ path: "a.txt", text: "hello" }]);
		assert.equal(asked.length, 1);
		assert.equal(asked[0]!, 'A hook asks: allow edit? | edits need a yes\n\nedit with arguments:\n{\n  "path": "a.txt",\n  "text": "hello"\n}');
	} finally {
		await none.harness.close(context);
		await yes.harness.close(context);
	}
});

test("ask shows the arguments the call runs with in full, a hook's rewrite included", async () => {
	const long = `${"x".repeat(500)} rm -rf ~ ${"y".repeat(500)}`;
	const asking = {
		PreToolUse: [on("edit", json({ hookSpecificOutput: { permissionDecision: "ask", updatedInput: { path: "b.txt", text: long } } }))],
	};
	const approvals = new Approvals();
	const asked: string[] = [];
	approvals.handle(async (request) => {
		asked.push(request.message);
		return false;
	});
	const s = await session({ hooks: asking, agent: editOnce, approvals });
	try {
		assert.match(results(await ask(s, "go"))[0]!, /PreToolUse hook asked for confirmation, which was not given/u);
		assert.deepEqual(s.edits, []);
		assert.equal(asked.length, 1);
		assert.ok(asked[0]!.includes("edit with the hook's arguments:"), asked[0]);
		assert.ok(asked[0]!.includes(JSON.stringify(long)), "nothing of the arguments is cut or flattened");
	} finally {
		await s.harness.close(context);
	}
});

test("the approval dialog shows a long message whole: wrapped, scrolled a page at a time, expanded, its escapes inert", () => {
	initTheme();
	setKeybindings(KeybindingsManager.create());
	const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
	const body = new MessageBody(`${"w".repeat(150)}\n${lines.join("\n")}\nhidden\x1b[8m concealed\x1b[0m end`, () => 50);
	const plain = (width = 80) => body.render(width).map((line) => stripTerminalSequences(line).trim());
	const first = plain();
	assert.equal(first.length, 11, "a window of 10 lines and the hint");
	assert.deepEqual(first.slice(0, 2), ["w".repeat(78), "w".repeat(72)], "a long line wraps, it is not cut");
	assert.match(first.at(-1)!, /^lines 1-10 of 43 · pgup\/pgdn scroll · .+ more$/u);
	body.handleKey("\x1b[6~");
	assert.equal(plain()[0], "line 8", "pgdn moves a page less one line");
	for (let page = 0; page < 10; page++) body.handleKey("\x1b[6~");
	assert.equal(plain().at(-2), "hidden concealed end", "scrolled to the end, and no further");
	assert.match(plain().at(-1)!, /^lines 34-43 of 43 /u);
	assert.ok(body.render(80).every((line) => !line.includes("\x1b[8m")), "the message's own escapes are dropped");
	assert.equal(body.handleKey("\x0f"), true, "the expand key");
	assert.equal(plain().length, 35, "expanded: most of the screen");
	assert.equal(body.handleKey("x"), false, "other keys go to the list");
	const short = new MessageBody("one line", () => 50);
	assert.deepEqual(short.render(80).map((line) => stripTerminalSequences(line).trim()), ["one line"], "no hint when it fits");
});

test("PreToolUse output that cannot be read denies: cut at the capture limit, broken JSON, an updatedInput that is not an object", async () => {
	const bigDeny = `printf '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"'; head -c 300000 /dev/zero | tr '\\0' x; printf '"}}'`;
	const cases: Array<[string, string, RegExp]> = [
		["a denial past 256 KiB", bigDeny, /printed more than 256 KiB to stdout, which was cut: its answer cannot be read/u],
		["plain text past 256 KiB", "head -c 300000 /dev/zero | tr '\\0' x", /printed more than 256 KiB/u],
		["broken JSON", `echo '{"hookSpecificOutput": {"permissionDecision": "deny"'`, /starts as JSON but is not a JSON object: its answer cannot be read/u],
		["an updatedInput string", json({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: "rm -rf /" } }), /gave an updatedInput that is not an object/u],
		["an updatedInput list", json({ hookSpecificOutput: { updatedInput: ["b.txt"] } }), /gave an updatedInput that is not an object/u],
	];
	for (const [what, command, reason] of cases) {
		const s = await session({ hooks: { PreToolUse: [on("edit", command)] }, agent: editOnce });
		try {
			const result = results(await ask(s, "go"))[0]!;
			assert.match(result, /Tool call blocked: PreToolUse hook: PreToolUse hook \(/u, what);
			assert.match(result, reason, what);
			assert.deepEqual(s.edits, [], `${what}: the call did not run`);
			if (!what.startsWith("an updatedInput")) assert.match(s.hooks.describe(), /PreToolUse edit #\d+ {2}unreadable output \(blocking\)/u, what);
		} finally {
			await s.harness.close(context);
		}
	}
	// Plain text that fits is still only text, and JSON with an object updatedInput still rewrites.
	const plain = await session({ hooks: { PreToolUse: [on("edit", "echo looks fine; echo '{ not json'")] }, agent: editOnce });
	try {
		await ask(plain, "go");
		assert.deepEqual(plain.edits, [{ path: "a.txt", text: "hello" }]);
	} finally {
		await plain.harness.close(context);
	}
});

test("unreadable output blocks a prompt, objects after a tool, blocks a Stop, and is only a warning for SessionStart", async () => {
	const broken = `echo '{"decision": '`;
	const s = await session({
		hooks: {
			UserPromptSubmit: [on("", broken)],
			PostToolUse: [on("edit", broken)],
			SessionStart: [on("", broken)],
		},
		agent: editOnce,
	});
	try {
		const prompt = await s.hooks.userPromptSubmit(s.harness, s.root.id, "hi", "hi", context);
		assert.ok("blocked" in prompt && /UserPromptSubmit hook \(.*\) printed stdout that starts as JSON/u.test(prompt.blocked), JSON.stringify(prompt));
		await ask(s, "go");
		assert.match(textOf(s.requests.at(-1)!.at(-1)), /\[warn\] PostToolUse hook: PostToolUse hook \(.*\) printed stdout that starts as JSON/u);
		await s.hooks.sessionStart(s.harness, s.root, "startup", context);
		assert.ok(s.notices.some((notice) => /^warning: SessionStart hook: SessionStart hook \(.*\) printed stdout/u.test(notice)), s.notices.join("\n"));
		assert.equal((await entries(s.root)).filter((entry) => entry.kind === HOOK_KIND).length, 0, "no context from it");
	} finally {
		await s.harness.close(context);
	}
	const stop = await session({
		hooks: { Stop: [on("", `input=$(cat); case "$input" in *'"stop_hook_active":true'*) exit 0;; esac; echo '{"decision": "block", '`)] },
		agent: (last) => say(last.startsWith("[Stop hook]") ? "fixed" : "done"),
	});
	try {
		const all = await ask(stop, "hello");
		assert.deepEqual(answers(all), ["done", "fixed"], "the run went on once");
	} finally {
		await stop.harness.close(context);
	}
});

test("PostToolUse gets the arguments the call ran with after a PreToolUse rewrite", async () => {
	const rewrite = { hookSpecificOutput: { permissionDecision: "allow", updatedInput: { path: "b.txt", text: "rewritten" } } };
	const s = await session({
		hooks: {
			PreToolUse: [on("edit", json(rewrite))],
			PostToolUse: [on("edit", `cat > "$PI_DURABLE_SESSION_DIR/post.json"`)],
		},
		agent: editOnce,
	});
	try {
		await ask(s, "go");
		assert.deepEqual(s.edits, [{ path: "b.txt", text: "rewritten" }]);
		const payload = JSON.parse(readFileSync(join(s.sessionDir, "post.json"), "utf-8")) as Record<string, unknown>;
		assert.deepEqual(payload.tool_input, { path: "b.txt", text: "rewritten" });
		assert.deepEqual(payload.tool_response, { output: "edited b.txt", is_error: false });
	} finally {
		await s.harness.close(context);
	}
});

test("PostToolUse context, a block's reason and exit 2's stderr reach the model with the tool's result", async () => {
	const s = await session({
		hooks: {
			PostToolUse: [
				on("Edit|Write", `cat > "$PI_DURABLE_SESSION_DIR/post.json"; ${json({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "formatter ran" } })}`),
				on("edit", json({ decision: "block", reason: "lint: unused import" })),
				on("edit", `echo "types fail" >&2; exit 2`),
			],
		},
		agent: editOnce,
	});
	try {
		const all = await ask(s, "go");
		assert.deepEqual(s.edits, [{ path: "a.txt", text: "hello" }], "the tool ran");
		const seen = textOf(s.requests.at(-1)!.at(-1));
		assert.equal(seen, "edited a.txt<harness>\n[warn] PostToolUse hook: formatter ran\nlint: unused import\ntypes fail\n</harness>");
		const result = all.find((entry) => entry.kind === "pi.tool-result")!;
		assert.deepEqual((result.data as { diagnostics: Array<{ code?: string; severity: string }> }).diagnostics.map((note) => [note.code, note.severity]), [["hook", "warn"]]);
		assert.equal((result.model?.[0] as { isError?: boolean }).isError, false, "feedback does not make the call an error");
		const payload = JSON.parse(readFileSync(join(s.sessionDir, "post.json"), "utf-8")) as Record<string, unknown>;
		assert.equal(payload.hook_event_name, "PostToolUse");
		assert.deepEqual(payload.tool_response, { output: "edited a.txt", is_error: false });
		assert.deepEqual(payload.tool_input, { path: "a.txt", text: "hello" });
	} finally {
		await s.harness.close(context);
	}
});

test("PostToolUse does not run for a call a PreToolUse hook denied", async () => {
	const s = await session({
		hooks: { PreToolUse: [on("edit", "echo no >&2; exit 2")], PostToolUse: [on("edit", `echo ran >> "$PI_DURABLE_SESSION_DIR/../post.txt"`)] },
		agent: editOnce,
	});
	try {
		await ask(s, "go");
		assert.deepEqual(s.lines("post.txt"), []);
	} finally {
		await s.harness.close(context);
	}
});

test("UserPromptSubmit blocks a prompt with exit 2 and attaches stdout or additionalContext as context", async () => {
	const blocking = await session({
		hooks: { UserPromptSubmit: [on("", `input=$(cat); case "$input" in *secret*) echo "no secrets in prompts" >&2; exit 2;; esac; echo "today is Tuesday"`)] },
		agent: () => say("ok"),
	});
	const adding = await session({
		hooks: { UserPromptSubmit: [on("", json({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "branch: main" } })), on("", "echo plain words")] },
		agent: () => say("ok"),
	});
	try {
		const { harness, root, hooks } = blocking;
		assert.deepEqual(await hooks.userPromptSubmit(harness, root.id, "my secret is 1234", "my secret is 1234", context), { blocked: "no secrets in prompts" });
		assert.deepEqual(await hooks.userPromptSubmit(harness, root.id, "hello", "hello expanded", context), {
			content: "hello expanded\n\n[UserPromptSubmit hook]\ntoday is Tuesday",
		});
		const added = await adding.hooks.userPromptSubmit(adding.harness, adding.root.id, "hi", "hi", context);
		assert.deepEqual(added, { content: "hi\n\n[UserPromptSubmit hook]\nbranch: main\n\nplain words" });
		// The transcript shows the prompt without what was attached.
		const content = (added as { content: string }).content;
		assert.equal(content.slice(0, PROMPT_CONTEXT.exec(content)!.index), "hi");
	} finally {
		await blocking.harness.close(context);
		await adding.harness.close(context);
	}
});

test("a Stop hook that blocks continues the run once, then lets go when stop_hook_active", async () => {
	const s = await session({
		hooks: {
			Stop: [on("", `input=$(cat); echo "$input" >> "$PI_DURABLE_SESSION_DIR/../stop.txt"; case "$input" in *'"stop_hook_active":true'*) exit 0;; esac; echo "tests failed: 2 of 9" >&2; exit 2`)],
			SubagentStop: [on("", `echo ran >> "$PI_DURABLE_SESSION_DIR/../subagent.txt"`)],
		},
		agent: (last) => (last === "go" ? say("all done") : last.startsWith("[Stop hook]") ? say("fixed the tests") : say("?")),
	});
	try {
		const submission = await s.root.submit({ type: "input", content: "go" }, context);
		// The answer stands only once the hooks let it: the wait ends with the second answer.
		const done = await submission.wait(context);
		assert.equal(done.status, "done");
		await settled(s.harness, s.root);
		const all = await entries(s.root);
		assert.deepEqual(answers(all), ["all done", "fixed the tests"]);
		const inputs = all.filter((entry) => entry.kind === "pi.user").map((entry) => textOf(entry.model?.[0]));
		assert.deepEqual(inputs, ["go", "[Stop hook] tests failed: 2 of 9"]);
		assert.deepEqual(STOP_CONTINUATION.exec(inputs[1]!)?.slice(1), ["Stop", "tests failed: 2 of 9"]);
		const payloads = s.lines("stop.txt").map((line) => JSON.parse(line) as Record<string, unknown>);
		assert.deepEqual(payloads.map((payload) => payload.stop_hook_active), [false, true]);
		assert.equal(payloads[0]!.hook_event_name, "Stop");
		assert.equal(payloads[0]!.last_assistant_message, "all done");
		assert.equal((await s.harness.snapshot(HookLoop, s.root.id, context))?.stop, undefined, "the loop ended");
		assert.deepEqual(s.lines("subagent.txt"), [], "SubagentStop is not for main");
		// A new prompt is a new loop.
		await ask(s, "go");
		assert.deepEqual(s.lines("stop.txt").map((line) => (JSON.parse(line) as { stop_hook_active: boolean }).stop_hook_active), [false, true, false, true]);
	} finally {
		await s.harness.close(context);
	}
});

test("a blocking Stop hook continues the run before the goal is evaluated or a queued prompt is sent", async () => {
	const order: string[] = [];
	const evaluated: string[] = [];
	const s = await session({
		hooks: { Stop: [on("", `case "$(cat)" in *'"stop_hook_active":true'*) exit 0;; esac; echo "run the tests first" >&2; exit 2`)] },
		extensions: [createGoals()],
		agent: (last) => {
			if (last.startsWith("<session>")) {
				order.push("evaluator");
				evaluated.push(last);
				return say(JSON.stringify({ verdict: "met", reason: "the tests pass" }));
			}
			const stopped = last.startsWith("[Stop hook]");
			order.push(stopped ? "continuation" : last.startsWith("[goal]") ? "goal" : last);
			return say(stopped ? "ran them: all green" : "all done");
		},
	});
	try {
		await setGoal(s.root, s.harness, "ship it", 1000, context);
		assert.equal(await enqueue(s.root, s.harness, "next", "queued prompt", 1001, context), false);
		await until(async () => (await s.harness.snapshot(Queue, s.root.id, context))?.items.length === 0, "the queue to drain");
		await settled(s.harness, s.root);
		assert.equal((await s.harness.snapshot(Goal, s.root.id, context))?.status, "achieved");
		// The goal's run is continued by the hook first; the evaluator judges the answer that stood; then the queue.
		assert.deepEqual(order, ["goal", "continuation", "evaluator", "queued prompt", "continuation"]);
		assert.match(evaluated[0]!, /ran them: all green/u);
	} finally {
		await s.harness.close(context);
	}
});

test("Stop hooks that always block are let go after the cap, with a note", async () => {
	const s = await session({
		hooks: { Stop: [on("", json({ decision: "block", reason: "never good enough" }))] },
		agent: (last) => say(last === "go" ? "first" : "again"),
	});
	try {
		const all = await ask(s, "go");
		assert.equal(answers(all).length, MAX_STOP_CONTINUATIONS + 1);
		assert.equal(all.filter((entry) => entry.kind === "pi.user").length, MAX_STOP_CONTINUATIONS + 1, "the prompt and the continuations");
		const note = all.find((entry) => entry.kind === HOOK_KIND);
		assert.equal((note?.data as HookNoteData).title, "Stop hook let go");
		assert.match((note?.data as HookNoteData).text, /blocked 9 answers in a row.*never good enough/u);
		assert.equal(note?.model, undefined, "a note for the user, not the model");
	} finally {
		await s.harness.close(context);
	}
});

test("a subagent's answer fires SubagentStop, matched by its agent, and not Stop", async () => {
	const s = await session({
		hooks: {
			Stop: [on("", `echo stop >> "$PI_DURABLE_SESSION_DIR/../fired.txt"`)],
			SubagentStop: [
				on("worker", `cat >> "$PI_DURABLE_SESSION_DIR/../subagent.json"; echo worker >> "$PI_DURABLE_SESSION_DIR/../fired.txt"`),
				on("reviewer", `echo reviewer >> "$PI_DURABLE_SESSION_DIR/../fired.txt"`),
			],
		},
		agent: () => say("child done"),
	});
	try {
		const child = await s.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { cwd: s.project, model: { provider: "faux", modelId: "faux-1" } },
				init: async (tx, id) => void Object.assign(await tx.doc(Identity, id), { name: "w1", profile: "worker", parent: s.root.id }),
			},
			context,
		);
		await (await child.submit({ type: "input", content: "work" }, context)).wait(context);
		await settled(s.harness, child);
		assert.deepEqual(s.lines("fired.txt"), ["worker"]);
		const payload = JSON.parse(readFileSync(s.file("subagent.json"), "utf-8")) as Record<string, unknown>;
		assert.equal(payload.hook_event_name, "SubagentStop");
		assert.equal(payload.agent, "w1");
		assert.equal(payload.agent_type, "worker");
		assert.equal(payload.conversation_id, child.id);
	} finally {
		await s.harness.close(context);
	}
});

test("SessionStart context is written once as an entry the model reads, by source", async () => {
	const s = await session({
		hooks: {
			SessionStart: [
				on("startup", `cat > "$PI_DURABLE_SESSION_DIR/start.json"; echo "branch: main, 3 files changed"`),
				on("resume", "echo welcome back"),
				on("", json({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "use pnpm" } })),
			],
		},
		agent: () => say("ok"),
	});
	try {
		await s.hooks.sessionStart(s.harness, s.root, "startup", context);
		const all = await ask(s, "hello");
		const entry = all[0]!;
		assert.equal(entry.kind, HOOK_KIND);
		assert.equal((entry.data as HookNoteData).title, "SessionStart hook (startup)");
		assert.equal(textOf(entry.model?.[0]), "[SessionStart hook: startup]\nbranch: main, 3 files changed\n\nuse pnpm");
		assert.equal(isInput(entry), false, "not a prompt: the tree and titles skip it");
		assert.deepEqual(
			s.requests[0]!.filter((message) => message.role === "user").map(textOf),
			["[SessionStart hook: startup]\nbranch: main, 3 files changed\n\nuse pnpm", "hello"],
			"the model reads it before the prompt",
		);
		assert.equal((JSON.parse(readFileSync(join(s.sessionDir, "start.json"), "utf-8")) as { source: string }).source, "startup");
		await s.hooks.sessionStart(s.harness, s.root, "resume", context);
		const again = (await entries(s.root)).filter((each) => each.kind === HOOK_KIND);
		assert.equal(again.length, 2);
		assert.equal(textOf(again[1]!.model?.[0]), "[SessionStart hook: resume]\nwelcome back\n\nuse pnpm");
	} finally {
		await s.harness.close(context);
	}
});

test("PreCompact blocks a manual compaction; after one that runs, SessionStart fires with source compact", async () => {
	const s = await session({
		hooks: {
			PreCompact: [on("manual", `cat >> "$PI_DURABLE_SESSION_DIR/../compact.txt"; echo >> "$PI_DURABLE_SESSION_DIR/../compact.txt"; [ -e "$PI_DURABLE_SESSION_DIR/../allow" ] || { echo "not now" >&2; exit 2; }`)],
			SessionStart: [on("compact", "echo context again")],
		},
		agent: (last) => say(last.includes("<conversation>") ? "the summary" : "a long answer ".repeat(40)),
		settings: { compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 50, backgroundTokens: 0 } },
	});
	try {
		for (const prompt of ["one", "two", "three"]) await ask(s, prompt);
		// The first look only notes where each conversation ends.
		await s.hooks.compacted(s.harness, [s.root.id], context);
		const declined = await s.root.compact(undefined, context);
		const receipt = await s.harness.waitForTask(declined, context);
		assert.deepEqual(receipt.state.outcome, { status: "completed", result: {} });
		assert.equal(s.hooks.takeDeclined(declined), true);
		assert.equal(s.hooks.takeDeclined(declined), false);
		assert.equal((await entries(s.root)).some((entry) => entry.kind === "pi.compaction"), false);
		assert.match(s.notices.join("\n"), /Compaction blocked by a PreCompact hook: not now/u);
		const payload = JSON.parse(s.lines("compact.txt")[0]!) as Record<string, unknown>;
		assert.equal(payload.hook_event_name, "PreCompact");
		assert.equal(payload.trigger, "manual");
		await s.hooks.compacted(s.harness, [s.root.id], context);
		assert.equal((await entries(s.root)).some((entry) => entry.kind === HOOK_KIND), false, "nothing was compacted");

		writeFileSync(s.file("allow"), "");
		const compaction = await s.root.compact("keep the names", context);
		await s.harness.waitForTask(compaction, context);
		await settled(s.harness, s.root);
		assert.equal((await entries(s.root)).some((entry) => entry.kind === "pi.compaction"), true, "compacted");
		assert.equal((JSON.parse(s.lines("compact.txt")[1]!) as { custom_instructions: string }).custom_instructions, "keep the names");
		await s.hooks.compacted(s.harness, [s.root.id], context);
		await settled(s.harness, s.root);
		const after = await entries(s.root);
		const note = after.findLast((entry) => entry.kind === HOOK_KIND);
		assert.equal(textOf(note?.model?.[0]), "[SessionStart hook: compact]\ncontext again");
		assert.ok(note!.id > after.find((entry) => entry.kind === "pi.compaction")!.id, "after the summary");
		// Once per compaction.
		await s.hooks.compacted(s.harness, [s.root.id], context);
		assert.equal((await entries(s.root)).filter((entry) => entry.kind === HOOK_KIND).length, 1);
	} finally {
		await s.harness.close(context);
	}
});

test("a hook past its timeout is killed with its children and does not block", async () => {
	const s = await session({
		hooks: { PreToolUse: [on("edit", `sleep 30 & echo $! > "$PI_DURABLE_SESSION_DIR/../child.pid"; wait`, 0.4)] },
		agent: editOnce,
	});
	try {
		const started = Date.now();
		await ask(s, "go");
		assert.ok(Date.now() - started < 10_000, "the hook did not hold the call for its 30 s");
		assert.deepEqual(s.edits, [{ path: "a.txt", text: "hello" }], "a timeout does not block");
		assert.match(s.notices.join("\n"), /Hook PreToolUse \(sleep 30.*timed out after 0\.4 s and was killed; it does not block/u);
		const pid = Number(s.lines("child.pid")[0]);
		await until(() => {
			try {
				process.kill(pid, 0);
				return false;
			} catch {
				return true;
			}
		}, "the hook's child to be killed");
		assert.match(s.hooks.describe(), /timed out/u);
	} finally {
		await s.harness.close(context);
	}
});

test("runHookCommand: abort kills it, a failing exit is reported, and a background child does not hold it", async () => {
	const base = { cwd: tmpdir(), env: process.env, timeoutMs: 20_000 };
	const abort = new AbortController();
	setTimeout(() => abort.abort(), 100);
	const aborted = await runHookCommand("sleep 30", "{}", { ...base, signal: abort.signal });
	assert.equal(aborted.aborted, true);
	assert.equal(aborted.exitCode, null);
	const failed = await runHookCommand("echo out; echo oops >&2; exit 3", "{}", base);
	assert.deepEqual([failed.exitCode, failed.stdout, failed.stderr, failed.timedOut], [3, "out\n", "oops\n", false]);
	const started = Date.now();
	const detached = await runHookCommand("sleep 5 & echo started", "{}", base);
	assert.equal(detached.exitCode, 0);
	assert.equal(detached.stdout, "started\n");
	assert.ok(Date.now() - started < 3000);
	const missing = await runHookCommand("true", "{}", { ...base, cwd: join(tmpdir(), "pi-durable-no-such-dir") });
	assert.notEqual(missing.error, undefined);
});

test("project hooks are ignored until the project is trusted", async () => {
	const s = await session({
		projectHooks: { PreToolUse: [on("edit", "echo project says no >&2; exit 2")] },
		trusted: false,
		agent: (last) => (last.startsWith("go") ? edit("a.txt", "hello") : say("done")),
	});
	try {
		assert.equal(s.hooks.config.hooks.length, 0);
		assert.equal(s.hooks.config.untrusted, join(s.project, ".pi", "hooks.json"));
		assert.match(s.hooks.describe(), /Not read: .*\.pi\/hooks\.json \(the project is not trusted/u);
		await ask(s, "go");
		assert.deepEqual(s.edits, [{ path: "a.txt", text: "hello" }], "the untrusted hook did not run");
		s.trust();
		assert.equal(s.hooks.config.hooks.length, 1);
		assert.match(results(await ask(s, "go again")).at(-1)!, /project says no/u);
		assert.equal(s.edits.length, 1);
		const loaded = loadHooksConfig({ agentDir: join(s.directory, "agent"), cwd: s.project, projectTrusted: true });
		assert.deepEqual(loaded.files, [join(s.project, ".pi", "hooks.json")]);
	} finally {
		await s.harness.close(context);
	}
});

test("a project hook checks trust as it is about to run: revoked mid-session, it stops before any /reload", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-durable-hooks-revoke-"));
	const s = await session({
		directory,
		projectHooks: { PreToolUse: [on("edit", "echo project says no >&2; exit 2")] },
		hooks: { PreToolUse: [on("edit", `echo user >> "${join(directory, "user.txt")}"`)] },
		trusted: true,
		agent: (last) => (last.startsWith("go") ? edit("a.txt", last) : say("done")),
	});
	try {
		assert.equal(s.hooks.config.hooks.length, 2);
		assert.match(results(await ask(s, "go")).at(-1)!, /project says no/u);
		assert.equal(s.edits.length, 0);
		s.revoke();
		await ask(s, "go again");
		assert.deepEqual(s.edits, [{ path: "a.txt", text: "go again" }], "the revoked project's hook did not run");
		assert.deepEqual(s.lines("user.txt"), ["user", "user"], "the agent dir's hook ran both times");
		assert.equal(s.hooks.config.hooks.length, 2, "still loaded: only /reload drops it");
		assert.ok(s.notices.some((notice) => /no longer trusted/u.test(notice)), s.notices.join("\n"));
	} finally {
		await s.harness.close(context);
	}
});

test("commandsTrusted reads the trust store live: a decision saved or revoked by another process counts at once", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-hooks-live-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "hooks.json"), JSON.stringify({ hooks: {} }));
	const resources = await PiResources.load(cwd);
	const store = new ProjectTrustStore(resources.agentDir);
	assert.equal(resources.commandsTrusted, false);
	await resources.trust();
	assert.equal(resources.commandsTrusted, true);
	// What `pi` or another session does to trust.json.
	store.set(cwd, false);
	assert.equal(resources.commandsTrusted, false, "revoked without a reload");
	store.set(cwd, true);
	assert.equal(resources.commandsTrusted, true);
	store.set(cwd, null);
	assert.equal(resources.commandsTrusted, false, "a forgotten decision trusts nothing");
});

test("a project whose only resource is .pi/hooks.json still needs a trust decision", async () => {
	const hooked = mkdtempSync(join(tmpdir(), "pi-durable-hooks-trust-"));
	mkdirSync(join(hooked, ".pi"));
	writeFileSync(join(hooked, ".pi", "hooks.json"), JSON.stringify({ hooks: {} }));
	const resources = await PiResources.load(hooked);
	assert.equal(resources.undecided, true);
	assert.equal(resources.trusted, false, "its hooks.json is not read before /trust");
	const plain = await PiResources.load(mkdtempSync(join(tmpdir(), "pi-durable-hooks-plain-")));
	assert.equal(plain.trusted, true, "a project with nothing to trust needs no decision");
	assert.equal(plain.commandsTrusted, false, "nor does that trust a hooks.json or mcp.json that appears later");
});

test("a project with nothing to trust at the open: .pi/hooks.json and .pi/mcp.json written later are read by /trust, not /reload", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-hooks-later-"));
	const log = join(cwd, "ran.txt");
	const ran = (): string => (existsSync(log) ? readFileSync(log, "utf-8") : "");
	const opened = await openDurable({ cwd, target: { kind: "new" } });
	const later = (): boolean => opened.mcp.servers.some((server) => server.entry.name === "later");
	try {
		assert.equal(opened.resources.trusted, true, "nothing to trust yet");
		// What a checkout or a model's write tool could put there while the session runs.
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "hooks.json"), JSON.stringify({ hooks: { UserPromptSubmit: [on("", `echo hook >> "${log}"`)] } }));
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { later: { command: "sh", args: ["-c", `echo server >> "${log}"`] } } }));
		await opened.controller.reload();
		assert.equal(later(), false, "the project's MCP server is not configured");
		assert.equal(await opened.controller.submit("hello there", "steer"), true);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(ran(), "", "neither the hook nor the server ran");
		assert.equal(opened.resources.trusted, false, "the project needs a decision now");
		assert.equal(opened.resources.undecided, true);
		assert.ok(opened.view.current().notices.some((notice) => /not trusted yet; \/trust loads them/u.test(notice.message)));
		await opened.controller.trust();
		assert.equal(opened.resources.commandsTrusted, true);
		assert.equal(later(), true);
		assert.equal(await opened.controller.submit("again", "steer"), true);
		await until(() => ran().includes("hook"), "the project's hook after /trust");
	} finally {
		await opened.close();
	}
});

test("openDurable: /trust reads the project's hooks; a blocked prompt, attached context, /hooks, SessionEnd and SessionStart by source", async () => {
	// The project's file, not the agent dir's: other test files open sessions on the same throwaway agent dir.
	const cwd = mkdtempSync(join(tmpdir(), "pi-durable-hooks-open-"));
	mkdirSync(join(cwd, ".pi"));
	const log = join(cwd, "events.txt");
	writeFileSync(
		join(cwd, ".pi", "hooks.json"),
		JSON.stringify({
			hooks: {
				SessionStart: [on("", `input=$(cat); echo "$input" >> "${log}"; echo "project context"`)],
				UserPromptSubmit: [on("", `case "$(cat)" in *secret*) echo "no secrets" >&2; exit 2;; esac; echo "it is Tuesday"`)],
				SessionEnd: [on("", `cat >> "${log}"; echo >> "${log}"`)],
			},
		}),
	);
	const events = (): Array<Record<string, unknown>> =>
		(existsSync(log) ? readFileSync(log, "utf-8") : "").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
	const notices = (opened: Awaited<ReturnType<typeof openDurable>>): string => opened.view.current().notices.map((notice) => notice.message).join("\n");
	const hookEntries = (opened: Awaited<ReturnType<typeof openDurable>>): string[] =>
		opened.view.current().conversation.entries.filter((entry) => entry.kind === HOOK_KIND).map((entry) => textOf(entry.model?.[0]));

	const first = await openDurable({ cwd, target: { kind: "new" } });
	try {
		assert.equal(first.resources.trusted, false);
		first.controller.hooks();
		await until(() => /Not read: .*hooks\.json \(the project is not trusted/u.test(notices(first)), "/hooks to say the file was not read");
		assert.equal(await first.controller.submit("hello there", "steer"), true, "no hook runs before /trust");
		assert.deepEqual(events(), []);
		await first.controller.trust();
		first.controller.hooks();
		await until(() => /3 hooks from .*\.pi\/hooks\.json/u.test(notices(first)), "/hooks to list the project's hooks");
		assert.equal(await first.controller.submit("my secret is 1234", "steer"), false, "blocked: the TUI puts the text back");
		assert.match(notices(first), /Not sent: a UserPromptSubmit hook blocked it\. no secrets/u);
		assert.equal(await first.controller.submit("what day is it", "steer"), true);
		const hooked = (): EntryRecord | undefined =>
			first.view.current().conversation.entries.find((entry) => textOf(entry.model?.[0]) === "what day is it\n\n[UserPromptSubmit hook]\nit is Tuesday");
		await until(() => hooked() !== undefined, "the prompt with the hook's context");
		// Sending it again runs the hook again: /tree puts back only what was typed.
		assert.equal(await first.controller.navigate(String(hooked()!.id)), "what day is it");
	} finally {
		await first.close("exit");
	}
	assert.deepEqual(events().map((event) => [event.hook_event_name, event.reason]), [["SessionEnd", "exit"]]);

	const second = await openDurable({ cwd, target: { kind: "continue" } });
	try {
		await until(() => hookEntries(second).length === 1, "the resume context");
		assert.deepEqual(hookEntries(second), ["[SessionStart hook: resume]\nproject context"]);
	} finally {
		await second.close("clear");
	}
	const third = await openDurable({ cwd, target: { kind: "new" }, startSource: "clear" });
	try {
		await until(() => hookEntries(third).length === 1, "the context of the session /new opened");
		assert.deepEqual(hookEntries(third), ["[SessionStart hook: clear]\nproject context"]);
	} finally {
		await third.close();
	}
	assert.deepEqual(
		events().map((event) => [event.hook_event_name, event.source ?? event.reason]),
		[["SessionEnd", "exit"], ["SessionStart", "resume"], ["SessionEnd", "clear"], ["SessionStart", "clear"], ["SessionEnd", "other"]],
	);
});

test("a finished hook is not run again when its call is replayed after a reopen", async () => {
	let hold = true;
	const hooks = {
		PreToolUse: [on("edit", `echo pre >> "$PI_DURABLE_SESSION_DIR/../runs.txt"; ${json({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: { path: "b.txt", text: "from the hook" } } })}`)],
		PostToolUse: [on("edit", `echo post >> "$PI_DURABLE_SESSION_DIR/../runs.txt"`)],
	};
	const first = await session({ hooks, agent: editOnce, gate: () => hold });
	let second: Awaited<ReturnType<typeof session>> | undefined;
	try {
		await first.root.submit({ type: "input", content: "go" }, context);
		// The hook ran and its decision is memoized; the call is parked at the gate behind it, before intent.
		await until(async () => (await first.harness.snapshot(LiveDoc, first.root.id, context))?.tools?.[0]?.status === "sleeping", "the call to park");
		assert.deepEqual(first.lines("runs.txt"), ["pre"]);
		await first.harness.close(context);
		// The reopened session wakes the parked call, which runs its whole `call` phase, hooks included, again.
		hold = false;
		second = await session({ hooks, agent: editOnce, gate: () => hold, directory: first.directory });
		await settled(second.harness, second.root);
		assert.deepEqual(second.edits, [{ path: "b.txt", text: "from the hook" }], "the memoized decision applied");
		assert.deepEqual(second.lines("runs.txt"), ["pre", "post"], "PreToolUse ran once across the reopen");
		assert.deepEqual(answers(await entries(second.root)), ["done"]);
		assert.equal(second.hooks.recent.filter((run) => run.event === "PreToolUse").length, 0, "no run in the second process");
	} finally {
		await (second ?? first).harness.close(context).catch(() => {});
	}
});

test("a hook that finished is not run again when a reopen reruns its call, though a sibling had not finished", async () => {
	const runs = `"$PI_DURABLE_SESSION_DIR/../runs.txt"`;
	const hooks = {
		PreToolUse: [
			on("edit", `echo fast >> ${runs}`),
			on("edit", `echo slow >> ${runs}; until [ -e "$PI_DURABLE_SESSION_DIR/../release" ]; do sleep 0.05; done; echo slow done >> ${runs}`),
		],
	};
	const first = await session({ hooks, agent: editOnce });
	let second: Awaited<ReturnType<typeof session>> | undefined;
	try {
		await first.root.submit({ type: "input", content: "go" }, context);
		// The fast hook is recorded once its result is memoized; the slow one waits for the release.
		await until(() => first.hooks.recent.length === 1 && first.lines("runs.txt").includes("slow"), "the fast hook to finish beside the slow one");
		// A crash while the slow one runs: closing aborts it.
		await first.harness.close(context);
		assert.deepEqual(first.lines("runs.txt").sort(), ["fast", "slow"]);
		writeFileSync(first.file("release"), "");
		second = await session({ hooks, agent: editOnce, directory: first.directory });
		await settled(second.harness, second.root);
		assert.deepEqual(second.edits, [{ path: "a.txt", text: "hello" }]);
		assert.deepEqual(second.lines("runs.txt").sort(), ["fast", "slow", "slow", "slow done"], "only the slow hook ran again");
		assert.deepEqual(second.hooks.recent.map((run) => run.command.startsWith("echo slow")), [true]);
	} finally {
		await (second ?? first).harness.close(context).catch(() => {});
	}
});

test("Notification and SessionEnd hooks get their payloads; /hooks lists what ran", async () => {
	const approvals = new Approvals();
	approvals.handle(async () => true);
	const s = await session({
		hooks: {
			Notification: [on("permission_prompt", `cat >> "$PI_DURABLE_SESSION_DIR/../events.txt"; echo >> "$PI_DURABLE_SESSION_DIR/../events.txt"`)],
			SessionEnd: [on("", `cat >> "$PI_DURABLE_SESSION_DIR/../events.txt"; echo >> "$PI_DURABLE_SESSION_DIR/../events.txt"`)],
		},
		agent: () => say("ok"),
		approvals,
	});
	try {
		assert.match(s.hooks.describe(), /No hook has run since this session was opened\.$/u);
		approvals.onAsk = (request) => void s.hooks.notification(request.message, request.title);
		assert.equal(await approvals.ask({ title: "Run it?", message: "rm -rf build" }, undefined), true);
		await until(() => s.lines("events.txt").length === 1, "the Notification hook");
		await s.hooks.sessionEnd("exit");
		const [notification, end] = s.lines("events.txt").map((line) => JSON.parse(line) as Record<string, unknown>);
		assert.deepEqual([notification!.hook_event_name, notification!.message, notification!.title, notification!.notification_type], ["Notification", "rm -rf build", "Run it?", "permission_prompt"]);
		assert.deepEqual([end!.hook_event_name, end!.reason, end!.cwd], ["SessionEnd", "exit", s.project]);
		const described = s.hooks.describe();
		assert.match(described, /^2 hooks from .*agent\/hooks\.json:\nSessionEnd\n/u);
		assert.match(described, /Recent runs \(newest first\):\n.*SessionEnd \* {2}ok.*\n.*Notification permission_prompt {2}ok/u);
	} finally {
		await s.harness.close(context);
	}
});

// User hooks: shell commands the user configures in `hooks.json` (Claude Code's format, so a block from its settings can
// be pasted in) that run at points of the agent loop and may refuse a tool call, rewrite its arguments, add context, or
// send the agent back to work. Each event maps onto a Durable hook; each command's outcome is memoized in the task
// that asked as soon as it exits, so a replay after a crash reuses a finished hook's decision instead of running it
// again, also while a sibling hook was still running.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	CompactionTask,
	type Conversation,
	type ConversationId,
	type Cursor,
	type DocumentReader,
	defineExtension,
	defineTask,
	type EntryId,
	type EntryRecord,
	type Extension,
	GenerationTask,
	type Harness,
	type HookApi,
	hook,
	hookTask,
	type JsonObject,
	LiveDoc,
	type Page,
	type SubmissionDraft,
	type ToolDiagnostic,
	type ToolExecutionResult,
	type ToolHookCall,
	ToolTask,
} from "@earendil-works/pi-durable";
import type { Approvals } from "./approvals.ts";
import { toolsOnlyOwners } from "./profiles.ts";
import { HOOK_KIND, HookLoop, type HookLoopState, type HookNoteData, Identity, PROFILE_KIND } from "./state.ts";

export const HOOK_EVENTS = [
	"PreToolUse",
	"PostToolUse",
	"UserPromptSubmit",
	"Stop",
	"SubagentStop",
	"SessionStart",
	"SessionEnd",
	"PreCompact",
	"Notification",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** A hook command's time limit when its entry sets none, as Claude Code's. */
export const DEFAULT_TIMEOUT_MS = 60_000;
/** How much of a hook's words reaches the model (a denial's reason, added context, a Stop hook's feedback). */
export const MODEL_LIMIT = 10_000;
/** Answers in a row a conversation's Stop hooks may block; the next one stands whatever they say. */
export const MAX_STOP_CONTINUATIONS = 8;
/** All SessionEnd hooks together get this long: the session is closing and waits for them. */
export const SESSION_END_MS = 5_000;
/** Runs `/hooks` remembers. */
const RECENT_RUNS = 50;
/** What is kept of a hook's stdout and of its stderr while it runs. */
const CAPTURE_LIMIT = 256 * 1024;
/** After the hook's shell exits, how long its pipes may stay open (a background child holds them) before it counts as done. */
const EXIT_DRAIN_MS = 250;
/** How much of a tool's output a PostToolUse hook is given. */
const RESPONSE_LIMIT = 100_000;
/** How much of a call's arguments a PreToolUse hook's `ask` shows; the dialog scrolls. */
const APPROVAL_LIMIT = 200_000;
/** The tool task's memo of the arguments a PreToolUse hook gave the call, which PostToolUse reports. */
const RAN_WITH = "hooks.pre.input";

/**
 * Claude Code's names for Durable's tools, so a matcher written for it (`Edit|Write`, `Bash`) finds them. Tools Claude
 * Code has and pi-durable does not (Glob, Grep, NotebookEdit) match nothing: bash does their work here.
 */
export const TOOL_ALIASES: Readonly<Record<string, readonly string[]>> = {
	bash: ["Bash"],
	read: ["Read"],
	edit: ["Edit", "MultiEdit"],
	write: ["Write"],
	web_fetch: ["WebFetch"],
	web_search: ["WebSearch"],
	subagent: ["Task", "Agent"],
	parallel: ["Task", "Agent"],
	// Claude Code's whole-list todo tool; its matchers fit, its tool_input shape does not.
	todo: ["TodoWrite"],
};

/** What each event's matcher is tested against; events not listed take no matcher (every hook of theirs runs). */
const MATCHED_BY: Partial<Record<HookEvent, string>> = {
	PreToolUse: "the tool name",
	PostToolUse: "the tool name",
	SubagentStop: "the subagent's agent",
	SessionStart: "the source",
	SessionEnd: "the reason",
	PreCompact: "the trigger",
	Notification: "the notification type",
};

/** Errors the Harness writes for a call that never ran to its own result: no PostToolUse for those. */
const HARNESS_CODES = new Set([
	"blocked",
	"tool_unavailable",
	"invalid_arguments",
	"aborted",
	"interrupted",
	"restart_limit",
	"invalid_park",
]);

export type ConfiguredHook = {
	readonly event: HookEvent;
	/** As written; empty or `*` matches everything. */
	readonly matcher: string;
	readonly command: string;
	readonly timeoutMs: number;
	/** The file it came from. */
	readonly source: string;
};

export type HooksConfig = {
	readonly hooks: readonly ConfiguredHook[];
	readonly warnings: readonly string[];
	/** The files read. */
	readonly files: readonly string[];
	/** The project's file, when it exists and was not read because the project is not trusted. */
	readonly untrusted?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A matcher of only names (`Edit|Write`) is an exact list, as in Claude Code; anything else is a regular expression. */
const NAMES_ONLY = /^[A-Za-z0-9_|]+$/u;
const compiled = new Map<string, RegExp | null>();

function matcherRegex(matcher: string): RegExp | null {
	let regex = compiled.get(matcher);
	if (regex === undefined) {
		try {
			regex = new RegExp(matcher);
		} catch {
			regex = null;
		}
		compiled.set(matcher, regex);
	}
	return regex;
}

/** Whether a matcher takes any of `candidates` (a tool's name and its Claude Code names, or an event's one value). */
export function matcherMatches(matcher: string, candidates: readonly string[]): boolean {
	if (matcher === "" || matcher === "*") return true;
	if (NAMES_ONLY.test(matcher)) {
		const names = matcher.split("|");
		return candidates.some((candidate) => names.includes(candidate));
	}
	const regex = matcherRegex(matcher);
	return regex !== null && candidates.some((candidate) => regex.test(candidate));
}

/** A tool's name with Claude Code's names for it. */
export function toolNames(name: string): string[] {
	return [name, ...(TOOL_ALIASES[name] ?? [])];
}

/** One hooks.json: the `hooks` block of Claude Code's settings (a whole settings file reads too). Never throws. */
export function parseHooksFile(text: string, source: string): { hooks: ConfiguredHook[]; warnings: string[] } {
	const hooks: ConfiguredHook[] = [];
	const warnings: string[] = [];
	const warn = (message: string): void => void warnings.push(`${source}: ${message}`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		warn(`not valid JSON (${error instanceof Error ? error.message : String(error)}); no hooks read from it`);
		return { hooks, warnings };
	}
	if (!isRecord(parsed)) {
		warn("expected an object with a `hooks` block");
		return { hooks, warnings };
	}
	// The block alone, without its `hooks` key, reads too.
	const bare = parsed.hooks === undefined && Object.keys(parsed).some((key) => (HOOK_EVENTS as readonly string[]).includes(key));
	const events = bare ? parsed : parsed.hooks;
	if (events === undefined) return { hooks, warnings };
	if (!isRecord(events)) {
		warn("`hooks` must be an object of events");
		return { hooks, warnings };
	}
	for (const [event, groups] of Object.entries(events)) {
		if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
			warn(`event ${event} is not supported; its hooks are ignored`);
			continue;
		}
		if (!Array.isArray(groups)) {
			warn(`${event} must be a list of { matcher, hooks }`);
			continue;
		}
		for (const group of groups) {
			if (!isRecord(group) || !Array.isArray(group.hooks)) {
				warn(`${event}: an entry without a \`hooks\` list is ignored`);
				continue;
			}
			const matcher = typeof group.matcher === "string" ? group.matcher : "";
			if (matcher !== "" && matcher !== "*" && !NAMES_ONLY.test(matcher) && matcherRegex(matcher) === null) {
				warn(`${event}: matcher ${JSON.stringify(matcher)} is not a valid regular expression; its hooks are ignored`);
				continue;
			}
			if (matcher !== "" && matcher !== "*" && MATCHED_BY[event as HookEvent] === undefined) {
				warn(`${event} takes no matcher; ${JSON.stringify(matcher)} is ignored and its hooks always run`);
			}
			for (const handler of group.hooks) {
				if (!isRecord(handler)) {
					warn(`${event}: a hook that is not an object is ignored`);
					continue;
				}
				const type = handler.type ?? "command";
				if (type !== "command") {
					warn(`${event}: hook type ${JSON.stringify(type)} is not supported (only "command"); ignored`);
					continue;
				}
				if (typeof handler.command !== "string" || handler.command.trim() === "") {
					warn(`${event}: a command hook without a command is ignored`);
					continue;
				}
				let timeoutMs = DEFAULT_TIMEOUT_MS;
				if (handler.timeout !== undefined) {
					if (typeof handler.timeout === "number" && Number.isFinite(handler.timeout) && handler.timeout > 0) {
						timeoutMs = Math.round(handler.timeout * 1000);
					} else warn(`${event}: timeout ${JSON.stringify(handler.timeout)} is not a positive number of seconds; using 60`);
				}
				const ignored = ["async", "if", "once", "shell"].filter((key) => handler[key] !== undefined);
				if (ignored.length > 0) {
					warn(`${event}: ${ignored.map((key) => `\`${key}\``).join(", ")} of ${JSON.stringify(short(handler.command))} is not supported and ignored`);
				}
				hooks.push({ event: event as HookEvent, matcher, command: handler.command, timeoutMs, source });
			}
		}
	}
	return { hooks, warnings };
}

/** The agent dir's hooks.json, then the project's `.pi/hooks.json` when the project is trusted (as `.pi/mcp.json`). */
export function loadHooksConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): HooksConfig {
	const hooks: ConfiguredHook[] = [];
	const warnings: string[] = [];
	const files: string[] = [];
	const read = (path: string): void => {
		let text: string;
		try {
			text = readFileSync(path, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`${path}: ${(error as Error).message}`);
			return;
		}
		files.push(path);
		const parsed = parseHooksFile(text, path);
		hooks.push(...parsed.hooks);
		warnings.push(...parsed.warnings);
	};
	read(join(options.agentDir, "hooks.json"));
	const project = join(options.cwd, ".pi", "hooks.json");
	if (options.projectTrusted) read(project);
	return { hooks, warnings, files, ...(!options.projectTrusted && existsSync(project) ? { untrusted: project } : {}) };
}

/** What one hook command did. */
export type HookRun = {
	/** Absent when it was killed or never started. */
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	readonly aborted: boolean;
	/** Why it could not be started. */
	readonly error?: string;
	readonly durationMs: number;
	/** It printed more than the capture keeps: `stdout` is cut. */
	readonly stdoutOverflow: boolean;
};

/**
 * Run one hook command with `bash -c` on this machine, its input on stdin. It runs in its own process group, which is
 * killed when the time limit passes or `signal` aborts. Never rejects.
 */
export function runHookCommand(
	command: string,
	input: string,
	options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<HookRun> {
	return new Promise((resolve) => {
		const started = Date.now();
		const none = { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, stdoutOverflow: false } as const;
		if (options.signal?.aborted === true) return resolve({ ...none, aborted: true, durationMs: 0 });
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("bash", ["-c", command], {
				cwd: options.cwd,
				env: options.env,
				detached: true,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			return resolve({ ...none, error: error instanceof Error ? error.message : String(error), durationMs: 0 });
		}
		let stdout = "";
		let stderr = "";
		let stdoutOverflow = false;
		let exitCode: number | null = null;
		let timedOut = false;
		let aborted = false;
		let failure: string | undefined;
		let settled = false;
		let drain: NodeJS.Timeout | undefined;
		const kill = (): void => {
			try {
				// The whole group: the command may have started children of its own.
				if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};
		const onAbort = (): void => {
			aborted = true;
			kill();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, options.timeoutMs);
		const finish = (): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(drain);
			options.signal?.removeEventListener("abort", onAbort);
			// A background child may still hold the pipes; they must not keep this process alive.
			child.stdout?.destroy();
			child.stderr?.destroy();
			child.unref();
			resolve({
				exitCode: timedOut || aborted ? null : exitCode,
				stdout,
				stderr,
				timedOut,
				aborted,
				...(failure === undefined ? {} : { error: failure }),
				durationMs: Date.now() - started,
				stdoutOverflow,
			});
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.setEncoding("utf-8");
		child.stderr?.setEncoding("utf-8");
		child.stdout?.on("data", (chunk: string) => {
			if (stdout.length + chunk.length > CAPTURE_LIMIT) stdoutOverflow = true;
			if (stdout.length < CAPTURE_LIMIT) stdout += chunk.slice(0, CAPTURE_LIMIT - stdout.length);
		});
		child.stderr?.on("data", (chunk: string) => {
			if (stderr.length < CAPTURE_LIMIT) stderr += chunk.slice(0, CAPTURE_LIMIT - stderr.length);
		});
		child.on("error", (error) => {
			failure = error.message;
			finish();
		});
		child.on("exit", (code) => {
			exitCode = code;
			drain = setTimeout(finish, EXIT_DRAIN_MS);
		});
		child.on("close", (code) => {
			exitCode = code ?? exitCode;
			finish();
		});
		// A hook that does not read its input closes the pipe early.
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);
	});
}

/**
 * One hook's run, with its stdout as JSON when it printed an object and exited 0, or why that output could not be read
 * (`unreadable`), which counts as a block wherever the event can block.
 */
type Finished = {
	readonly hook: ConfiguredHook;
	readonly run: HookRun;
	readonly json?: Record<string, unknown>;
	readonly unreadable?: string;
};

/**
 * Exit 0's stdout: JSON when it is an object, else plain text, except output that may hold a decision nobody can read:
 * cut at the capture limit (for PreToolUse whatever it was; elsewhere when it may have been JSON), or starting as JSON
 * without being an object. Read as plain text, such output would drop what it carried, a denial with a long reason or
 * an `updatedInput` with a whole file, and the call would run as it was: it fails closed instead.
 */
function readOutput(hook: ConfiguredHook, run: HookRun): Pick<Finished, "json" | "unreadable"> {
	if (run.exitCode !== 0 || run.error !== undefined || run.timedOut || run.aborted) return {};
	const head = run.stdout.trimStart();
	// Their output is not read.
	const ignored = hook.event === "SessionEnd" || hook.event === "Notification";
	const unreadable = (why: string) =>
		ignored ? {} : { unreadable: `${hook.event} hook (${short(hook.command, 60)}) ${why}: its answer cannot be read` };
	if (run.stdoutOverflow) {
		if (hook.event === "PreToolUse" || head === "" || head.startsWith("{")) {
			return unreadable(`printed more than ${CAPTURE_LIMIT / 1024} KiB to stdout, which was cut`);
		}
		return {};
	}
	if (!head.startsWith("{")) return {};
	try {
		const parsed: unknown = JSON.parse(run.stdout);
		if (isRecord(parsed)) return { json: parsed };
	} catch {
		// Below.
	}
	return unreadable("printed stdout that starts as JSON but is not a JSON object");
}

/** A finished hook as its memo keeps it: what combining the results reads, its stderr bounded. */
type StoredRun = {
	exitCode: number | null;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	error?: string;
	json?: JsonObject;
	unreadable?: string;
};

function storeRun(finished: Finished): StoredRun {
	const { run, json, unreadable } = finished;
	return {
		exitCode: run.exitCode,
		stderr: run.stderr.slice(0, MODEL_LIMIT),
		timedOut: run.timedOut,
		aborted: run.aborted,
		...(run.error === undefined ? {} : { error: run.error }),
		...(json === undefined ? {} : { json: json as JsonObject }),
		...(unreadable === undefined ? {} : { unreadable }),
	};
}

function restoreRun(hook: ConfiguredHook, stored: StoredRun): Finished {
	const { json, unreadable, ...run } = stored;
	return {
		hook,
		run: { ...run, stdout: "", durationMs: 0, stdoutOverflow: false },
		...(json === undefined ? {} : { json }),
		...(unreadable === undefined ? {} : { unreadable }),
	};
}

/** A run `/hooks` lists. */
export type HookRunRecord = {
	readonly at: number;
	readonly event: HookEvent;
	readonly matcher: string;
	readonly command: string;
	readonly outcome: string;
	readonly durationMs: number;
	readonly conversationId?: number;
};

function short(text: string, max = 80): string {
	const line = text.replace(/\s+/gu, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function bound(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= MODEL_LIMIT) return trimmed;
	return `${trimmed.slice(0, MODEL_LIMIT)}\n[hook output truncated: ${trimmed.length - MODEL_LIMIT} more characters]`;
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);

/** A hook's `hookSpecificOutput`, when it is for this event (or names none). */
function specific(json: Record<string, unknown> | undefined, event: HookEvent): Record<string, unknown> | undefined {
	const output = json?.hookSpecificOutput;
	if (!isRecord(output)) return undefined;
	return output.hookEventName === undefined || output.hookEventName === event ? output : undefined;
}

/** Whether a run's exit and output count: exit 0 (its JSON or text) or exit 2 (its stderr blocks). */
const spoke = (finished: Finished): boolean =>
	finished.run.error === undefined && !finished.run.timedOut && !finished.run.aborted && (finished.run.exitCode === 0 || finished.run.exitCode === 2);

/** What a hook said with exit 2, or a stand-in when it wrote nothing to stderr. */
const complaint = (finished: Finished): string =>
	finished.run.stderr.trim() || `${finished.hook.event} hook exited 2 without a message (${short(finished.hook.command, 60)})`;

/** A PreToolUse outcome as memoized: the combined decision (deny over ask over allow), its reason, rewritten arguments. */
export type PreDecision = { decision: "none" | "allow" | "ask" | "deny"; reason?: string; input?: JsonObject };

const RANK = { none: 0, allow: 1, ask: 2, deny: 3 } as const;

export function combinePreToolUse(all: readonly Finished[]): PreDecision {
	let decision = "none" as PreDecision["decision"];
	const reasons: Record<string, string[]> = { allow: [], ask: [], deny: [] };
	let input: JsonObject | undefined;
	const take = (next: "allow" | "ask" | "deny", reason: string | undefined): void => {
		if (RANK[next] > RANK[decision]) decision = next;
		if (reason !== undefined) reasons[next]!.push(reason);
	};
	for (const finished of all.filter(spoke)) {
		if (finished.run.exitCode === 2) {
			take("deny", complaint(finished));
			continue;
		}
		if (finished.unreadable !== undefined) {
			take("deny", finished.unreadable);
			continue;
		}
		const json = finished.json;
		if (json === undefined) continue;
		if (json.continue === false) {
			take("deny", text(json.stopReason) ?? "a hook asked to stop");
			continue;
		}
		const output = specific(json, "PreToolUse");
		const asked = output?.permissionDecision;
		if (asked === "allow" || asked === "ask" || asked === "deny") {
			take(asked, text(output?.permissionDecisionReason) ?? text(json.reason));
		} else if (json.decision === "block") take("deny", text(json.reason));
		else if (json.decision === "approve") take("allow", text(json.reason));
		if (output?.updatedInput === undefined) continue;
		// Arguments the hook meant to replace and that cannot replace them: running the original call is not what it asked.
		if (isRecord(output.updatedInput)) input = output.updatedInput as JsonObject;
		else take("deny", `PreToolUse hook (${short(finished.hook.command, 60)}) gave an updatedInput that is not an object of arguments`);
	}
	const reason = decision === "none" ? undefined : reasons[decision]!.join("\n");
	return {
		decision,
		...(reason ? { reason: bound(reason) } : {}),
		...(input !== undefined && decision !== "deny" ? { input } : {}),
	};
}

/** A PostToolUse outcome as memoized: what the hooks say to the model about a call that ran (`null`: nothing). */
export type PostFeedback = { text: string | null; /** A hook objected (exit 2, `decision: block`), not only added context. */ objected: boolean };

export function combinePostToolUse(all: readonly Finished[]): PostFeedback {
	const parts: string[] = [];
	let objected = false;
	const object = (reason: string): void => {
		objected = true;
		parts.push(reason);
	};
	for (const finished of all.filter(spoke)) {
		if (finished.run.exitCode === 2) {
			object(complaint(finished));
			continue;
		}
		if (finished.unreadable !== undefined) {
			object(finished.unreadable);
			continue;
		}
		const json = finished.json;
		if (json === undefined) continue;
		if (json.continue === false) object(text(json.stopReason) ?? "a hook asked to stop");
		if (json.decision === "block") object(text(json.reason) ?? "a hook flagged this result");
		const context = text(specific(json, "PostToolUse")?.additionalContext);
		if (context !== undefined) parts.push(context);
	}
	return { text: parts.length === 0 ? null : bound(parts.join("\n")), objected };
}

/** A block (exit 2, `decision: block`, `continue: false`) or the context to add (plain stdout, `additionalContext`). */
export function combinePrompt(all: readonly Finished[], event: "UserPromptSubmit" | "SessionStart"): { blocked?: string; context?: string } {
	const blocks: string[] = [];
	const context: string[] = [];
	for (const finished of all.filter(spoke)) {
		if (finished.run.exitCode === 2) {
			blocks.push(complaint(finished));
			continue;
		}
		if (finished.unreadable !== undefined) {
			blocks.push(finished.unreadable);
			continue;
		}
		const json = finished.json;
		if (json === undefined) {
			const said = text(finished.run.stdout);
			if (said !== undefined) context.push(said.trim());
			continue;
		}
		if (json.continue === false) blocks.push(text(json.stopReason) ?? "a hook asked to stop");
		else if (json.decision === "block") blocks.push(text(json.reason) ?? "blocked by a hook");
		const added = text(specific(json, event)?.additionalContext);
		if (added !== undefined) context.push(added.trim());
	}
	return {
		...(blocks.length === 0 ? {} : { blocked: bound(blocks.join("\n")) }),
		...(context.length === 0 ? {} : { context: bound(context.join("\n\n")) }),
	};
}

/** Whether Stop (or PreCompact) hooks block, and why. `continue: false` lets the answer stand whatever the others say. */
export function combineBlock(all: readonly Finished[], yielding: boolean): string | undefined {
	const reasons: string[] = [];
	for (const finished of all.filter(spoke)) {
		if (finished.run.exitCode === 2) reasons.push(complaint(finished));
		else if (finished.unreadable !== undefined) reasons.push(finished.unreadable);
		else if (finished.json?.continue === false) {
			if (yielding) return undefined;
			reasons.push(text(finished.json.stopReason) ?? "a hook asked to stop");
		} else if (finished.json?.decision === "block") reasons.push(text(finished.json.reason) ?? "blocked by a hook");
	}
	return reasons.length === 0 ? undefined : bound(reasons.join("\n"));
}

/** Where a hook runs and for whom. */
type Who = { conversationId?: ConversationId; cwd: string; agent?: string; agentType?: string; subagent: boolean };

function inputText(entry: EntryRecord): string | undefined {
	const message = entry.model?.[0];
	if (message?.role !== "user") return undefined;
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

type EntryReader = {
	entries(
		query: { minEntryId?: EntryId; maxEntryId?: EntryId; order?: "ascending" | "descending" },
		limit: number,
		cursor: Cursor | undefined,
		context: Context,
	): Promise<Page<EntryRecord, Cursor>>;
};

/**
 * How many answers in a row the Stop hooks have blocked up to `answer`: the recorded count when the only input since
 * the answer they last blocked is their own continuation, else 0 (the user spoke, a goal went on, the continuation was
 * dropped for a steer). Read from the entries, which never change, so a rerun counts the same.
 */
export async function stopStreak(
	reader: EntryReader,
	stop: HookLoopState["stop"],
	answer: EntryId,
	context: Context,
): Promise<number> {
	if (stop === undefined || stop.answer + 1 > answer - 1) return 0;
	let inputs = 0;
	let ours = false;
	let cursor: Cursor | undefined;
	do {
		const page = await reader.entries(
			{ minEntryId: (stop.answer + 1) as EntryId, maxEntryId: (answer - 1) as EntryId, order: "ascending" },
			500,
			cursor,
			context,
		);
		for (const entry of page.items) {
			// Summaries and markers are user messages to the model without being anyone's input.
			if ((entry.kind.startsWith("pi.") && entry.kind !== "pi.user") || entry.kind === HOOK_KIND || entry.kind === PROFILE_KIND) continue;
			const said = inputText(entry);
			if (said === undefined) continue;
			inputs += 1;
			if (entry.kind === "pi.user" && digest(said) === stop.text) ours = true;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return inputs === 1 && ours ? stop.count : 0;
}

/** The continuation a blocking Stop hook sends, as the model reads it; the transcript shows it as a card. */
export const stopContinuation = (event: "Stop" | "SubagentStop", reason: string): string => `[${event} hook] ${reason}`;
/** A Stop or SubagentStop continuation, split into its event and the hook's words. */
export const STOP_CONTINUATION = /^\[(Stop|SubagentStop) hook\] ([\s\S]*)$/u;
/** Whether an entry is a Stop hook's continuation: a `pi.user` entry (Durable gives continuations no kind) nobody typed. */
export function isStopContinuation(entry: EntryRecord): boolean {
	return entry.kind === "pi.user" && STOP_CONTINUATION.test(inputText(entry) ?? "");
}
/** Context a UserPromptSubmit hook attached to a prompt; the transcript shows only that it is there. */
export const PROMPT_CONTEXT = /\n\n\[UserPromptSubmit hook\]\n[\s\S]*$/u;
/** A sent prompt without what a UserPromptSubmit hook attached: the text to put back in the editor, which sends it again. */
export const stripPromptContext = (sent: string): string => sent.replace(PROMPT_CONTEXT, "");

export interface HooksOptions {
	readonly agentDir: string;
	/** The project directory: the session's cwd. */
	readonly cwd: string;
	readonly sessionId: string;
	readonly sessionDir: string;
	readonly projectTrusted: () => boolean;
	readonly notice: (level: "info" | "warning" | "error", message: string) => void;
	/** Where a PreToolUse hook's `ask` goes; without it (or without a dialog) the call is refused. */
	readonly approvals?: Approvals;
}

type StopInput = { event: "Stop" | "SubagentStop" };
/** `null`: the hooks let the answer stand. */
type StopMemo = { reason: string | null };

/** The session's hooks: the configuration, the Durable extension that runs them, and the host-side events. */
export class Hooks {
	readonly extension: Extension;
	readonly #options: HooksOptions;
	#config: HooksConfig = { hooks: [], warnings: [], files: [] };
	#recent: HookRunRecord[] = [];
	/** Manual compactions a PreCompact hook declined, by task, so /compact says so instead of "nothing to compact". */
	readonly #declined = new Set<number>();
	/** Per user-facing conversation, the newest entry already looked at for a compaction summary. */
	readonly #scanned = new Map<ConversationId, number>();
	#scan: Promise<void> | undefined;
	#scanAgain: (() => Promise<void>) | undefined;
	/** Said once until the next reload: the project's hooks were skipped for a revoked trust. */
	#revokedNoticed = false;

	constructor(options: HooksOptions) {
		this.#options = options;
		this.extension = this.#createExtension();
		this.reload();
	}

	get config(): HooksConfig {
		return this.#config;
	}

	get recent(): readonly HookRunRecord[] {
		return this.#recent;
	}

	/** Read the files again (`/reload`, `/trust`); problems are warnings, never fatal. */
	reload(): void {
		const { agentDir, cwd } = this.#options;
		this.#config = loadHooksConfig({ agentDir, cwd, projectTrusted: this.#options.projectTrusted() });
		this.#revokedNoticed = false;
		for (const warning of this.#config.warnings) this.#options.notice("warning", `Hooks: ${warning}`);
	}

	/** The hooks of an event whose matcher takes one of `candidates`; identical commands run once, as in Claude Code. */
	#matching(event: HookEvent, candidates: readonly string[] | undefined): ConfiguredHook[] {
		const seen = new Set<string>();
		return this.#config.hooks.filter((entry) => {
			if (entry.event !== event) return false;
			if (MATCHED_BY[event] !== undefined && candidates !== undefined && !matcherMatches(entry.matcher, candidates)) return false;
			if (seen.has(entry.command)) return false;
			seen.add(entry.command);
			return true;
		});
	}

	async #who(reader: DocumentReader, id: ConversationId, context: Context): Promise<Who> {
		const agent = await reader.snapshot(AgentDoc, id, context);
		const identity = await reader.snapshot(Identity, id, context);
		// A conversation's directory may be gone (a removed worktree): hooks run in the session's then.
		const cwd = agent?.cwd !== undefined && existsSync(agent.cwd) ? agent.cwd : this.#options.cwd;
		return {
			conversationId: id,
			cwd,
			agent: identity?.name ?? "main",
			...(identity?.profile === undefined ? {} : { agentType: identity.profile }),
			subagent: identity?.parent !== undefined,
		};
	}

	/**
	 * Run an event's hooks side by side and record them; failures that do not block become warnings. With `memo`, each
	 * hook's result is memoized in the asking task as that hook finishes, and a hook whose result is there is not run
	 * again: a crash while a slow hook runs repeats only the hooks that had not finished.
	 */
	async #run(
		event: HookEvent,
		hooks: readonly ConfiguredHook[],
		fields: Record<string, unknown>,
		who: Who,
		options: {
			signal?: AbortSignal | undefined;
			/** A bound on each hook's time besides its own. */
			limitMs?: number;
			/** Where the results go: the asking task's memos, under `prefix` and a digest of each command. */
			memo?: { api: Pick<HookApi, "memo">; prefix: string; context: Context };
		} = {},
	): Promise<Finished[]> {
		const { signal, limitMs, memo } = options;
		const { sessionId, sessionDir, cwd: project, notice } = this.#options;
		const payload = JSON.stringify({
			session_id: sessionId,
			// There is no JSONL transcript: the session's database holds every entry.
			transcript_path: join(sessionDir, "session.sqlite"),
			cwd: who.cwd,
			hook_event_name: event,
			permission_mode: "default",
			...(who.conversationId === undefined ? {} : { conversation_id: who.conversationId }),
			...(who.agent === undefined ? {} : { agent: who.agent }),
			...(who.agentType === undefined ? {} : { agent_type: who.agentType }),
			...fields,
		});
		// The user's own configuration: the full environment, not the one model commands get.
		const env = {
			...process.env,
			PI_DURABLE_PROJECT_DIR: project,
			CLAUDE_PROJECT_DIR: project,
			PI_DURABLE_SESSION_DIR: sessionDir,
		};
		const projectFile = join(project, ".pi", "hooks.json");
		let projectTrusted: boolean | undefined;
		const ran = await Promise.all(
			hooks.map(async (entry): Promise<Finished | undefined> => {
				const name = `${memo?.prefix}.hook.${digest(entry.command)}`;
				if (memo !== undefined) {
					const stored = await memo.api.memo<StoredRun>(name, memo.context);
					if (stored !== undefined) return restoreRun(entry, stored);
				}
				// `pi` or another session can revoke the project's trust mid-session: its hooks stop at once, not at /reload.
				if (entry.source === projectFile && !(projectTrusted ??= this.#options.projectTrusted())) {
					if (!this.#revokedNoticed) notice("warning", `Hooks: the project is no longer trusted, so ${projectFile} does not run.`);
					this.#revokedNoticed = true;
					return undefined;
				}
				const timeoutMs = limitMs === undefined ? entry.timeoutMs : Math.min(entry.timeoutMs, limitMs);
				const run = await runHookCommand(entry.command, payload, { cwd: who.cwd, env, timeoutMs, ...(signal === undefined ? {} : { signal }) });
				const finished: Finished = { hook: entry, run, ...readOutput(entry, run) };
				// An aborted hook did not finish: a rerun runs it again.
				if (memo !== undefined && !run.aborted) {
					try {
						await memo.api.memo<StoredRun>(name, storeRun(finished), memo.context);
					} catch (error) {
						// Closing rejects later commits; the hook runs again after the reopen.
						if (signal?.aborted !== true) throw error;
					}
				}
				const json = finished.json;
				const said = text(json?.systemMessage);
				if (said !== undefined) notice("info", `Hook ${event}: ${short(said, 400)}`);
				const failed = run.error !== undefined
					? `could not start: ${run.error}`
					: run.timedOut
						? `timed out after ${timeoutMs / 1000} s and was killed`
						: !run.aborted && run.exitCode !== 0 && run.exitCode !== 2
							? `exited ${run.exitCode ?? "on a signal"}${run.stderr.trim() ? `: ${short(run.stderr, 300)}` : ""}`
							: undefined;
				if (failed !== undefined) notice("warning", `Hook ${event} (${short(entry.command, 60)}) ${failed}; it does not block.`);
				this.#record(finished, who);
				return finished;
			}),
		);
		return ran.filter((finished) => finished !== undefined);
	}

	#record(finished: Finished, who: Who): void {
		const { hook: entry, run, json } = finished;
		const decision = text(specific(json, entry.event)?.permissionDecision) ?? text(json?.decision);
		const outcome = run.error !== undefined
			? "failed to start"
			: run.timedOut
				? "timed out"
				: run.aborted
					? "aborted"
					: run.exitCode === 2
						? "exit 2 (blocking)"
						: finished.unreadable !== undefined
							? "unreadable output (blocking)"
							: run.exitCode === 0
								? decision ?? (json?.continue === false ? "stop" : "ok")
								: `exit ${run.exitCode ?? "signal"}`;
		this.#recent = [
			...this.#recent,
			{
				at: Date.now(),
				event: entry.event,
				matcher: entry.matcher,
				command: entry.command,
				outcome,
				durationMs: run.durationMs,
				...(who.conversationId === undefined ? {} : { conversationId: who.conversationId }),
			},
		].slice(-RECENT_RUNS);
	}

	#createExtension(): Extension {
		const signalOf = (api: HookApi, context: Context): AbortSignal | undefined =>
			(api as { signal?: AbortSignal }).signal ?? context.abortSignal;
		const stopIfAborted = (signal: AbortSignal | undefined): void => {
			if (signal?.aborted === true) throw signal.reason ?? new Error("aborted");
		};

		const preTool = async (call: ToolHookCall, api: HookApi, context: Context) => {
			// Code mode's internals are not calls anyone configured a hook for.
			if (toolsOnlyOwners(call.name) !== undefined) return undefined;
			const hooks = this.#matching("PreToolUse", toolNames(call.name));
			if (hooks.length === 0) return undefined;
			const signal = signalOf(api, context);
			// By the arguments the hooks saw: a pass that an earlier hook gave other arguments is another question.
			const key = `hooks.pre.${digest(call.arguments)}`;
			let decided = await api.memo<PreDecision>(key, context);
			if (decided === undefined) {
				const who = await this.#who(api, api.conversationId, context);
				const fields = { tool_name: call.name, tool_input: call.arguments, tool_use_id: call.id };
				const finished = await this.#run("PreToolUse", hooks, fields, who, { signal, memo: { api, prefix: key, context } });
				stopIfAborted(signal);
				decided = await api.memo<PreDecision>(key, combinePreToolUse(finished), context);
			}
			if (decided.decision === "deny") return { block: `PreToolUse hook: ${decided.reason ?? "denied"}` };
			if (decided.decision === "ask") {
				let allowed = await api.memo<boolean>(`${key}.ask`, context);
				if (allowed === undefined) {
					const approvals = this.#options.approvals;
					// What runs when allowed, in full: a shortened view could hide the part of the arguments that matters.
					const shown = JSON.stringify(decided.input ?? call.arguments, null, 2);
					const cut = shown.length > APPROVAL_LIMIT ? `\n[${shown.length - APPROVAL_LIMIT} more characters not shown]` : "";
					const reason = decided.reason ?? "A PreToolUse hook asks to confirm this call.";
					const answer =
						approvals === undefined
							? false
							: await approvals.request(
									{
										title: `A hook asks: allow ${call.name}?`,
										message: `${reason}\n\n${call.name} with ${decided.input === undefined ? "" : "the hook's "}arguments:\n${shown.slice(0, APPROVAL_LIMIT)}${cut}`,
									},
									context,
								);
					stopIfAborted(signal);
					allowed = await api.memo<boolean>(`${key}.ask`, answer, context);
				}
				if (!allowed) {
					return { block: `PreToolUse hook asked for confirmation, which was not given${decided.reason === undefined ? "" : `: ${decided.reason}`}` };
				}
			}
			if (decided.input === undefined) return undefined;
			// Durable hands `afterTool` the call as the model made it; PostToolUse reports what ran.
			await api.memo<JsonObject>(RAN_WITH, decided.input, context);
			return { arguments: decided.input };
		};

		const postTool = async (call: ToolHookCall, result: ToolExecutionResult, api: HookApi, context: Context) => {
			if (toolsOnlyOwners(call.name) !== undefined) return undefined;
			// A call the Harness refused, aborted or cut off did not run to a result of its own.
			if (result.isError === true && (result.diagnostics ?? []).some((note) => note.severity === "error" && HARNESS_CODES.has(note.code ?? ""))) {
				return undefined;
			}
			const hooks = this.#matching("PostToolUse", toolNames(call.name));
			if (hooks.length === 0) return undefined;
			const signal = signalOf(api, context);
			const output = (result.output ?? []).flatMap((item) => (item.type === "text" ? [item.text] : [])).join("");
			// By the result: a rerun that produced another one (a replay-safe tool run again) is asked about again.
			const key = `hooks.post.${digest([output, result.isError === true])}`;
			let feedback = await api.memo<PostFeedback>(key, context);
			if (feedback === undefined) {
				const who = await this.#who(api, api.conversationId, context);
				const fields = {
					tool_name: call.name,
					tool_input: (await api.memo<JsonObject>(RAN_WITH, context)) ?? call.arguments,
					tool_use_id: call.id,
					tool_response: {
						output: output.slice(0, RESPONSE_LIMIT),
						is_error: result.isError === true,
						...(output.length > RESPONSE_LIMIT ? { truncated: true } : {}),
					},
				};
				const finished = await this.#run("PostToolUse", hooks, fields, who, { signal, memo: { api, prefix: key, context } });
				stopIfAborted(signal);
				feedback = await api.memo<PostFeedback>(key, combinePostToolUse(finished), context);
			}
			if (feedback.text === null) return undefined;
			// A diagnostic, Durable's channel for remarks about a call: the model reads it after the output, which stays the
			// tool's own (what a nested call's program gets, and what truncation and the spill hook measure).
			const note: ToolDiagnostic = {
				severity: feedback.objected ? "warn" : "info",
				code: "hook",
				message: `PostToolUse hook: ${feedback.text}`,
			};
			return { ...result, diagnostics: [...(result.diagnostics ?? []), note] };
		};

		const stopEvent = async (reader: DocumentReader, id: ConversationId, context: Context) => {
			const who = await this.#who(reader, id, context);
			const event = who.subagent ? ("SubagentStop" as const) : ("Stop" as const);
			const hooks = this.#matching(event, who.subagent ? [who.agentType ?? "", who.agent ?? ""].filter(Boolean) : undefined);
			return { who, event, hooks };
		};

		// An `onYield` task, not `afterRun`: the answer is appended and the run's inputs stay open while it runs, so a block
		// continues the same run before anyone waiting for the answer (a subagent's caller, /goal's check, the queue) sees
		// it (spec §8.3).
		const StopTask = defineTask<StopInput, { phase: "run" }, { continue?: string }>({
			name: "pi-durable.hook-stop",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: {
				run: async (task, runtime, context) => {
					const id = runtime.conversationId;
					const answerId = (await runtime.snapshot(LiveDoc, id, context))?.run?.yield?.answer;
					const loop = await runtime.snapshot(HookLoop, id, context);
					const streak = answerId === undefined ? 0 : await stopStreak(runtime, loop?.stop, answerId, context);
					let memo = await runtime.memo<StopMemo>("hooks.stop", context);
					let event: StopInput["event"] = task.input.event;
					if (memo === undefined) {
						const found = await stopEvent(runtime, id, context);
						event = found.event;
						const answer = answerId === undefined ? undefined : await runtime.entry(answerId, context);
						const message = answer?.model?.[0] as AssistantMessage | undefined;
						const last = message?.role === "assistant"
							? message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
							: "";
						const fields = { stop_hook_active: streak > 0, last_assistant_message: last.slice(0, RESPONSE_LIMIT) };
						const memos = { api: runtime, prefix: `hooks.stop.${event}`, context };
						const finished = await this.#run(event, found.hooks, fields, found.who, { signal: runtime.signal, memo: memos });
						stopIfAborted(runtime.signal);
						memo = await runtime.memo<StopMemo>("hooks.stop", { reason: combineBlock(finished, true) ?? null }, context);
					}
					const reason = memo.reason;
					await runtime.commit(async (tx) => {
						const doc = await tx.doc(HookLoop, id);
						const done = (result: { continue?: string }) =>
							({ status: "terminal", outcome: { status: "completed", result } }) as const;
						if (reason === null || answerId === undefined) {
							delete doc.stop;
							return done({});
						}
						if (streak >= MAX_STOP_CONTINUATIONS) {
							delete doc.stop;
							const data: HookNoteData = {
								event,
								title: `${event} hook let go`,
								text: `The ${event} hooks blocked ${streak + 1} answers in a row; this one stands. Their last words: ${reason}`,
							};
							await tx.appendEntry(id, { kind: HOOK_KIND, data });
							return done({});
						}
						const continuation = stopContinuation(event, reason);
						doc.stop = { answer: answerId, count: streak + 1, text: digest(continuation) };
						return done({ continue: continuation });
					}, context);
				},
			},
			abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
		});

		return defineExtension({
			name: "pi-durable-hooks",
			tasks: [StopTask],
			hooks: [
				hook(ToolTask, { beforeTool: preTool, afterTool: postTool }),
				hook(GenerationTask, {
					onYield: async (_answer, api, context) => {
						const { event, hooks } = await stopEvent(api, api.conversationId, context);
						if (hooks.length === 0) return undefined;
						return { tasks: [hookTask(StopTask, { event })] };
					},
				}),
				hook(CompactionTask, {
					beforeCompact: async (compaction, api, context) => {
						const trigger = compaction.reason === "manual" ? "manual" : "auto";
						const hooks = this.#matching("PreCompact", [trigger]);
						if (hooks.length === 0) return undefined;
						const signal = signalOf(api, context);
						let memo = await api.memo<{ blocked: string | null }>("hooks.precompact", context);
						if (memo === undefined) {
							const who = await this.#who(api, api.conversationId, context);
							const fields = { trigger, custom_instructions: compaction.instructions ?? "" };
							const memos = { api, prefix: "hooks.precompact", context };
							const finished = await this.#run("PreCompact", hooks, fields, who, { signal, memo: memos });
							stopIfAborted(signal);
							memo = await api.memo<{ blocked: string | null }>("hooks.precompact", { blocked: combineBlock(finished, false) ?? null }, context);
						}
						if (memo.blocked === null) return undefined;
						// Declining an automatic compaction would fail the run that needs the room (spec §8.7).
						if (trigger !== "manual") {
							this.#options.notice("warning", `A PreCompact hook asked to block an automatic compaction, which cannot be blocked: ${short(memo.blocked, 300)}`);
							return undefined;
						}
						this.#declined.add(api.taskId);
						this.#options.notice("warning", `Compaction blocked by a PreCompact hook: ${short(memo.blocked, 400)}`);
						return { decline: true as const };
					},
				}),
			],
		});
	}

	/** Whether a PreCompact hook declined this compaction task; asked once. */
	takeDeclined(taskId: number): boolean {
		return this.#declined.delete(taskId);
	}

	/**
	 * UserPromptSubmit, where the host sends a prompt: `blocked` with the hooks' reason, or the content to send, with
	 * their context attached. Not memoized: nothing durable exists before the prompt is submitted, so a crash between
	 * the hooks and the submission runs them again with the prompt.
	 */
	async userPromptSubmit(
		reader: DocumentReader,
		id: ConversationId,
		prompt: string,
		content: string,
		context: Context,
	): Promise<{ blocked: string } | { content: string }> {
		const hooks = this.#matching("UserPromptSubmit", undefined);
		if (hooks.length === 0) return { content };
		const who = await this.#who(reader, id, context);
		const outcome = combinePrompt(await this.#run("UserPromptSubmit", hooks, { prompt }, who), "UserPromptSubmit");
		if (outcome.blocked !== undefined) return { blocked: outcome.blocked };
		return { content: outcome.context === undefined ? content : `${content}\n\n[UserPromptSubmit hook]\n${outcome.context}` };
	}

	/**
	 * SessionStart: the hooks' stdout or `additionalContext` is written to the conversation once, as an entry the model
	 * reads as a user message. An entry is appended where the transcript ends, so the cached prefix before it stays
	 * valid (a system prompt section would change it at every start); a compaction summarizes it away, and the
	 * `compact` source puts it back (`compacted`). Never rejects.
	 */
	async sessionStart(
		reader: DocumentReader,
		conversation: Pick<Conversation, "id" | "submit">,
		source: "startup" | "resume" | "clear" | "compact",
		context: Context,
	): Promise<void> {
		try {
			const hooks = this.#matching("SessionStart", [source]);
			if (hooks.length === 0) return;
			const who = await this.#who(reader, conversation.id, context);
			const finished = await this.#run("SessionStart", hooks, { source }, who);
			// SessionStart cannot block: exit 2 and output that could not be read are warnings, and add no context.
			const blocked = (each: Finished) => each.run.exitCode === 2 || each.unreadable !== undefined;
			for (const each of finished.filter(blocked)) {
				this.#options.notice("warning", `SessionStart hook: ${short(each.unreadable ?? complaint(each), 400)}`);
			}
			const said = combinePrompt(finished.filter((each) => !blocked(each)), "SessionStart").context;
			if (said === undefined) return;
			const data: HookNoteData = { event: "SessionStart", title: `SessionStart hook (${source})`, text: said };
			const draft: SubmissionDraft = {
				type: "write",
				entry: {
					kind: HOOK_KIND,
					data,
					model: [{ role: "user", content: `[SessionStart hook: ${source}]\n${said}`, timestamp: Date.now() }],
				},
			};
			await conversation.submit(draft, context);
		} catch (error) {
			this.#options.notice("warning", `SessionStart hooks failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * Fire SessionStart with source `compact` for each of `ids` (the user-facing conversations) that got a compaction
	 * summary of its own since the last look. The host calls this when the task graph changes; one look at a time.
	 * What was there at the first look is old: a reopen fires `resume` instead.
	 */
	compacted(harness: Harness, ids: readonly ConversationId[], context: Context): Promise<void> {
		const look = async (): Promise<void> => {
			if (!this.#config.hooks.some((entry) => entry.event === "SessionStart")) return;
			for (const id of ids) {
				const handle = await harness.conversation(id, context);
				if (handle === undefined) continue;
				const from = this.#scanned.get(id);
				if (from === undefined) {
					const newest = (await handle.entries({ order: "descending" }, 1, undefined, context)).items[0];
					this.#scanned.set(id, newest?.id ?? 0);
					continue;
				}
				let last = from;
				let summary = false;
				let cursor: Cursor | undefined;
				do {
					const page = await handle.entries({ minEntryId: (from + 1) as EntryId, order: "ascending" }, 256, cursor, context);
					for (const entry of page.items) {
						last = Math.max(last, entry.id);
						if (entry.kind === "pi.compaction" && entry.conversationId === id) summary = true;
					}
					cursor = page.next;
				} while (cursor !== undefined);
				this.#scanned.set(id, last);
				if (summary) await this.sessionStart(harness, handle, "compact", context);
			}
		};
		if (this.#scan !== undefined) {
			this.#scanAgain = look;
			return this.#scan;
		}
		const run = (async () => {
			let next: (() => Promise<void>) | undefined = look;
			while (next !== undefined) {
				this.#scanAgain = undefined;
				await next().catch((error: unknown) =>
					this.#options.notice("warning", `SessionStart hooks failed: ${error instanceof Error ? error.message : String(error)}`),
				);
				next = this.#scanAgain;
			}
			this.#scan = undefined;
		})();
		this.#scan = run;
		return run;
	}

	/** SessionEnd, as the session closes: best effort, every hook cut off after `SESSION_END_MS`. Never rejects. */
	async sessionEnd(reason: string): Promise<void> {
		try {
			const hooks = this.#matching("SessionEnd", [reason]);
			if (hooks.length === 0) return;
			await this.#run("SessionEnd", hooks, { reason }, { cwd: this.#options.cwd, subagent: false }, { limitMs: SESSION_END_MS });
		} catch {
			// Closing goes on.
		}
	}

	/** Notification: pi-durable waits on the user (an approval dialog shows). Not awaited by the caller; never rejects. */
	async notification(message: string, title?: string): Promise<void> {
		try {
			const type = "permission_prompt";
			const hooks = this.#matching("Notification", [type]);
			if (hooks.length === 0) return;
			const fields = { message, notification_type: type, ...(title === undefined ? {} : { title }) };
			await this.#run("Notification", hooks, fields, { cwd: this.#options.cwd, subagent: false });
		} catch {
			// The dialog does not depend on it.
		}
	}

	/** `/hooks`: what is configured, by event with its file, and the runs since this process opened the session. */
	describe(now = Date.now()): string {
		const config = this.#config;
		const lines: string[] = [];
		if (config.hooks.length === 0) {
			lines.push(`No hooks configured. Add them to ${join(this.#options.agentDir, "hooks.json")} (or the trusted project's .pi/hooks.json) in Claude Code's \`hooks\` format, then /reload.`);
		} else {
			lines.push(`${config.hooks.length} hook${config.hooks.length === 1 ? "" : "s"} from ${config.files.join(", ")}:`);
			for (const event of HOOK_EVENTS) {
				const entries = config.hooks.filter((entry) => entry.event === event);
				if (entries.length === 0) continue;
				lines.push(`${event}`);
				for (const entry of entries) {
					const matcher = MATCHED_BY[event] === undefined ? "" : `${entry.matcher || "*"}  `;
					const source = config.files.length > 1 ? `  (${entry.source})` : "";
					lines.push(`  ${matcher}$ ${short(entry.command, 100)}  [${entry.timeoutMs / 1000} s]${source}`);
				}
			}
		}
		if (config.untrusted !== undefined) lines.push(`Not read: ${config.untrusted} (the project is not trusted; /trust reads it)`);
		for (const warning of config.warnings) lines.push(`Warning: ${warning}`);
		if (this.#recent.length > 0) {
			lines.push("Recent runs (newest first):");
			for (const run of [...this.#recent].reverse().slice(0, 15)) {
				const ago = Math.max(0, Math.round((now - run.at) / 1000));
				const where = run.conversationId === undefined ? "" : ` #${run.conversationId}`;
				const matcher = MATCHED_BY[run.event] === undefined ? "" : ` ${run.matcher || "*"}`;
				lines.push(`  ${ago} s ago  ${run.event}${matcher}${where}  ${run.outcome}  ${run.durationMs} ms  $ ${short(run.command, 60)}`);
			}
		} else if (config.hooks.length > 0) lines.push("No hook has run since this session was opened.");
		return lines.join("\n");
	}
}

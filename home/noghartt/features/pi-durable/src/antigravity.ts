// The Pi `antigravity` extension (home/noghartt/features/pi-next/extensions/antigravity) as a Durable extension:
// same tool name, parameters, agy invocation and result text. Keep the two in step; see docs/extensions.md.

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type Extension, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { Approvals } from "./approvals.ts";
import { localEnvCwd } from "./sandbox-env.ts";
import { withGitDefaults } from "./shell-env.ts";

export const DEFAULT_MODEL = "gemini-4-neon-high";

type Step = { tool: string; target?: string; state: string; error?: string };

export type Details = {
	model: string;
	cwd: string;
	allowWrites: boolean;
	conversationId?: string;
	status?: string;
	steps: Step[];
	denied: string[];
	notes: string[];
	durationSeconds?: number;
	tokens?: { input: number; output: number; thinking: number; cacheRead: number };
};

/** Pi's `promptSnippet` and `promptGuidelines` for the tool, rendered by ./prompt.ts. */
export const antigravitySystemPromptContribution = {
	snippet: "Delegate a self-contained task to an Antigravity (agy) sub-agent on Gemini/Claude models",
	guidelines: [
		"Use antigravity only when the user asks for Antigravity/agy/Gemini, or wants a second opinion from another model; do not use antigravity for routine work you can do directly.",
		"Set allowWrites on antigravity only when the user explicitly wants agy to modify files.",
	],
};

function agyBinary(): string {
	// A stand-in agy for scripted tests of the tools and swarm members.
	if (process.env.PI_DURABLE_AGY) return process.env.PI_DURABLE_AGY;
	const local = join(homedir(), ".local/bin/agy");
	return existsSync(local) ? local : "agy";
}

// agy tool parameters use PascalCase keys that vary per tool; show the most telling one.
function stepTarget(params: Record<string, unknown> | undefined): string | undefined {
	if (!params) return undefined;
	for (const key of ["CommandLine", "Path", "AbsolutePath", "DirectoryPath", "SearchPath", "Query", "Url"]) {
		const value = params[key];
		if (typeof value === "string" && value) return value.length > 120 ? `${value.slice(0, 117)}...` : value;
	}
	return undefined;
}

export function toUsage(tokens: Details["tokens"]): Usage | undefined {
	if (!tokens) return undefined;
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	return {
		input: tokens.input,
		output: tokens.output + tokens.thinking,
		cacheRead: tokens.cacheRead,
		cacheWrite: 0,
		reasoning: tokens.thinking,
		totalTokens: tokens.input + tokens.output + tokens.thinking + tokens.cacheRead,
		// Billed against the Antigravity subscription, not a Pi provider.
		cost: zero,
	};
}

function stepLine(s: Step): string {
	const mark = s.state === "DONE" ? "✓" : s.state === "ERROR" ? "✗" : "…";
	const err = s.error ? ` — ${s.error.split("\n")[0]}` : "";
	return `${mark} ${s.tool}${s.target ? ` ${s.target}` : ""}${err}`;
}

const stepLog = (steps: Step[]): string => steps.map(stepLine).join("\n");

export type AgyRun = {
	readonly task: string;
	readonly model: string;
	readonly cwd: string;
	readonly conversationId?: string;
	readonly allowWrites: boolean;
};

/** Where a run's progress goes: a tool call's output and details, or nowhere for a swarm member's run. */
export type AgySink = Pick<ToolExecutionApi, "output" | "details">;

export type AgyOutcome = {
	/** agy's final answer, empty when it gave none. */
	readonly answer: string;
	readonly details: Details;
	readonly failed: boolean;
	readonly exitCode: number | null;
};

/** A running agy: the leader of its own process group, and the program it was started as. */
export type AgyProcess = { pid: number; binary: string };

/** How long agy's process group gets between SIGTERM and SIGKILL. */
const AGY_GRACE_MS = 3000;

/** Whether a process of the group `pid` leads is still there (unreaped zombies count). Not ours to signal: not there. */
function groupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch {
		// Gone already.
	}
}

/** SIGTERM to agy's whole process group, then SIGKILL to what is left of it after the grace; resolves once it is gone. */
async function stopGroup(pid: number): Promise<void> {
	signalGroup(pid, "SIGTERM");
	const deadline = Date.now() + AGY_GRACE_MS;
	while (groupAlive(pid) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
	if (!groupAlive(pid)) return;
	signalGroup(pid, "SIGKILL");
	for (let attempt = 0; attempt < 40 && groupAlive(pid); attempt++) await new Promise((done) => setTimeout(done, 50));
}

/**
 * Stop an agy run that outlived the pi-durable process that started it (a crash, a kill -9: nothing signalled it), before
 * its run is reported stopped. Its group is only signalled while it can still be that run: a live leader must be the agy
 * binary, since its pid may have been reused by an unrelated program once the whole group was gone. A group whose leader
 * exited but whose members live on is still agy's: a pid is not handed out again while a process group of that id exists.
 */
export async function stopOrphanedAgy(agy: AgyProcess | undefined): Promise<void> {
	if (agy === undefined || !Number.isInteger(agy.pid) || agy.pid <= 1 || !groupAlive(agy.pid)) return;
	const command = await promisify(execFile)("ps", ["-o", "command=", "-p", String(agy.pid)]).then(
		({ stdout }) => stdout.trim(),
		() => "",
	);
	// Its program, or a script's interpreter and then its path.
	const words = command.split(/\s+/u).slice(0, 2);
	if (command !== "" && !words.some((word) => word === agy.binary || basename(word) === basename(agy.binary))) return;
	await stopGroup(agy.pid);
}

/**
 * One agy run, cancelled by `context.abortSignal`: streams its steps into `sink` and returns what it answered.
 *
 * agy leads a process group of its own, and a stop signals the whole group: agy's own children (a shell command, a
 * build it started) would otherwise outlive it. `onSpawn` gets the process to record (a background run memoizes it, so
 * a reopen after a crash can stop the group, `stopOrphanedAgy`); the run waits for the record before it returns.
 */
export async function execAgy(
	run: AgyRun,
	sink: AgySink,
	context: Context,
	onSpawn?: (agy: AgyProcess) => Promise<unknown>,
): Promise<AgyOutcome> {
	const { model, cwd, allowWrites } = run;
	const args = ["--output-format", "stream-json", "--model", model];
	if (run.conversationId) args.push("--conversation", run.conversationId);
	if (allowWrites) args.push("--dangerously-skip-permissions");
	// -p must come last: agy treats the token after it as the prompt.
	args.push("-p", run.task);

	const details: Details = { model, cwd, allowWrites, steps: [], denied: [], notes: [] };
	let response = "";
	let streamed = "";
	const stepsByIndex = new Map<number, Step>();
	// Durable keeps details and output in SQLite; commits run one after another, never blocking the stream.
	let saving = Promise.resolve();
	const save = () => {
		const snapshot = JSON.parse(JSON.stringify(details)) as Details;
		saving = saving.then(() => sink.details(snapshot, context)).catch(() => {});
	};

	const handleLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let event: any;
		try {
			event = JSON.parse(trimmed);
		} catch {
			details.notes.push(trimmed);
			return;
		}
		if (event.event === "init") {
			details.conversationId = event.conversation_id;
			save();
		} else if (event.event === "step_update") {
			const u = event.step_update ?? {};
			if (u.step_type === "agent_response" && typeof u.text_delta === "string") streamed += u.text_delta;
			if (u.step_type !== "tool") return;
			let step = stepsByIndex.get(u.step_index);
			if (!step) {
				step = { tool: u.tool_name ?? "tool", state: u.state };
				stepsByIndex.set(u.step_index, step);
				details.steps.push(step);
			}
			const finished = step.state !== u.state && (u.state === "DONE" || u.state === "ERROR");
			step.state = u.state;
			step.target ??= stepTarget(u.tool_info?.parameters);
			if (u.tool_info?.error?.message) step.error = u.tool_info.error.message;
			// Running output is append-only here, so the live log gains a line per finished step.
			if (finished) sink.output(`${stepLine(step)}\n`);
		} else if (event.event === "result") {
			const r = event.result ?? {};
			details.conversationId = r.conversation_id ?? details.conversationId;
			details.status = r.status;
			details.durationSeconds = r.duration_seconds;
			response = r.response ?? "";
			details.denied = (r.denied_actions ?? []).map((d: any) => d.display_name ?? d.action);
			const u = r.usage ?? {};
			details.tokens = {
				input: u.input_tokens ?? 0,
				output: u.output_tokens ?? 0,
				thinking: u.thinking_tokens ?? 0,
				cacheRead: u.cache_read_tokens ?? 0,
			};
		}
	};

	const signal = context.abortSignal;
	let recorded: Promise<unknown> | undefined;
	const exit = await new Promise<{ code: number | null; error?: Error }>((done) => {
		// agy signs in from its own files and keys, so it keeps pi-durable's environment; it works in subagent worktrees that
		// share one object store, so its git gets the same defaults as the agents' commands (no auto gc, no pagers).
		const binary = agyBinary();
		// `detached`: its own process group, which a stop signals as a whole. Its pipes stay referenced: the run waits on them.
		const proc = spawn(binary, args, { cwd, env: withGitDefaults(process.env), stdio: ["ignore", "pipe", "pipe"], detached: true });
		if (proc.pid !== undefined && onSpawn !== undefined) recorded = onSpawn({ pid: proc.pid, binary }).catch(() => undefined);
		let buffer = "";
		let stderr = "";
		const onAbort = () => {
			const pid = proc.pid;
			if (pid === undefined) return;
			signalGroup(pid, "SIGTERM");
			setTimeout(() => groupAlive(pid) && signalGroup(pid, "SIGKILL"), AGY_GRACE_MS).unref();
		};
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) handleLine(line);
		});
		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		proc.on("error", (error) => done({ code: null, error }));
		proc.on("close", (code) => {
			signal?.removeEventListener("abort", onAbort);
			if (buffer) handleLine(buffer);
			if (stderr.trim()) details.notes.push(...stderr.trim().split("\n").slice(-20));
			done({ code });
		});
	});
	await saving;
	await recorded;

	if (exit.error) throw new Error(`Failed to start agy: ${exit.error.message}`);
	if (signal?.aborted) throw new Error("Antigravity run was cancelled.");

	const failed = exit.code !== 0 || (details.status !== undefined && details.status !== "SUCCESS");
	return { answer: (response || streamed).trim(), details, failed, exitCode: exit.code };
}

/**
 * What a finished agy run says: its answer, the steps it took, what headless mode denied, its notes, and a status line.
 * The tool's result and a background Antigravity subagent's report (`src/agy-background.ts`) alike.
 */
export function agyResultText(run: Pick<AgyRun, "model" | "allowWrites">, outcome: AgyOutcome): string {
	const { model, allowWrites } = run;
	const { answer, details, exitCode } = outcome;
	const parts: string[] = [];
	parts.push(answer || "(agy produced no final answer)");
	if (details.steps.length) parts.push(`--- agy steps ---\n${stepLog(details.steps)}`);
	if (details.denied.length) {
		parts.push(
			`--- denied (headless mode cannot prompt) ---\n${details.denied.join(", ")}` +
				(allowWrites ? "" : "\nRe-run with allowWrites only if the user wants agy to make changes."),
		);
	}
	if (details.notes.length) parts.push(`--- agy notes ---\n${details.notes.join("\n")}`);
	parts.push(
		`[agy model=${model} status=${details.status ?? `exit ${exitCode}`} conversationId=${details.conversationId ?? "?"}]`,
	);
	return parts.join("\n\n");
}

/** One agy run as a tool call: streams its steps into the call's output and details, and returns the tool result. */
async function runAgy(run: AgyRun, api: ToolExecutionApi, context: Context) {
	const outcome = await execAgy(run, api, context);
	const { details, failed } = outcome;
	const usage = toUsage(details.tokens);
	// The Harness applies the default head limits to the output, as Pi's truncateHead did.
	return {
		output: [{ type: "text" as const, text: agyResultText(run, outcome) }],
		details,
		isError: failed,
		...(usage === undefined ? {} : { usage }),
	};
}

/** Name of the tools-only tool behind agents with `runner: antigravity`. */
export const AGY_SUBAGENT_TOOL = "antigravity-subagent";

/**
 * `allowWrites` asks through `approvals`, which the TUI answers; without it the call is refused. The tools-only
 * `antigravity-subagent` never asks: the subagent tool calls it for an agent the user wrote, whose `allowWrites`
 * is that consent; the model is never offered it, and no other caller (a code mode script) may run it
 * (`src/capabilities.ts`).
 */
export function createAntigravity(approvals: Approvals): Extension {
	return defineExtension({
		name: "antigravity",
		tools: [
			defineTool({
				name: "antigravity",
				description:
					"Delegate a self-contained task to the Antigravity CLI agent (`agy`), which runs its own agent loop " +
					"with its own tools (file reading, search, shell, web search, browser) on Google's Antigravity models. " +
					"Returns its final answer and a log of the tools it used. By default it cannot write files. " +
					`Model IDs (default ${DEFAULT_MODEL}): gemini-4-{neon,hydrogen}-{low,medium,high,xhigh}, ` +
					"gemini-4-carbon-{low,medium,high}, " +
					"claude-opus-5-5-{low,medium,high}, claude-sonnet-5-5-{low,medium,high}. " +
					"The agent starts with no knowledge of this conversation: give it full context in `task`. " +
					"Pass `conversationId` from a previous result to continue that agy conversation.",
				parameters: obj({
					task: str({ description: "Complete, self-contained instructions for the agy agent" }),
					model: opt(str({ description: `agy model ID (default ${DEFAULT_MODEL})` })),
					cwd: opt(str({ description: "Workspace directory for agy (default: current directory)" })),
					conversationId: opt(str({ description: "Continue a previous agy conversation by ID" })),
					allowWrites: opt(
						bool({ description: "Let agy write files and run any command (asks the user first)" }),
					),
				}),
				// Default `unsafe`: an agy run a crash cut off is reported as interrupted, not started again. Its
				// conversation ID is already in the details, so the model can continue it.

				async execute(params, api, context) {
					const baseCwd = localEnvCwd(api.env) ?? (await api.agent(context)).cwd ?? process.cwd();
					const model = params.model?.trim() || DEFAULT_MODEL;
					const cwd = params.cwd ? resolve(baseCwd, params.cwd.replace(/^@/, "")) : baseCwd;
					const allowWrites = params.allowWrites === true;

					if (allowWrites) {
						if (!approvals.available)
							throw new Error("allowWrites needs interactive approval, which is unavailable here.");
						const ok = await approvals.request(
							{
								title: "Antigravity: allow writes?",
								message: `agy (${model}) will run with --dangerously-skip-permissions in ${cwd}.`,
							},
							context,
						);
						if (!ok)
							throw new Error(
								"User declined to let agy write files. Retry without allowWrites or ask the user.",
							);
					}
					return runAgy(
						{
							task: params.task,
							model,
							cwd,
							allowWrites,
							...(params.conversationId ? { conversationId: params.conversationId } : {}),
						},
						api,
						context,
					);
				},
			}),
			defineTool({
				name: AGY_SUBAGENT_TOOL,
				description: "An Antigravity subagent run for an agent with runner antigravity; called by the subagent tool.",
				callers: ["tools"],
				parameters: obj({
					task: str(),
					model: opt(str()),
					cwd: str(),
					allowWrites: opt(bool()),
				}),
				execute: (params, api, context) =>
					runAgy(
						{
							task: params.task,
							model: params.model?.trim() || DEFAULT_MODEL,
							cwd: params.cwd,
							allowWrites: params.allowWrites === true,
						},
						api,
						context,
					),
			}),
		],
	});
}

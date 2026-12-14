// `pi-durable evals`: an opt-in behaviour suite for prompt, tool, skill and agent changes. Each scenario sends the system
// prompt and tool declarations a new main conversation would send (`src/prompt-capture.ts`) with one user message to a
// real model, once per repetition, and grades the first assistant turn's tool calls (`src/prompt-eval-scenarios.ts`);
// no tool runs. Results are JSON files to compare across changes. It costs money: never run in a build or the tests.
// See docs/pi-durable.md, "Prompt evals".

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AssistantMessage, Context, Message, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { ModelRuntime } from "#pi/index.js";
import { type Captured, type CapturedRequest, capturePrompts, withPrompt } from "./prompt-capture.ts";
import {
	type CallRecord,
	type Check,
	parseAgents,
	parseSkills,
	SCENARIOS,
	type Scenario,
	type ScenarioContext,
	type Turn,
} from "./prompt-eval-scenarios.ts";
import { PiResources } from "./resources.ts";
import { leaveRex, requestStats, resolveModelArg, type SizeRow } from "./prompt-stats.ts";

export const EVALS_USAGE = `Usage: pi-durable evals run [--model <provider/id>] [--thinking <level>] [--reps <n>] [--only <id,...>]
                           [--cwd <dir>] [--concurrency <n>] [--mcp[=<seconds>]] [--no-rex] [--out <file>]
                           [--dry-run]
       pi-durable evals list
       pi-durable evals compare [<before.json> <after.json>]

Behaviour evals for prompt, tool, skill and agent changes: each scenario sends the system prompt and tools a new
main conversation in <dir> (default: here) would send, plus one user message, to a real model and grades the
first assistant turn's tool calls; no tool runs. It calls the model reps x scenarios times and costs money.

  run        Run the scenarios; results go to $XDG_STATE_HOME/pi-durable/evals/<timestamp>.json
             (~/.local/state without XDG_STATE_HOME), or --out
    --model        Default: the newest configured Anthropic Sonnet
    --thinking     off | minimal | low | medium | high | xhigh (default: pi's defaultThinkingLevel, else medium)
    --reps         Runs per scenario (default 1); models are not deterministic, so 3 shows what is stable
    --only         Only these scenario IDs (evals list)
    --concurrency  Requests at once (default 4)
    --dry-run      Build the prompt and say which scenarios would run; no model call
  list       The scenarios and what each measures
  compare    What flipped between two result files (default: the two newest)`;

/** The directory runs are written to. */
export function evalsDir(env: NodeJS.ProcessEnv = process.env): string {
	const state = env.XDG_STATE_HOME?.trim() ? env.XDG_STATE_HOME : join(homedir(), ".local", "state");
	return join(state, "pi-durable", "evals");
}

export interface RunResult {
	readonly pass: boolean;
	readonly checks: readonly Check[];
	readonly calls: readonly CallRecord[];
	readonly text: string;
	readonly stopReason: string;
	readonly usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
	readonly error?: string;
	/** Assistant turns graded (scenarios with `turns` answer calls with canned results). */
	readonly turns?: number;
	readonly ms: number;
}

export interface ScenarioResult {
	readonly id: string;
	readonly behaviour: string;
	readonly prompt: string;
	readonly skipped?: string;
	readonly runs: readonly RunResult[];
	readonly passed: number;
}

export interface EvalResults {
	readonly version: 1;
	readonly startedAt: string;
	readonly finishedAt: string;
	readonly model: ModelRef;
	readonly thinking: string;
	readonly reps: number;
	readonly cwd: string;
	/** The cwd's commit. */
	readonly git?: { commit: string; dirty: boolean };
	/** pi-durable's own source: which prompt code ran (a checkout run by scripts/run-checkout.sh names its commit). */
	readonly source: string;
	readonly sourceGit?: { commit: string; dirty: boolean };
	readonly prompt: {
		readonly sha256: string;
		readonly sections: readonly SizeRow[];
		readonly systemChars: number;
		readonly toolChars: number;
		readonly tools: readonly string[];
		readonly rex: boolean;
		readonly mcp: readonly string[];
	};
	readonly scenarios: readonly ScenarioResult[];
	readonly summary: {
		readonly passed: number;
		readonly runs: number;
		readonly percent: number;
		readonly skipped: number;
		readonly errors: number;
		readonly inputTokens: number;
		readonly outputTokens: number;
		readonly cost: number;
	};
}

/** What a call of a multi-turn scenario gets back when the scenario has no canned result for it. */
export const NOT_RUN = "(not run: this is an eval, and the call's output is not available)";

/** The tool calls and text of an assistant message. */
export function turnOf(message: AssistantMessage): Turn {
	const calls: CallRecord[] = [];
	let text = "";
	for (const block of message.content) {
		if (block.type === "text") text += block.text;
		if (block.type === "toolCall") calls.push({ name: block.name, arguments: (block.arguments ?? {}) as Record<string, unknown> });
	}
	return { text, calls, stopReason: message.stopReason };
}

export function scenarioContext(request: CapturedRequest, cwd: string): ScenarioContext {
	const section = (key: string) => request.sections.find((s) => s.key === key)?.text;
	return {
		cwd,
		skills: parseSkills(section("skills")),
		agents: parseAgents(section("agents")),
		tools: request.tools.map((tool) => tool.name),
	};
}

export interface RunEvalsOptions {
	readonly captured: Pick<Captured, "cwd" | "main" | "mcp">;
	/** Where requests go: pi's model runtime behind the account pool, or a fake in tests. */
	readonly models: Models;
	readonly model: ModelRef;
	readonly thinking: ModelThinkingLevel | "off";
	readonly reps: number;
	readonly scenarios?: readonly Scenario[];
	readonly concurrency?: number;
	readonly source?: string;
	readonly sourceGit?: { commit: string; dirty: boolean };
	readonly git?: { commit: string; dirty: boolean };
	readonly rex?: boolean;
	readonly onRun?: (scenario: Scenario, rep: number, result: RunResult) => void;
	readonly now?: () => Date;
}

/** One request per scenario and repetition; a failed request is a failed run with its error, never a thrown run. */
export async function runEvals(options: RunEvalsOptions): Promise<EvalResults> {
	const now = options.now ?? (() => new Date());
	const startedAt = now().toISOString();
	const scenarios = options.scenarios ?? SCENARIOS;
	const request = options.captured.main;
	const context = scenarioContext(request, options.captured.cwd);
	const model = options.models.getModel(options.model.provider, options.model.modelId);
	if (model === undefined) throw new Error(`no model ${options.model.provider}/${options.model.modelId}`);
	const streamOptions: Record<string, unknown> = { ...request.options };
	delete streamOptions.reasoning;
	// The Harness's telemetry belongs to the capture's own generation task, ended by now: a request carrying it fails.
	delete streamOptions.telemetry;
	for (const [key, value] of Object.entries(streamOptions)) if (typeof value === "function") delete streamOptions[key];
	if (options.thinking !== "off") streamOptions.reasoning = options.thinking;

	const runnable = scenarios.map((scenario) => ({ scenario, skipped: scenario.requires?.(context) }));
	const jobs = runnable.flatMap(({ scenario, skipped }) =>
		skipped === undefined ? Array.from({ length: options.reps }, (_, rep) => ({ scenario, rep })) : [],
	);
	const results = new Map<string, RunResult[]>();
	const send = async (body: Context): Promise<AssistantMessage> => {
		const stream =
			request.method === "stream"
				? options.models.stream(model, body, streamOptions as never)
				: options.models.streamSimple(model, body, streamOptions);
		return stream.result();
	};
	const runOne = async (scenario: Scenario): Promise<RunResult> => {
		const started = Date.now();
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		const calls: CallRecord[] = [];
		let text = "";
		let stopReason = "error";
		try {
			let body = withPrompt(request.context, scenario.prompt);
			const turns = Math.max(1, scenario.turns ?? 1);
			for (let index = 0; index < turns; index++) {
				const message = await send(body);
				usage.input += message.usage?.input ?? 0;
				usage.output += message.usage?.output ?? 0;
				usage.cacheRead += message.usage?.cacheRead ?? 0;
				usage.cacheWrite += message.usage?.cacheWrite ?? 0;
				usage.cost += message.usage?.cost?.total ?? 0;
				const turn = turnOf(message);
				calls.push(...turn.calls);
				text += (text.length > 0 && turn.text.length > 0 ? "\n" : "") + turn.text;
				stopReason = message.stopReason;
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					return { pass: false, checks: [], calls, text, stopReason, usage, error: message.errorMessage ?? message.stopReason, turns: index + 1, ms: Date.now() - started };
				}
				const toolCalls = message.content.filter((block) => block.type === "toolCall");
				if (index === turns - 1 || toolCalls.length === 0) {
					const checks = scenario.grade({ text, calls, stopReason }, context);
					return { pass: checks.every((c) => c.pass), checks, calls, text, stopReason, usage, turns: index + 1, ms: Date.now() - started };
				}
				// A scenario that grades more than the first turn answers its calls with its own canned results; nothing runs.
				const results: Message[] = toolCalls.map((call) => ({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: scenario.stub?.({ name: call.name, arguments: call.arguments as Record<string, unknown> }) ?? NOT_RUN }],
					isError: false,
					timestamp: Date.now(),
				}));
				body = { ...body, messages: [...body.messages, message, ...results] };
			}
			throw new Error("unreachable");
		} catch (error) {
			return {
				pass: false,
				checks: [],
				calls,
				text,
				stopReason,
				usage,
				error: error instanceof Error ? error.message : String(error),
				ms: Date.now() - started,
			};
		}
	};
	let next = 0;
	const worker = async () => {
		while (next < jobs.length) {
			const job = jobs[next++]!;
			const result = await runOne(job.scenario);
			const list = results.get(job.scenario.id) ?? [];
			list[job.rep] = result;
			results.set(job.scenario.id, list);
			options.onRun?.(job.scenario, job.rep, result);
		}
	};
	// One request alone first: every request shares the system prompt and tools, so the rest read the provider's prompt
	// cache it writes instead of each writing its own.
	if (jobs.length > 1) {
		const first = jobs.shift()!;
		const result = await runOne(first.scenario);
		results.set(first.scenario.id, [result]);
		options.onRun?.(first.scenario, first.rep, result);
	}
	await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, jobs.length)) }, worker));

	const scenarioResults: ScenarioResult[] = runnable.map(({ scenario, skipped }) => {
		const runs = results.get(scenario.id) ?? [];
		return {
			id: scenario.id,
			behaviour: scenario.behaviour,
			prompt: scenario.prompt,
			...(skipped === undefined ? {} : { skipped }),
			runs,
			passed: runs.filter((run) => run.pass).length,
		};
	});
	const runs = scenarioResults.flatMap((s) => s.runs);
	const passed = runs.filter((run) => run.pass).length;
	const stats = requestStats(request);
	const tokens = (run: RunResult) => (run.usage === undefined ? 0 : run.usage.input + run.usage.cacheRead + run.usage.cacheWrite);
	return {
		version: 1,
		startedAt,
		finishedAt: now().toISOString(),
		model: options.model,
		thinking: options.thinking,
		reps: options.reps,
		cwd: options.captured.cwd,
		...(options.git === undefined ? {} : { git: options.git }),
		source: options.source ?? import.meta.dirname,
		...(options.sourceGit === undefined ? {} : { sourceGit: options.sourceGit }),
		prompt: {
			sha256: createHash("sha256")
				.update(request.systemPrompt)
				.update(JSON.stringify(request.tools))
				.digest("hex"),
			sections: stats.sections,
			systemChars: stats.systemPrompt.chars,
			toolChars: stats.toolDeclarations.chars,
			tools: request.tools.map((tool) => tool.name),
			rex: options.rex ?? false,
			mcp: options.captured.mcp.servers,
		},
		scenarios: scenarioResults,
		summary: {
			passed,
			runs: runs.length,
			percent: runs.length === 0 ? 0 : Math.round((passed / runs.length) * 1000) / 10,
			skipped: scenarioResults.filter((s) => s.skipped !== undefined).length,
			errors: runs.filter((run) => run.error !== undefined).length,
			inputTokens: runs.reduce((sum, run) => sum + tokens(run), 0),
			outputTokens: runs.reduce((sum, run) => sum + (run.usage?.output ?? 0), 0),
			cost: Math.round(runs.reduce((sum, run) => sum + (run.usage?.cost ?? 0), 0) * 10000) / 10000,
		},
	};
}

const number = (value: number): string => value.toLocaleString("en-US");

/** Which prompt code ran: the source checkout's commit when known. */
const sourceOf = (results: EvalResults): string =>
	results.sourceGit === undefined ? results.source : `${results.sourceGit.commit.slice(0, 9)}${results.sourceGit.dirty ? "+dirty" : ""}`;

/** A run's input tokens as the provider counted them, cached ones included. */
const inputTokens = (run: RunResult): number =>
	run.usage === undefined ? 0 : run.usage.input + run.usage.cacheRead + run.usage.cacheWrite;

export function formatResults(results: EvalResults, file?: string): string {
	const width = Math.max(...results.scenarios.map((s) => s.id.length), 8);
	const lines = [
		`pi-durable evals: ${results.model.provider}/${results.model.modelId}, thinking ${results.thinking}, ${results.reps} rep(s), in ${results.cwd}, source ${sourceOf(results)}`,
		`prompt: ${number(results.prompt.systemChars)} chars system + ${number(results.prompt.toolChars)} chars tools (${results.prompt.tools.length}), sha256 ${results.prompt.sha256.slice(0, 12)}${results.prompt.rex ? ", with the Rex section" : ""}${results.prompt.mcp.length > 0 ? `, MCP ${results.prompt.mcp.join(", ")}` : ""}`,
		"",
	];
	for (const scenario of results.scenarios) {
		if (scenario.skipped !== undefined) {
			lines.push(`${"SKIP".padEnd(5)} ${scenario.id.padEnd(width)}  ${scenario.skipped}`);
			continue;
		}
		const total = scenario.runs.length;
		const state = scenario.passed === total ? "PASS" : scenario.passed === 0 ? "FAIL" : "MIXED";
		const tokens = scenario.runs.map(inputTokens);
		const mean = tokens.length === 0 ? 0 : Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length);
		lines.push(`${state.padEnd(5)} ${scenario.id.padEnd(width)}  ${scenario.passed}/${total}  ${number(mean)} input tokens/run`);
		for (const [index, run] of scenario.runs.entries()) {
			if (run.pass) continue;
			const why = run.error ?? run.checks.filter((c) => !c.pass).map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ""}`).join("; ");
			lines.push(`${" ".repeat(6 + width)}  run ${index + 1}: ${why.slice(0, 300)}`);
		}
	}
	const s = results.summary;
	lines.push(
		"",
		`overall: ${s.passed}/${s.runs} runs passed (${s.percent}%)${s.skipped > 0 ? `, ${s.skipped} skipped` : ""}${s.errors > 0 ? `, ${s.errors} request errors` : ""}`,
		`tokens: ${number(s.inputTokens)} input, ${number(s.outputTokens)} output; cost $${s.cost.toFixed(4)} (as pi-ai prices it; subscriptions are not billed per token)`,
		...(file === undefined ? [] : [`results: ${file}`]),
	);
	return lines.join("\n");
}

export interface Flip {
	readonly id: string;
	readonly before?: string;
	readonly after?: string;
	readonly direction: "better" | "worse" | "same" | "new" | "gone";
}

const rate = (scenario: ScenarioResult | undefined): number | undefined =>
	scenario === undefined || scenario.skipped !== undefined || scenario.runs.length === 0
		? undefined
		: scenario.passed / scenario.runs.length;
const shown = (scenario: ScenarioResult | undefined): string =>
	scenario === undefined ? "absent" : scenario.skipped !== undefined ? "skipped" : `${scenario.passed}/${scenario.runs.length}`;

/** Per scenario, how its pass rate moved between two runs. */
export function compareResults(before: EvalResults, after: EvalResults): Flip[] {
	const ids = [...new Set([...before.scenarios.map((s) => s.id), ...after.scenarios.map((s) => s.id)])];
	return ids.map((id) => {
		const a = before.scenarios.find((s) => s.id === id);
		const b = after.scenarios.find((s) => s.id === id);
		const ra = rate(a);
		const rb = rate(b);
		const direction: Flip["direction"] =
			ra === undefined && rb === undefined
				? "same"
				: ra === undefined
					? "new"
					: rb === undefined
						? "gone"
						: rb > ra
							? "better"
							: rb < ra
								? "worse"
								: "same";
		return { id, before: shown(a), after: shown(b), direction };
	});
}

export function formatComparison(before: EvalResults, after: EvalResults, names: [string, string]): string {
	const flips = compareResults(before, after);
	const meanTokens = (results: EvalResults) => (results.summary.runs === 0 ? 0 : Math.round(results.summary.inputTokens / results.summary.runs));
	const delta = (a: number, b: number) => `${number(a)} -> ${number(b)} (${b - a >= 0 ? "+" : ""}${number(b - a)})`;
	const lines = [
		`before: ${names[0]} (${before.model.provider}/${before.model.modelId}, thinking ${before.thinking}, source ${sourceOf(before)}, ${before.startedAt})`,
		`after:  ${names[1]} (${after.model.provider}/${after.model.modelId}, thinking ${after.thinking}, source ${sourceOf(after)}, ${after.startedAt})`,
	];
	if (before.model.modelId !== after.model.modelId || before.thinking !== after.thinking) {
		lines.push("warning: different model or thinking level; flips may come from that, not the prompt");
	}
	if (before.prompt.rex !== after.prompt.rex) lines.push("warning: one run had the Rex section, the other not");
	lines.push(
		"",
		`overall: ${before.summary.passed}/${before.summary.runs} (${before.summary.percent}%) -> ${after.summary.passed}/${after.summary.runs} (${after.summary.percent}%)`,
		`input tokens/run: ${delta(meanTokens(before), meanTokens(after))}`,
		`system prompt chars: ${delta(before.prompt.systemChars, after.prompt.systemChars)}; tool chars: ${delta(before.prompt.toolChars, after.prompt.toolChars)}`,
		before.prompt.sha256 === after.prompt.sha256 ? "prompt: identical" : "prompt: changed",
		"",
	);
	const groups: [Flip["direction"], string][] = [
		["better", "flipped better"],
		["worse", "flipped worse"],
		["new", "only after"],
		["gone", "only before"],
		["same", "unchanged"],
	];
	for (const [direction, title] of groups) {
		const matching = flips.filter((flip) => flip.direction === direction);
		if (matching.length === 0) continue;
		lines.push(`${title}:`);
		for (const flip of matching) lines.push(`  ${flip.id}: ${flip.before} -> ${flip.after}`);
	}
	const sections = new Map<string, [number, number]>();
	for (const s of before.prompt.sections) sections.set(s.key, [s.chars, 0]);
	for (const s of after.prompt.sections) sections.set(s.key, [sections.get(s.key)?.[0] ?? 0, s.chars]);
	const changed = [...sections].filter(([, [a, b]]) => a !== b);
	if (changed.length > 0) {
		lines.push("", "sections that changed (chars):");
		for (const [key, [a, b]] of changed) lines.push(`  ${key}: ${delta(a, b)}`);
	}
	return lines.join("\n");
}

/** The newest configured Anthropic Sonnet (by version, dated snapshots skipped), else the newest Anthropic model. */
export function defaultEvalModel(available: readonly { provider: string; id: string }[]): ModelRef | undefined {
	const version = (id: string) => (id.match(/\d+/gu) ?? []).map(Number);
	const newer = (a: string, b: string) => {
		const [va, vb] = [version(a), version(b)];
		for (let i = 0; i < Math.max(va.length, vb.length); i++) if ((va[i] ?? 0) !== (vb[i] ?? 0)) return (vb[i] ?? 0) - (va[i] ?? 0);
		return 0;
	};
	const anthropic = available.filter((m) => m.provider === "anthropic" && !/\d{8}/u.test(m.id));
	const sonnet = anthropic.filter((m) => m.id.includes("sonnet")).sort((a, b) => newer(a.id, b.id))[0];
	const pick = sonnet ?? anthropic.sort((a, b) => newer(a.id, b.id))[0];
	return pick === undefined ? undefined : { provider: pick.provider, modelId: pick.id };
}

function gitState(cwd: string): { commit: string; dirty: boolean } | undefined {
	try {
		const commit = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		const status = execFileSync("git", ["-C", cwd, "status", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		return { commit, dirty: status.trim().length > 0 };
	} catch {
		return undefined;
	}
}

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

interface RunArgs {
	cwd: string;
	model?: string;
	thinking?: string;
	reps: number;
	only?: string[];
	concurrency: number;
	mcpWaitMs?: number;
	rex: boolean;
	out?: string;
	dryRun: boolean;
}

function parseRun(argv: readonly string[]): RunArgs | string {
	const args: RunArgs = { cwd: process.cwd(), reps: 1, concurrency: 4, rex: true, dryRun: false };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		const next = argv[index + 1];
		const value = (): string | undefined => (next === undefined ? undefined : (index++, next));
		const need = (what: string): string => value() ?? (() => { throw new Error(`${arg} needs ${what}`); })();
		try {
			if (arg === "--cwd") args.cwd = resolve(need("a directory"));
			else if (arg === "--model") args.model = need("a model");
			else if (arg === "--thinking") args.thinking = need("a level");
			else if (arg === "--reps") args.reps = Number(need("a number"));
			else if (arg === "--only") args.only = need("scenario IDs").split(",").map((id) => id.trim()).filter(Boolean);
			else if (arg === "--concurrency") args.concurrency = Number(need("a number"));
			else if (arg === "--mcp") args.mcpWaitMs = 20_000;
			else if (arg.startsWith("--mcp=")) args.mcpWaitMs = Number(arg.slice(6)) * 1000;
			else if (arg === "--no-rex") args.rex = false;
			else if (arg === "--out") args.out = resolve(need("a file"));
			else if (arg === "--dry-run") args.dryRun = true;
			else return `unknown argument: ${arg}`;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}
	if (!Number.isInteger(args.reps) || args.reps < 1) return "--reps takes a positive integer";
	if (!Number.isInteger(args.concurrency) || args.concurrency < 1) return "--concurrency takes a positive integer";
	if (args.thinking !== undefined && !(THINKING as readonly string[]).includes(args.thinking)) {
		return `--thinking takes one of ${THINKING.join(", ")}`;
	}
	const unknown = (args.only ?? []).filter((id) => !SCENARIOS.some((s) => s.id === id));
	if (unknown.length > 0) return `no scenario ${unknown.join(", ")} (pi-durable evals list)`;
	return args;
}

async function run(argv: readonly string[]): Promise<number> {
	const args = parseRun(argv);
	if (typeof args === "string") {
		console.error(`pi-durable evals run: ${args}\n\n${EVALS_USAGE}`);
		return 2;
	}
	if (!args.rex) leaveRex();
	const rex = Boolean(process.env.REX_BLOCK || process.env.REX_SESSION);
	const runtime = await ModelRuntime.create();
	const model =
		args.model === undefined ? defaultEvalModel(await runtime.getAvailable()) : await resolveModelArg(args.model);
	if (model === undefined) {
		console.error("pi-durable evals: no Anthropic model is configured; sign in with pi, or pass --model");
		return 1;
	}
	const scenarios = args.only === undefined ? SCENARIOS : SCENARIOS.filter((s) => args.only!.includes(s.id));
	const captured = await capturePrompts({
		cwd: args.cwd,
		model,
		...(args.mcpWaitMs === undefined ? {} : { mcpWaitMs: args.mcpWaitMs }),
	});
	try {
		const resources = await PiResources.load(args.cwd);
		const thinking = (args.thinking ?? resources.settings.getDefaultThinkingLevel() ?? "medium") as ModelThinkingLevel | "off";
		if (args.dryRun) {
			const context = scenarioContext(captured.main, args.cwd);
			const stats = requestStats(captured.main);
			console.log(
				`would run ${scenarios.length} scenario(s) x ${args.reps} rep(s) on ${model.provider}/${model.modelId}, thinking ${thinking}; ` +
					`prompt ${stats.total.tokens} ~tokens (${stats.systemPrompt.chars} chars system, ${stats.toolDeclarations.chars} chars tools)`,
			);
			for (const scenario of scenarios) {
				const skipped = scenario.requires?.(context);
				console.log(`${skipped === undefined ? "run " : "skip"} ${scenario.id}${skipped === undefined ? "" : `: ${skipped}`}`);
			}
			return 0;
		}
		const git = gitState(args.cwd);
		// scripts/run-checkout.sh runs a copy of a checkout's src/ and names the checkout here.
		const source = process.env.PI_DURABLE_SOURCE?.trim() || import.meta.dirname;
		const sourceGit = source === import.meta.dirname ? undefined : gitState(source);
		const total = scenarios.length * args.reps;
		let done = 0;
		const results = await runEvals({
			captured,
			models: captured.models,
			model,
			thinking,
			reps: args.reps,
			scenarios,
			concurrency: args.concurrency,
			rex,
			source,
			...(git === undefined ? {} : { git }),
			...(sourceGit === undefined ? {} : { sourceGit }),
			onRun: (scenario, rep, result) => {
				done++;
				process.stderr.write(`[${done}/${total}] ${scenario.id} #${rep + 1}: ${result.error === undefined ? (result.pass ? "pass" : "fail") : `error: ${result.error}`}\n`);
			},
		});
		const file = args.out ?? join(evalsDir(), `${results.startedAt.replace(/[:.]/gu, "-")}.json`);
		await mkdir(join(file, ".."), { recursive: true });
		await writeFile(file, `${JSON.stringify(results, null, 2)}\n`);
		console.log(formatResults(results, file));
		return results.summary.errors > 0 ? 1 : 0;
	} finally {
		await captured.close();
	}
}

async function readResults(file: string): Promise<EvalResults> {
	const parsed = JSON.parse(await readFile(file, "utf8")) as EvalResults;
	if (parsed.version !== 1 || !Array.isArray(parsed.scenarios)) throw new Error(`${file}: not a pi-durable evals result`);
	return parsed;
}

async function compare(argv: readonly string[]): Promise<number> {
	let files = [...argv];
	if (files.length === 0) {
		const dir = evalsDir();
		const all = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".json")).sort();
		if (all.length < 2) {
			console.error(`pi-durable evals compare: fewer than two runs in ${dir}`);
			return 1;
		}
		files = all.slice(-2).map((name) => join(dir, name));
	}
	if (files.length !== 2) {
		console.error(`pi-durable evals compare: give two result files, or none for the two newest\n\n${EVALS_USAGE}`);
		return 2;
	}
	const [before, after] = await Promise.all(files.map(readResults));
	console.log(formatComparison(before!, after!, [basename(files[0]!), basename(files[1]!)]));
	return 0;
}

export async function runEvalsCli(argv: readonly string[]): Promise<number> {
	const [command, ...rest] = argv;
	switch (command) {
		case "run":
			return run(rest);
		case "list":
			for (const scenario of SCENARIOS) console.log(`${scenario.id}: ${scenario.behaviour}\n  "${scenario.prompt}"`);
			return 0;
		case "compare":
			return compare(rest);
		case undefined:
		case "-h":
		case "--help":
			console.log(EVALS_USAGE);
			return command === undefined ? 2 : 0;
		default:
			console.error(`pi-durable evals: unknown command ${command}\n\n${EVALS_USAGE}`);
			return 2;
	}
}

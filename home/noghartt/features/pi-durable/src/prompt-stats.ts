// `pi-durable prompt-stats`: how big the system prompt and tool declarations a new session sends are, section by
// section, from the real extensions and resources (`src/prompt-capture.ts`); no model is called. See docs/pi-durable.md,
// "Prompt evals".

import { resolve } from "node:path";
import type { Tool } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { ModelRuntime } from "#pi/index.js";
import { resolveCliModel } from "#pi/core/model-resolver.js";
import { type CapturedRequest, capturePrompts } from "./prompt-capture.ts";

export const PROMPT_STATS_USAGE = `Usage: pi-durable prompt-stats [--cwd <dir>] [--subagent <agent>] [--json] [--mcp[=<seconds>]]
                              [--model <provider/id>] [--no-rex]

The system prompt and tool declarations a new main conversation in <dir> (default: here) would send, per
section, in characters and estimated tokens (characters / 4), built by the session's own extensions on a
throwaway session whose model is a stand-in: no model is called.

  --cwd <dir>         The session's directory (its AGENTS.md files, skills, settings)
  --subagent <agent>  Also measure the first request of a subagent running as <agent>
  --json              Machine-readable output
  --mcp[=<seconds>]   Connect pi's MCP servers first (default wait 20 s); without it MCP adds nothing
  --model <p/id>      The main conversation's model (default: pi's default for a new session)
  --no-rex            Leave the Rex section out, as outside Rex`;

/** The usual rough estimate: Claude and GPT tokenizers average about four characters per token on English and code. */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 4);

export interface SizeRow {
	readonly key: string;
	readonly chars: number;
	readonly tokens: number;
}

export interface RequestStats {
	readonly model: ModelRef;
	readonly sections: readonly SizeRow[];
	readonly systemPrompt: SizeRow;
	readonly tools: readonly SizeRow[];
	readonly toolDeclarations: SizeRow;
	readonly total: SizeRow;
}

const row = (key: string, chars: number): SizeRow => ({ key, chars, tokens: estimateTokens(chars) });

/** A tool as declared: its name, description and parameter schema, serialized as providers send them. */
export const declarationChars = (tool: Tool): number =>
	JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length;

export function requestStats(request: CapturedRequest): RequestStats {
	const tools = request.tools.map((tool) => row(tool.name, declarationChars(tool)));
	const toolChars = tools.reduce((sum, tool) => sum + tool.chars, 0);
	return {
		model: request.model,
		sections: request.sections.map((section) => row(section.key, section.text.length)),
		systemPrompt: row("system prompt", request.systemPrompt.length),
		tools,
		toolDeclarations: row("tool declarations", toolChars),
		total: row("total", request.systemPrompt.length + toolChars),
	};
}

const number = (value: number): string => value.toLocaleString("en-US");

export function formatStats(title: string, stats: RequestStats): string {
	const rows: [string, string, string][] = [];
	for (const section of stats.sections) rows.push([`  ${section.key}`, number(section.chars), number(section.tokens)]);
	rows.push([stats.systemPrompt.key, number(stats.systemPrompt.chars), number(stats.systemPrompt.tokens)]);
	for (const tool of stats.tools) rows.push([`  ${tool.key}`, number(tool.chars), number(tool.tokens)]);
	rows.push([
		`${stats.toolDeclarations.key} (${stats.tools.length})`,
		number(stats.toolDeclarations.chars),
		number(stats.toolDeclarations.tokens),
	]);
	rows.push([stats.total.key, number(stats.total.chars), number(stats.total.tokens)]);
	const width = Math.max(...rows.map((r) => r[0].length), 8);
	const charWidth = Math.max(...rows.map((r) => r[1].length), 5);
	const tokenWidth = Math.max(...rows.map((r) => r[2].length), 7);
	const line = (r: [string, string, string]) =>
		`${r[0].padEnd(width)}  ${r[1].padStart(charWidth)}  ${r[2].padStart(tokenWidth)}`;
	return [
		`${title} (${stats.model.provider}/${stats.model.modelId})`,
		line(["section", "chars", "~tokens"]),
		...rows.map(line),
	].join("\n");
}

interface StatsArgs {
	cwd: string;
	subagent?: string;
	json: boolean;
	mcpWaitMs?: number;
	model?: string;
	rex: boolean;
}

function parse(argv: readonly string[]): StatsArgs | string {
	const args: StatsArgs = { cwd: process.cwd(), json: false, rex: true };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		const value = (): string => {
			const next = argv[++index];
			if (next === undefined) throw new Error(`${arg} needs a value`);
			return next;
		};
		try {
			if (arg === "--cwd") args.cwd = resolve(value());
			else if (arg === "--subagent") args.subagent = value();
			else if (arg === "--json") args.json = true;
			else if (arg === "--mcp") args.mcpWaitMs = 20_000;
			else if (arg.startsWith("--mcp=")) args.mcpWaitMs = Number(arg.slice(6)) * 1000;
			else if (arg === "--model") args.model = value();
			else if (arg === "--no-rex") args.rex = false;
			else if (arg === "-h" || arg === "--help") return "help";
			else return `unknown argument: ${arg}`;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}
	if (args.mcpWaitMs !== undefined && !(args.mcpWaitMs >= 0)) return "--mcp=<seconds> takes a number";
	return args;
}

/** `--model provider/id` (or a pattern pi resolves) as a ModelRef; throws when it does not resolve. */
export async function resolveModelArg(pattern: string): Promise<ModelRef> {
	const resolved = resolveCliModel({ cliModel: pattern, modelRuntime: await ModelRuntime.create() });
	if (resolved.model === undefined) throw new Error(`cannot resolve model ${pattern}${resolved.error ? `: ${resolved.error}` : ""}`);
	return { provider: resolved.model.provider, modelId: resolved.model.id };
}

/** Leave Rex out of the prompt (as outside Rex): its section reads these. */
export function leaveRex(): void {
	delete process.env.REX_BLOCK;
	delete process.env.REX_SESSION;
}

export async function runPromptStats(argv: readonly string[]): Promise<number> {
	const args = parse(argv);
	if (args === "help") {
		console.log(PROMPT_STATS_USAGE);
		return 0;
	}
	if (typeof args === "string") {
		console.error(`pi-durable prompt-stats: ${args}\n\n${PROMPT_STATS_USAGE}`);
		return 2;
	}
	if (!args.rex) leaveRex();
	const captured = await capturePrompts({
		cwd: args.cwd,
		...(args.subagent === undefined ? {} : { subagent: args.subagent }),
		...(args.mcpWaitMs === undefined ? {} : { mcpWaitMs: args.mcpWaitMs }),
		...(args.model === undefined ? {} : { model: await resolveModelArg(args.model) }),
	});
	try {
		const main = requestStats(captured.main);
		const subagent = captured.subagent === undefined ? undefined : requestStats(captured.subagent);
		const mcp = captured.mcp.asked
			? `MCP: ${captured.mcp.servers.length === 0 ? "no server connected" : `connected ${captured.mcp.servers.join(", ")}`}`
			: "MCP: not connected (--mcp connects pi's servers; their sections and tools are left out)";
		if (args.json) {
			console.log(
				JSON.stringify(
					{
						cwd: captured.cwd,
						rex: args.rex && Boolean(process.env.REX_BLOCK || process.env.REX_SESSION),
						mcp: captured.mcp,
						main,
						...(subagent === undefined ? {} : { subagent: { agent: captured.subagent!.agent, ...subagent } }),
					},
					null,
					2,
				),
			);
		} else {
			console.log(formatStats(`Main conversation in ${captured.cwd}`, main));
			if (subagent !== undefined) console.log(`\n${formatStats(`Subagent ${captured.subagent!.agent}`, subagent)}`);
			console.log(`\n${mcp}\n~tokens: characters / 4, an estimate; pi-durable evals reports the provider's own counts.`);
		}
		return 0;
	} finally {
		await captured.close();
	}
}

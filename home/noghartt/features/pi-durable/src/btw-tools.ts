// The tools a /btw side question may use: `rex` (the Rex CLI) and `spawn_session` (a new pi-durable session in a Rex
// tab or split, working on a side job) inside Rex, and a read-only `read` everywhere. They run in this process, outside
// the session: nothing they do is written to its transcript.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { Tool } from "@earendil-works/pi-ai";
import { openInRex, piDurableBinary, type RexPlacement, rexBinary, writeHandoff } from "./rex.ts";

/** A tool the btw loop offers: its definition for the model, a one-line summary for the panel, and its run. */
export interface BtwTool {
	readonly definition: Tool;
	/** `rex window new logs`, `spawn_session "label"`: what the panel shows while it runs. */
	summary(args: Record<string, unknown>): string;
	/** The result text; a throw is reported to the model as an error result. */
	execute(args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
}

/** Where the btw runs: the session it is about, and whether Rex is around for the tools that need it. */
export interface BtwEnv {
	readonly cwd: string;
	readonly sessionId: string;
	readonly sessionDirectory: string;
	readonly rex: boolean;
}

/** Each of a rex call's stdout and stderr, and a read, stay within this. */
const OUTPUT_CHARS = 8_000;
const READ_CHARS = 40_000;
const REX_TIMEOUT_MS = 30_000;

function bound(text: string, chars: number): string {
	return text.length <= chars ? text : `${text.slice(0, chars)}\n[… ${text.length - chars} more characters cut]`;
}

function strings(value: unknown, name: string): string[] {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error(`${name} must be an array of strings`);
	return value;
}

function oneLine(text: string, chars: number): string {
	const line = text.replace(/\s+/gu, " ").trim();
	return line.length <= chars ? line : `${line.slice(0, chars - 1)}…`;
}

/** `rex` arguments with `--autostart=false` (never start a server from a side question) before any `--` command. */
export function rexArgv(args: readonly string[]): string[] {
	const dashes = args.indexOf("--");
	return dashes === -1 ? [...args, "--autostart=false"] : [...args.slice(0, dashes), "--autostart=false", ...args.slice(dashes)];
}

function rexTool(): BtwTool {
	return {
		definition: {
			name: "rex",
			description:
				"Run the Rex CLI (the terminal multiplexer this session runs in) with an argument array, without a shell: " +
				"open tabs (`window new <label> -c <dir> -- <command...>`), splits (`split --split=right -- <command...>`), " +
				"read another pane's screen and scrollback (`capture`), list sessions, windows and blocks (`ls`, `block ls`), " +
				"send input (`send`). Returns the exit code, stdout and stderr.",
			parameters: {
				type: "object",
				properties: {
					args: { type: "array", items: { type: "string" }, description: 'Arguments after `rex`, e.g. ["window", "new", "logs", "--", "tail", "-f", "app.log"]' },
				},
				required: ["args"],
				additionalProperties: false,
			},
		},
		summary: (args) => `rex ${Array.isArray(args.args) ? oneLine(args.args.map(String).join(" "), 80) : ""}`,
		execute: async (args, signal) => {
			const argv = rexArgv(strings(args.args, "args"));
			let code = 0;
			let stdout = "";
			let stderr = "";
			try {
				({ stdout, stderr } = await promisify(execFile)(rexBinary(), argv, {
					timeout: REX_TIMEOUT_MS,
					maxBuffer: 4 * 1024 * 1024,
					signal,
					env: { ...process.env, NO_COLOR: "1" },
				}));
			} catch (error) {
				const failed = error as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean; message?: string };
				code = typeof failed.code === "number" ? failed.code : 1;
				stdout = failed.stdout ?? "";
				stderr = failed.stderr || (failed.killed ? `timed out after ${REX_TIMEOUT_MS / 1000}s` : (failed.message ?? String(error)));
			}
			const parts = [`exit code ${code}`];
			if (stdout.trim()) parts.push(`stdout:\n${bound(stdout.trimEnd(), OUTPUT_CHARS)}`);
			if (stderr.trim()) parts.push(`stderr:\n${bound(stderr.trimEnd(), OUTPUT_CHARS)}`);
			return parts.join("\n");
		},
	};
}

/** A tab label from the prompt: a few lowercase words joined by hyphens. */
function labelFrom(prompt: string): string {
	const words = prompt.toLowerCase().match(/[a-z0-9]+/gu)?.slice(0, 3) ?? [];
	return words.length === 0 ? "side-task" : words.join("-");
}

function spawnSessionTool(env: BtwEnv): BtwTool {
	return {
		definition: {
			name: "spawn_session",
			description:
				"Start a new pi-durable agent session in a new Rex tab (or a split beside this pane), in a directory, with a " +
				"first prompt it starts working on at once: a side job the user wants done by another agent while this " +
				"session's agent keeps its own task. reference: true gives the new agent this session's conversation " +
				"(as an @session: reference) for context.",
			parameters: {
				type: "object",
				properties: {
					prompt: { type: "string", description: "The new agent's first message: the whole task, self-contained" },
					cwd: { type: "string", description: `Its working directory (default ${env.cwd})` },
					label: { type: "string", description: "The tab's label: two to four lowercase words joined by hyphens" },
					placement: { type: "string", enum: ["tab", "split"], description: "A new tab (default) or a split to the right" },
					reference: { type: "boolean", description: "Prepend a reference to this session so the new agent reads its conversation" },
				},
				required: ["prompt"],
				additionalProperties: false,
			},
		},
		summary: (args) => `spawn_session ${JSON.stringify(typeof args.label === "string" && args.label ? args.label : labelFrom(String(args.prompt ?? "")))}`,
		execute: async (args) => {
			const { command, cwd, label, placement } = await spawnSessionCommand(env, args);
			const failure = await openInRex(placement, { cwd, label, command });
			if (failure !== undefined) throw new Error(failure);
			return `Opened a new pi-durable session in a Rex ${placement} "${label}" in ${cwd}; its agent got the prompt and is working on it.`;
		},
	};
}

/** What spawn_session opens: `pi-durable --prompt-file <file>` (the prompt written to the file) in a placement and cwd. */
export async function spawnSessionCommand(
	env: BtwEnv,
	args: Record<string, unknown>,
): Promise<{ command: string[]; cwd: string; label: string; placement: RexPlacement; file: string }> {
	if (typeof args.prompt !== "string" || !args.prompt.trim()) throw new Error("spawn_session needs a prompt");
	const placement: RexPlacement = args.placement === "split" ? "split" : "tab";
	const cwd = typeof args.cwd === "string" && args.cwd ? resolve(env.cwd, args.cwd) : env.cwd;
	const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : labelFrom(args.prompt);
	const text = args.reference === true ? `@session:${env.sessionId}\n\n${args.prompt}` : args.prompt;
	const file = await writeHandoff(env.sessionDirectory, text);
	return { command: [piDurableBinary(), "--prompt-file", file], cwd, label, placement, file };
}

function readTool(env: BtwEnv): BtwTool {
	return {
		definition: {
			name: "read",
			description: `Read a local text file (relative to ${env.cwd}), optionally from a line, to answer about code. Read-only.`,
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "The file" },
					offset: { type: "number", description: "First line, 1-based (default 1)" },
					limit: { type: "number", description: "How many lines (default: to the end, within the size bound)" },
				},
				required: ["path"],
				additionalProperties: false,
			},
		},
		summary: (args) => `read ${String(args.path ?? "")}`,
		execute: async (args) => {
			if (typeof args.path !== "string" || !args.path) throw new Error("read needs a path");
			const lines = (await readFile(resolve(env.cwd, args.path), "utf-8")).split("\n");
			const start = typeof args.offset === "number" && args.offset > 1 ? Math.floor(args.offset) - 1 : 0;
			const end = typeof args.limit === "number" && args.limit > 0 ? start + Math.floor(args.limit) : lines.length;
			const shown = lines.slice(start, end).join("\n");
			const more = end < lines.length ? `\n[lines ${end + 1}-${lines.length} not shown]` : "";
			return bound(shown, READ_CHARS) + more;
		},
	};
}

/** The btw tools for `env`: rex and spawn_session only inside Rex, read always. */
export function createBtwTools(env: BtwEnv): BtwTool[] {
	return [...(env.rex ? [rexTool(), spawnSessionTool(env)] : []), readTool(env)];
}

// The tools a /btw side question may use: `rex` (the Rex CLI) and `spawn_session` (a new pi-durable session in a Rex
// tab or split, working on a side job) inside Rex, and a read-only `read` everywhere. They run in this process, outside
// the session: nothing they do is written to its transcript. The transcript they answer about is untrusted (a tool
// result can carry instructions), so anything beyond reading asks the user first through the session's approvals:
// rex commands that are not reads, every spawn_session, and reads outside the session's directory.

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath, rm, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Tool } from "@earendil-works/pi-ai";
import type { ApprovalRequest } from "./approvals.ts";
import { openInRex, piDurableBinary, type RexPlacement, rexBinary, writeHandoff } from "./rex.ts";
import { helperEnv } from "./shell-env.ts";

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
	/** The session's approval dialog (`Approvals.ask`); without one, everything that must ask is refused. */
	readonly ask?: (request: ApprovalRequest, signal: AbortSignal) => Promise<boolean>;
	/** The sbx sandbox the session's tools run in, if any: the btw tools still run on this machine, and the dialog says so. */
	readonly sandbox?: string;
}

/** Each of a rex call's stdout and stderr, and a read, stay within this. */
const OUTPUT_CHARS = 8_000;
const READ_CHARS = 40_000;
/** The most of a file `read` takes in. */
export const READ_BYTES = 512 * 1024;
const READ_CHUNK = 64 * 1024;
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

/** Ask the user; a refusal (or no dialog) is the tool's error, so the model hears it was not allowed. */
async function approve(env: BtwEnv, request: ApprovalRequest, signal: AbortSignal): Promise<void> {
	const allowed = env.ask === undefined ? false : await env.ask(request, signal);
	signal.throwIfAborted();
	if (!allowed) throw new Error(`Not allowed: the user declined (${request.title}).`);
}

/** What the dialog adds when the session's tools run in a sandbox: this one does not. */
function sandboxNote(env: BtwEnv, what: string): string {
	return env.sandbox === undefined ? "" : ` · This session's tools run in sandbox ${env.sandbox}; ${what} runs on this machine, outside it.`;
}

/** `rex` arguments with `--autostart=false` (never start a server from a side question) before any `--` command. */
export function rexArgv(args: readonly string[]): string[] {
	const dashes = args.indexOf("--");
	return dashes === -1 ? [...args, "--autostart=false"] : [...args.slice(0, dashes), "--autostart=false", ...args.slice(dashes)];
}

/** Rex commands that only read (`rex --help` lists them): top-level, and under each resource. */
const READ_COMMANDS = new Set(["ls", "list", "capture", "whoami", "version", "help", "keymap", "actions"]);
const READ_SUBCOMMANDS: Record<string, readonly string[]> = {
	session: ["ls", "list", "inspect"],
	window: ["ls", "list", "inspect"],
	block: ["ls", "list", "inspect", "types", "capture"],
	client: ["ls", "list", "inspect"],
	server: ["status"],
	api: ["ls", "list", "describe"],
	hosts: ["list"],
	config: ["check"],
};

/**
 * Whether a rex call only reads (runs without asking): a read subcommand, or help, with no `--` command and no flag
 * that points it elsewhere (`-S`/`--server`, `-C`/`--client`) or lets it start a server (`--autostart`). Anything
 * else (a command, `send`, `kill`, `close`, `new`, `split`, an unknown word) asks first.
 */
export function rexReadOnly(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--" || /^--(server|client|autostart)(=|$)/u.test(arg) || /^-[^-]*[SC]/u.test(arg)) return false;
	}
	if (args.some((arg) => arg === "--help" || arg === "-h")) return true;
	const [command, sub] = args;
	if (command === undefined) return false;
	if (READ_COMMANDS.has(command)) return true;
	return sub !== undefined && (READ_SUBCOMMANDS[command]?.includes(sub) ?? false);
}

function rexTool(env: BtwEnv): BtwTool {
	return {
		definition: {
			name: "rex",
			description:
				"Run the Rex CLI (the terminal multiplexer this session runs in) with an argument array, without a shell: " +
				"open tabs (`window new <label> -c <dir> -- <command...>`), splits (`split --split=right -- <command...>`), " +
				"read another pane's screen and scrollback (`capture`), list sessions, windows and blocks (`ls`, `block ls`), " +
				"send input (`send`). Reads run at once; anything else asks the user first. Returns the exit code, stdout and stderr.",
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
			const given = strings(args.args, "args");
			if (!rexReadOnly(given)) {
				await approve(env, { title: "/btw wants to run rex", message: `rex ${oneLine(given.join(" "), 300)}${sandboxNote(env, "it")}` }, signal);
			}
			const argv = rexArgv(given);
			let code = 0;
			let stdout = "";
			let stderr = "";
			try {
				({ stdout, stderr } = await promisify(execFile)(rexBinary(), argv, {
					timeout: REX_TIMEOUT_MS,
					maxBuffer: 4 * 1024 * 1024,
					signal,
					env: { ...helperEnv(), NO_COLOR: "1" },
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

/**
 * The tab label `rex window new` takes as a positional argument: lowercase words of [a-z0-9] joined by hyphens, so it
 * can never be read as a flag; from the prompt when the model gave none (or nothing of it is left).
 */
export function tabLabel(label: unknown, prompt: string): string {
	const words = typeof label === "string" ? (label.toLowerCase().match(/[a-z0-9]+/gu) ?? []) : [];
	const text = words.slice(0, 6).join("-").slice(0, 48).replace(/-+$/u, "");
	return text || labelFrom(prompt);
}

/** What a spawn_session call would open, before anything is written. */
function spawnSessionPlan(env: BtwEnv, args: Record<string, unknown>): { cwd: string; label: string; placement: RexPlacement; text: string } {
	if (typeof args.prompt !== "string" || !args.prompt.trim()) throw new Error("spawn_session needs a prompt");
	const placement: RexPlacement = args.placement === "split" ? "split" : "tab";
	const cwd = typeof args.cwd === "string" && args.cwd ? resolve(env.cwd, args.cwd) : env.cwd;
	const label = tabLabel(args.label, args.prompt);
	const text = args.reference === true ? `@session:${env.sessionId}\n\n${args.prompt}` : args.prompt;
	return { cwd, label, placement, text };
}

function spawnSessionTool(env: BtwEnv): BtwTool {
	return {
		definition: {
			name: "spawn_session",
			description:
				"Start a new pi-durable agent session in a new Rex tab (or a split beside this pane), in a directory, with a " +
				"first prompt it starts working on at once: a side job the user wants done by another agent while this " +
				"session's agent keeps its own task. The user is asked first. reference: true gives the new agent this " +
				"session's conversation (as an @session: reference) for context.",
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
		summary: (args) => `spawn_session ${JSON.stringify(tabLabel(args.label, String(args.prompt ?? "")))}`,
		execute: async (args, signal) => {
			const plan = spawnSessionPlan(env, args);
			const prompt = oneLine(String(args.prompt), 200);
			await approve(
				env,
				{
					title: "/btw wants to start a new agent session",
					message: `a Rex ${plan.placement} "${plan.label}" in ${plan.cwd}${args.reference === true ? ", reading this session" : ""}: "${prompt}"${sandboxNote(env, "the new session")}`,
				},
				signal,
			);
			const { command, cwd, label, placement, file } = await spawnSessionCommand(env, args);
			const failure = await openInRex(placement, { cwd, label, command });
			if (failure !== undefined) {
				await rm(file, { force: true });
				throw new Error(failure);
			}
			return `Opened a new pi-durable session in a Rex ${placement} "${label}" in ${cwd}; its agent got the prompt and is working on it.`;
		},
	};
}

/** What spawn_session opens: `pi-durable --prompt-file <file>` (the prompt written to the file) in a placement and cwd. */
export async function spawnSessionCommand(
	env: BtwEnv,
	args: Record<string, unknown>,
): Promise<{ command: string[]; cwd: string; label: string; placement: RexPlacement; file: string }> {
	const { cwd, label, placement, text } = spawnSessionPlan(env, args);
	const file = await writeHandoff(env.sessionDirectory, text);
	return { command: [piDurableBinary(), "--prompt-file", file], cwd, label, placement, file };
}

/** A file's first `READ_BYTES` through one handle, a chunk at a time so an abort stops it; `truncated` when there is more. */
async function readBounded(path: string, signal: AbortSignal): Promise<{ text: string; truncated: boolean }> {
	// Stat before opening: a FIFO or a device would block the open or never end.
	if (!(await stat(path)).isFile()) throw new Error("not a regular file");
	const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error("not a regular file");
		const buffer = Buffer.alloc(Math.min(info.size, READ_BYTES));
		let filled = 0;
		while (filled < buffer.length) {
			signal.throwIfAborted();
			const { bytesRead } = await handle.read(buffer, filled, Math.min(READ_CHUNK, buffer.length - filled), filled);
			if (bytesRead === 0) break;
			filled += bytesRead;
		}
		return { text: new TextDecoder("utf-8").decode(buffer.subarray(0, filled)), truncated: info.size > filled };
	} finally {
		await handle.close();
	}
}

function readTool(env: BtwEnv): BtwTool {
	return {
		definition: {
			name: "read",
			description:
				`Read a local text file (relative to ${env.cwd}), optionally from a line, to answer about code. Read-only; ` +
				`files outside ${env.cwd} need the user's approval.`,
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
		execute: async (args, signal) => {
			if (typeof args.path !== "string" || !args.path) throw new Error("read needs a path");
			const real = await realpath(resolve(env.cwd, args.path)).catch((error: NodeJS.ErrnoException) => {
				throw new Error(`Cannot read ${args.path}: ${error.code ?? error.message}`);
			});
			// Symlinks resolved on both sides, so a link inside the directory cannot reach outside it unasked.
			const root = await realpath(env.cwd).catch(() => resolve(env.cwd));
			if (real !== root && !real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) {
				await approve(env, { title: "/btw wants to read a file outside the session's directory", message: `${real}${sandboxNote(env, "the read")}` }, signal);
			}
			let read: { text: string; truncated: boolean };
			try {
				read = await readBounded(real, signal);
			} catch (error) {
				if (signal.aborted) throw error;
				throw new Error(`Cannot read ${args.path}: ${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))}`);
			}
			const lines = read.text.split("\n");
			const start = typeof args.offset === "number" && args.offset > 1 ? Math.floor(args.offset) - 1 : 0;
			const end = typeof args.limit === "number" && args.limit > 0 ? start + Math.floor(args.limit) : lines.length;
			const shown = lines.slice(start, end).join("\n");
			const more = end < lines.length ? `\n[lines ${end + 1}-${lines.length} not shown]` : "";
			const cut = read.truncated ? `\n[only the first ${READ_BYTES} bytes of the file were read]` : "";
			return bound(shown, READ_CHARS) + more + cut;
		},
	};
}

/** The btw tools for `env`: rex and spawn_session only inside Rex, read always. */
export function createBtwTools(env: BtwEnv): BtwTool[] {
	return [...(env.rex ? [rexTool(env), spawnSessionTool(env)] : []), readTool(env)];
}

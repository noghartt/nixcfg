import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, type FSWatcher, mkdirSync, watch as watchPath } from "node:fs";
import { open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	type ConversationId,
	defineExtension,
	defineTask,
	defineTool,
	type DocumentReader,
	type Extension,
	type TaskRuntime,
	type TaskId,
} from "@earendil-works/pi-durable";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { oneLine } from "./host.ts";
import { inRex, rexBinary, rexSessionScope } from "./rex.ts";
import { localEnvCwd, SandboxExecutionEnv } from "./sandbox-env.ts";
import { envPolicy, gitDefaultsPrelude, helperEnv } from "./shell-env.ts";
import { Background, REPORT_KIND } from "./state.ts";

export type WatchInput = {
	name: string;
	kind: "command" | "file" | "timer";
	cwd: string;
	command?: string;
	/** Command: report output lines matching this regular expression. */
	pattern?: string;
	path?: string;
	seconds?: number;
	note?: string;
	/** Command: report only the first matching line. File: stop after the first change. */
	once: boolean;
	/** Command: run it again when the session reopens after pi-durable stopped it; otherwise report that it stopped. */
	restartOnResume: boolean;
	/** Command: run it in a Rex tab of its own (named `name`) instead of a hidden process; see {@link runPane}. */
	pane?: boolean;
	/** Hidden command: the file its whole output goes to (appended across restarts), read by {@link watcherOutput}. */
	log?: string;
};
type WatchState = { phase: "start" } | { phase: "run" } | { phase: "fire" };
type Runtime = TaskRuntime<WatchInput, WatchState, null, object>;

const TAIL_LINES = 40;
const MAX_LINE = 400;
/** File events closer together than this are reported as one change. */
const FILE_DEBOUNCE_MS = 500;

/** Report to the watcher's conversation as a follow-up input, so an idle agent wakes up and a busy one sees it next. */
async function report(runtime: Runtime, name: string, text: string, key: string, context: Context): Promise<void> {
	const conversation = await runtime.conversation(runtime.conversationId, context);
	const content = `[watch ${name}] ${text}`;
	await conversation?.submit(
		{
			type: "input",
			content,
			whenBusy: "followUp",
			onAbort: "keep",
			requestId: `watch:${runtime.taskId}:${key}`,
			entry: { kind: REPORT_KIND, data: { from: `watch ${name}`, text } },
		},
		context,
	);
}

const finish = (runtime: Runtime, context: Context) =>
	runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);

/** Run the command until it exits or the watcher stops, reporting matching lines and the exit. */
async function runCommand(task: { input: WatchInput; id: TaskId }, runtime: Runtime, context: Context): Promise<void> {
	const { name, command, cwd, pattern, once } = task.input;
	const regex = pattern === undefined ? undefined : new RegExp(pattern, "u");
	const tail: string[] = [];
	let matches = 0;
	// Report keys of this run; a restarted command reports again.
	const run = runtime.now();
	let pending = Promise.resolve();
	const exit = await new Promise<{ code: number | null; signal: string | null; error?: Error }>((done) => {
		// Its own process group, so stopping the watcher stops everything the command started. The model wrote the
		// command, so it gets the bash tool's environment, without secrets.
		const child = spawn("bash", ["-c", command!], { cwd, env: helperEnv(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
		// Every byte, not just the tail: `conversations read` (and `read`) show a long-running server's output on demand.
		let log: ReturnType<typeof createWriteStream> | undefined;
		if (task.input.log !== undefined) {
			try {
				mkdirSync(dirname(task.input.log), { recursive: true, mode: 0o700 });
				log = createWriteStream(task.input.log, { flags: "a", mode: 0o600 });
				log.on("error", (error) => runtime.report(error));
			} catch (error) {
				runtime.report(error);
			}
		}
		const kill = () => {
			if (child.pid === undefined || child.exitCode !== null) return;
			try {
				process.kill(-child.pid, "SIGTERM");
			} catch {}
			setTimeout(() => {
				try {
					if (child.exitCode === null) process.kill(-child.pid!, "SIGKILL");
				} catch {}
			}, 3000).unref();
		};
		if (runtime.signal.aborted) kill();
		runtime.signal.addEventListener("abort", kill, { once: true });
		let buffer = "";
		const onData = (chunk: string) => {
			log?.write(chunk);
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const raw of lines) onLine(raw);
		};
		const onLine = (raw: string) => {
			const line = raw.length > MAX_LINE ? `${raw.slice(0, MAX_LINE)}…` : raw;
			tail.push(line);
			if (tail.length > TAIL_LINES) tail.shift();
			if (regex === undefined || !regex.test(raw) || (once && matches > 0)) return;
			matches++;
			const key = `match-${run}-${matches}`;
			pending = pending.then(() =>
				report(runtime, name, `output matched /${pattern}/: ${line}`, key, context).catch((error) =>
					runtime.report(error),
				),
			);
		};
		child.stdout.setEncoding("utf8").on("data", onData);
		child.stderr.setEncoding("utf8").on("data", onData);
		child.on("error", (error) => {
			log?.end();
			done({ code: null, signal: null, error });
		});
		child.on("close", (code, signal) => {
			runtime.signal.removeEventListener("abort", kill);
			if (buffer) onLine(buffer);
			if (log === undefined) done({ code, signal });
			else log.end(() => done({ code, signal }));
		});
	});
	await pending;
	// Stopped (conversations stop, or pi-durable closing): the abort handler or the next open takes over.
	if (runtime.signal.aborted) return;
	const status = exit.error
		? `failed to start: ${exit.error.message}`
		: exit.signal !== null
			? `was killed by ${exit.signal}`
			: `exited with code ${exit.code}`;
	const full = task.input.log === undefined ? "" : ` (whole output in ${task.input.log})`;
	await report(runtime, name, `\`${command}\` ${status}${full}. Last output:\n${tail.join("\n") || "(none)"}`, `exit-${run}`, context);
	await finish(runtime, context);
}

/** How often a pane watcher with a pattern reads its pane for new lines. */
const PANE_POLL_MS = 2000;
/** Settled lines remembered to find where the last read ended, once the scrollback cap shifts the pane's lines. */
const ANCHOR_LINES = 3;
/** `rex wait` failures in a row (server gone, a timeout) before the watcher gives up on a pane that is still there. */
const WAIT_ATTEMPTS = 5;
/** The block label that marks a pane a watcher opened: `watch:<name>`. */
const paneLabel = (name: string) => `watch:${name}`;

/**
 * `rex <command> <args> --autostart=false`, the flag before any `--` in args. `-s` with this pane's session only where
 * asked: a full block ID resolves without it, and with another session's scope (a session reopened in another Rex
 * session) it does not.
 */
function rexArgv(command: string[], args: string[], scoped = false): string[] {
	const scope = scoped ? rexSessionScope() : undefined;
	const cut = args.indexOf("--");
	const [flags, program] = cut === -1 ? [args, []] : [args.slice(0, cut), args.slice(cut)];
	return [...command, ...(scope ? ["-s", scope] : []), ...flags, "--autostart=false", ...program];
}

/** Run the Rex CLI; rejects with its stderr as the message. */
async function rex(command: string[], args: string[], scoped = false): Promise<string> {
	try {
		const options = { timeout: 10_000, env: helperEnv(), maxBuffer: 256 * 1024 * 1024 };
		return (await promisify(execFile)(rexBinary(), rexArgv(command, args, scoped), options)).stdout;
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim();
		throw new Error(stderr || (error instanceof Error ? error.message : String(error)));
	}
}

/** The pane's screen and scrollback as lines; undefined once the pane is gone (or Rex is unreachable). */
async function paneLines(block: string): Promise<string[] | undefined> {
	try {
		const out = await rex(["block", "call"], ["-b", block, "format", JSON.stringify({ trim: true, unwrap: true })]);
		const content = (JSON.parse(out) as { content?: unknown }).content;
		return typeof content === "string" ? content.split("\n") : [];
	} catch {
		return undefined;
	}
}

type PaneExit = { code?: number; error?: string };

/** How the pane's program exited (`process`'s `last_exit`), null while it runs, undefined when Rex cannot say. */
async function paneExit(block: string): Promise<PaneExit | null | undefined> {
	try {
		const process = JSON.parse(await rex(["block", "call"], ["-b", block, "process"])) as {
			last_exit?: { exit_code?: unknown; error?: unknown } | null;
			child?: unknown;
		};
		if (process.last_exit == null || process.child != null) return null;
		return exitOf(process.last_exit);
	} catch {
		return undefined;
	}
}

const exitOf = (value: { exit_code?: unknown; error?: unknown }): PaneExit => ({
	...(typeof value.exit_code === "number" ? { code: value.exit_code } : {}),
	...(typeof value.error === "string" ? { error: value.error } : {}),
});

/** Close the pane a watcher opened, which ends its command; a pane the user already closed is fine. */
export async function closePane(block: string): Promise<void> {
	await rex(["block", "close"], [block]).catch(() => undefined);
}

/**
 * Where to resume scanning `lines` after the settled lines that ended the last read (`anchor`). The pane only grows at
 * the end and loses lines at the front (the scrollback cap), so the anchor sits at or before where it was (`before`):
 * searched backwards from there. Not found (a clear, or more output than the scrollback holds) means every line is new.
 */
export function resumeAt(lines: readonly string[], anchor: readonly string[], before: number): number {
	if (anchor.length === 0) return 0;
	for (let end = Math.min(before, lines.length); end >= anchor.length; end--) {
		if (anchor.every((line, i) => lines[end - anchor.length + i] === line)) return end;
	}
	return 0;
}

/**
 * Wait for the pane's program to exit: its status from `rex wait --json` (`exit_code`, or `error` such as
 * "signal: terminated"), "gone" once the pane is closed, or "lost" after {@link WAIT_ATTEMPTS} failed waits on a pane
 * that is still there. `rex wait`'s own exit code is not the job's: it is 1 or 3 when the wait itself fails.
 */
async function waitPane(block: string, signal: AbortSignal): Promise<PaneExit | "gone" | "lost" | undefined> {
	for (let failures = 0; failures < WAIT_ATTEMPTS && !signal.aborted; ) {
		// No timeout: a job runs as long as it runs.
		const stdout = await promisify(execFile)(rexBinary(), rexArgv(["wait"], [block, "--json"]), { env: helperEnv(), signal }).then(
			({ stdout }) => stdout,
			(error: { stdout?: string }) => error.stdout ?? "",
		);
		if (signal.aborted) return undefined;
		let result: { exit_code?: unknown; error?: unknown } = {};
		try {
			result = JSON.parse(stdout.trim().split("\n").pop() || "{}") as typeof result;
		} catch {}
		if (typeof result.exit_code === "number") return exitOf(result);
		const exited = await paneExit(block);
		if (exited) return exited;
		if (exited === undefined && (await paneLines(block)) === undefined) return "gone";
		failures++;
		await new Promise((done) => setTimeout(done, 1000 * failures).unref());
	}
	return signal.aborted ? undefined : "lost";
}

/**
 * Open the command's pane: a Rex tab named after the watcher (`rex window new --focus=false --keep-open`), its block
 * labelled `watch:<name>`. A finished pane of an earlier watcher with that name is closed first, so a rerun replaces
 * its tab instead of piling up another. While the scrub is on the command starts with `env -i` and the bash tool's
 * scrubbed environment (with the git defaults, which `helperEnv` adds), so the pane's login shell adds nothing, and
 * nothing secret goes on the command line; the pane then has no REX_BLOCK of its own. With the scrub off it runs in Rex's
 * login-shell environment, as the user's panes do, and the git defaults come from a prelude of the command's own bash,
 * since only that shell knows its environment.
 */
async function openPane(name: string, cwd: string, command: string): Promise<string> {
	try {
		const listed = JSON.parse(await rex(["block", "ls"], ["--json"], true)) as { blocks?: Array<{ block_id?: string; label?: string }> };
		for (const old of listed.blocks ?? []) {
			if (old.label === paneLabel(name) && old.block_id && (await paneExit(old.block_id))) await closePane(old.block_id);
		}
	} catch {}
	const program = envPolicy().enabled
		? [
				"/usr/bin/env",
				"-i",
				...Object.entries(helperEnv())
					// This pane's identity would be wrong there.
					.filter(([key, value]) => value !== undefined && key !== "REX_BLOCK" && key !== "REX_SESSION")
					.map(([key, value]) => `${key}=${value}`),
			]
		: [];
	const script = program.length > 0 ? command : gitDefaultsPrelude() + command;
	const out = await rex(
		["window", "new"],
		[name, "-c", cwd, "--keep-open", "--focus=false", ...(program.length > 0 ? ["--shell=none"] : []), "--json", "--", ...program, "bash", "-c", script],
		true,
	);
	const block = (JSON.parse(out) as { block_ids?: unknown[] }).block_ids?.[0];
	if (typeof block !== "string") throw new Error(`no pane in ${oneLine(out, 200)}`);
	await rex(["block", "rename"], [block, paneLabel(name)]).catch(() => undefined);
	return block;
}

/**
 * The command in a Rex tab of its own ({@link openPane}): the user watches it live and reads it after it exits. The tab
 * belongs to Rex, so it outlives pi-durable: after a restart the watcher finds its pane again (a memo) and goes on
 * waiting, with no rerun. {@link waitPane} gives the exit; matching lines come from reading the pane every
 * {@link PANE_POLL_MS} (only with a pattern), the last line only once the command ended, since it may still be written
 * to. Stopping the watcher closes the pane (the task's abort); pi-durable closing leaves it running.
 */
async function runPane(task: { input: WatchInput; id: TaskId }, runtime: Runtime, context: Context): Promise<void> {
	const { name, command, cwd, pattern, once } = task.input;
	let block = await runtime.memo<string>("block", context);
	const resumed = block !== undefined;
	if (block === undefined) {
		let opened: string;
		try {
			opened = await openPane(name, cwd, command!);
		} catch (error) {
			if (runtime.signal.aborted) return;
			const message = error instanceof Error ? error.message : String(error);
			await report(runtime, name, `could not open a Rex tab for \`${command}\`: ${message}`, "open-failed", context);
			return finish(runtime, context);
		}
		try {
			block = await runtime.memo("block", opened, context);
		} catch (error) {
			// Stopped or closed while Rex opened it: nothing would track the pane, so it goes, and a reopen opens anew.
			await closePane(opened);
			if (runtime.signal.aborted) return;
			throw error;
		}
	}
	if (runtime.signal.aborted) return;

	const regex = pattern === undefined ? undefined : new RegExp(pattern, "u");
	// Report keys of this run: after a restart the scan starts again from the pane as it is then.
	const run = runtime.now();
	let matched = once ? (await runtime.memo<boolean>("matched", context)) === true : false;
	let matches = 0;
	let anchor: string[] = [];
	let at = 0;
	/** Report the lines after the last read that match the pattern; `settled` counts the last line too. */
	const scan = async (lines: string[], settled: boolean) => {
		const end = settled ? lines.length : lines.length - 1;
		const start = resumeAt(lines, anchor, at);
		if (end <= start) return;
		for (const raw of lines.slice(start, end)) {
			if (!regex!.test(raw) || (once && matched)) continue;
			matches++;
			if (once) matched = await runtime.memo("matched", true, context);
			const line = raw.length > MAX_LINE ? `${raw.slice(0, MAX_LINE)}…` : raw;
			await report(runtime, name, `output matched /${pattern}/: ${line}`, `pane-match-${run}-${matches}`, context).catch((error) =>
				runtime.report(error),
			);
		}
		anchor = lines.slice(Math.max(start, end - ANCHOR_LINES), end);
		at = end;
	};
	if (resumed && regex !== undefined) {
		// Lines before the restart were scanned then; start from the pane as it is now.
		const lines = (await paneLines(block)) ?? [];
		at = Math.max(0, lines.length - 1);
		anchor = lines.slice(Math.max(0, at - ANCHOR_LINES), at);
	}

	const waiting = new AbortController();
	const stopWaiting = () => waiting.abort();
	runtime.signal.addEventListener("abort", stopWaiting, { once: true });
	const exit = waitPane(block, waiting.signal);
	let ended = false;
	void exit.then(() => (ended = true));
	while (regex !== undefined && !ended && !runtime.signal.aborted) {
		await Promise.race([exit, new Promise((done) => setTimeout(done, PANE_POLL_MS).unref())]);
		if (ended || runtime.signal.aborted) break;
		const lines = await paneLines(block);
		if (lines !== undefined) await scan(lines, false);
	}
	const result = await exit;
	runtime.signal.removeEventListener("abort", stopWaiting);
	// Stopped (conversations stop closes the pane in abort) or pi-durable closing: the pane runs on, found again on reopen.
	if (runtime.signal.aborted || result === undefined) return;

	const lines = result === "gone" ? undefined : await paneLines(block);
	if (lines !== undefined && regex !== undefined) await scan(lines, true);
	const status =
		result === "gone"
			? "ended: its Rex tab was closed"
			: result === "lost"
				? `could not be waited on any more (Rex unreachable?); it may still run in Rex pane ${block}`
				: result.code !== undefined && result.code >= 0
					? `exited with code ${result.code}`
					: `ended (${result.error ?? "no exit status"})`;
	const tail = (lines ?? []).slice(-TAIL_LINES).map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line));
	const where = lines === undefined ? "" : ` in its Rex tab "${name}" (pane ${block}, still open; \`rex block close ${block}\` closes it)`;
	await report(runtime, name, `\`${command}\` ${status}${where}. Last output:\n${tail.join("\n") || "(none)"}`, "exit", context);
	await finish(runtime, context);
}

/** Where hidden command watchers write their output: one file per watcher, private to the user. */
export const watchLogDir = () => process.env.PI_DURABLE_WATCH_LOGS || join(tmpdir(), "pi-durable-watch");

/** The last `chars` characters of a file, without reading the rest; whether it had more. */
async function tailFile(path: string, chars: number): Promise<{ text: string; cut: boolean }> {
	const handle = await open(path, "r");
	try {
		const { size } = await handle.stat();
		// Bytes, so a multi-byte character may be cut at the front; the first partial line goes anyway.
		const length = Math.min(size, chars * 2);
		const buffer = Buffer.alloc(length);
		await handle.read(buffer, 0, length, size - length);
		let text = buffer.toString("utf8");
		const cut = size > length || text.length > chars;
		if (text.length > chars) text = text.slice(-chars);
		if (cut) text = text.slice(text.indexOf("\n") + 1);
		return { text, cut };
	} finally {
		await handle.close();
	}
}

/** The pane a pane watcher opened: its memo while the watcher runs, else the Rex block labelled after it. */
async function watcherPane(name: string, memo: unknown): Promise<string | undefined> {
	if (typeof memo === "string") return memo;
	try {
		const listed = JSON.parse(await rex(["block", "ls"], ["--json"], true)) as { blocks?: Array<{ block_id?: string; label?: string }> };
		return listed.blocks?.find((block) => block.label === paneLabel(name))?.block_id;
	} catch {
		return undefined;
	}
}

/**
 * What a watcher's command has printed so far (its last `chars` characters), as `conversations read` shows it: a hidden
 * command's log file, or a pane watcher's Rex pane. The way to look at a dev server or other long-running job between
 * its reports, like reading a background shell.
 */
export async function watcherOutput(
	record: { input: unknown; memos?: Readonly<Record<string, unknown>>; state: { status: string } },
	chars: number,
): Promise<string> {
	const input = record.input as WatchInput;
	const status = record.state.status === "terminal" ? "ended" : "running";
	if (input.kind !== "command") throw new Error(`watch ${input.name} watches a ${input.kind}; it has no output, only reports`);
	const head = `watch ${input.name} (${status}): \`${oneLine(input.command ?? "", 120)}\` in ${input.cwd}`;
	if (input.pane) {
		const block = await watcherPane(input.name, record.memos?.block);
		const lines = block === undefined ? undefined : await paneLines(block);
		if (lines === undefined) return `${head}\nIts Rex tab is closed; the output went with it.`;
		const text = lines.join("\n").trimEnd();
		const shown = text.length > chars ? text.slice(-chars) : text;
		return `${head}\nRex pane ${block}${text.length > chars ? `, last ${chars} characters` : ""}:\n${shown || "(no output yet)"}`;
	}
	if (input.log === undefined) return `${head}\nIt was started before watchers kept their output; only its reports have it.`;
	let tail: { text: string; cut: boolean };
	try {
		tail = await tailFile(input.log, chars);
	} catch {
		return `${head}\nNo output yet (${input.log}).`;
	}
	const where = tail.cut ? `last ${chars} characters of ${input.log}` : input.log;
	return `${head}\nOutput (${where}):\n${tail.text.trimEnd() || "(none yet)"}`;
}

/** What stopWatchers reads and writes through: a tool call's API or a task's runtime. */
export type WatcherCaller = Pick<DocumentReader, "snapshot"> & {
	getTask(id: TaskId, context: Context): Promise<{ state: { status: string } } | undefined>;
	memo?<T extends JsonValue>(name: string, candidate: T, context: Context): Promise<T>;
};

/**
 * Stop the watchers `conversationId` still has running, as `conversations stop` does (a command's log stays readable with
 * `conversations read`), and return the names of those it stopped. For a subagent that answered: nobody waits on what
 * they would report, and each report would wake it to answer again. With a `key`, the watchers found are the caller's
 * memo, so a rerun after a crash stops and names the same ones, already ended by then.
 *
 * `before` keeps watchers started after the work being ended: record IDs (entries, tasks, conversations) come from one
 * increasing sequence, so a watcher whose task ID is not below an answer's entry ID was started after that answer, by a
 * later message the subagent is still working on, and is not this answer's to stop.
 */
export async function stopWatchers(
	caller: WatcherCaller,
	abort: (taskId: TaskId, context: Context) => Promise<unknown>,
	conversationId: ConversationId,
	options: { key?: string | undefined; before?: number | undefined },
	context: Context,
): Promise<string[]> {
	const { key, before } = options;
	const running: { taskId: number; name: string }[] = [];
	for (const watcher of Object.values((await caller.snapshot(Background, conversationId, context))?.watchers ?? {})) {
		if (before !== undefined && watcher.taskId >= before) continue;
		const task = await caller.getTask(watcher.taskId, context);
		if (task !== undefined && task.state.status !== "terminal") running.push({ taskId: watcher.taskId, name: watcher.name });
	}
	const found = key === undefined || caller.memo === undefined ? running : await caller.memo(key, running, context);
	const stopped: string[] = [];
	for (const watcher of found) {
		// One that could not be stopped is still running: naming it would tell the parent otherwise.
		const ok = await abort(watcher.taskId as TaskId, context).then(
			() => true,
			() => false,
		);
		if (ok) stopped.push(watcher.name);
	}
	return stopped;
}

/** The line a parent gets after a subagent's answer when its watchers were stopped. */
export function stoppedWatchersNote(names: readonly string[]): string | undefined {
	return names.length === 0 ? undefined : `Stopped its watchers still running: ${names.join(", ")}.`;
}

/** Watch a file or directory until the watcher stops (or after the first change, `once`). */
async function runFile(task: { input: WatchInput; id: TaskId }, runtime: Runtime, context: Context): Promise<void> {
	const { name, path, once } = task.input;
	const target = path!;
	const directory = (await stat(target)).isDirectory();
	await new Promise<void>((done) => {
		let watcher: FSWatcher | undefined;
		let timer: NodeJS.Timeout | undefined;
		const changed = new Set<string>();
		let reporting = Promise.resolve();
		const stop = () => {
			watcher?.close();
			if (timer !== undefined) clearTimeout(timer);
			done();
		};
		const flush = () => {
			timer = undefined;
			const files = [...changed].slice(0, 20);
			changed.clear();
			// Every change is a new event, also after a reopen: the key only guards against delivering one twice.
			const key = `change-${runtime.now()}`;
			reporting = reporting
				.then(() => report(runtime, name, `changed: ${files.join(", ") || target}`, key, context))
				.catch((error) => runtime.report(error));
			if (once) void reporting.then(stop);
		};
		if (runtime.signal.aborted) return done();
		runtime.signal.addEventListener("abort", stop, { once: true });
		watcher = watchPath(target, { recursive: directory }, (_event, file) => {
			const shown = file === null ? target : String(file);
			// Version-control internals change on every git command.
			if (/(^|\/)\.git(\/|$)/u.test(shown)) return;
			changed.add(shown);
			timer ??= setTimeout(flush, FILE_DEBOUNCE_MS);
		});
		watcher.on("error", (error) => {
			runtime.report(error);
			stop();
		});
	});
	if (runtime.signal.aborted) return;
	await finish(runtime, context);
}

/**
 * A background watcher of its conversation: a command's output and exit, a file's changes, or a timer. Reports arrive
 * as follow-up inputs. Timers sleep durably and fire even across restarts; a command pi-durable stopped by closing is
 * reported as stopped on the next open (or run again, `restartOnResume`); a file watch simply resumes.
 */
export const Watcher = defineTask<WatchInput, WatchState, null>({
	name: "pi-durable.watcher",
	version: 1,
	initial: () => ({ phase: "start" }),
	phases: {
		start: async (task, runtime, context) => {
			if (task.input.kind === "timer") {
				return runtime.sleepUntil(runtime.now() + (task.input.seconds ?? 60) * 1000, { phase: "fire" }, context);
			}
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "run" } }), context);
		},
		run: async (task, runtime, context) => {
			if (task.input.kind === "file") return runFile(task, runtime, context);
			if (task.input.pane) return runPane(task, runtime, context);
			const resumed = (await runtime.memo<boolean>("started", context)) === true;
			if (resumed && !task.input.restartOnResume) {
				await report(
					runtime,
					task.input.name,
					`\`${task.input.command}\` was stopped when pi-durable closed and was not started again.`,
					"stopped",
					context,
				);
				return finish(runtime, context);
			}
			// Marked before it starts: a rerun knows the process was cut off.
			await runtime.memo("started", true, context);
			if (resumed) {
				const key = `restart-${runtime.now()}`;
				await report(runtime, task.input.name, `restarting \`${task.input.command}\``, key, context);
			}
			return runCommand(task, runtime, context);
		},
		fire: async (task, runtime, context) => {
			await report(runtime, task.input.name, `timer fired${task.input.note ? `: ${task.input.note}` : "."}`, "fire", context);
			await finish(runtime, context);
		},
	},
	abort: async (task, runtime, context) => {
		// Stopping a pane watcher ends its command, as stopping a hidden one does.
		const block = task.input.pane ? await runtime.memo<string>("block", context) : undefined;
		if (block !== undefined) await closePane(block);
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
	},
});

const WatchParameters = obj({
	kind: oneOf(["command", "file", "timer"], {
		description:
			"command: run a shell command in the background (a background task: a dev server, a build, a test run) and " +
			"report its exit (and output lines matching pattern); " +
			"file: report changes to a file or directory; timer: report after seconds",
	}),
	name: opt(str({ description: "A short name for reports and conversations stop" })),
	command: opt(str({ description: "command: the shell command, run in the current directory" })),
	pattern: opt(str({ description: "command: a regular expression; matching output lines are reported" })),
	once: opt(
		bool({ description: "command: report only the first match (default true); file: stop after the first change (default true)" }),
	),
	restartOnResume: opt(
		bool({ description: "command: run it again if pi-durable closed while it ran (default false: report it stopped)" }),
	),
	pane: opt(
		bool({
			description:
				"command, inside Rex: run it in a Rex tab of its own, named after the watcher, that the user can watch and read " +
				"afterwards; it keeps running if pi-durable closes and is found again on reopen. Reuse the name for a rerun: the " +
				"finished tab of the same name is replaced (default false)",
		}),
	),
	path: opt(str({ description: "file: the file or directory to watch" })),
	seconds: opt(int({ description: "timer: seconds from now" })),
	note: opt(str({ description: "timer: what the reminder is for" })),
});

/** The `watch` tool: start a background watcher of this conversation. Listed and stopped through `conversations`. */
export function createWatchExtension(defaultCwd: string): Extension {
	const watch = defineTool({
		name: "watch",
		description:
			"Start a background watcher that wakes you with a message: when a command exits or prints a matching line " +
			"(a test run, a build, a dev server becoming ready), when files change, or when a timer fires. Returns at once, " +
			"and the report arrives as a new message: keep working, or, unless you are a subagent, end your turn and act on " +
			"the report when it arrives. A subagent's turn ending is its answer, so a subagent waits for a command in one " +
			"blocking bash call instead and watches only what runs beside its work (a server); its watchers stop when it answers. " +
			"A command is also how to run a background process (a server, a long build): read what it printed so far with " +
			"conversations read <name>, " +
			"list watchers with conversations list, end one with conversations stop <name>. " +
			"A timer is a one-off reminder to you; a prompt at a time or on a recurrence (a check every hour, a report at " +
			"18:00) is the schedule tool's job, where you have it.",
		parameters: WatchParameters,
		// The keyed task makes a rerun find the watcher it started.
		replay: "safe",
		execute: async (args, api, context) => {
			const cwd = localEnvCwd(api.env) ?? (await api.agent(context)).cwd ?? defaultCwd;
			if (args.kind === "command" && !args.command) throw new Error("kind command needs command");
			if (args.kind === "file" && !args.path) throw new Error("kind file needs path");
			if (args.kind === "timer" && !(args.seconds !== undefined && args.seconds > 0)) {
				throw new Error("kind timer needs seconds > 0");
			}
			if (args.pattern !== undefined) new RegExp(args.pattern, "u");
			const path = args.path === undefined ? undefined : resolve(cwd, args.path.replace(/^@/u, ""));
			if (path !== undefined) await stat(path);
			const description =
				args.kind === "command"
					? `\`${oneLine(args.command!, 80)}\`${args.pattern === undefined ? "" : ` /${args.pattern}/`}`
					: args.kind === "file"
						? path!
						: `${args.seconds}s${args.note ? `: ${oneLine(args.note, 60)}` : ""}`;
			const name = args.name?.trim() || `${args.kind}-${api.taskId}`;
			// A pane needs a Rex server this process can reach and a command that runs on this machine.
			const wantsPane = args.kind === "command" && args.pane === true;
			const pane = wantsPane && inRex() && !(api.env instanceof SandboxExecutionEnv);
			const input: WatchInput = {
				name,
				kind: args.kind,
				cwd,
				...(args.command === undefined ? {} : { command: args.command }),
				...(args.pattern === undefined ? {} : { pattern: args.pattern }),
				...(path === undefined ? {} : { path }),
				...(args.seconds === undefined ? {} : { seconds: args.seconds }),
				...(args.note === undefined ? {} : { note: args.note }),
				once: args.once ?? true,
				restartOnResume: args.restartOnResume ?? false,
				...(pane ? { pane: true } : {}),
				...(args.kind === "command" && !pane ? { log: join(watchLogDir(), `${name.replace(/[^\w.-]+/gu, "_")}-${randomUUID()}.log`) } : {}),
			};
			// A background task of the conversation: Esc and idle waits leave it running; conversations stop ends it.
			const taskId = await api.createTask(
				Watcher,
				input,
				{ ownership: { kind: "conversation" }, background: true, abandonOnRestart: false, key: "watcher" },
				context,
			);
			// A rerun finds the task it created, with the log path chosen then, not this call's.
			const log = ((await api.getTask(taskId, context))?.input as WatchInput | undefined)?.log ?? input.log;
			await api.commit(async (tx) => {
				(await tx.doc(Background, api.conversationId)).watchers[String(taskId)] = {
					taskId,
					name,
					kind: args.kind,
					description,
				};
			}, context);
			const where = pane
				? ` in a Rex tab named ${name} (a later pane watcher with this name replaces it once it has finished)`
				: wantsPane
					? " in the background (pane: needs a Rex terminal and no sandbox)"
					: "";
			const output =
				args.kind !== "command"
					? ""
					: ` Its output so far: conversations read ${name}${log === undefined ? "" : ` (whole log: ${log})`}; conversations stop ${name} ends it.`;
			return {
				output: [{ type: "text", text: `Watching ${description} as ${name}${where} (task #${taskId}).${output}` }],
				details: { watcher: taskId, name, ...(log === undefined ? {} : { log }) },
			};
		},
	});
	return defineExtension({ name: "pi-durable-watch", tools: [watch], tasks: [Watcher] });
}

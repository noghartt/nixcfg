// `!command` and `!!command` typed in the TUI, as in pi (its docs/usage.md and interactive mode): the command runs in the
// shown conversation's environment, its output streams into a bash card, and its result becomes an entry. A `!` entry
// carries pi's bashExecution text as a user message, so the model reads it at its next request without a run starting;
// a `!!` entry is display-only and never reaches the model's context.

import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Container, type TUI } from "@earendil-works/pi-tui";
import { BashExecutionComponent, convertToLlm, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type TruncationResult, truncateTail } from "#pi/index.js";
import type { BashExecutionMessage } from "#pi/core/messages.js";
import { splitIncompleteAnsiSuffix, stripAnsi } from "#pi/utils/ansi.js";
import { sanitizeBinaryOutput } from "#pi/utils/shell.js";
import { userCommand } from "./shell-env.ts";

/** The entry a `!` or `!!` command writes once it has ended. */
export const SHELL_KIND = "pi-durable.shell";

/** A command's result as its entry keeps it: pi's bashExecution message, plus the run's ID. */
export type ShellData = {
	/** Also its request ID (`shell:<id>`), and how a card still on screen finds its entry. */
	id: string;
	command: string;
	/** The tail of the output within the bash tool's limits. */
	output: string;
	exitCode?: number;
	cancelled: boolean;
	truncated: boolean;
	/** The complete output, where the conversation's tools look (in a sandbox, on the sandbox). */
	fullOutputPath?: string;
	/** `!!`: shown, never in the model's context. */
	excludeFromContext?: boolean;
	timestamp: number;
};

/** A command still on screen before its entry: running, or ended and waiting for its turn boundary. */
export type ShellRunView = {
	readonly id: string;
	readonly conversationId: ConversationId;
	readonly command: string;
	readonly excludeFromContext: boolean;
	/** The output's tail so far, and how many characters arrived in all, so a card appends only what is new. */
	readonly text: string;
	readonly total: number;
	readonly result?: ShellData;
};

/** `!command` (into the context) or `!!command` (not); a bare `!` is not a command and goes to the model, as in pi. */
export function parseShellInput(text: string): { command: string; excludeFromContext: boolean } | undefined {
	if (!text.startsWith("!")) return undefined;
	const excludeFromContext = text.startsWith("!!");
	const command = text.slice(excludeFromContext ? 2 : 1).trim();
	return command === "" ? undefined : { command, excludeFromContext };
}

/** pi's own message for the command, for its tree and for the text the model reads. */
export function bashMessage(data: ShellData): BashExecutionMessage {
	return {
		role: "bashExecution",
		command: data.command,
		output: data.output,
		exitCode: data.exitCode,
		cancelled: data.cancelled,
		truncated: data.truncated,
		...(data.fullOutputPath === undefined ? {} : { fullOutputPath: data.fullOutputPath }),
		...(data.excludeFromContext === true ? { excludeFromContext: true } : {}),
		timestamp: data.timestamp,
	};
}

/** What the model reads for a `!` command: pi's conversion of its bashExecution message, word for word. */
export function shellContextText(data: ShellData): string {
	const [message] = convertToLlm([{ ...bashMessage(data), excludeFromContext: false }]);
	const content = message?.role === "user" ? message.content : "";
	return typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The entry's draft: with a user message for `!`, display-only for `!!` (Durable appends that at once, busy or idle). */
export function shellEntry(data: ShellData) {
	const json = data as unknown as Record<string, string | number | boolean>;
	if (data.excludeFromContext === true) return { kind: SHELL_KIND, data: json };
	return {
		kind: SHELL_KIND,
		data: json,
		model: [{ role: "user" as const, content: shellContextText(data), timestamp: data.timestamp }],
	};
}

/** pi keeps this much of the output in memory while a command runs; the rest is in the full-output file. */
const KEPT_CHARS = DEFAULT_MAX_BYTES * 2;

/** The output as pi's bash executor cleans it (ANSI, binary garbage, carriage returns), its tail kept. */
class OutputTail {
	readonly #chunks: string[] = [];
	readonly #pending = { stdout: "", stderr: "" };
	#kept = 0;
	discarded = false;
	total = 0;

	push(raw: string, stream: "stdout" | "stderr"): void {
		const { complete, pending } = splitIncompleteAnsiSuffix(this.#pending[stream] + raw);
		this.#pending[stream] = pending;
		this.#append(complete);
	}

	flush(): void {
		for (const stream of ["stdout", "stderr"] as const) {
			this.#append(this.#pending[stream]);
			this.#pending[stream] = "";
		}
	}

	get text(): string {
		return this.#chunks.join("");
	}

	#append(raw: string): void {
		const text = sanitizeBinaryOutput(stripAnsi(raw)).replace(/\r/gu, "");
		if (text === "") return;
		this.#chunks.push(text);
		this.#kept += text.length;
		this.total += text.length;
		while (this.#kept > KEPT_CHARS && this.#chunks.length > 1) {
			this.#kept -= this.#chunks.shift()!.length;
			this.discarded = true;
		}
	}
}

type Run = {
	readonly id: string;
	readonly conversationId: ConversationId;
	readonly command: string;
	readonly excludeFromContext: boolean;
	readonly controller: AbortController;
	readonly tail: OutputTail;
	result?: ShellData;
	running: boolean;
	/** Until its entry is submitted: a command that ended still has its write in flight, which closing must wait for. */
	recording: boolean;
	done?: Promise<ShellData | undefined>;
};

/** What a command needs from the session. */
export interface ShellHost {
	/** The conversation's environment, as its tools get it: its worktree, its or the session's sandbox, else local. */
	env(conversation: Conversation, context: Context): Promise<ExecutionEnv>;
	/** pi's `shellCommandPrefix`, joined to the command with a newline. */
	prefix(): string | undefined;
	notify(level: "info" | "warning" | "error", message: string): void;
	now(): number;
}

/** A card stays this long after its entry was placed, so the transcript has shown the entry by the time it goes. */
const PLACED_GRACE_MS = 2_000;
/** Streamed output reaches the view at most this often; `yes` would otherwise redraw the screen without pause. */
const CHANGE_INTERVAL_MS = 50;
/** How long closing waits for aborted commands to record themselves. */
const CLOSE_WAIT_MS = 5_000;

/**
 * The session's `!` commands, one at a time as in pi. A command writes nothing before it ends, then its entry once, with
 * its request ID: a crash mid-command loses it and never reruns it.
 */
export class ShellCommands {
	readonly #host: ShellHost;
	readonly #onChange: () => void;
	#runs: Run[] = [];
	#timer: NodeJS.Timeout | undefined;
	#dirty = false;
	#closed = false;

	constructor(host: ShellHost, onChange: () => void) {
		this.#host = host;
		this.#onChange = onChange;
	}

	/** Commands of a conversation still on screen before their entries. */
	views(id: ConversationId): ShellRunView[] {
		return this.#runs
			.filter((run) => run.conversationId === id)
			.map((run) => ({
				id: run.id,
				conversationId: run.conversationId,
				command: run.command,
				excludeFromContext: run.excludeFromContext,
				text: run.tail.text,
				total: run.tail.total,
				...(run.result === undefined ? {} : { result: run.result }),
			}));
	}

	/** The conversation a command is running in, if one is. */
	get running(): ConversationId | undefined {
		return this.#runs.find((run) => run.running)?.conversationId;
	}

	/** Start a command in the background; false when one is already running. */
	start(conversation: Conversation, command: string, excludeFromContext: boolean): boolean {
		if (this.#closed || this.running !== undefined) return false;
		void this.run(conversation, command, excludeFromContext);
		return true;
	}

	/**
	 * Run a command to its end and record it; undefined when it could not run (no environment, a spawn error), which is
	 * said as a notice and recorded nowhere, as pi does.
	 */
	run(conversation: Conversation, command: string, excludeFromContext: boolean): Promise<ShellData | undefined> {
		if (this.#closed) return Promise.reject(new Error("The session is closing"));
		if (this.running !== undefined) return Promise.reject(new Error("A shell command is already running"));
		const run: Run = {
			id: randomUUID(),
			conversationId: conversation.id,
			command,
			excludeFromContext,
			controller: new AbortController(),
			tail: new OutputTail(),
			running: true,
			recording: true,
		};
		this.#runs.push(run);
		this.#changed();
		run.done = this.#execute(conversation, run).catch((error: unknown) => {
			this.#host.notify("error", `Shell command failed: ${error instanceof Error ? error.message : String(error)}`);
			this.#remove(run);
			return undefined;
		})
			.finally(() => {
				run.recording = false;
			});
		return run.done;
	}

	/** Esc: abort the command running in this conversation; false when none is. */
	abort(id: ConversationId): boolean {
		const run = this.#runs.find((candidate) => candidate.running && candidate.conversationId === id);
		if (run === undefined) return false;
		run.controller.abort();
		return true;
	}

	/**
	 * Abort what runs and let it record itself as cancelled, and let a command that just ended finish submitting its entry
	 * (it is no longer running, but the session must stay open until the write is accepted), bounded; nothing starts
	 * afterwards.
	 */
	async close(): Promise<void> {
		this.#closed = true;
		const recording = this.#runs.filter((run) => run.recording);
		for (const run of recording) if (run.running) run.controller.abort();
		await Promise.race([
			Promise.all(recording.map((run) => run.done)),
			new Promise((resolve) => setTimeout(resolve, CLOSE_WAIT_MS).unref()),
		]);
		if (this.#timer !== undefined) clearTimeout(this.#timer);
	}

	async #execute(conversation: Conversation, run: Run): Promise<ShellData | undefined> {
		const signal = run.controller.signal;
		const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
		let env: ExecutionEnv;
		try {
			env = await this.#host.env(conversation, context);
		} catch (error) {
			// A session sandbox still being made is waited for; Esc meanwhile, or a failed one, runs nothing.
			const reason = error instanceof Error ? error.message : String(error);
			this.#host.notify(signal.aborted ? "info" : "error", signal.aborted ? "Shell command cancelled before it started." : `Shell command not run: ${reason}`);
			this.#remove(run);
			return undefined;
		}
		const prefix = this.#host.prefix();
		const result = await env.exec(
			prefix ? `${prefix}\n${run.command}` : run.command,
			// The user's own command: it runs without the git defaults the model's commands get (src/shell-env.ts).
			userCommand({
				onOutput: (text, _context, info) => {
					run.tail.push(text, info.stream);
					this.#changed();
				},
				// The bash tool's thresholds: past them the environment keeps the complete output in a file.
				spill: { afterBytes: DEFAULT_MAX_BYTES, afterLines: DEFAULT_MAX_LINES },
			}),
			context,
		);
		run.tail.flush();
		if (!result.ok && result.error.code !== "aborted") throw result.error;
		const cancelled = !result.ok;
		const spillPath = result.ok ? result.value.spillPath : result.error.spillPath;
		const truncation = truncateTail(run.tail.text);
		const data: ShellData = {
			id: run.id,
			command: run.command,
			output: truncation.truncated ? truncation.content : run.tail.text,
			...(result.ok ? { exitCode: result.value.exitCode } : {}),
			cancelled,
			truncated: run.tail.discarded || truncation.truncated,
			...(spillPath === undefined ? {} : { fullOutputPath: spillPath }),
			...(run.excludeFromContext ? { excludeFromContext: true } : {}),
			timestamp: this.#host.now(),
		};
		run.result = data;
		run.running = false;
		this.#changed();
		// Idle, or `!!`: placed at once. Busy: queued, placed at the conversation's next turn boundary, never a run of its
		// own. Not under the command's abort: a cancelled command is recorded as cancelled.
		const submission = await conversation.submit(
			{ type: "write", requestId: `shell:${run.id}`, entry: shellEntry(data) },
			BACKGROUND_CONTEXT,
		);
		void submission
			.wait(BACKGROUND_CONTEXT)
			.catch(() => undefined)
			.then(() => setTimeout(() => this.#remove(run), PLACED_GRACE_MS).unref());
		return data;
	}

	#remove(run: Run): void {
		run.running = false;
		this.#runs = this.#runs.filter((candidate) => candidate !== run);
		this.#changed();
	}

	#changed(): void {
		if (this.#timer !== undefined) {
			this.#dirty = true;
			return;
		}
		this.#onChange();
		const tick = (): void => {
			if (!this.#dirty) {
				this.#timer = undefined;
				return;
			}
			this.#dirty = false;
			this.#onChange();
			this.#timer = setTimeout(tick, CHANGE_INTERVAL_MS);
			this.#timer.unref();
		};
		this.#timer = setTimeout(tick, CHANGE_INTERVAL_MS);
		this.#timer.unref();
	}
}

/** A recorded command's card in the transcript, as pi shows its bashExecution messages (dim for `!!`). */
export function shellCard(data: ShellData, ui: TUI, expanded: boolean): BashExecutionComponent {
	const card = new BashExecutionComponent(data.command, ui, data.excludeFromContext === true);
	card.setExpanded(expanded);
	if (data.output) card.appendOutput(data.output);
	card.setComplete(data.exitCode, data.cancelled, truncatedMark(data), data.fullOutputPath);
	return card;
}

function truncatedMark(data: ShellData): TruncationResult | undefined {
	return data.truncated ? ({ truncated: true, content: data.output } as TruncationResult) : undefined;
}

/** A card holding more than this is rebuilt from the run's tail, so a long stream does not grow it without bound. */
const CARD_CHARS = DEFAULT_MAX_BYTES * 4;

/**
 * Cards of the commands still on screen before their entries, below the transcript: they stream while the command runs,
 * and each goes once the transcript shows its entry (at once when idle, at the next turn boundary while the agent works).
 */
export class ShellCards {
	readonly container = new Container();
	readonly #ui: TUI;
	readonly #cards = new Map<string, { component: BashExecutionComponent; shown: number; size: number; complete: boolean }>();
	#order = "";
	#expanded = false;

	constructor(ui: TUI) {
		this.#ui = ui;
	}

	/** IDs of the commands with a card here, which the queue panel need not list again. */
	ids(): ReadonlySet<string> {
		return new Set(this.#cards.keys());
	}

	sync(runs: readonly ShellRunView[], entries: readonly EntryRecord[]): void {
		const placed = new Set(
			entries.flatMap((entry) => (entry.kind === SHELL_KIND ? [String((entry.data as { id?: unknown } | undefined)?.id)] : [])),
		);
		const shown = runs.filter((run) => !placed.has(run.id));
		for (const [id, card] of this.#cards) {
			if (shown.some((run) => run.id === id)) continue;
			card.component.setComplete(undefined, true);
			this.#cards.delete(id);
		}
		for (const run of shown) this.#update(run);
		const order = shown.map((run) => run.id).join(",");
		if (order === this.#order) return;
		this.#order = order;
		this.container.clear();
		for (const run of shown) this.container.addChild(this.#cards.get(run.id)!.component);
	}

	setExpanded(expanded: boolean): void {
		this.#expanded = expanded;
		for (const card of this.#cards.values()) card.component.setExpanded(expanded);
	}

	dispose(): void {
		for (const card of this.#cards.values()) card.component.setComplete(undefined, true);
		this.#cards.clear();
		this.container.clear();
		this.#order = "";
	}

	#update(run: ShellRunView): void {
		let card = this.#cards.get(run.id);
		const delta = run.total - (card?.shown ?? 0);
		if (card === undefined || delta > run.text.length || card.size + delta > CARD_CHARS) {
			card?.component.setComplete(undefined, true);
			const component = new BashExecutionComponent(run.command, this.#ui, run.excludeFromContext);
			component.setExpanded(this.#expanded);
			if (run.text) component.appendOutput(run.text);
			card = { component, shown: run.total, size: run.text.length, complete: false };
			this.#cards.set(run.id, card);
			// A rebuilt card is a new component: the container must take it.
			this.#order = "";
		} else if (delta > 0) {
			card.component.appendOutput(run.text.slice(run.text.length - delta));
			card.shown = run.total;
			card.size += delta;
		}
		if (run.result !== undefined && !card.complete) {
			card.component.setComplete(run.result.exitCode, run.result.cancelled, truncatedMark(run.result), run.result.fullOutputPath);
			card.complete = true;
		}
	}
}

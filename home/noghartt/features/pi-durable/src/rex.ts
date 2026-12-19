import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { LiveState, PromptInput } from "@earendil-works/pi-durable";
import { lastAnswer, type DurableView } from "./runtime.ts";
import { Identity } from "./state.ts";

/**
 * Rex integration: pi-durable inside a Rex terminal (REX_BLOCK or REX_SESSION set) reports what it is doing with the Program Status
 * Protocol (OSC 7501), and its prompt carries Rex's own session-start context. Outside Rex both stay off.
 * https://www.superlogical.com/rex/docs/build/program-status
 */
export function inRex(): boolean {
	// Rex 0.1 sets REX_BLOCK (the pane, whose full ID also selects its session for `-s`); older builds set REX_SESSION.
	return Boolean(process.env.REX_BLOCK || process.env.REX_SESSION);
}

const APP = "pi-durable";

/** Free text as the protocol carries it: one line without control characters, base64 of UTF-8 within `bytes`. */
function encode(text: string, bytes: number): string {
	let line = text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").trim();
	while (Buffer.byteLength(line) > bytes) line = line.slice(0, Math.floor(line.length * 0.9));
	return Buffer.from(line).toString("base64");
}

export type Report = {
	state: "idle" | "working" | "done" | "blocked" | "error" | "clear";
	id?: string;
	kind?: "permission" | "question" | "auth";
	title?: string;
	msg?: string;
};

/** A Program Status report as its OSC 7501 sequence; `app` names the reporter (the Rex board reports as its own app). */
export function sequence(report: Report, app = APP): string {
	const pairs = [`state=${report.state}`];
	if (report.id !== undefined) pairs.push(`id=${report.id}`);
	if (report.kind !== undefined) pairs.push(`kind=${report.kind}`);
	// Every report replaces its record, so `app` goes on each root report; children inherit it.
	if (report.id === undefined && report.state !== "clear") pairs.push(`app=${app}`);
	if (report.title) pairs.push(`title=${encode(report.title, 160)}`);
	if (report.msg) pairs.push(`msg=${encode(report.msg, 1500)}`);
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

/** What the shown conversation's run is doing, in a few words. */
function working(live: LiveState): string {
	const tool = live.tools?.find((slot) => slot.status === "running");
	if (tool !== undefined) return `Running ${tool.name}`;
	const parked = live.tools?.find((slot) => slot.status === "sleeping" || slot.status === "waiting");
	if (parked !== undefined) return `Waiting on ${parked.name}`;
	if (live.generation?.retry !== undefined) return `Retrying: ${live.generation.retry.error}`;
	if (live.compactions?.[0] !== undefined) return "Compacting";
	return "Working";
}

/**
 * Turns views into status reports: the root record follows the shown conversation (working, blocked on an approval,
 * then done or error with the answer's first line, idle after Esc), and each other conversation at work (subagents,
 * branches) gets a child record under `agents/`. Only changes are written.
 */
export class RexStatus {
	readonly #write: (data: string) => void;
	#view: DurableView | undefined;
	#approval: string | undefined;
	#root: Report = { state: "idle" };
	#rootSent = "";
	readonly #children = new Map<string, string>();

	constructor(write: (data: string) => void) {
		this.#write = write;
		this.#send(this.#root);
	}

	update(view: DurableView): void {
		this.#view = view;
		this.#flush();
	}

	/** An approval is shown (its title) or answered (`undefined`). */
	approval(title: string | undefined): void {
		this.#approval = title;
		this.#flush();
	}

	/** Leaving: no record should outlive the program the user just closed. */
	close(): void {
		this.#write(sequence({ state: "clear" }));
	}

	#flush(): void {
		const view = this.#view;
		if (view === undefined) return;
		const live = (view.conversation.docs["pi.live"] ?? {}) as LiveState;
		const others = view.activity.filter((item) => item.kind === "conversation");
		const before = this.#root.state;
		if (this.#approval !== undefined) {
			this.#root = { state: "blocked", kind: "permission", msg: this.#approval };
		} else if (live.run !== undefined) {
			this.#root = { state: "working", msg: working(live) };
		} else if (others.length > 0) {
			this.#root = { state: "working", msg: `${others.length} agent${others.length === 1 ? "" : "s"} at work` };
		} else if (before === "working" || before === "blocked") {
			// Done and error stay until a run starts again: Rex clears them once the user has looked.
			const failure = live.runFailure;
			if (failure?.reason === "aborted") this.#root = { state: "idle" };
			else if (failure !== undefined) {
				this.#root = { state: "error", msg: failure.detail ?? failure.reason.replaceAll("_", " ") };
			} else {
				const answer = lastAnswer(view.conversation)?.split("\n").find((line) => line.trim());
				this.#root = { state: "done", msg: answer ?? "Finished" };
			}
		}
		this.#send(this.#root);

		const seen = new Set<string>();
		for (const item of others) {
			const id = `agents/${String(item.conversationId ?? item.key).replace(/[^A-Za-z0-9_.+-]/gu, "_").slice(0, 32)}`;
			seen.add(id);
			const text = sequence({ state: "working", id, title: item.label, msg: item.status });
			if (this.#children.get(id) === text) continue;
			this.#children.set(id, text);
			this.#write(text);
		}
		for (const id of this.#children.keys()) {
			if (seen.has(id)) continue;
			this.#children.delete(id);
			this.#write(sequence({ state: "clear", id }));
		}
	}

	#send(report: Report): void {
		const text = sequence(report);
		if (text === this.#rootSent) return;
		this.#rootSent = text;
		this.#write(text);
	}
}

// Rex's context tells the agent to rename the Rex session, but one session holds many tabs (one agent each), so the
// agent names its own tab instead, as the rex skill (features/cli/agents/skills/rex) also says. Matches Rex's paragraph
// by its opening; if Rex rewords it, ours is appended.
const SESSION_NAMING = /^Name the session\b[\s\S]*?(?=\n\s*\n|$(?![\s\S]))/m;

export function nameTab(text: string, window: string | undefined): string {
	const target = window ?? "<window_id from `rex whoami --json`>";
	const paragraph = [
		"Name this tab (a Rex window) as part of handling the first request that identifies the work; never rename",
		`the Rex session, which holds other tabs. Run \`rex window rename -s "\${REX_SESSION:-$REX_BLOCK}" ${target} <label>\``,
		"without waiting for the user to ask and before loading the skill. Use two to four lowercase words joined by",
		"hyphens, such as `fix-login-redirect`. Name the task. Keep the existing label if it already describes the",
		"same work.",
		"",
		USE_REX,
	].join("\n");
	return SESSION_NAMING.test(text) ? text.replace(SESSION_NAMING, paragraph) : `${text}\n\n${paragraph}`;
}

/**
 * When to reach for Rex, as triggers the model can match against what it is about to do: a general "use Rex
 * proactively" with a pointer to a skill left agents renaming their tab and nothing else. The one place `watch`'s `pane`
 * is suggested (with SUBAGENT_REX and MEMBER_REX; the parameter's description says a rerun under the same name replaces
 * the finished tab), so a conversation outside Rex, which gets no rex section, never hears of it. Mirrored in pi-next's rex extension, which has no `watch` tool.
 */
export const USE_REX = [
	"Use Rex unprompted where it lets the user see and check your work; the rex skill has the commands (read it before",
	"your first Rex step beyond naming the tab):",
	"- Test suites, builds and dev servers the user may want to watch run in a visible tab, not hidden in your shell:",
	"  `watch` with `pane: true` (a tab of its own that wakes you on exit), or `rex window new ... --focus=false`.",
	"- Diffs, logs or reports for the user longer than about 40 lines go in a tab they can scroll instead of your answer,",
	"  which summarises them.",
	"- When the user mentions a failure, a server or another pane, read that pane with its scrollback",
	"  (`rex block call ... format`) instead of asking for a paste.",
	"- Before editing a checkout another agent may be working in, check its pane's `program_status`.",
	"- Report a verified result with where it is shown (\"tests pass, exit 0, in the `Tests` tab\").",
	"Quick, quiet commands stay in plain bash. Open panes with --focus=false and close the ones you no longer need.",
].join("\n");

const SUBAGENT_REX_HEAD = [
	"You run inside Rex, as a subagent of the session in the user's pane (`$REX_BLOCK`; scope Rex commands with",
	'`-s "${REX_SESSION:-$REX_BLOCK}"`). Never rename, focus or type into that pane or its tab. You may read other',
	"panes (`rex block call -s ... -b BLOCK format '{\"trim\":true,\"unwrap\":true}'`), check other agents'",
];

/**
 * What a subagent hears about Rex: none of Rex's session-start text, which tells the agent to name the tab, and that tab
 * belongs to the conversation the user talks to. It may still read panes and run a server where the user can see it;
 * how it waits for its own jobs is its bash rules' (SUBAGENT_WAIT in `src/prompt.ts`), not said again here.
 */
export const SUBAGENT_REX = [
	...SUBAGENT_REX_HEAD,
	"`program_status`, and run a server the user may want to watch beside your work in a tab of its own (`watch` with",
	"`pane: true` and a name that says it is yours, reused for reruns; the tab closes when the watcher stops). Open",
	"nothing else in Rex unless your task asks. The rex skill has the commands.",
].join("\n");

/** A swarm member's: it waits on the board, so a long job it may want to watch runs in a pane watcher. */
export const MEMBER_REX = [
	...SUBAGENT_REX_HEAD,
	"`program_status`, and run a long job the user may want to watch in a tab of its own (`watch` with `pane: true` and",
	"a name that says it is yours, reused for reruns); only for jobs worth watching live, never for each quick check.",
	"Close it when you are done unless it shows a failure. Open nothing else in Rex unless your task asks. The rex skill",
	"has the commands.",
].join("\n");

const rex = (args: string[]): Promise<string | undefined> =>
	promisify(execFile)(rexBinary(), [...args, "--autostart=false"], { timeout: 3000 })
		.then(({ stdout }) => stdout.trim() || undefined)
		.catch(() => undefined);

/** Rex's session-start context with tab naming in place of session naming. */
export async function readRexContext(): Promise<string | undefined> {
	const [text, whoami] = await Promise.all([
		rex(["__internal", "session-start", "--agent", "pi"]),
		rex(["whoami", "--json"]),
	]);
	if (text === undefined) return undefined;
	let window: string | undefined;
	try {
		const id = whoami === undefined ? undefined : (JSON.parse(whoami) as { window_id?: unknown }).window_id;
		if (typeof id === "string" && id) window = id;
	} catch {}
	return nameTab(text, window);
}

/**
 * Rex's session-start context, as its hook gives Claude Code and Codex: the session and pane IDs and how to use the
 * `rex` CLI. Read once per process from the installed `rex`, so a Rex upgrade updates it. Subagents get
 * {@link SUBAGENT_REX} (swarm members {@link MEMBER_REX}) instead: Rex's text tells the agent to name its Rex tab,
 * which belongs to the conversation the user talks to.
 */
export function createRexContext(): ((input: PromptInput, context: Context) => Promise<string | undefined>) | undefined {
	if (!inRex()) return undefined;
	// Read once; a missing or broken `rex` leaves the section out rather than running again for every request.
	let text: Promise<string | undefined> | undefined;
	return async (input, context) => {
		const identity = await input.read.snapshot(Identity, input.conversationId, context);
		if (identity?.parent !== undefined) return identity.swarm === true ? MEMBER_REX : SUBAGENT_REX;
		return (text ??= readRexContext());
	};
}

/**
 * What `-s` takes to select this pane's Rex session: REX_SESSION where Rex sets it, since servers that set it reject a
 * block ID there ("is a block ID, not a session"); else REX_BLOCK, whose full ID selects its session on Rex 0.1, which
 * sets no REX_SESSION.
 */
export function rexSessionScope(): string | undefined {
	return process.env.REX_SESSION || process.env.REX_BLOCK || undefined;
}

/** Where /tree opens a conversation beside this pane: a split to its right, or a new tab. */
export type RexPlacement = "split" | "tab";

/** The `rex` CLI; PI_DURABLE_REX replaces it (the tests use a stand-in). */
export function rexBinary(): string {
	return process.env.PI_DURABLE_REX || "rex";
}

/** pi-durable as the user would start it: by name on the login shell's PATH, the outer wrapper setting the agent dir. */
export function piDurableBinary(): string {
	return process.env.PI_DURABLE_BIN || "pi-durable";
}

/**
 * The `rex` arguments that open `command` in a split to the right of this pane or in a new tab of this Rex session,
 * started in `cwd` under `label`. `--autostart=false` goes before the `--` that starts the command.
 */
export function rexOpenArgs(placement: RexPlacement, options: { cwd: string; label: string; command: readonly string[] }): string[] {
	const block = process.env.REX_BLOCK;
	const scope = rexSessionScope();
	const args =
		placement === "split"
			? ["split", ...(block ? ["-b", block] : []), "--split=right", "-c", options.cwd, "--label", options.label]
			: ["window", "new", ...(scope ? ["-s", scope] : []), options.label, "-c", options.cwd];
	return [...args, "--autostart=false", "--", ...options.command];
}

/** Open any command (a pi-durable one, usually) in a Rex split or tab. Resolves with an error message, or undefined once Rex made the pane. */
export async function openInRex(
	placement: RexPlacement,
	options: { cwd: string; label: string; command: readonly string[] },
): Promise<string | undefined> {
	if (!inRex()) return "Not inside Rex.";
	try {
		await promisify(execFile)(rexBinary(), rexOpenArgs(placement, options), { timeout: 10_000 });
		return undefined;
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim();
		return `Rex could not open the ${placement === "split" ? "split" : "tab"}: ${stderr || (error instanceof Error ? error.message : String(error))}`;
	}
}

/**
 * Write text for a pane opened through Rex (a draft for its editor, a first prompt) to a file under the session's
 * `drafts/`: a file, not an argument, since the text may be long and Rex passes the command through the login shell.
 * The reader deletes it (`takeHandoff`); one whose pane never started is removed here after an hour, and the caller
 * removes it when the pane could not be opened. Only the user can read it: it may carry the session's text.
 */
export async function writeHandoff(sessionDirectory: string, text: string): Promise<string> {
	const dir = join(sessionDirectory, "drafts");
	await mkdir(dir, { recursive: true });
	for (const name of await readdir(dir).catch(() => [] as string[])) {
		const path = join(dir, name);
		const info = await stat(path).catch(() => undefined);
		if (info !== undefined && Date.now() - info.mtimeMs > 3_600_000) await rm(path, { force: true });
	}
	const path = join(dir, `${randomUUID()}.txt`);
	await writeFile(path, text, { mode: 0o600 });
	return path;
}

const HANDOFF_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.txt$/u;

/** Whether `path` is a file `writeHandoff` wrote: `<uuid>.txt` in a session's `drafts/`, so it may be deleted once read. */
export function isHandoff(path: string): boolean {
	return HANDOFF_NAME.test(basename(path)) && basename(dirname(path)) === "drafts";
}

/**
 * Read a handoff file once: its text (undefined when it is gone). It is deleted only when it is one `writeHandoff`
 * wrote ({@link isHandoff}); any other path given to `--draft` / `--prompt-file` is read and left alone. A directory or
 * an unreadable file throws, for the caller to say so.
 */
export async function takeHandoff(path: string): Promise<string | undefined> {
	const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${path}: ${error.code ?? error.message}`);
	});
	if (info === undefined) return undefined;
	const ours = info.isFile() && isHandoff(path);
	if (!ours && !(await stat(path).then((target) => target.isFile(), () => false))) throw new Error(`Cannot read ${path}: not a regular file`);
	let text: string;
	try {
		text = await readFile(path, "utf-8");
	} catch (error) {
		throw new Error(`Cannot read ${path}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
	}
	if (ours) await rm(path, { force: true });
	return text;
}

/**
 * Open `pi-durable follow` on one conversation of this session in a Rex split or tab; it shows the conversation live
 * and sends its prompts back to this process. Resolves with an error message, or undefined once Rex made the pane.
 */
export async function openFollower(
	placement: RexPlacement,
	options: { cwd: string; directory: string; conversation: number; label: string; draft?: string },
): Promise<string | undefined> {
	if (!inRex()) return "Not inside Rex: open the branch here with Enter, or peek at it.";
	const command = [
		piDurableBinary(),
		"follow",
		"--session",
		options.directory,
		"--conversation",
		String(options.conversation),
		...(options.draft === undefined ? [] : ["--draft", options.draft]),
	];
	return openInRex(placement, { cwd: options.cwd, label: options.label, command });
}

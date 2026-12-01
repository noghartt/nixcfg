// The Rex board's data (`pi-durable rex`): every pi-durable session on this machine joined with the Rex pane it runs
// in, sorted by what it needs from the user. No TUI here, so the tests drive it with a stand-in `rex`.

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { rexBinary, rexOpenArgs, piDurableBinary } from "./rex.ts";
import { isSessionOpen, listAllSessions, type SessionListing } from "./sessions.ts";

/** Runs the `rex` CLI with `args` and resolves with its stdout; rejects when it fails. */
export type RexRun = (args: readonly string[]) => Promise<string>;

/** `args` with `--autostart=false`, before the `--` that starts a command so the command never gets it. */
export function noAutostart(args: readonly string[]): string[] {
	if (args.includes("--autostart=false")) return [...args];
	const dashes = args.indexOf("--");
	return dashes < 0 ? [...args, "--autostart=false"] : [...args.slice(0, dashes), "--autostart=false", ...args.slice(dashes)];
}

/** The installed `rex`, never starting a server that is not running. */
export const runRex: RexRun = async (args) => {
	const { stdout } = await promisify(execFile)(rexBinary(), noAutostart(args), { timeout: 5000 });
	return stdout;
};

/** What a pi-durable process reported to its pane with OSC 7501 (its root record). */
export interface PaneStatus {
	readonly state: string;
	readonly msg?: string;
	readonly pid?: number;
	readonly updated?: string;
	/** Child records: its subagents and branches at work. */
	readonly agents: number;
}

/** One Rex terminal pane, where it sits, and the pi-durable status it holds (if any). */
export interface RexPane {
	readonly session: string;
	readonly sessionLabel?: string;
	readonly window: string;
	readonly windowLabel?: string;
	/** 1-based position of its tab in the session, as `rex focus` takes it. */
	readonly windowIndex: number;
	readonly block: string;
	readonly status?: PaneStatus;
}

const APP = "pi-durable";
const PROBES_AT_ONCE = 8;

interface ViewBlock {
	block_id?: string;
	creator_name?: string;
}
interface ViewLayer {
	blocks?: ViewBlock[];
}
interface ViewWindow {
	window_id?: string;
	label?: string;
	layers?: ViewLayer[];
}
interface StatusRecord {
	id?: string;
	state?: string;
	app?: string;
	effective_app?: string;
	msg?: string;
	updated_at?: string;
	owner?: { pid?: number };
}

/** pi-durable's records in one pane's `program_status` answer; undefined when no pi-durable reported there. */
export function parsePaneStatus(output: string): PaneStatus | undefined {
	let records: StatusRecord[];
	try {
		records = (JSON.parse(output) as { records?: StatusRecord[] }).records ?? [];
	} catch {
		return undefined;
	}
	const ours = records.filter((record) => (record.effective_app ?? record.app) === APP);
	const root = ours.find((record) => record.id === undefined || record.id === "");
	if (root?.state === undefined) return undefined;
	return {
		state: root.state,
		...(root.msg ? { msg: root.msg } : {}),
		...(typeof root.owner?.pid === "number" ? { pid: root.owner.pid } : {}),
		...(root.updated_at ? { updated: root.updated_at } : {}),
		agents: ours.filter((record) => record.id !== undefined && record.id !== "" && record.state === "working").length,
	};
}

async function mapLimited<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await map(items[index]!);
		}
	});
	await Promise.all(lanes);
	return results;
}

/**
 * Every terminal pane on the Rex server with the pi-durable status it holds. Empty when Rex is not running; a session
 * or pane that disappears mid-read is skipped.
 */
export async function readRexPanes(run: RexRun = runRex): Promise<RexPane[]> {
	let sessions: { session_id?: string; label?: string }[];
	try {
		sessions = (JSON.parse(await run(["ls", "--json"])) as { sessions?: typeof sessions }).sessions ?? [];
	} catch {
		return [];
	}
	const panes: Omit<RexPane, "status">[] = [];
	await Promise.all(
		sessions.map(async ({ session_id: session, label }) => {
			if (!session) return;
			let windows: ViewWindow[];
			try {
				windows = (JSON.parse(await run(["api", "call", "-s", session, "session.view", "{}"])) as { windows?: ViewWindow[] }).windows ?? [];
			} catch {
				return;
			}
			windows.forEach((window, index) => {
				if (!window.window_id) return;
				for (const layer of window.layers ?? []) {
					for (const block of layer.blocks ?? []) {
						if (!block.block_id || (block.creator_name !== undefined && !block.creator_name.endsWith(".terminal"))) continue;
						panes.push({
							session,
							...(label ? { sessionLabel: label } : {}),
							window: window.window_id,
							...(window.label ? { windowLabel: window.label } : {}),
							windowIndex: index + 1,
							block: block.block_id,
						});
					}
				}
			});
		}),
	);
	return mapLimited(panes, PROBES_AT_ONCE, async (pane) => {
		const output = await run(["block", "call", "-s", pane.session, "-b", pane.block, "program_status"]).catch(() => undefined);
		const status = output === undefined ? undefined : parsePaneStatus(output);
		return status === undefined ? pane : { ...pane, status };
	});
}

/** What a session needs, most urgent first. */
export type BoardState = "blocked" | "error" | "done" | "working" | "idle" | "closed";

export const STATE_ORDER: readonly BoardState[] = ["blocked", "error", "done", "working", "idle", "closed"];

/** One session on the board. */
export interface BoardRow {
	readonly session: SessionListing;
	readonly open: boolean;
	readonly state: BoardState;
	/** The Rex pane its process runs in; absent when closed or open outside Rex (or on another Rex server). */
	readonly pane?: RexPane;
}

function stateOf(open: boolean, live: SessionListing["live"], pane: RexPane | undefined): BoardState {
	if (!open) return "closed";
	switch (pane?.status?.state) {
		case "blocked":
			return "blocked";
		case "error":
			return "error";
		case "done":
			// A subagent still at work keeps it working, whatever the shown conversation said last.
			return live?.busy === true ? "working" : "done";
		case "working":
			return "working";
	}
	return live?.busy === true ? "working" : "idle";
}

/** Sessions joined with their panes (by the pid that owns the pane's pi-durable record), most urgent first. */
export function joinBoard(sessions: readonly { session: SessionListing; open: boolean }[], panes: readonly RexPane[]): BoardRow[] {
	const byPid = new Map<number, RexPane>();
	for (const pane of panes) if (pane.status?.pid !== undefined) byPid.set(pane.status.pid, pane);
	const rows = sessions.map(({ session, open }): BoardRow => {
		const pane = open && session.live !== undefined ? byPid.get(session.live.pid) : undefined;
		return { session, open, state: stateOf(open, session.live, pane), ...(pane === undefined ? {} : { pane }) };
	});
	return rows.sort(
		(left, right) =>
			STATE_ORDER.indexOf(left.state) - STATE_ORDER.indexOf(right.state) ||
			right.session.modified.getTime() - left.session.modified.getTime(),
	);
}

/** Every session with whether a process holds it, joined with the Rex panes. */
export async function loadBoard(run: RexRun = runRex): Promise<BoardRow[]> {
	const [listings, panes] = await Promise.all([listAllSessions(), readRexPanes(run)]);
	const sessions = await Promise.all(listings.map(async (session) => ({ session, open: await isSessionOpen(session.path) })));
	return joinBoard(sessions, panes);
}

/** Counts by state, for the summary line and the board's own status. */
export function tally(rows: readonly BoardRow[]): Record<BoardState, number> {
	const counts = Object.fromEntries(STATE_ORDER.map((state) => [state, 0])) as Record<BoardState, number>;
	for (const row of rows) counts[row.state]++;
	return counts;
}

/**
 * What the board reports about itself to Rex, so its tab says when an agent waits: blocked while one is blocked or
 * failed, working while one works, idle otherwise.
 */
export function boardReport(rows: readonly BoardRow[]): { state: "blocked" | "working" | "idle"; msg: string } {
	const counts = tally(rows);
	const waiting = counts.blocked + counts.error;
	const parts = [
		waiting > 0 ? `${waiting} need${waiting === 1 ? "s" : ""} you` : undefined,
		counts.done > 0 ? `${counts.done} done` : undefined,
		counts.working > 0 ? `${counts.working} working` : undefined,
	].filter(Boolean);
	const msg = parts.join(" · ") || "Nothing at work";
	if (waiting > 0) return { state: "blocked", msg };
	if (counts.working > 0) return { state: "working", msg };
	return { state: "idle", msg };
}

/** The `rex` calls that bring a pane to the front: focus it in its session, then show that session in the app. */
export function jumpCommands(pane: RexPane): string[][] {
	return [
		["focus", "-s", pane.session, pane.block],
		["do", "session.select", `session_id=${pane.session}`, `window_id=${pane.window}`],
	];
}

/** Bring a pane to the front. Resolves with an error message, or undefined once Rex focused it. */
export async function jumpTo(pane: RexPane, run: RexRun = runRex): Promise<string | undefined> {
	const [focus, select] = jumpCommands(pane);
	try {
		await run(focus!);
	} catch (error) {
		return `Rex could not focus the pane: ${failure(error)}`;
	}
	// Selecting the session in the app needs a single app connected (or REX_CLIENT); the focus above still holds.
	return run(select!).then(
		() => undefined,
		(error: unknown) => `Focused in Rex session ${pane.sessionLabel ?? pane.session}; the app did not switch to it: ${failure(error)}`,
	);
}

function failure(error: unknown): string {
	const stderr = (error as { stderr?: string }).stderr?.trim();
	return stderr || (error instanceof Error ? error.message : String(error));
}

/** A tab label for a session: its name or first words, as Rex labels read (lowercase words joined by hyphens). */
export function tabLabel(session: SessionListing): string {
	const words = (session.name ?? session.firstMessage)
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, " ")
		.trim()
		.split(" ")
		.filter(Boolean)
		.slice(0, 4);
	return words.length > 0 ? words.join("-").slice(0, 40) : "pi-durable";
}

/** The `rex` arguments that reopen a closed session in a new tab of the board's Rex session. */
export function reopenArgs(session: SessionListing): string[] {
	return rexOpenArgs("tab", {
		cwd: session.cwd || homedir(),
		label: tabLabel(session),
		command: [piDurableBinary(), "--session", session.path],
	});
}

/** Reopen a closed session in a new Rex tab. Resolves with an error message, or undefined once Rex made the tab. */
export async function reopenInRex(session: SessionListing, run: RexRun = runRex): Promise<string | undefined> {
	try {
		await run(reopenArgs(session));
		return undefined;
	} catch (error) {
		return `Rex could not open the tab: ${failure(error)}`;
	}
}

/** Where a row runs, in words: `rex-session › tab`, or why it has no pane. */
export function where(row: BoardRow): string {
	if (row.pane !== undefined) {
		const tab = row.pane.windowLabel ?? `tab ${row.pane.windowIndex}`;
		return `${row.pane.sessionLabel ?? row.pane.session.slice(-8)} › ${tab}`;
	}
	if (!row.open) return "closed";
	return `outside Rex (pid ${row.session.live?.pid ?? "?"})`;
}

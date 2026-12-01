// `pi-durable rex`: the Rex board, a full-screen view of every pi-durable session that lives in its own Rex tab (or a
// floating pane). Sessions are sorted by what they need from the user; Enter jumps to a session's Rex pane, or reopens
// a closed one in a new tab. Data and Rex calls are in `rex-board.ts`.

import { homedir } from "node:os";
import {
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Input,
	ProcessTerminal,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	setCapabilityOverrides,
	setKeybindings,
	Spacer,
	Text,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import { DynamicBorder, getAgentDir, initTheme, SettingsManager } from "#pi/index.js";
import { KeybindingsManager } from "#pi/core/keybindings.js";
import { theme } from "#pi/modes/interactive/theme/theme.js";
import { InteractiveThemeController } from "#pi/modes/interactive/theme/theme-controller.js";
import { inRex, sequence } from "./rex.ts";
import {
	type BoardRow,
	type BoardState,
	boardReport,
	jumpTo,
	loadBoard,
	reopenInRex,
	type RexRun,
	runRex,
	tally,
	where,
} from "./rex-board.ts";
import type { SessionTarget } from "./sessions.ts";

export const REX_BOARD_USAGE = `Usage: pi-durable rex

Every pi-durable session on this machine in one live view, sorted by what it needs from you: blocked or
failed first, then finished, working, idle, and recently closed. Open sessions show the Rex session and tab
they run in, with what they last reported to Rex. Meant for its own Rex tab or floating pane:

  rex window new -s "$REX_SESSION" agents --focus=false -- pi-durable rex

Inside Rex its tab reports how many sessions wait on you, so the board is seen from any tab.

  enter   jump to the session's Rex pane; a closed session reopens in a new tab (here, outside Rex)
  tab     show every closed session, not only those of the last 3 days
  type    filter; esc clears the filter, then closes`;

const REFRESH_MS = 2000;
/** Closed sessions older than this are hidden until Tab or a filter shows them. */
const RECENT_MS = 3 * 86_400_000;

const SECTIONS: readonly { title: string; states: readonly BoardState[] }[] = [
	{ title: "Needs you", states: ["blocked", "error"] },
	{ title: "Done", states: ["done"] },
	{ title: "Working", states: ["working"] },
	{ title: "Idle", states: ["idle"] },
	{ title: "Closed", states: ["closed"] },
];

function age(date: Date): string {
	const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
	if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
	return `${Math.round(seconds / 86_400)}d`;
}

function shortPath(path: string): string {
	const home = homedir();
	return path.startsWith(home) ? `~${path.slice(home.length)}` : path || "(unknown directory)";
}

function icon(state: BoardState): string {
	switch (state) {
		case "blocked":
			return theme.fg("error", "◉");
		case "error":
			return theme.fg("error", "✖");
		case "done":
			return theme.fg("success", "✔");
		case "working":
			return theme.fg("warning", "●");
		case "idle":
			return theme.fg("success", "●");
		case "closed":
			return theme.fg("dim", "○");
	}
}

/** What the row says it is doing: its pane's last report, else the activity its process wrote. */
function doing(row: BoardRow): string | undefined {
	if (!row.open) return undefined;
	const agents = (row.pane?.status?.agents ?? 0) > 0 ? `${row.pane!.status!.agents} agents` : undefined;
	const text = row.pane?.status?.msg ?? row.session.live?.activity;
	return [row.state === "blocked" ? "waiting on you" : row.state === "error" ? "failed" : undefined, agents, text]
		.filter(Boolean)
		.join(" · ");
}

/** The list items: a heading per non-empty section, then its rows. */
export function boardItems(
	rows: readonly BoardRow[],
	showAllClosed: boolean,
	now = Date.now(),
): { items: SelectItem[]; search: Map<string, string>; hidden: number } {
	const items: SelectItem[] = [];
	const search = new Map<string, string>();
	let hidden = 0;
	for (const section of SECTIONS) {
		let list = rows.filter((row) => section.states.includes(row.state));
		if (section.states.includes("closed") && !showAllClosed) {
			const recent = list.filter((row) => now - row.session.modified.getTime() <= RECENT_MS);
			hidden = list.length - recent.length;
			list = recent;
		}
		if (list.length === 0) continue;
		items.push({ value: `section:${section.title}`, label: theme.bold(`${section.title} (${list.length})`), description: "" });
		for (const row of list) {
			const title = (row.session.name ?? row.session.firstMessage).replace(/\s+/g, " ");
			const live = row.open ? row.session.live : undefined;
			const details = [
				where(row),
				shortPath(row.session.cwd),
				doing(row),
				live?.model,
				live === undefined ? undefined : `$${live.cost.toFixed(2)}`,
				`${age(row.session.modified)} ago`,
			].filter(Boolean);
			search.set(row.session.path, `${title} ${details.join(" ")} ${row.state} ${row.session.id}`);
			items.push({ value: row.session.path, label: `  ${icon(row.state)} ${title}`, description: details.join(" · ") });
		}
	}
	return { items, search, hidden };
}

const SELECT_THEME: SelectListTheme = {
	selectedPrefix: (text) => theme.fg("accent", text),
	selectedText: (text) => theme.fg("accent", text),
	description: (text) => theme.fg("muted", text),
	scrollInfo: (text) => theme.fg("dim", text),
	noMatch: (text) => theme.fg("warning", text),
};

/** The board: every session sorted by what it needs, refreshed while shown. */
export class RexBoardComponent extends Container implements Focusable {
	readonly #input = new Input();
	readonly #listContainer = new Container();
	readonly #summary = new Text("", 1, 0);
	readonly #load: () => Promise<BoardRow[]>;
	readonly #onSelect: (row: BoardRow) => void;
	readonly #onClose: () => void;
	readonly #onRows: (rows: readonly BoardRow[]) => void;
	readonly #requestRender: () => void;
	#rows: BoardRow[] = [];
	#items: SelectItem[] = [];
	#search = new Map<string, string>();
	#hidden = 0;
	#showAllClosed = false;
	#notice: string | undefined;
	#list: SelectList;
	#timer: NodeJS.Timeout | undefined;
	#focused = false;
	#disposed = false;

	constructor(options: {
		load: () => Promise<BoardRow[]>;
		onSelect: (row: BoardRow) => void;
		onClose: () => void;
		onRows?: (rows: readonly BoardRow[]) => void;
		requestRender: () => void;
	}) {
		super();
		this.#load = options.load;
		this.#onSelect = options.onSelect;
		this.#onClose = options.onClose;
		this.#onRows = options.onRows ?? (() => {});
		this.#requestRender = options.requestRender;
		this.#list = this.#build([]);
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", theme.bold("pi-durable sessions in Rex")), 1, 0));
		this.addChild(this.#summary);
		this.addChild(this.#input);
		this.addChild(new Spacer(1));
		this.addChild(this.#listContainer);
		this.addChild(new Text(theme.fg("dim", "enter jump/reopen · tab all closed · type to filter · esc clear/close"), 1, 0));
		this.addChild(new DynamicBorder());
		void this.refresh();
	}

	get focused(): boolean {
		return this.#focused;
	}
	set focused(value: boolean) {
		this.#focused = value;
		this.#input.focused = value;
	}

	/** Show `message` under the summary until the next action. */
	notify(message: string | undefined): void {
		this.#notice = message;
		this.#renderSummary();
		this.#requestRender();
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#timer !== undefined) clearTimeout(this.#timer);
	}

	async refresh(): Promise<void> {
		if (this.#disposed) return;
		try {
			this.#rows = await this.#load();
			this.#onRows(this.#rows);
			this.#rebuild(true);
		} catch (error) {
			this.notify(`Could not read the sessions: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (!this.#disposed) this.#timer = setTimeout(() => void this.refresh(), REFRESH_MS);
		}
	}

	handleInput(data: string): void {
		const keybindings = getKeybindings();
		if (data === "\t") {
			this.#showAllClosed = !this.#showAllClosed;
			this.#rebuild(true);
			return;
		}
		if (keybindings.matches(data, "tui.select.cancel")) {
			if (this.#input.getValue() !== "") {
				this.#input.setValue("");
				this.#rebuild(false);
			} else this.#onClose();
			return;
		}
		const forwarded = ["tui.select.up", "tui.select.down", "tui.select.confirm"] as const;
		if (forwarded.some((action) => keybindings.matches(data, action))) {
			this.#list.handleInput(data);
			return;
		}
		this.#input.handleInput(data);
		// A filter searches every closed session, not only the recent ones.
		this.#rebuild(false);
	}

	#rebuild(keepSelection: boolean): void {
		({ items: this.#items, search: this.#search, hidden: this.#hidden } = boardItems(this.#rows, this.#showAllClosed || this.#input.getValue() !== ""));
		this.#renderSummary();
		this.#filter(keepSelection);
		this.#requestRender();
	}

	#renderSummary(): void {
		const counts = tally(this.#rows);
		const projects = new Set(this.#rows.map((row) => row.session.cwd)).size;
		const line = [
			`${counts.blocked + counts.error} need you`,
			`${counts.done} done`,
			`${counts.working} working`,
			`${counts.idle} idle`,
			`${this.#rows.length} sessions in ${projects} projects`,
			this.#hidden > 0 ? `${this.#hidden} older closed hidden (tab)` : undefined,
		]
			.filter(Boolean)
			.join(" · ");
		this.#summary.setText(theme.fg("muted", line) + (this.#notice === undefined ? "" : `\n${theme.fg("warning", this.#notice)}`));
	}

	#filter(keepSelection: boolean): void {
		const selected = keepSelection ? this.#list.getSelectedItem()?.value : undefined;
		const query = this.#input.getValue();
		const shown =
			query.length === 0
				? this.#items
				: fuzzyFilter(
						this.#items.filter((item) => !item.value.startsWith("section:")),
						query,
						(item) => this.#search.get(item.value) ?? item.value,
					);
		this.#list = this.#build(shown);
		const index = selected === undefined ? -1 : shown.findIndex((item) => item.value === selected);
		if (index >= 0) this.#list.setSelectedIndex(index);
		else {
			const first = shown.findIndex((item) => !item.value.startsWith("section:"));
			if (first > 0) this.#list.setSelectedIndex(first);
		}
	}

	#build(shown: SelectItem[]): SelectList {
		// Header, summary, filter, footer and borders take about ten rows; the list gets the rest, rebuilt each refresh.
		const rows = Math.max(5, (process.stdout.rows || 30) - 10);
		const list = new SelectList(shown, rows, SELECT_THEME, { minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 50 });
		list.onSelect = (item) => {
			if (item.value.startsWith("section:")) return;
			const row = this.#rows.find((candidate) => candidate.session.path === item.value);
			if (row !== undefined) this.#onSelect(row);
		};
		list.onCancel = this.#onClose;
		this.#listContainer.clear();
		this.#listContainer.addChild(list);
		return list;
	}
}

/**
 * What Enter does with a row: jump to its pane, reopen it in a Rex tab, or (outside Rex) hand it back for this process
 * to open. Resolves with a notice, a session to open here, or undefined when Rex did it.
 */
export async function actOn(
	row: BoardRow,
	options: { inRex: boolean; run?: RexRun },
): Promise<{ notice: string } | { open: SessionTarget } | undefined> {
	const run = options.run ?? runRex;
	if (row.pane !== undefined) {
		const error = await jumpTo(row.pane, run);
		return error === undefined ? undefined : { notice: error };
	}
	if (row.open) {
		return {
			notice: `Open outside Rex (pid ${row.session.live?.pid ?? "?"}); refer to it with @session:${row.session.id.slice(0, 13)}, or message it with the sessions tool.`,
		};
	}
	if (!options.inRex) return { open: { kind: "open", directory: row.session.path } };
	const error = await reopenInRex(row.session, run);
	return error === undefined ? undefined : { notice: error };
}

/** Run the board until the user leaves; returns a closed session to open in this process (outside Rex only). */
export async function runRexBoard(): Promise<SessionTarget | undefined> {
	const settings = SettingsManager.create(process.cwd(), getAgentDir());
	setCapabilityOverrides(settings.getTerminalCapabilityOverrides());
	initTheme();
	setKeybindings(KeybindingsManager.create());
	const ui = new TuiAltScreen(new ProcessTerminal(), false, getAgentDir());
	const themes = new InteractiveThemeController(ui, {
		getSettingsManager: () => settings,
		showError: (message) => console.error(message),
		onChanged: () => ui.requestRender(),
	});
	const reporting = inRex();
	let reported = "";
	let finish = (_target: SessionTarget | undefined): void => {};
	const picked = new Promise<SessionTarget | undefined>((resolve) => {
		finish = resolve;
	});
	const board: RexBoardComponent = new RexBoardComponent({
		load: () => loadBoard(),
		onSelect: (row) => {
			board.notify(undefined);
			void actOn(row, { inRex: reporting }).then((result) => {
				if (result === undefined) return;
				if ("open" in result) finish(result.open);
				else board.notify(result.notice);
			});
		},
		onClose: () => finish(undefined),
		onRows: (rows) => {
			if (!reporting) return;
			const text = sequence(boardReport(rows), "pi-durable-board");
			if (text === reported) return;
			reported = text;
			ui.terminal.write(text);
		},
		requestRender: () => ui.requestRender(),
	});
	ui.addChild(board);
	ui.setFocus(board);
	ui.start();
	themes.applyFromSettings();
	try {
		return await picked;
	} finally {
		board.dispose();
		if (reporting) ui.terminal.write(sequence({ state: "clear" }, "pi-durable-board"));
		themes.dispose();
		ui.stop();
	}
}

// The /tree peek: another conversation's transcript, live, in an overlay above the session, without switching to it.

import type { ConversationView, LiveState } from "@earendil-works/pi-durable";
import { type Component, type Focusable, getKeybindings, matchesKey, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import { theme } from "#pi/modes/interactive/theme/theme.js";
import { Transcript } from "./transcript.ts";

export interface PeekActions {
	close(): void;
	/** Show it here (Enter). */
	switchTo(): void;
	/** Open it in a Rex split or tab; absent outside Rex. */
	open?(placement: "split" | "tab"): void;
}

/** OSC sequences, such as the shell-integration prompt marks (133) on user messages, which overlays cannot composite. */
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu;

/** What its run is doing, in a few words. */
function status(live: LiveState): string {
	if (live.run === undefined) return live.runFailure === undefined ? "idle" : `stopped: ${live.runFailure.reason.replaceAll("_", " ")}`;
	const tool = live.tools?.find((slot) => slot.status === "running");
	if (tool !== undefined) return `working: ${tool.name}`;
	if (live.generation?.retry !== undefined) return "retrying";
	if (live.compactions?.[0] !== undefined) return "compacting";
	return "working";
}

/** A framed, scrollable window over a live transcript; it follows the end until scrolled up. */
export class PeekComponent implements Component, Focusable {
	focused = false;
	readonly #ui: TUI;
	readonly #title: string;
	readonly #actions: PeekActions;
	readonly #transcript: Transcript;
	readonly #rows: () => number;
	#status = "loading";
	/** Lines scrolled up from the end; 0 follows it. */
	#fromEnd = 0;
	#lastBody = 0;

	constructor(ui: TUI, cwd: string, title: string, rows: () => number, actions: PeekActions) {
		this.#ui = ui;
		this.#title = title;
		this.#rows = rows;
		this.#actions = actions;
		this.#transcript = new Transcript(ui, cwd);
	}

	apply(view: ConversationView): void {
		this.#transcript.apply(view);
		this.#status = status((view.docs["pi.live"] ?? {}) as LiveState);
		this.#ui.requestRender();
	}

	dispose(): void {
		this.#transcript.dispose();
	}

	invalidate(): void {
		this.#transcript.chat.invalidate();
	}

	/** Content rows: the overlay takes most of the screen, less its frame. */
	#height(): number {
		return Math.max(5, Math.floor(this.#rows() * 0.8) - 3);
	}

	render(width: number): string[] {
		const inner = Math.max(10, width - 4);
		const body = this.#transcript.chat.render(inner);
		const height = this.#height();
		this.#lastBody = body.length;
		const maxFromEnd = Math.max(0, body.length - height);
		this.#fromEnd = Math.min(this.#fromEnd, maxFromEnd);
		const end = body.length - this.#fromEnd;
		const shown = body.slice(Math.max(0, end - height), end);
		const border = (text: string) => theme.fg("borderAccent", text);
		const title = ` ${theme.bold(this.#title)} ${theme.fg("muted", `· ${this.#status}`)}${
			this.#fromEnd > 0 ? theme.fg("dim", ` · ${this.#fromEnd} lines below`) : ""
		} `;
		const top = truncateToWidth(border("╭─") + title + border("─".repeat(width)), width - 1, "") + border("╮");
		const lines = [top];
		for (let index = 0; index < height; index++) {
			const line = (shown[index] ?? "").replace(OSC, "");
			lines.push(`${border("│")} ${truncateToWidth(line, inner, "…", true)} ${border("│")}`);
		}
		const keys = [
			"↑↓ pgup/pgdn scroll",
			"enter switch here",
			this.#actions.open === undefined ? undefined : "S split · W tab",
			"ctrl+o expand",
			"esc close",
		].filter(Boolean);
		const hint = ` ${theme.fg("dim", keys.join(" · "))} `;
		lines.push(truncateToWidth(border("╰─") + hint + border("─".repeat(width)), width - 1, "") + border("╯"));
		return lines.map((line) => truncateToWidth(line, width, "", true));
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		const page = this.#height() - 1;
		const max = Math.max(0, this.#lastBody - this.#height());
		if (keys.matches(data, "tui.select.cancel") || data === "q") return this.#actions.close();
		if (keys.matches(data, "tui.select.confirm")) return this.#actions.switchTo();
		if (this.#actions.open !== undefined && matchesKey(data, "shift+s")) return this.#actions.open("split");
		if (this.#actions.open !== undefined && matchesKey(data, "shift+w")) return this.#actions.open("tab");
		if (keys.matches(data, "app.tools.expand")) this.#transcript.setExpanded(!this.#transcript.expanded);
		else if (keys.matches(data, "tui.select.up") || data === "k") this.#fromEnd = Math.min(max, this.#fromEnd + 1);
		else if (keys.matches(data, "tui.select.down") || data === "j") this.#fromEnd = Math.max(0, this.#fromEnd - 1);
		else if (keys.matches(data, "tui.select.pageUp")) this.#fromEnd = Math.min(max, this.#fromEnd + page);
		else if (keys.matches(data, "tui.select.pageDown")) this.#fromEnd = Math.max(0, this.#fromEnd - page);
		else if (data === "g") this.#fromEnd = max;
		else if (data === "G" || matchesKey(data, "end")) this.#fromEnd = 0;
		else return;
		this.#ui.requestRender();
	}
}

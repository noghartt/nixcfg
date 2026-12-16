import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelThinkingLevel, Usage, UserMessage } from "@earendil-works/pi-ai";
import type {
	ConversationId,
	EntryRecord,
	InboxState,
	LiveState,
	TaskGraph,
	TaskGraphNode,
	UsageState,
} from "@earendil-works/pi-durable";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Input,
	matchesKey,
	ProcessTerminal,
	replaceControlCharacters,
	ScrollView,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	Spacer,
	setCapabilityOverrides,
	setKeybindings,
	type SlashCommand,
	stripTerminalSequences,
	Text,
	TruncatedText,
	TuiAltScreen,
	VStack,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	copyToClipboard,
	CustomEditor,
	DynamicBorder,
	getAgentDir,
	SettingsManager,
	initTheme,
	keyText,
	LoginDialogComponent,
	OAuthSelectorComponent,
	SessionSelectorComponent,
} from "#pi/index.js";
import type { AuthSelectorProvider } from "#pi/modes/interactive/components/oauth-selector.js";
import { branchTree } from "./branches.ts";
import { KeybindingsManager } from "#pi/core/keybindings.js";
import { readClipboardFilePaths, readClipboardText } from "#pi/utils/clipboard.js";
import { extensionForImageMimeType, readClipboardImage } from "#pi/utils/clipboard-image.js";
import { editInExternalEditor } from "#pi/modes/interactive/external-editor.js";
import { formatTokens } from "#pi/modes/interactive/components/footer.js";
import { type StatusIndicator, WorkingStatusIndicator } from "#pi/modes/interactive/components/status-indicator.js";
import { getEditorTheme, theme } from "#pi/modes/interactive/theme/theme.js";
import { McpManagerView } from "#pi/extensions/mcp/ui.js";
import { InteractiveThemeController } from "#pi/modes/interactive/theme/theme-controller.js";
import { ReferenceAutocomplete, type ReferenceSources } from "./completions.ts";
import { artifactCompletions, artifactItems, type ArtifactListing } from "./artifacts.ts";
import { inRex, openFollower, openInRex, piDurableBinary, type RexPlacement, RexStatus, takeHandoff, writeHandoff } from "./rex.ts";
import { PeekComponent } from "./peek.ts";
import { CLEAR_WORDS, formatDuration } from "./goals.ts";
import { formatWhen } from "./schedule-spec.ts";
import { scheduleCompletions } from "./schedules.ts";
import { BtwComponent, btwForkDraft } from "./btw.ts";
import { DashboardComponent, type DashboardRow } from "./dashboard.ts";
import { ReportPanel, StatusComponent } from "./status.ts";
import { allowsCommand } from "./profiles.ts";
import {
	agentLines,
	agentRow,
	agentsCompletions,
	parseAgentsCommand,
	parseProfilesCommand,
	profileLines,
	profileRow,
	profilesCompletions,
} from "./profiles-view.ts";
import { validAccountName } from "./accounts.ts";
import {
	ACCOUNTS_HINT,
	accountsCompletions,
	accountsLines,
	dialogInteraction,
	loginCompletions,
	loginMatches,
	parseAccountsCommand,
} from "./accounts-view.ts";
import { SwarmBoardComponent } from "./swarm-board.ts";
import { todoCompletions, todoPanel, todoReport, type TodoView } from "./todo.ts";
import { Transcript } from "./transcript.ts";
import { parseShellInput, SHELL_KIND, ShellCards, type ShellData } from "./shell.ts";
import {
	type ActivityItem,
	agentOf,
	type DurableView,
	lastAnswer,
	type LoginTarget,
	type OpenDurableResult,
	userText,
} from "./runtime.ts";
import { listAllSessions, listSessions, type SessionTarget, writeMeta } from "./sessions.ts";
import { openBrowser } from "./trace-server.ts";

const THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

const SELECT_THEME: SelectListTheme = {
	selectedPrefix: (text) => theme.fg("accent", text),
	selectedText: (text) => theme.fg("accent", text),
	description: (text) => theme.fg("muted", text),
	scrollInfo: (text) => theme.fg("dim", text),
	noMatch: (text) => theme.fg("warning", text),
};

/**
 * A dialog's message in full, a window of it at a time: what an approval asks about (a command, a call's arguments) is
 * never cut or flattened, however long. pgup/pgdn scroll, the expand key makes the window most of the screen.
 */
export class MessageBody implements Component {
	readonly #lines: string[];
	readonly #rows: () => number;
	#wrapped: string[] = [];
	#width = -1;
	#top = 0;
	#expanded = false;

	constructor(text: string, rows: () => number) {
		// The text may come from a model: no escape sequence of its own may restyle or hide part of it.
		this.#lines = text.split("\n").map((line) => replaceControlCharacters(stripTerminalSequences(line)));
		this.#rows = rows;
	}

	#height(): number {
		return this.#expanded ? Math.max(10, this.#rows() - 16) : 10;
	}

	invalidate(): void {
		this.#width = -1;
	}

	render(width: number): string[] {
		const inner = Math.max(10, width - 2);
		if (inner !== this.#width) {
			this.#wrapped = this.#lines.flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, inner)));
			this.#width = inner;
		}
		const height = this.#height();
		this.#top = Math.min(this.#top, Math.max(0, this.#wrapped.length - height));
		const shown = this.#wrapped.slice(this.#top, this.#top + height).map((line) => ` ${theme.fg("muted", line)}`);
		if (this.#wrapped.length <= height && !this.#expanded) return shown;
		const last = this.#top + shown.length;
		const more = this.#expanded ? "less" : "more";
		shown.push(theme.fg("dim", ` lines ${this.#top + 1}-${last} of ${this.#wrapped.length} · pgup/pgdn scroll · ${keyText("app.tools.expand")} ${more}`));
		return shown;
	}

	/** Whether it took the key. */
	handleKey(data: string): boolean {
		const keys = getKeybindings();
		const page = Math.max(1, this.#height() - 1);
		if (keys.matches(data, "tui.select.pageUp")) this.#top = Math.max(0, this.#top - page);
		else if (keys.matches(data, "tui.select.pageDown")) this.#top += page;
		else if (keys.matches(data, "app.tools.expand")) this.#expanded = !this.#expanded;
		else return false;
		return true;
	}
}

/** A filterable list in place of the editor, under its title and, for a dialog, the message it asks about. */
class ListSelector extends Container implements Focusable {
	readonly #input = new Input();
	readonly #listContainer = new Container();
	readonly #items: SelectItem[];
	readonly #onSelect: (value: string) => void;
	readonly #onCancel: () => void;
	readonly #body: MessageBody | undefined;
	#list: SelectList;
	#focused = false;

	constructor(title: string, items: SelectItem[], onSelect: (value: string) => void, onCancel: () => void, body?: MessageBody) {
		super();
		this.#items = items;
		this.#onSelect = onSelect;
		this.#onCancel = onCancel;
		this.#body = body;
		this.#list = this.#build(items);
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
		if (body !== undefined) this.addChild(body);
		this.addChild(this.#input);
		this.addChild(new Spacer(1));
		this.addChild(this.#listContainer);
		this.addChild(new DynamicBorder());
	}

	get focused(): boolean {
		return this.#focused;
	}
	set focused(value: boolean) {
		this.#focused = value;
		this.#input.focused = value;
	}

	handleInput(data: string): void {
		const keybindings = getKeybindings();
		const forwarded = ["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"] as const;
		if (forwarded.some((action) => keybindings.matches(data, action))) {
			this.#list.handleInput(data);
			return;
		}
		if (this.#body?.handleKey(data) === true) return;
		this.#input.handleInput(data);
		const query = this.#input.getValue();
		const filtered =
			query.length === 0 ? this.#items : fuzzyFilter(this.#items, query, (item) => `${item.label} ${item.value}`);
		this.#list = this.#build(filtered);
	}

	#build(items: SelectItem[]): SelectList {
		const list = new SelectList(items, 10, SELECT_THEME);
		list.onSelect = (item) => this.#onSelect(item.value);
		list.onCancel = this.#onCancel;
		this.#listContainer.clear();
		this.#listContainer.addChild(list);
		return list;
	}
}

export interface Handlers {
	submit(text: string): void;
	followUp(text: string): void;
	abort(): void;
	exit(): void;
	selectModel(): void;
	cycleThinking(): void;
	/** The external editor command: pi's `externalEditor` setting, else $VISUAL / $EDITOR. */
	editorCommand(): string;
	warn(message: string): void;
}

/** `follower`: the TUI of `pi-durable follow`, a branch's pane beside the process that runs it. */
export interface DurableTuiOptions {
	readonly follower?: boolean;
}

export class DurableTui {
	readonly #follower: boolean;
	readonly #ui: TuiAltScreen;
	readonly #transcriptView: Transcript;
	/** `!` commands below the transcript until their entries show (`src/shell.ts`). */
	readonly #shellCards: ShellCards;
	/** The prompt starts with `!`: pi's bash-mode border. */
	#bashMode = false;
	#thinkingLevel: ModelThinkingLevel = "off";
	readonly #tasks = new Container();
	readonly #queue = new Container();
	readonly #notices = new Container();
	readonly #footer = new Container();
	readonly #footerStats = new Text("", 1, 0);
	readonly #footerHints = new Text("", 1, 0);
	readonly #editorContainer = new Container();
	readonly #editor: CustomEditor;
	readonly #cwd: string;
	readonly #activity = new Container();
	readonly #todo = new Container();
	/** A mounted component that refreshes itself until it leaves the screen. */
	#mounted: { dispose(): void } | undefined;
	// What mount() last showed, and prompts layered over it: a login can run while an approval is asked, and
	// either may finish first, so neither may replace or restore over the other.
	#base: { component: Component; focus: Component } | undefined;
	readonly #layers: { component: Component; focus: Component }[] = [];
	readonly #waiting: { title: string }[] = [];
	#indicator: StatusIndicator | undefined;
	#statusText = "";
	#transcript: ScrollView;
	/** Warnings and errors in full above the editor; collapsed, the footer only counts them. Toggled by /notices. */
	#noticesShown = false;
	/** Notices up to this ID were dismissed with /notices clear. */
	#noticesClearedThrough = 0;
	#noticeCounts = "";
	#lastView: DurableView | undefined;
	#rex: RexStatus | undefined;

	constructor(cwd: string, handlers: Handlers, options: DurableTuiOptions = {}) {
		this.#cwd = cwd;
		this.#follower = options.follower === true;
		// A follower has no /notices of the session's: its own warnings (a prompt not sent) show at once.
		this.#noticesShown = this.#follower;
		this.#ui = new TuiAltScreen(new ProcessTerminal(), false, getAgentDir());
		this.#transcriptView = new Transcript(this.#ui, cwd);
		this.#shellCards = new ShellCards(this.#ui);
		const keybindings = KeybindingsManager.create();
		setKeybindings(keybindings);
		this.#editor = new CustomEditor(this.#ui, getEditorTheme(), keybindings, {
			paddingX: 1,
			embedWorkingStatus: true,
		});
		this.#editor.onSubmit = handlers.submit;
		this.#editor.onEscape = handlers.abort;
		this.#editor.onCtrlD = handlers.exit;
		this.#editor.onAction("app.clear", handlers.exit);
		this.#editor.onAction("app.model.select", handlers.selectModel);
		this.#editor.onAction("app.thinking.cycle", handlers.cycleThinking);
		if (!this.#follower) {
			this.#editor.onChange = (text) => {
				const bashMode = text.trimStart().startsWith("!");
				if (bashMode === this.#bashMode) return;
				this.#bashMode = bashMode;
				this.#syncBorder();
				this.#ui.requestRender();
			};
		}
		this.#editor.onAction("app.tools.expand", () => {
			this.#transcriptView.setExpanded(!this.#transcriptView.expanded);
			this.#shellCards.setExpanded(this.#transcriptView.expanded);
			this.#ui.requestRender();
		});
		this.#editor.onAction("app.editor.external", () => void this.#editExternally(handlers));
		this.#editor.onPasteImage = () => void this.#pasteClipboard(handlers);
		this.#editor.onAction("app.message.followUp", () => {
			const text = this.#editor.getText().trim();
			if (!text) return;
			this.#editor.setText("");
			// A `!`/`!!` command is never prompt text: it goes where Enter sends it (run, or refused in a follow pane), so a
			// private `!!` cannot reach the model as a follow-up.
			if (parseShellInput(text) !== undefined) handlers.submit(text);
			else handlers.followUp(text);
		});

		this.#editorContainer.addChild(this.#editor);
		this.#footer.addChild(this.#footerStats);
		this.#footer.addChild(this.#footerHints);
		// One empty line between the transcript and everything below it.
		const content = new Container();
		content.addChild(this.#transcriptView.chat);
		content.addChild(this.#shellCards.container);
		content.addChild(new Spacer(1));
		const transcript = new ScrollView(content, { follow: "end", primary: true, overscroll: "chain" });
		this.#transcript = transcript;
		const dock = new VStack([
			{ component: this.#tasks, shrink: 1, minSize: 0 },
			{ component: this.#activity, shrink: 1, minSize: 0 },
			{ component: this.#todo, shrink: 1, minSize: 0 },
			{ component: this.#queue, shrink: 1, minSize: 0 },
			{ component: this.#notices, shrink: 1, minSize: 0 },
			{ component: this.#editorContainer, shrink: 1, minSize: 3 },
			{ component: this.#footer, shrink: 1, minSize: 0 },
		]);
		for (const component of [
			this.#transcriptView.chat,
			this.#shellCards.container,
			this.#tasks,
			this.#activity,
			this.#todo,
			this.#queue,
			this.#notices,
			this.#editorContainer,
			this.#footer,
		]) {
			this.#ui.addChild(component);
		}
		this.#ui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
				{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
			]),
		);
		this.#ui.setFocus(this.#editor);
	}

	get ui(): TuiAltScreen {
		return this.#ui;
	}

	/** pi's app.editor.external: hand the terminal to the editor on the prompt, and take its text back on a clean exit. */
	/**
	 * Ctrl+V, as Pi does: copied files paste their paths, an image is saved to a temp file whose path is pasted (the
	 * read tool attaches it), and text is the fallback. Terminals carry text only, so the image never arrives as input.
	 */
	async #pasteClipboard(handlers: Handlers): Promise<void> {
		try {
			const insert = (text: string): void => {
				this.#editor.insertTextAtCursor(text);
				this.#ui.requestRender();
			};
			const files = await readClipboardFilePaths();
			if (files) {
				if (files.some((file) => /\p{Cc}/u.test(file))) throw new Error("a copied file path holds control characters");
				return insert(files.join("\n"));
			}
			const image = await readClipboardImage();
			if (image) {
				const ext = extensionForImageMimeType(image.mimeType) ?? "png";
				const file = join(tmpdir(), `pi-durable-clipboard-${randomUUID()}.${ext}`);
				await writeFile(file, image.bytes);
				return insert(file);
			}
			const text = await readClipboardText();
			if (text) insert(text);
		} catch (error) {
			handlers.warn(`Pasting from the clipboard failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #editExternally(handlers: Handlers): Promise<void> {
		const content = this.#editor.getExpandedText();
		this.#ui.stop();
		try {
			const result = await editInExternalEditor({ command: handlers.editorCommand(), content });
			if (result.status === "complete") this.#editor.setText(result.content);
			else handlers.warn(result.message);
		} finally {
			this.#ui.start();
			this.#ui.requestRender(true);
		}
	}

	start(): void {
		this.#ui.start();
		// Inside Rex, what the agent is doing shows on its tab and in the session picker (src/rex.ts).
		if (inRex()) this.#rex = new RexStatus((data) => this.#ui.terminal.write(data));
		if (this.#lastView !== undefined) this.#rex?.update(this.#lastView);
	}

	/** Something waits on the user (an approval, a login); the returned release ends it. */
	waiting(title: string): () => void {
		const entry = { title };
		this.#waiting.push(entry);
		this.#rex?.approval(title);
		return () => {
			const index = this.#waiting.indexOf(entry);
			if (index < 0) return;
			this.#waiting.splice(index, 1);
			this.#rex?.approval(this.#waiting.at(-1)?.title);
		};
	}

	stop(): void {
		this.#rex?.close();
		this.#rex = undefined;
		this.#mounted?.dispose();
		this.#transcriptView.dispose();
		this.#shellCards.dispose();
		this.#indicator?.dispose();
		this.#ui.stop();
	}

	/** Show `component` in place of the editor; `focus` is the part that takes keys, as in pi's selectors. */
	mount(component: Component, focus: Component = component): void {
		this.#mounted?.dispose();
		this.#mounted = "dispose" in component ? (component as unknown as { dispose(): void }) : undefined;
		this.#base = { component, focus };
		if (this.#layers.length === 0) this.#show(component, focus);
	}

	/** Show `component` over whatever is shown, keeping it; the returned close reveals what is under it. */
	layer(component: Component, focus: Component = component): () => void {
		const entry = { component, focus };
		this.#layers.push(entry);
		this.#show(component, focus);
		return () => {
			const index = this.#layers.indexOf(entry);
			if (index < 0) return;
			this.#layers.splice(index, 1);
			if (index !== this.#layers.length) return;
			const top = this.#layers.at(-1) ?? this.#base ?? { component: this.#editor, focus: this.#editor };
			this.#show(top.component, top.focus);
		};
	}

	#show(component: Component, focus: Component): void {
		this.#editorContainer.clear();
		this.#editorContainer.addChild(component);
		this.#ui.setFocus(focus);
		this.#ui.requestRender();
	}

	get editor(): CustomEditor {
		return this.#editor;
	}

	restoreEditor(): void {
		this.mount(this.#editor);
	}

	setCommands(commands: SlashCommand[], references: ReferenceSources): void {
		// fd is on the wrapper's PATH; it also drives @ file completion.
		const files = new CombinedAutocompleteProvider(commands, this.#cwd, "fd");
		this.#editor.setAutocompleteProvider(new ReferenceAutocomplete(files, references));
	}

	/** Shows or hides warnings and errors; `clear` dismisses those so far. */
	notices(action: "toggle" | "clear"): void {
		const view = this.#lastView;
		if (action === "clear") {
			for (const item of view?.notices ?? []) {
				this.#noticesClearedThrough = Math.max(this.#noticesClearedThrough, item.id);
			}
		} else this.#noticesShown = !this.#noticesShown;
		if (view === undefined) return;
		this.#syncNotices(view);
		this.#syncFooter(view);
		this.#ui.requestRender();
	}

	apply(view: DurableView): void {
		this.#lastView = view;
		this.#rex?.update(view);
		const live = (view.conversation.docs["pi.live"] ?? {}) as LiveState;
		this.#transcriptView.apply(view.conversation);
		this.#shellCards.sync(view.shells ?? [], view.conversation.entries);
		this.#syncTasks(view.tasks);
		this.#syncActivity(view.activity);
		this.#syncTodo(view.todo);
		this.#syncQueue((view.conversation.docs["pi.inbox"] ?? { items: [] }) as InboxState, view.queued ?? []);
		this.#syncNotices(view);
		this.#thinkingLevel = agentOf(view.conversation).thinkingLevel ?? "off";
		this.#syncBorder();
		this.#syncStatus(live);
		this.#syncFooter(view);
		const rebuilt = this.#transcriptView.takeRebuilt();
		if (rebuilt) this.#transcript.scrollToEnd();
		this.#ui.requestRender(rebuilt);
	}

	#syncBorder(): void {
		this.#editor.borderColor = this.#bashMode
			? theme.getBashModeBorderColor()
			: theme.getThinkingBorderColor(this.#thinkingLevel);
	}

	#syncTasks(graph: TaskGraph | undefined): void {
		this.#tasks.clear();
		if (graph === undefined) return;
		const nodes = Object.values(graph.tasks);
		const lines: string[] = [theme.fg("accent", `Tasks (${nodes.length} live, /tasks to hide)`)];
		// A conversation-owned task sits under the task that owns its conversation, when that task is live.
		const owned = new Set(nodes.flatMap((node) => node.conversations));
		const children = (node: TaskGraphNode) =>
			nodes.filter(
				(candidate) =>
					candidate.owner === node.id ||
					(candidate.owner === undefined && node.conversations.includes(candidate.conversationId)),
			);
		const visit = (node: TaskGraphNode, depth: number): void => {
			lines.push(`${"  ".repeat(depth + 1)}${describeTask(node)}`);
			for (const child of children(node)) visit(child, depth + 1);
		};
		for (const node of nodes) {
			if (node.owner === undefined && !owned.has(node.conversationId)) visit(node, 0);
		}
		for (const line of lines) this.#tasks.addChild(new TruncatedText(theme.fg("muted", line), 1, 0));
	}

	#syncActivity(activity: readonly ActivityItem[]): void {
		this.#activity.clear();
		if (activity.length === 0) return;
		const working = activity.filter((item) => item.kind === "conversation").length;
		const watchers = activity.filter((item) => item.kind === "watcher").length;
		const scheduled = activity.filter((item) => item.kind === "schedule").length;
		const counts = [
			activity.some((item) => item.kind === "swarm") ? "swarm running" : undefined,
			working > 0 ? `${working} at work` : undefined,
			watchers > 0 ? `${watchers} watching` : undefined,
			scheduled > 0 ? `${scheduled} scheduled` : undefined,
		];
		this.#activity.addChild(
			new TruncatedText(
				theme.fg("accent", `Agents: ${counts.filter(Boolean).join(", ")}`) + theme.fg("dim", " · /switch · /stop"),
				1,
				0,
			),
		);
		for (const item of activity.slice(0, 6)) {
			const icon =
				item.kind === "watcher"
					? theme.fg("muted", "◇")
					: item.kind === "schedule"
						? theme.fg("muted", "◷")
						: item.kind === "swarm"
							? theme.fg("accent", "⬢")
							: theme.fg("warning", "●");
			const parts = [
				item.status,
				item.model,
				item.cost === undefined || item.cost === 0 ? undefined : `$${item.cost.toFixed(3)}`,
			].filter(Boolean);
			this.#activity.addChild(
				new TruncatedText(`  ${icon} ${item.label}${theme.fg("dim", ` · ${parts.join(" · ")}`)}`, 1, 0),
			);
		}
		if (activity.length > 6) {
			this.#activity.addChild(new TruncatedText(theme.fg("dim", `  … ${activity.length - 6} more`), 1, 0));
		}
	}

	/** The shown conversation's root todo list, while it has open items: the count and the items in progress. */
	#syncTodo(todo: TodoView | undefined): void {
		this.#todo.clear();
		const panel = todoPanel(todo?.items);
		if (panel === undefined) return;
		this.#todo.addChild(new TruncatedText(theme.fg("accent", panel.head) + theme.fg("dim", " · /todo"), 1, 0));
		for (const row of panel.rows) this.#todo.addChild(new TruncatedText(theme.fg("muted", row), 1, 0));
	}

	#syncQueue(inbox: InboxState, queued: readonly string[]): void {
		this.#queue.clear();
		const cards = this.#shellCards.ids();
		for (const item of inbox.items) {
			// A `!` command waiting for its turn boundary: its card shows it, else (after a reopen) one line here.
			if (item.mode === "write" && item.entry.kind === SHELL_KIND) {
				const data = item.entry.data as ShellData;
				if (!cards.has(data.id)) this.#queue.addChild(new TruncatedText(theme.fg("muted", `[shell] $ ${data.command}`), 1, 0));
				continue;
			}
			const text =
				item.mode === "write" ? `<${String(item.entry.kind)}>` : userText(item.content as UserMessage["content"]);
			this.#queue.addChild(new TruncatedText(theme.fg("muted", `[${item.mode}] ${text}`), 1, 0));
		}
		// /queue: prompts that wait until the conversation has finished everything.
		for (const [index, text] of queued.slice(0, 3).entries()) {
			this.#queue.addChild(new TruncatedText(theme.fg("muted", `[queued ${index + 1}] ${text.replace(/\s+/gu, " ")}`), 1, 0));
		}
		if (queued.length > 3) this.#queue.addChild(new TruncatedText(theme.fg("dim", `  … ${queued.length - 3} more (/queue lists them)`), 1, 0));
	}

	#syncNotices(view: DurableView): void {
		this.#notices.clear();
		const notices = view.notices.filter((item) => item.id > this.#noticesClearedThrough);
		const errors = notices.filter((item) => item.level === "error").length;
		const warnings = notices.filter((item) => item.level === "warning").length;
		this.#noticeCounts =
			errors + warnings === 0
				? ""
				: [
						errors > 0 ? theme.fg("error", `✖ ${errors}`) : undefined,
						warnings > 0 ? theme.fg("warning", `⚠ ${warnings}`) : undefined,
						theme.fg("dim", this.#noticesShown ? "/notices hide" : "/notices"),
					]
						.filter(Boolean)
						.join(" ");
		// Info notices answer a command (/session, /reload), so they always show.
		const shown = this.#noticesShown ? notices : notices.filter((item) => item.level === "info");
		for (const item of shown.slice(-4)) {
			const color = item.level === "error" ? "error" : item.level === "warning" ? "warning" : "muted";
			this.#notices.addChild(new TruncatedText(theme.fg(color, item.message), 1, 0));
		}
	}

	#syncStatus(live: LiveState): void {
		const generation = live.generation;
		const compaction = live.compactions?.[0];
		const runningTool = live.tools?.find((slot) => slot.status === "running");
		let text = "";
		if (generation?.retry !== undefined) {
			text = `Retrying (attempt ${generation.attempt + 1}): ${generation.retry.error}`;
		} else if (generation?.deferred !== undefined) text = "Waiting for deferred response...";
		else if (compaction !== undefined) {
			text = compaction.retry
				? `Retrying ${compaction.trigger} compaction (attempt ${compaction.attempt + 1})...`
				: `Compacting (${compaction.trigger})...`;
		} else if (runningTool !== undefined) text = `Running ${runningTool.name}... (esc to abort)`;
		else if (live.run !== undefined) text = "Working... (esc to abort)";
		if (text === this.#statusText) return;
		this.#statusText = text;
		this.#indicator?.dispose();
		this.#indicator = text
			? new WorkingStatusIndicator(this.#ui, text, undefined, (part) => this.#editor.borderColor(part))
			: undefined;
		this.#editor.setWorkingStatusIndicator(this.#indicator);
	}

	#syncFooter(view: DurableView): void {
		const agent = agentOf(view.conversation);
		const usage = totalUsage((view.conversation.docs["pi.usage"] ?? { models: {}, tools: {} }) as UsageState);
		const stats: string[] = [];
		if (usage.input) stats.push(`↑${formatTokens(usage.input)}`);
		if (usage.output) stats.push(`↓${formatTokens(usage.output)}`);
		if (usage.cacheRead) stats.push(`R${formatTokens(usage.cacheRead)}`);
		if (usage.cacheWrite) stats.push(`W${formatTokens(usage.cacheWrite)}`);
		stats.push(`$${usage.cost.total.toFixed(3)}`);
		const contextWindow =
			view.models.find((model) => model.provider === agent.model?.provider && model.modelId === agent.model.modelId)
				?.contextWindow ?? 0;
		if (contextWindow > 0) {
			const tokens = contextTokens(view.conversation.entries);
			const percent = tokens === undefined ? undefined : (tokens / contextWindow) * 100;
			const text = `${percent === undefined ? "?" : percent.toFixed(1)}%/${formatTokens(contextWindow)}`;
			stats.push(percent !== undefined && percent > 90 ? theme.fg("error", text) : text);
		}
		const name = view.session.name === undefined ? "" : ` • ${view.session.name}`;
		const counts = this.#noticeCounts === "" ? "" : `${this.#noticeCounts}  `;
		const goal = view.goal;
		const goalText =
			goal === undefined
				? ""
				: theme.fg(
						goal.status === "paused" ? "warning" : "accent",
						`◎ goal ${goal.status === "paused" ? "paused" : formatDuration(Date.now() - (goal.setAt ?? Date.now()))} · ${goal.turns} turn${goal.turns === 1 ? "" : "s"}`,
					) + "  ";
		const queued = (view.queued?.length ?? 0) > 0 ? `${theme.fg("accent", `⧗ ${view.queued!.length} queued`)}  ` : "";
		this.#footerStats.setText(counts + goalText + queued + theme.fg("dim", `${stats.join(" ")}  ${view.session.cwd}${name}`));
		const account = view.account === undefined ? "" : ` (${view.account})`;
		const model = agent.model === undefined ? "no model" : `${agent.model.provider}/${agent.model.modelId}${agent.model.provider === "anthropic" ? account : ""}`;
		const shown = view.conversations.find((candidate) => candidate.id === view.conversation.conversation.id);
		const label = shown?.label ?? `conversation ${view.conversation.conversation.id}`;
		if (this.#follower) {
			this.#footerHints.setText(
				`${theme.fg("accent", label)}${theme.fg(
					"dim",
					` · ${model} · thinking:${agent.thinkingLevel ?? "off"} · run by the main pane's process · enter prompts, steers while busy · ${keyText("app.message.followUp")} follow-up · esc aborts · ${keyText("app.clear")} close`,
				)}`,
			);
			return;
		}
		// The profile only when it is not plain main: everything is the usual case and needs no reminder.
		const current = view.profile.current;
		const persona = current.agent === undefined ? "" : ` as ${current.agent}`;
		const waiting = view.profile.next === undefined ? "" : ` → ${view.profile.next.name} after this turn`;
		const profile =
			current.layers.length === 0 && current.agent === undefined && waiting === ""
				? ""
				: theme.fg("accent", ` [${current.name}${persona}${waiting}]`);
		this.#footerHints.setText(
			`${theme.fg(label === "main" ? "dim" : "accent", label)}${profile}${theme.fg(
				"dim",
				` · ${model} · thinking:${agent.thinkingLevel ?? "off"} (${keyText("app.thinking.cycle")}) · ${keyText("app.model.select")} model · /tree · /switch · /dashboard · ${keyText("app.message.followUp")} follow-up · ${keyText("app.clear")} exit`,
			)}`,
		);
	}
}

function describeTask(node: TaskGraphNode): string {
	const state = node.state;
	const status =
		state.status === "waiting"
			? `waiting on ${state.on.join(", ")}`
			: state.status === "completing"
				? `completing (${state.outcome})`
				: state.status === "sleeping" && state.until !== undefined
					? `sleeping ${state.phase} until ${formatWhen(state.until, Date.now())}`
					: `${state.status} ${state.phase}`;
	const flags = [node.background ? "background" : "", node.abortRequested ? "aborting" : ""].filter(Boolean);
	const owned = node.conversations.length > 0 ? ` owns conversation ${node.conversations.join(", ")}` : "";
	return `${node.kind} #${node.id}: ${status}${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}${owned}`;
}

function totalUsage(state: UsageState): Usage {
	const total: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	for (const usage of [...Object.values(state.models), ...Object.values(state.tools)]) {
		total.input += usage.input;
		total.output += usage.output;
		total.cacheRead += usage.cacheRead;
		total.cacheWrite += usage.cacheWrite;
		total.cost.total += usage.cost.total;
	}
	return total;
}

/** Context size from the newest successful answer after the newest compaction; unknown before one. */
function contextTokens(entries: readonly EntryRecord[]): number | undefined {
	// Kept entries follow the summary in the view but are older than it; only later answers measure the new context.
	const compacted = Math.max(0, ...entries.filter((entry) => entry.kind === "pi.compaction").map((entry) => entry.id));
	for (const entry of [...entries].reverse()) {
		const message = entry.model?.[0];
		if (entry.id < compacted || entry.kind !== "pi.assistant" || message?.role !== "assistant") continue;
		if (message.stopReason === "aborted" || message.stopReason === "error") continue;
		const usage = message.usage;
		return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	}
	return undefined;
}

function openElsewhere(row: DashboardRow): string {
	return `Open in another process (pid ${row.session.live?.pid ?? "?"}); refer to it with @session:${row.session.id.slice(0, 13)}, or message it with the sessions tool.`;
}

/**
 * The dashboard on its own (`pi-durable agents`): every session by project. Returns the session picked to open, or
 * undefined when the user leaves.
 */
export async function runDashboard(): Promise<SessionTarget | undefined> {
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
	let finish = (_target: SessionTarget | undefined): void => {};
	const picked = new Promise<SessionTarget | undefined>((resolve) => {
		finish = resolve;
	});
	const dashboard: DashboardComponent = new DashboardComponent(
		undefined,
		(row) => {
			if (row.open) dashboard.notify(openElsewhere(row));
			else finish({ kind: "open", directory: row.session.path });
		},
		() => finish(undefined),
		() => ui.requestRender(),
	);
	ui.addChild(dashboard);
	ui.setFocus(dashboard);
	ui.start();
	themes.applyFromSettings();
	try {
		return await picked;
	} finally {
		dashboard.dispose();
		themes.dispose();
		ui.stop();
	}
}

/**
 * Run the TUI on an open session until the user quits, or picks another session with /new or /resume: then the
 * session to open next is returned, and the caller reopens with it.
 */
export async function runDurableTui(
	durable: OpenDurableResult,
	startup: { readonly draft?: string; readonly prompt?: string } = {},
): Promise<SessionTarget | undefined> {
	const { view: source, controller, resources, approvals, mcp } = durable;
	const settings = resources.settings;
	setCapabilityOverrides(settings.getTerminalCapabilityOverrides());
	// The system theme until the controller resolves the user's theme against the terminal's colors.
	initTheme();
	let next: SessionTarget | undefined;
	let exit = (): void => {};
	const exited = new Promise<void>((resolve) => {
		exit = resolve;
	});
	const leave = (target: SessionTarget): void => {
		next = target;
		exit();
	};
	let view!: DurableTui;
	const rows = (): number => view.ui.terminal.rows;

	const selectModel = (): void => {
		const snapshot = source.current();
		const current = agentOf(snapshot.conversation).model;
		const isCurrent = (model: { provider: string; modelId: string }) =>
			model.provider === current?.provider && model.modelId === current.modelId;
		const items: SelectItem[] = [...snapshot.models]
			.sort((left, right) => Number(isCurrent(right)) - Number(isCurrent(left)))
			.map((model) => ({
				value: `${model.provider}/${model.modelId}`,
				label: model.modelId,
				description: model.provider,
			}));
		const selector = new ListSelector(
			"Select model:",
			items,
			(value) => {
				view.restoreEditor();
				const separator = value.indexOf("/");
				void controller.setModel({ provider: value.slice(0, separator), modelId: value.slice(separator + 1) });
			},
			() => view.restoreEditor(),
		);
		view.mount(selector);
	};

	const selectThinking = (): void => {
		const items: SelectItem[] = THINKING_LEVELS.map((level) => ({ value: level, label: level }));
		view.mount(
			new ListSelector(
				"Thinking level:",
				items,
				(value) => {
					view.restoreEditor();
					void controller.setThinking(value as ModelThinkingLevel);
				},
				() => view.restoreEditor(),
			),
		);
	};

	const selectConversation = (): void => {
		const snapshot = source.current();
		const working = new Map(
			snapshot.activity.flatMap((item) => (item.conversationId === undefined ? [] : [[item.conversationId, item.status]])),
		);
		const items: SelectItem[] = [...snapshot.conversations].reverse().map((candidate) => {
			const traits = [
				candidate.id === snapshot.conversation.conversation.id ? "(shown)" : undefined,
				working.has(candidate.id) ? `[${working.get(candidate.id)}]` : undefined,
				candidate.agent !== undefined && candidate.agent !== "general" ? `<${candidate.agent}>` : undefined,
				candidate.background === true ? "<background>" : undefined,
				candidate.title,
			].filter(Boolean);
			return { value: String(candidate.id), label: candidate.label, description: traits.join(" ") };
		});
		const selector = new ListSelector(
			"Switch to:",
			items,
			(value) => {
				view.restoreEditor();
				void controller.switchConversation(Number(value) as ConversationId);
			},
			() => view.restoreEditor(),
		);
		view.mount(selector);
	};

	/** Continue from a node: a user message comes back into the editor, as in pi. */
	const navigate = async (nodeId: string): Promise<void> => {
		const text = await controller.navigate(nodeId);
		if (text !== undefined) view.editor.setText(text);
	};

	/** A pane that could not be opened because its handoff file could not be written (or anything else threw). */
	const failedOpen = (error: unknown): void =>
		controller.notify("error", `Could not open the pane: ${error instanceof Error ? error.message : String(error)}`);

	/** Open a conversation in a Rex split or tab (`pi-durable follow`), with a draft for its editor. */
	const openBeside = async (
		placement: RexPlacement,
		target: { readonly id: ConversationId; readonly label: string; readonly text?: string },
	): Promise<void> => {
		const session = source.current().session;
		const draft = target.text === undefined ? undefined : await writeHandoff(session.directory, target.text);
		const failure = await openFollower(placement, {
			cwd: session.cwd,
			directory: session.directory,
			conversation: target.id,
			label: target.label,
			...(draft === undefined ? {} : { draft }),
		});
		if (failure !== undefined) {
			if (draft !== undefined) await rm(draft, { force: true });
			return controller.notify("error", failure);
		}
		controller.notify("info", `Opened ${target.label} in a Rex ${placement}; it keeps running here when you close it.`);
	};

	/** The peek: a conversation's transcript, live, above the session; Esc returns to what was under it. */
	let peeking = false;
	const showPeek = async (target: { readonly id: ConversationId; readonly label: string }): Promise<void> => {
		// A second Shift+P before the first overlay is up would stack another.
		if (peeking) return;
		peeking = true;
		let stop: (() => void) | undefined;
		let closed = false;
		const close = (): void => {
			if (closed) return;
			closed = true;
			peeking = false;
			stop?.();
			peek.dispose();
			handle.hide();
		};
		const peek: PeekComponent = new PeekComponent(view.ui, source.current().session.cwd, `Peek: ${target.label}`, rows, {
			close,
			switchTo: () => {
				close();
				view.restoreEditor();
				void controller.switchConversation(target.id);
			},
			...(inRex()
				? {
						open: (placement: RexPlacement) => {
							close();
							view.restoreEditor();
							void openBeside(placement, target).catch(failedOpen);
						},
					}
				: {}),
		});
		const handle = view.ui.showOverlay(peek, { width: "90%", maxHeight: "85%", anchor: "center" });
		stop = await controller.peek(target.id, (conversation) => {
			if (!closed) peek.apply(conversation);
		});
		if (stop === undefined) close();
		else if (closed) stop();
	};

	/**
	 * /tree, and /fork as the same tree without tool results, both under an overview of the branches. Besides Enter,
	 * Shift+P peeks at the branch a node is on, and Shift+S / Shift+W continue from the node in a Rex split or tab.
	 */
	const showTree = async (mode: "tree" | "fork"): Promise<void> => {
		const session = await controller.tree();
		if (session.tree.length === 0) {
			return controller.notify("info", mode === "fork" ? "No messages to fork from" : "No entries in session");
		}
		const keys = `Shift+P peeks at its branch${inRex() ? "; Shift+S / Shift+W continue there in a Rex split / tab" : ""}.`;
		const selector = branchTree(session, {
			...(mode === "fork"
				? {
						title: "Fork",
						hint: "Enter on a user message branches just before it, its text in the editor to edit and resend; on an answer, just after it.",
						keys,
						filter: "no-tools" as const,
					}
				: {
						title: "Session Tree",
						hint: "Enter continues from a node: a branch's end switches to it, anything else forks there.",
						keys,
					}),
			rows: rows(),
			onSelect: (nodeId) => {
				view.restoreEditor();
				if (nodeId === session.leafId) return controller.notify("info", "Already at this point");
				void navigate(nodeId);
			},
			onCancel: () => view.restoreEditor(),
			// pi's label editor in the tree; labels are kept in the session and found by @label: references.
			onLabelChange: (nodeId, label) => void controller.setLabel(nodeId, label),
		});
		const handleInput = selector.handleInput.bind(selector);
		selector.handleInput = (data: string): void => {
			const node = selector.getTreeList().getSelectedNode();
			// While the label editor is open, every key is its own.
			if (node === undefined || !selector.capturesViewportInput) return handleInput(data);
			const nodeId = node.entry.id;
			if (matchesKey(data, "shift+p")) {
				void controller.nodeOwner(nodeId).then((owner) => (owner === undefined ? undefined : showPeek(owner)));
				return;
			}
			const placement = matchesKey(data, "shift+s") ? "split" : matchesKey(data, "shift+w") ? "tab" : undefined;
			if (placement === undefined) return handleInput(data);
			if (!inRex()) return controller.notify("info", "Opening a branch in a split or tab needs Rex; Enter continues here.");
			view.restoreEditor();
			void controller
				.branchAt(nodeId)
				.then((target) => (target === undefined ? undefined : openBeside(placement, target)))
				.catch(failedOpen);
		};
		view.mount(selector);
	};

	/**
	 * /rewind: the shown conversation's user messages (pi's tree as a chain, each labelled with the tracked files changed
	 * after it), then what to restore to just before the chosen one: code and conversation, either alone.
	 */
	const showRewind = async (): Promise<void> => {
		const session = await controller.rewindTree();
		if (session === undefined) return;
		if (session.tree.length === 0) return controller.notify("info", "No user messages to rewind to");
		const selector = branchTree(
			{ ...session, branches: [] },
			{
				title: "Rewind",
				summary: "this conversation's messages; the label counts tracked files changed after each",
				hint: "Enter on a message restores the code, the conversation, or both to just before it.",
				keys: "Only files changed through write and edit are tracked; bash and ! commands are not.",
				rows: rows(),
				onSelect: (nodeId) => chooseRewind(nodeId, session.points[nodeId]),
				onCancel: () => view.restoreEditor(),
				onLabelChange: () => {},
			},
		);
		const handleInput = selector.handleInput.bind(selector);
		// The labels here are file counts, not the session's labels: the label editor stays closed.
		selector.handleInput = (data: string): void => {
			if (!getKeybindings().matches(data, "app.tree.editLabel")) handleInput(data);
		};
		view.mount(selector);
	};

	const chooseRewind = (nodeId: string, point: { text: string; changed: readonly string[] } | undefined): void => {
		const count = point?.changed.length ?? 0;
		const files = `${count} tracked file${count === 1 ? "" : "s"}`;
		const names = count === 0 ? "" : `: ${point!.changed.slice(0, 4).join(", ")}${count > 4 ? ", …" : ""}`;
		const items: SelectItem[] = [
			...(count === 0
				? []
				: [
						{
							value: "both",
							label: "Restore code and conversation",
							description: `Branch just before this message, its text in the editor, and restore ${files}${names}`,
						},
					]),
			{
				value: "conversation",
				label: "Restore conversation",
				description: `As /fork: branch just before this message${count === 0 ? "; no tracked file changed after it" : "; files stay as they are"}`,
			},
			...(count === 0
				? []
				: [
						{
							value: "code",
							label: "Restore code",
							description: `Restore ${files}${names}; the conversation goes on, told what changed`,
						},
					]),
			{ value: "cancel", label: "Never mind" },
		];
		view.mount(
			new ListSelector(
				`Rewind to before “${point?.text ?? "this message"}”`,
				items,
				(value) => {
					view.restoreEditor();
					if (value === "conversation") return void navigate(nodeId);
					if (value !== "both" && value !== "code") return;
					void controller.rewind(nodeId, value).then((text) => {
						if (text !== undefined) view.editor.setText(text);
					});
				},
				() => view.restoreEditor(),
			),
		);
	};

	const showSwarmBoard = (): void => {
		const board: SwarmBoardComponent = new SwarmBoardComponent(
			() => controller.swarmBoard(),
			(id) => {
				board.dispose();
				view.restoreEditor();
				void controller.switchConversation(id);
			},
			() => {
				board.dispose();
				view.restoreEditor();
			},
			() => view.ui.requestRender(),
		);
		view.mount(board);
	};

	const swarmCommand = (args: string): void => {
		if (args === "" || args === "board") return showSwarmBoard();
		if (args === "end") return void controller.endSwarm();
		void controller.startSwarm(args);
	};

	const showStop = (): void => {
		const activity = source.current().activity.filter((item) => item.kind !== "swarm");
		if (activity.length === 0) return controller.notify("info", "Nothing is working besides this conversation");
		const items: SelectItem[] = activity.map((item) => ({
			value: item.key,
			label: item.label,
			description:
				item.kind === "watcher"
					? `end watcher: ${item.status}`
					: item.kind === "schedule"
						? `cancel schedule: ${item.status}`
						: `abort its current work: ${item.status}`,
		}));
		view.mount(
			new ListSelector(
				"Stop:",
				items,
				(value) => {
					view.restoreEditor();
					const item = activity.find((candidate) => candidate.key === value);
					if (item !== undefined) void controller.stop(item);
				},
				() => view.restoreEditor(),
			),
		);
	};

	const showLines = (title: string, lines: () => string[]): void => {
		view.mount(
			new ReportPanel(
				{ title, loading: "Reading…" },
				async () => lines(),
				() => view.restoreEditor(),
				() => view.ui.requestRender(),
			),
		);
	};

	/** `/profiles`: list (enter switches), `use`, `show`. */
	const profilesCommand = (args: string): void => {
		const command = parseProfilesCommand(args);
		const current = source.current().profile.current;
		switch (command.kind) {
			case "usage":
				return controller.notify("info", command.message);
			case "use":
				return void controller.setProfile(command.name);
			case "show": {
				if (!durable.profiles.has(command.name)) return controller.notify("error", `No profile "${command.name}"; /profiles lists them`);
				const profile = durable.profiles.get(command.name);
				return showLines(`Profile ${profile.name}`, () => profileLines(profile, current));
			}
			case "list": {
				const items: SelectItem[] = durable.profiles.all.map((profile) => ({ value: profile.name, ...profileRow(profile, current) }));
				return view.mount(
					new ListSelector(
						`Profiles (● this conversation's; enter switches to one from the next turn):`,
						items,
						(value) => {
							view.restoreEditor();
							void controller.setProfile(value);
						},
						() => view.restoreEditor(),
					),
				);
			}
		}
	};

	/** `/agents`: list (enter starts a spawn command), `show`, `spawn`. */
	const agentsCommand = (args: string): void => {
		const command = parseAgentsCommand(args);
		switch (command.kind) {
			case "usage":
				return controller.notify("info", command.message);
			case "spawn":
				return void controller.spawnAgent(command.agent, command.task);
			case "show": {
				const agent = durable.agents.find(command.name);
				if (agent === undefined) return controller.notify("error", `No agent "${command.name}"; /agents lists them`);
				return showLines(`Agent ${agent.name}`, () => agentLines(agent));
			}
			case "list": {
				const items: SelectItem[] = durable.agents.all.map((agent) => ({ value: agent.name, ...agentRow(agent) }));
				return view.mount(
					new ListSelector(
						"Agents (enter starts /agents spawn with it; the task follows):",
						items,
						(value) => {
							view.restoreEditor();
							view.editor.setText(`/agents spawn ${value} `);
						},
						() => view.restoreEditor(),
					),
				);
			}
		}
	};

	const showDashboard = (): void => {
		const snapshot = source.current();
		const dashboard = new DashboardComponent(
			snapshot.session.directory,
			(row: DashboardRow) => {
				if (row.self) {
					view.restoreEditor();
					return controller.notify("info", "Already in this session");
				}
				if (row.open) return dashboard.notify(openElsewhere(row));
				view.restoreEditor();
				leave({ kind: "open", directory: row.session.path });
			},
			() => view.restoreEditor(),
			() => view.ui.requestRender(),
		);
		view.mount(dashboard);
	};

	const showBtw = (question: string): void => {
		const ref = agentOf(source.current().conversation).model;
		const model = ref === undefined ? "no model" : `${ref.provider}/${ref.modelId}`;
		const panel = new BtwComponent(question, model, () => view.restoreEditor(), () => view.ui.requestRender(), {
			rex: inRex(),
			fork: (placement, answer) => {
				if (!inRex()) return controller.notify("info", "Forking a /btw into a new session needs Rex.");
				if (answer === undefined) return controller.notify("info", "Wait for the answer, then fork it.");
				view.restoreEditor();
				void forkBtw(placement, question, answer).catch(failedOpen);
			},
		});
		view.mount(panel);
		void controller
			.btw(question, panel.signal, (progress) => panel.update(progress, model))
			.catch((error: unknown) =>
				panel.update({ text: "", done: true, error: error instanceof Error ? error.message : String(error) }, model),
			);
	};

	/** A new session in a Rex split or tab, its editor holding a reference to this session and the btw (a draft, not sent). */
	const forkBtw = async (placement: RexPlacement, question: string, answer: string): Promise<void> => {
		const session = source.current().session;
		const draft = await writeHandoff(session.directory, btwForkDraft(session.id, question, answer));
		const failure = await openInRex(placement, { cwd: session.cwd, label: "btw", command: [piDurableBinary(), "--draft", draft] });
		if (failure !== undefined) {
			await rm(draft, { force: true });
			return controller.notify("error", failure);
		}
		controller.notify("info", `Opened a new session in a Rex ${placement} with the btw in its editor.`);
	};

	/** `/mcp`: pi's MCP manager view in place of the editor (a layer, so an approval asked meanwhile shows over it). */
	const mcpCommand = (args: string): void => {
		// Bare /mcp opens at once (its menus follow the servers as they connect); a subcommand first waits for the startup
		// connections, so it knows its candidates and never leaves a view that takes no keys meanwhile.
		if (args.trim() === "") return openMcp(args);
		void mcp.ready().then(() => (mcp.needsView(args) ? openMcp(args) : mcp.command(args)));
	};
	const openMcp = (args: string): void => {
		const manager = new McpManagerView(view.ui, theme, getKeybindings() as never);
		const close = view.layer(manager);
		const release = view.waiting("MCP servers");
		void mcp
			.command(args, manager)
			.catch((error: unknown) => controller.notify("error", error instanceof Error ? error.message : String(error)))
			.finally(() => {
				release();
				close();
			});
	};

	const showStatus = (): void => {
		view.mount(new StatusComponent(() => controller.status(), () => view.restoreEditor(), () => view.ui.requestRender()));
	};

	const showAccounts = (): void => {
		view.mount(
			new ReportPanel(
				{ title: "Accounts", loading: "Reading logins…", hint: ACCOUNTS_HINT },
				async () => accountsLines(await controller.accounts()),
				() => view.restoreEditor(),
				() => view.ui.requestRender(),
			),
		);
	};

	/**
	 * pi's login dialog in place of the editor; a method choice shows as a list over it, as in pi's /login.
	 * Both are layers, so an approval asked meanwhile shows over them and gives them back when answered.
	 */
	const signIn = (target: LoginTarget, providerId: string, providerName: string, title: string): void => {
		const dialog = new LoginDialogComponent(view.ui, providerId, () => {}, providerName, title);
		let closeList = (): void => {};
		const select = (prompt: { message: string; options: readonly { id: string; label: string; description?: string }[] }) =>
			new Promise<string>((resolve, reject) => {
				const items: SelectItem[] = prompt.options.map((option) => ({
					value: option.id,
					label: option.label,
					...(option.description === undefined ? {} : { description: option.description }),
				}));
				closeList = view.layer(
					new ListSelector(
						prompt.message,
						items,
						(value) => {
							closeList();
							resolve(value);
						},
						() => {
							closeList();
							reject(new Error("Login cancelled"));
						},
					),
				);
			});
		const closeDialog = view.layer(dialog);
		// Inside Rex the tab shows that pi-durable waits on the user, as for an approval.
		const release = view.waiting(title);
		void controller.login(target, dialogInteraction(dialog, select)).finally(() => {
			release();
			closeList();
			closeDialog();
		});
	};

	const accountsCommand = (args: string): void => {
		const command = parseAccountsCommand(args);
		switch (command.kind) {
			case "list":
				return showAccounts();
			case "usage":
				return controller.notify("info", command.message);
			case "add": {
				if (!validAccountName(command.name)) {
					return controller.notify("error", `Account names are lowercase letters, digits, - and _ (up to 32): ${command.name}`);
				}
				const title = `Sign Claude account "${command.name}" in`;
				return signIn({ kind: "account", name: command.name }, "anthropic", `Claude account "${command.name}"`, title);
			}
			case "login": {
				const providers = controller.loginProviders();
				// Exact ids only: signing in replaces the agent dir's login for that provider, so a typo must not pick one.
				const provider = providers.find((candidate) => candidate.id === command.provider);
				if (provider === undefined) {
					return controller.notify(
						"error",
						`No provider "${command.provider}" to sign in to (API keys: /login <provider>). Providers: ${providers.map((candidate) => candidate.id).join(", ")}`,
					);
				}
				return signIn({ kind: "provider", id: provider.id, method: "oauth" }, provider.id, provider.name, `Login to ${provider.name}`);
			}
			case "remove": {
				const name = command.name;
				if (!controller.accountNames().includes(name)) {
					return controller.notify("error", `No extra Claude account "${name}"; /accounts lists them`);
				}
				return view.mount(
					new ListSelector(
						`Remove Claude account "${name}"? Its login (auth.json) is deleted.`,
						[
							{ value: "no", label: "Keep" },
							{ value: "yes", label: "Remove", description: `accounts/${name}/ is deleted; requests stop falling back to it` },
						],
						(value) => {
							view.restoreEditor();
							if (value === "yes") void controller.removeAccount(name);
						},
						() => view.restoreEditor(),
					),
				);
			}
		}
	};

	/** pi's /login on one provider's sign-in: its dialog, or a notice when the provider is set up outside pi. */
	const startLogin = (option: AuthSelectorProvider): void => {
		if (option.authType === "api_key" && !(option.method !== undefined && "login" in option.method && option.method.login)) {
			return controller.notify(
				"info",
				`${option.name}: ${option.method?.name ?? "its credentials"} are configured outside pi (environment or models.json)`,
			);
		}
		signIn({ kind: "provider", id: option.id, method: option.authType }, option.id, option.name, `Login to ${option.name}`);
	};

	/** pi's provider list: every provider's account and API-key sign-in with its status, filtered as you type. */
	const showLoginProviders = (search?: string): void => {
		const options = [...controller.loginOptions()];
		if (options.length === 0) return controller.notify("info", "No login providers available.");
		view.mount(
			new OAuthSelectorComponent(
				"login",
				options,
				(id, authType) => {
					view.restoreEditor();
					const option = options.find((candidate) => candidate.id === id && candidate.authType === authType);
					if (option !== undefined) startLogin(option);
				},
				() => view.restoreEditor(),
				search,
				view.ui,
			),
		);
	};

	/** `/login [provider]`: bare, the provider list; an exact id signs in, asking how when it has both ways. */
	const loginCommand = (args: string): void => {
		const ref = args.trim();
		if (ref === "") return showLoginProviders();
		const matches = loginMatches(controller.loginOptions(), ref);
		if (matches.length === 0) return showLoginProviders(ref);
		if (matches.length === 1) return startLogin(matches[0]!);
		const label = (option: AuthSelectorProvider): string =>
			option.authType === "api_key"
				? "Sign in with an API key"
				: ((option.method !== undefined && "loginLabel" in option.method ? option.method.loginLabel : undefined) ??
					"Sign in with an account");
		view.mount(
			new ListSelector(
				`Select authentication method for ${matches[0]!.name}:`,
				matches.map((option) => ({ value: option.authType, label: label(option) })),
				(value) => {
					view.restoreEditor();
					const option = matches.find((candidate) => candidate.authType === value);
					if (option !== undefined) startLogin(option);
				},
				() => view.restoreEditor(),
			),
		);
	};

	// Completions read the list once per popup, not at every keystroke: a read in flight is shared (a slow server gets
	// one request, not one per key), and a finished one is reused for 3 seconds after it settled.
	let artifactsRead: { settled: number | undefined; list: Promise<ArtifactListing[] | undefined> } | undefined;
	const artifactListing = (): Promise<ArtifactListing[] | undefined> => {
		const read = artifactsRead;
		if (read === undefined || (read.settled !== undefined && Date.now() - read.settled > 3000)) {
			const next: NonNullable<typeof artifactsRead> = { settled: undefined, list: controller.artifactList(true) };
			void next.list.finally(() => (next.settled = Date.now()));
			artifactsRead = next;
		}
		return artifactsRead!.list;
	};

	/** `/artifacts`: every artifact on the server (type to filter), the chosen one opened in the browser, signed in. */
	const showArtifacts = async (): Promise<void> => {
		const listings = await controller.artifactList();
		if (listings === undefined) return;
		const index = "\u0000index";
		view.mount(
			new ListSelector(
				listings.length === 0
					? "No artifacts yet: the artifact tool publishes one"
					: `Artifacts (${listings.length}), newest change first: Enter opens one in the browser`,
				[
					...artifactItems(listings),
					{ value: index, label: "All artifacts in the browser", description: "the server's index page" },
				],
				(value) => {
					view.restoreEditor();
					void controller.artifacts(value === index ? "" : value);
				},
				() => view.restoreEditor(),
			),
		);
	};

	const showSessions = (): void => {
		const snapshot = source.current();
		const selector = new SessionSelectorComponent(
			() => listSessions(snapshot.session.cwd),
			() => listAllSessions(),
			(directory) => {
				view.restoreEditor();
				if (directory === snapshot.session.directory) return controller.notify("info", "Already in this session");
				leave({ kind: "open", directory });
			},
			() => view.restoreEditor(),
			exit,
			() => view.ui.requestRender(),
			{
				renameSession: async (directory, name) => {
					const trimmed = (name ?? "").trim();
					if (!trimmed) return;
					if (directory === snapshot.session.directory) await controller.rename(trimmed);
					else await writeMeta(directory, { name: trimmed });
				},
				showRenameHint: true,
				keybindings: KeybindingsManager.create(),
			},
			snapshot.session.directory,
		);
		view.mount(selector);
	};

	const showSession = (): void => {
		const snapshot = source.current();
		const shown = snapshot.conversations.find((c) => c.id === snapshot.conversation.conversation.id);
		const branches = snapshot.conversations.filter((c) => c.kind === "branch").length;
		const subagents = snapshot.conversations.filter((c) => c.kind === "subagent").length;
		controller.notify(
			"info",
			[
				`Session ${snapshot.session.name ?? snapshot.session.id}`,
				`showing ${shown?.label ?? snapshot.conversation.conversation.id}`,
				`${branches} branches, ${subagents} subagents`,
				`${resources.skills.length} skills, ${resources.prompts.length} prompts`,
				snapshot.session.directory,
			].join(" · "),
		);
		for (const problem of resources.diagnostics) controller.notify("warning", problem);
	};

	const copyLast = async (): Promise<void> => {
		const text = lastAnswer(source.current().conversation);
		if (text === undefined) return controller.notify("info", "No answer to copy yet");
		await copyToClipboard(text);
		controller.notify("info", "Copied the last answer.");
	};

	const modelItems = (): SelectItem[] =>
		source.current().models.map((model) => ({
			value: `${model.provider}/${model.modelId}`,
			label: model.modelId,
			description: model.provider,
		}));
	// pi's built-in commands this TUI handles, then prompt templates and skills; any other /text goes to the model.
	const builtins: SlashCommand[] = [
		{
			name: "model",
			description: "Select model (opens selector UI)",
			argumentHint: "<provider/model>",
			getArgumentCompletions: (prefix) => {
				const items = modelItems();
				return prefix ? fuzzyFilter(items, prefix, (item) => item.value) : items;
			},
		},
		{
			name: "thinking",
			description: "Set thinking level",
			argumentHint: "<level>",
			getArgumentCompletions: (prefix) =>
				THINKING_LEVELS.filter((level) => level.startsWith(prefix)).map((level) => ({ value: level, label: level })),
		},
		{ name: "tree", description: "Navigate the session tree (switch branches)" },
		{ name: "fork", description: "Branch from a previous message or answer (the tree without tool results)" },
		{ name: "rewind", description: "Restore the code, the conversation, or both to before a previous message (file checkpoints)" },
		{ name: "clone", description: "Branch the current conversation at its current position" },
		{ name: "switch", description: "Switch to the main conversation, a branch, or a subagent's" },
		{ name: "stop", description: "Stop a working subagent or a watcher" },
		{
			name: "agents",
			description: "Agents (personas): list, show one, or spawn one in the background",
			argumentHint: "[show <name> | spawn <agent> <task>]",
			getArgumentCompletions: (prefix) => agentsCompletions(prefix, () => durable.agents.all),
		},
		{
			name: "profiles",
			description: "Profiles (what skills, MCP, commands and tools are available): list, use one, show one",
			argumentHint: "[use <name> | show <name>]",
			getArgumentCompletions: (prefix) => profilesCompletions(prefix, () => durable.profiles.all),
		},
		{ name: "dashboard", description: "All sessions and their agents, by project" },
		{
			name: "btw",
			description: "Ask a quick side question about this conversation without steering it (not kept; in Rex it can open tabs and agents)",
			argumentHint: "<question>",
		},
		{
			name: "goal",
			description: "Set a completion condition; the agent keeps working until an evaluator judges it met (bare: status)",
			argumentHint: "<condition> | clear",
			getArgumentCompletions: (prefix) =>
				CLEAR_WORDS.filter((word) => word.startsWith(prefix.toLowerCase())).map((word) => ({
					value: word,
					label: word,
					description: "Clear the goal",
				})),
		},
		{
			name: "queue",
			description: "Queue a prompt to run once this conversation has finished everything (bare: list)",
			argumentHint: "<message> | run | drop <n> | clear",
			getArgumentCompletions: (prefix) =>
				[
					{ value: "run", label: "run", description: "Send the next queued prompt now" },
					{ value: "drop ", label: "drop", description: "Drop queued prompt <n> (as /queue lists them)" },
					{ value: "clear", label: "clear", description: "Drop every queued prompt" },
				].filter((item) => item.value.startsWith(prefix.toLowerCase())),
		},
		{
			name: "todo",
			description: "The todo list this conversation shares with its subagents and swarm (bare: show it)",
			argumentHint: "[add <text> | done <id> | rm <id> | clear [all]]",
			getArgumentCompletions: (prefix) => todoCompletions(prefix, () => source.current().todo?.items ?? []),
		},
		{
			name: "schedule",
			description: "Send a prompt to this conversation at a time or on a recurrence; durable across restarts (bare: list)",
			argumentHint: 'every <interval> | at <time> | in <delay> | cron "<expr>" <prompt> | cancel <id> | clear',
			getArgumentCompletions: async (prefix) => scheduleCompletions(prefix, await controller.schedules()),
		},
		{ name: "status", description: "Subscription limits, today's usage across sessions, session counts" },
		{ name: "trace", description: "Open a live web trace of this session: agents, subagents, swarms, tasks on a timeline" },
		{
			name: "artifacts",
			description: "Every artifact on the artifacts server, to open one again in the browser; a slug opens it directly",
			argumentHint: "[slug]",
			getArgumentCompletions: async (prefix) => artifactCompletions(prefix, (await artifactListing()) ?? []),
		},
		{
			name: "login",
			description: "Sign in to a provider with an account or an API key, as pi's /login",
			argumentHint: "[provider]",
			getArgumentCompletions: (prefix) => loginCompletions(prefix, controller.loginOptions()),
		},
		{
			name: "accounts",
			description: "Logins by provider; add or remove Claude fallback accounts, sign in to a provider",
			argumentHint: "[add <name> | login <provider> | remove <name>]",
			getArgumentCompletions: (prefix) =>
				accountsCompletions(prefix, {
					accounts: () => controller.accountNames(),
					providers: () => controller.loginProviders(),
				}),
		},
		{
			name: "mcp",
			description: "Manage MCP servers: sign in, reconnect, enable or disable, and change exposure",
			argumentHint: "[login | logout | reconnect [server] | status]",
			getArgumentCompletions: (prefix) => mcp.completions(prefix),
		},
		{
			name: "swarm",
			description: "Run a task as a swarm: this conversation coordinates workers on a shared board (quota heavy)",
			argumentHint: "<task> | board | end",
			getArgumentCompletions: (prefix) =>
				[
					{ value: "board", label: "board", description: "Show the swarm's board" },
					{ value: "end", label: "end", description: "Stop the running swarm" },
				].filter((item) => item.value.startsWith(prefix)),
		},
		{
			name: "research",
			description:
				"Deep research: map, working draft, brainstorm, deep dives, critique, and a cited report in ~/research (the research skill)",
			argumentHint: "[--quick|--deep] [--steer] <question>",
			getArgumentCompletions: (prefix) =>
				[
					{ value: "--quick", label: "--quick", description: "Map only: no dives, no critic" },
					{ value: "--deep", label: "--deep", description: "Up to four dive rounds, larger dive budgets" },
					{ value: "--steer", label: "--steer", description: "Pause after each synthesis to pick the threads" },
				].filter((item) => item.value.startsWith(prefix)),
		},
		{
			name: "sandbox",
			description: "Run this session's tools in an sbx sandbox VM: a kind makes one, a name attaches one, off detaches",
			argumentHint: "[kind | kind:name | name | off]",
			getArgumentCompletions: (prefix) =>
				[
					...controller.sandboxKinds().map((kind) => ({ value: kind, label: kind, description: "sbx kind" })),
					{ value: "off", label: "off", description: "Run tools on this machine again (the sandbox is kept)" },
				].filter((item) => item.value.startsWith(prefix)),
		},
		{ name: "hooks", description: "Show the configured hooks (hooks.json) and their recent runs" },
		{ name: "label", description: "Label the newest entry (refer to it with @label:<text>)", argumentHint: "<text>" },
		{ name: "tasks", description: "Show or hide the live task graph" },
		{
			name: "notices",
			description: "Show or hide warnings and errors (otherwise counted in the footer); clear dismisses them",
			argumentHint: "[clear]",
		},
		{ name: "compact", description: "Manually compact the session context", argumentHint: "[instructions]" },
		{ name: "new", description: "Start a new session" },
		{ name: "resume", description: "Resume another session" },
		{ name: "name", description: "Set session display name", argumentHint: "<name>" },
		{ name: "session", description: "Show session info" },
		{ name: "copy", description: "Copy last agent message to clipboard" },
		{ name: "reload", description: "Reload settings, skills, prompts, and context files" },
		{ name: "trust", description: "Trust this project and load its skills and prompts" },
		{ name: "quit", description: "Quit pi-durable" },
	];
	// What the shown conversation's profile leaves out is not offered; session commands always are.
	const commands = (): SlashCommand[] => {
		const profile = source.current().profile.current;
		return [
			...builtins,
			...resources.prompts.map((template) => ({
				name: template.name,
				description: template.description,
				...(template.argumentHint === undefined ? {} : { argumentHint: template.argumentHint }),
			})),
			...(settings.getEnableSkillCommands()
				? resources.skills.map((skill) => ({ name: `skill:${skill.name}`, description: skill.description }))
				: []),
		].filter((command) => allowsCommand(profile, command.name));
	};
	/** Feature commands this TUI runs itself, which a profile can leave out like templates and skills. */
	const FEATURE_COMMANDS = new Set(["btw", "swarm", "research"]);

	const dispatch = (text: string): void => {
		// pi's `!command` and `!!command`: run now, also while the agent works; one at a time.
		const shell = parseShellInput(text);
		if (shell !== undefined) {
			if (controller.shell(shell.command, shell.excludeFromContext)) return;
			view.editor.setText(text);
			return controller.notify("warning", "A shell command is already running. Press Esc to cancel it first.");
		}
		const space = text.indexOf(" ");
		const name = text.startsWith("/") ? (space === -1 ? text.slice(1) : text.slice(1, space)) : "";
		const args = space === -1 ? "" : text.slice(space + 1).trim();
		const profile = source.current().profile.current;
		if (FEATURE_COMMANDS.has(name) && !allowsCommand(profile, name)) {
			return controller.notify("error", `/${name} is not in profile ${profile.name} (/profiles show ${profile.name})`);
		}
		switch (name) {
			case "model": {
				const separator = args.indexOf("/");
				if (separator <= 0) return selectModel();
				return void controller.setModel({ provider: args.slice(0, separator), modelId: args.slice(separator + 1) });
			}
			case "thinking":
				if (THINKING_LEVELS.includes(args as ModelThinkingLevel)) {
					return void controller.setThinking(args as ModelThinkingLevel);
				}
				return selectThinking();
			case "tree":
				return void showTree("tree");
			case "fork":
				return void showTree("fork");
			case "rewind":
				return void showRewind();
			case "clone":
				return void controller.clone();
			case "switch":
				return selectConversation();
			case "stop":
				return showStop();
			case "agents":
				return agentsCommand(args);
			case "profiles":
				return profilesCommand(args);
			case "dashboard":
				return showDashboard();
			case "btw":
				if (!args) return controller.notify("info", "Usage: /btw <question>");
				return showBtw(args);
			case "goal":
				return void controller.goal(args);
			case "queue":
				return void controller.queue(args);
			case "todo":
				if (args === "" || args === "list") return showLines("Todo list", () => todoReport(source.current().todo?.items));
				return void controller.todo(args);
			case "schedule":
				return void controller.schedule(args);
			case "status":
				return showStatus();
			case "trace":
				return void controller
					.trace()
					.then((url) =>
						controller.notify("info", `${openBrowser(url) ? "Trace opened in the browser" : "Trace"}: ${url} (live until the session closes)`),
					)
					.catch((error: unknown) => controller.notify("error", `Trace failed: ${error instanceof Error ? error.message : String(error)}`));
			case "artifacts":
				return args ? void controller.artifacts(args) : void showArtifacts();
			case "login":
				return loginCommand(args);
			case "accounts":
				return accountsCommand(args);
			case "mcp":
				return mcpCommand(args);
			case "swarm":
				return swarmCommand(args);
			case "research":
				if (!args) return controller.notify("info", "Usage: /research [--quick|--deep] [--steer] <question>");
				// pi-durable's own skill, even where a project's `research` skill takes the name (docs/deep-research.md).
				if (resources.featureSkill("research") === undefined) {
					return controller.notify("error", "The research skill is not installed or is disabled (pi/agent/skills/research); /reload after fixing it");
				}
				return void controller.research(args);
			case "sandbox":
				return void controller.sandbox(args);
			case "hooks":
				return controller.hooks();
			case "label":
				if (!args) return controller.notify("info", "Usage: /label <text>; /tree edits any entry's label");
				return void controller.labelLatest(args);
			case "tasks":
				return void controller.toggleTasks();
			case "notices":
				return view.notices(args === "clear" ? "clear" : "toggle");
			case "compact":
				return void controller.compact(args || undefined);
			case "new":
				return leave({ kind: "new" });
			case "resume":
				return showSessions();
			case "name":
				if (!args) return controller.notify("info", "Usage: /name <name>");
				return void controller.rename(args);
			case "session":
				return showSession();
			case "copy":
				return void copyLast().catch((error) => controller.notify("error", String(error)));
			case "reload":
				return void controller.reload().then(() => view.setCommands(commands(), references));
			case "trust":
				return void controller.trust().then(() => view.setCommands(commands(), references));
			case "quit":
				return exit();
		}
		send(text, "steer");
	};
	/** A prompt a UserPromptSubmit hook blocked was not sent: it goes back to the editor unless something was typed since. */
	const send = (text: string, whenBusy: "steer" | "followUp"): void => {
		void controller.submit(text, whenBusy).then((sent) => {
			if (!sent && view.editor.getText() === "") view.editor.setText(text);
		});
	};

	const references: ReferenceSources = {
		sessionId: () => source.current().session.id,
		conversations: () => source.current().conversations,
		labels: () => controller.labels(),
	};
	view = new DurableTui(source.current().session.cwd, {
		submit: (text) => {
			const trimmed = text.trim();
			if (trimmed) dispatch(trimmed);
		},
		followUp: (text) => send(text, "followUp"),
		abort: () => {
			// As pi: with nothing to abort, Esc leaves bash mode by clearing the `!` prompt.
			const snapshot = source.current();
			const idle = (snapshot.conversation.docs["pi.live"] as LiveState | undefined)?.run === undefined;
			const running = snapshot.shells?.some((run) => run.result === undefined) === true;
			if (idle && !running && view.editor.getText().trimStart().startsWith("!")) return view.editor.setText("");
			void controller.abort();
		},
		exit,
		selectModel,
		cycleThinking: () => void controller.cycleThinking(),
		editorCommand: () => settings.getExternalEditorCommand(),
		warn: (message) => controller.notify("warning", message),
	});
	view.setCommands(commands(), references);

	// Tools that must ask the user (antigravity's allowWrites) get a list in place of the editor: yes/no, or a restore's choices (/rewind).
	const ask = (
		title: string,
		heading: string,
		items: SelectItem[],
		signal: AbortSignal | undefined,
		message?: string,
	): Promise<string | undefined> =>
		new Promise<string | undefined>((resolve) => {
			let settled = false;
			let close = (): void => {};
			const release = view.waiting(title);
			const settle = (answer: string | undefined): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				release();
				close();
				resolve(answer);
			};
			const onAbort = (): void => settle(undefined);
			signal?.addEventListener("abort", onAbort, { once: true });
			// A layer, so a login dialog under it comes back once this is answered.
			const body = message === undefined ? undefined : new MessageBody(message, rows);
			close = view.layer(new ListSelector(heading, items, settle, () => settle(undefined), body));
		});
	const unhandle = approvals.handle(
		async (request, signal) => {
			// The message above the answers, whole: a one-line description would cut what is being allowed.
			const items = [
				{ value: "yes", label: "Allow" },
				{ value: "no", label: "Deny" },
			];
			return (await ask(request.title, request.title, items, signal, request.message)) === "yes";
		},
		(request, signal) => ask(request.title, `${request.title}\n${request.message}`, [...request.choices], signal),
	);

	// pi's theme handling: the theme setting (also light/dark pairs) resolved against the terminal's reported colors.
	const themes = new InteractiveThemeController(view.ui, {
		getSettingsManager: () => settings,
		showError: (message) => console.error(message),
		onChanged: () => view.ui.requestRender(),
	});
	// The command list follows the shown conversation's profile: another conversation, or a switch.
	let commandsFor = JSON.stringify(source.current().profile.current);
	const unsubscribe = source.subscribe(() => {
		const snapshot = source.current();
		const key = JSON.stringify(snapshot.profile.current);
		if (key !== commandsFor) {
			commandsFor = key;
			view.setCommands(commands(), references);
		}
		view.apply(snapshot);
	});
	view.start();
	themes.applyFromSettings();
	view.apply(source.current());
	// `--draft` and `--prompt-file`: a /btw fork's draft for the editor, or spawn_session's first prompt sent at once.
	// The prompt goes in as a prompt (skills, templates and references expand), never as a slash command of this TUI:
	// its text came from a model, and /trust or /goal must not run from it. A bad path is a notice, not a crash.
	try {
		if (startup.draft !== undefined) {
			const text = await takeHandoff(startup.draft);
			if (text !== undefined) view.editor.setText(text);
		}
		if (startup.prompt !== undefined) {
			const text = (await takeHandoff(startup.prompt))?.trim();
			if (text) void controller.submit(text, "steer");
		}
	} catch (error) {
		controller.notify("error", error instanceof Error ? error.message : String(error));
	}
	await exited;
	unhandle();
	unsubscribe();
	themes.dispose();
	view.stop();
	return next;
}

// A conversation's transcript as pi's components, shared by the TUI, the /tree peek overlay and `pi-durable follow`.

import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { Box, Container, Markdown, Spacer, type TUI, Text } from "@earendil-works/pi-tui";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	keyText,
	parseSkillBlock,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	type ToolRenderers,
	UserMessageComponent,
} from "#pi/index.js";
import { createAllToolRenderers } from "#pi/core/tools/renderers/index.js";
import { createMcpToolRenderers } from "#pi/extensions/mcp/tools.js";
import { theme } from "#pi/modes/interactive/theme/theme.js";
import { ARTIFACT_MESSAGE_KIND, artifactCard } from "./artifacts.ts";
import { PROMPT_CONTEXT, STOP_CONTINUATION } from "./hooks.ts";
import { REWIND_KIND, type RewindNoteData } from "./checkpoints.ts";
import { isInput, userText } from "./runtime.ts";
import { SHELL_KIND, type ShellData, shellCard } from "./shell.ts";
import {
	GOAL_KIND,
	GOAL_RESULT_KIND,
	type GoalNoteData,
	HOOK_KIND,
	type HookNoteData,
	MESSAGE_KIND,
	type NoteData,
	PROFILE_KIND,
	type ProfileSwitchData,
	REPORT_KIND,
	SCHEDULE_KIND,
} from "./state.ts";

/** The summary that replaced earlier context: collapsed to one line until expanded. */
class CompactionComponent extends Box {
	readonly #summary: string;

	constructor(summary: string, expanded: boolean) {
		super(1, 1, (text) => theme.bg("customMessageBg", text));
		this.#summary = summary;
		this.setExpanded(expanded);
	}

	setExpanded(expanded: boolean): void {
		this.clear();
		this.addChild(new Text(theme.fg("customMessageLabel", theme.bold("[compaction]")), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(
			expanded
				? new Markdown(this.#summary, 0, 0, getMarkdownTheme(), {
						color: (text: string) => theme.fg("customMessageText", text),
					})
				: new Text(
						theme.fg("customMessageText", "Earlier context summarized (") +
							theme.fg("dim", keyText("app.tools.expand")) +
							theme.fg("customMessageText", " to expand)"),
						0,
						0,
					),
		);
	}
}

/**
 * A report (a subagent's answer, a watcher's event), another agent's message, or a /goal card (the directive, a
 * continuation with the evaluator's reason, the goal's end): collapsed to its first lines.
 */
class NoteComponent extends Box {
	readonly #title: string;
	readonly #text: string;
	/** Shown only expanded: a goal continuation's condition. */
	readonly #more: string | undefined;
	readonly #lines: number;

	constructor(title: string, text: string, expanded: boolean, options: { lines?: number; more?: string } = {}) {
		super(1, 1, (text) => theme.bg("customMessageBg", text));
		this.#title = title;
		this.#text = text;
		this.#more = options.more;
		this.#lines = options.lines ?? 6;
		this.setExpanded(expanded);
	}

	setExpanded(expanded: boolean): void {
		this.clear();
		this.addChild(new Text(theme.fg("customMessageLabel", theme.bold(`[${this.#title}]`)), 0, 0));
		this.addChild(new Spacer(1));
		const full = expanded && this.#more !== undefined ? `${this.#text}\n\n${this.#more}` : this.#text;
		const lines = full.split("\n");
		const limit = this.#lines;
		const shown = expanded || lines.length <= limit ? full : lines.slice(0, limit).join("\n");
		this.addChild(
			new Markdown(shown, 0, 0, getMarkdownTheme(), { color: (text: string) => theme.fg("customMessageText", text) }),
		);
		if (shown !== this.#text) {
			this.addChild(
				new Text(theme.fg("dim", `… ${lines.length - limit} more lines (${keyText("app.tools.expand")} to expand)`), 0, 0),
			);
		} else if (!expanded && this.#more !== undefined) {
			this.addChild(new Text(theme.fg("dim", `(${keyText("app.tools.expand")} shows the goal)`), 0, 0));
		}
	}
}

/** Reference blocks `@session:`/`@agent:`/`@label:` attached to an input; the transcript shows only their count. */
const REFERENCE_BLOCKS = /\n\n(<reference to="[^"]*"[\s\S]*)$/u;

/** What a parked or running tool call shows before its result: a subagent's progress, or its streamed output. */
function progressText(details: unknown, output: string | undefined): string | undefined {
	const value = details as
		| {
				conversationId?: number;
				name?: string;
				background?: boolean;
				runner?: string;
				parallel?: Array<{ name: string; agent: string; status: string; conversationId?: number }>;
		  }
		| undefined;
	if (value?.parallel !== undefined) {
		const done = value.parallel.filter((child) => child.status === "done" || child.status === "failed").length;
		const marks: Record<string, string> = { queued: "·", running: "…", done: "✓", failed: "✗" };
		return [
			`${done}/${value.parallel.length} subagents finished. /switch shows one.`,
			...value.parallel.map(
				(child) =>
					`${marks[child.status] ?? "?"} ${child.name} (${child.agent})${child.conversationId === undefined ? "" : ` #${child.conversationId}`} ${child.status}`,
			),
		].join("\n");
	}
	if (output !== undefined) return output;
	if (value?.runner === "antigravity") return `Antigravity subagent ${value.name ?? ""} is working (agy).`;
	if (value?.conversationId !== undefined) {
		return `Subagent ${value.name ?? ""} #${value.conversationId} is working. /switch shows it.`;
	}
	return undefined;
}

/** pi's renderers of MCP tool calls, labelled `server/tool`, also for calls of servers not connected (yet). */
function mcpRenderers(name: string): ToolRenderers | undefined {
	const match = /^mcp__(.+?)__(.+)$/u.exec(name);
	return match === null ? undefined : createMcpToolRenderers(`${match[1]}/${match[2]}`);
}

/**
 * One conversation's transcript, kept in step with its views: entries are appended as they land, the streaming answer
 * and running tool calls update in place, and a changed head (compaction, a reset) rebuilds it.
 */
export class Transcript {
	static readonly #renderers: Record<string, ToolRenderers> = createAllToolRenderers();
	/** The rendered transcript, to place in a layout. */
	readonly chat = new Container();
	readonly #ui: TUI;
	readonly #cwd: string;
	/** The newest card per call ID; provider call IDs may repeat across turns. */
	readonly #tools = new Map<string, ToolExecutionComponent>();
	/** Every card shown, also older ones whose call ID a later turn reused. */
	readonly #cards: ToolExecutionComponent[] = [];
	/** Call IDs whose cards the streaming answer created; its entry takes them over. */
	readonly #streamingCalls = new Set<string>();
	readonly #summaries: Array<{ setExpanded(expanded: boolean): void }> = [];
	/** Tool output and summaries shown in full; toggled like pi. */
	#expanded = false;
	#renderedEntryIds: number[] = [];
	#streaming: AssistantMessageComponent | undefined;
	/** Set when the transcript was rebuilt, until `takeRebuilt()`: the screen repaints and shows the end. */
	#rebuilt = false;

	constructor(ui: TUI, cwd: string) {
		this.#ui = ui;
		this.#cwd = cwd;
	}

	get expanded(): boolean {
		return this.#expanded;
	}

	setExpanded(expanded: boolean): void {
		this.#expanded = expanded;
		for (const component of [...this.#cards, ...this.#summaries]) component.setExpanded(expanded);
	}

	/** Whether the last `apply()`s rebuilt the transcript; reading it clears it. */
	takeRebuilt(): boolean {
		const rebuilt = this.#rebuilt;
		this.#rebuilt = false;
		return rebuilt;
	}

	apply(conversation: ConversationView): void {
		const live = (conversation.docs["pi.live"] ?? {}) as LiveState;
		this.#syncTranscript(conversation.entries);
		const message = live.generation?.message as AssistantMessage | undefined;
		// A partial without its entry was dropped, for example by a retry: render the transcript again.
		if (message === undefined && this.#streaming !== undefined) this.#rebuild(conversation.entries);
		if (message !== undefined) this.#syncStreaming(message);
		for (const slot of live.tools ?? []) {
			if (slot.status === "pending") continue;
			const component = this.#tool(slot.name, slot.callId);
			component.setArgsComplete();
			// Parked calls (a subagent's answer, parallel subagents) are still at work.
			if (slot.status === "done") continue;
			component.markExecutionStarted();
			const text = progressText(slot.details, slot.output);
			if (text !== undefined) {
				component.updateResult({ content: [{ type: "text", text }], details: slot.details, isError: false }, true);
			}
		}
	}

	/** Finish every card: a running bash card keeps a timer until it gets a final result. */
	dispose(): void {
		for (const component of this.#cards) component.updateResult({ content: [], isError: false }, false);
		this.#cards.length = 0;
		this.#tools.clear();
		this.#streamingCalls.clear();
	}

	#syncTranscript(entries: readonly EntryRecord[]): void {
		// Compaction and resets replace the head of the active transcript.
		if (this.#renderedEntryIds.some((id, index) => entries[index]?.id !== id)) this.#rebuild(entries);
		for (const entry of entries.slice(this.#renderedEntryIds.length)) {
			this.#addEntry(entry);
			this.#renderedEntryIds.push(entry.id);
		}
	}

	#rebuild(entries: readonly EntryRecord[]): void {
		this.chat.clear();
		this.dispose();
		this.#summaries.length = 0;
		this.#rebuilt = true;
		this.#renderedEntryIds = [];
		this.#streaming = undefined;
		for (const entry of entries) {
			this.#addEntry(entry);
			this.#renderedEntryIds.push(entry.id);
		}
	}

	#addEntry(entry: EntryRecord): void {
		const message = entry.model?.[0];
		const card = entry.kind === ARTIFACT_MESSAGE_KIND ? artifactCard(entry.data) : undefined;
		if ((entry.kind === REPORT_KIND || entry.kind === MESSAGE_KIND) && entry.data !== undefined) {
			const data = entry.data as NoteData;
			const note = new NoteComponent(`${entry.kind === REPORT_KIND ? "report" : "message"} from ${data.from}`, data.text, this.#expanded);
			this.#summaries.push(note);
			this.chat.addChild(new Spacer(1));
			this.chat.addChild(note);
		} else if (card !== undefined) {
			// Comments or chat from the artifacts server's browser UI, collapsed like a message from another agent.
			const note = new NoteComponent(card.title, card.text, this.#expanded);
			this.#summaries.push(note);
			this.chat.addChild(new Spacer(1));
			this.chat.addChild(note);
		} else if ((entry.kind === GOAL_KIND || entry.kind === GOAL_RESULT_KIND || entry.kind === SCHEDULE_KIND) && entry.data !== undefined) {
			// A schedule's fire shares the goal card: its title, then the prompt as written.
			const data = entry.data as GoalNoteData;
			const continued = entry.kind === GOAL_KIND && data.condition !== undefined && data.condition !== data.text;
			const note = new NoteComponent(data.title, data.text, this.#expanded, {
				lines: 3,
				...(continued || entry.kind === GOAL_RESULT_KIND ? { more: `Goal: ${data.condition ?? ""}` } : {}),
			});
			this.#summaries.push(note);
			this.chat.addChild(new Spacer(1));
			this.chat.addChild(note);
		} else if (entry.kind === HOOK_KIND && entry.data !== undefined) {
			// A SessionStart hook's context, or a Stop hook loop let go: a hook's words, collapsed.
			const data = entry.data as HookNoteData;
			this.#addNote(data.title, data.text);
		} else if (entry.kind === REWIND_KIND && entry.data !== undefined) {
			// What a code-only rewind put back; the model reads a longer note.
			const data = entry.data as RewindNoteData;
			const note = new NoteComponent(data.title, data.text, this.#expanded, { lines: 3 });
			this.#summaries.push(note);
			this.chat.addChild(new Spacer(1));
			this.chat.addChild(note);
		} else if (entry.kind === PROFILE_KIND && entry.data !== undefined) {
			// A switch is a marker, not something the user typed.
			const data = entry.data as ProfileSwitchData;
			this.#addText(`[profile: ${data.from} → ${data.to}]`);
		} else if (entry.kind === SHELL_KIND && entry.data !== undefined) {
			const card = shellCard(entry.data as ShellData, this.#ui, this.#expanded);
			this.#summaries.push(card);
			this.chat.addChild(card);
		} else if (isInput(entry) && message?.role === "user") {
			this.#addInput(userText(message.content));
		} else if (entry.kind === "pi.assistant" && message?.role === "assistant") {
			const component = this.#streaming ?? new AssistantMessageComponent();
			if (this.#streaming === undefined) this.chat.addChild(component);
			this.#streaming = undefined;
			component.updateContent(message, false);
			// Only a tool-calling answer runs its calls; an aborted, failed, or truncated one never does.
			const ran = message.stopReason === "toolUse";
			for (const content of message.content) {
				if (content.type !== "toolCall") continue;
				const streamed = this.#streamingCalls.has(content.id);
				// Only cards the stream already showed are kept for calls that never run.
				if (!ran && !streamed) continue;
				const card = this.#tool(content.name, content.id, content.arguments, !streamed);
				card.setArgsComplete();
				if (!ran) {
					const text = "Not run: the answer was interrupted.";
					card.updateResult({ content: [{ type: "text", text }], isError: true }, false);
				}
			}
			this.#streamingCalls.clear();
		} else if (entry.kind === "pi.tool-result" && message?.role === "toolResult") {
			const result = message as ToolResultMessage;
			this.#tool(result.toolName, result.toolCallId).updateResult(result);
		} else if (entry.kind === "pi.compaction") {
			const summary = new CompactionComponent(
				message?.role === "user" ? userText(message.content) : "",
				this.#expanded,
			);
			this.#summaries.push(summary);
			this.chat.addChild(new Spacer(1));
			this.chat.addChild(summary);
		} else if (entry.kind === "pi.reset") this.#addText("[new context]");
	}

	/** A user input; a skill invocation shows pi's collapsed skill card, then the request that came with it. */
	#addInput(typed: string): void {
		// A Stop hook's continuation is a plain user message to Durable (an `onYield` continuation carries no entry kind).
		const stop = STOP_CONTINUATION.exec(typed);
		if (stop !== null) return this.#addNote(`${stop[1]} hook`, stop[2]!);
		// What a UserPromptSubmit hook attached is the model's to read; the transcript says only that it is there.
		const hooked = PROMPT_CONTEXT.exec(typed);
		const input = hooked === null ? typed : typed.slice(0, hooked.index);
		this.chat.addChild(new Spacer(1));
		const blocks = REFERENCE_BLOCKS.exec(input);
		const text = blocks === null ? input : input.slice(0, blocks.index);
		const skill = parseSkillBlock(text);
		if (skill === null) {
			this.chat.addChild(new UserMessageComponent(text));
			if (blocks !== null) {
				const count = (blocks[1]!.match(/<reference to=/gu) ?? []).length;
				this.#addText(`[${count} reference${count === 1 ? "" : "s"} attached]`);
			}
			if (hooked !== null) this.#addText("[hook context attached]");
			return;
		}
		const card = new SkillInvocationMessageComponent(skill, getMarkdownTheme());
		card.setExpanded(this.#expanded);
		this.#summaries.push(card);
		this.chat.addChild(card);
		if (skill.userMessage) this.chat.addChild(new UserMessageComponent(skill.userMessage));
		if (hooked !== null) this.#addText("[hook context attached]");
	}

	#syncStreaming(message: AssistantMessage): void {
		if (this.#streaming === undefined) {
			this.#streaming = new AssistantMessageComponent();
			this.chat.addChild(this.#streaming);
		}
		this.#streaming.updateContent(message, true);
		for (const content of message.content) {
			if (content.type !== "toolCall") continue;
			this.#tool(content.name, content.id, content.arguments, !this.#streamingCalls.has(content.id));
			this.#streamingCalls.add(content.id);
		}
	}

	#addNote(title: string, text: string): void {
		const note = new NoteComponent(title, text, this.#expanded, { lines: 3 });
		this.#summaries.push(note);
		this.chat.addChild(new Spacer(1));
		this.chat.addChild(note);
	}

	#addText(text: string): void {
		this.chat.addChild(new Spacer(1));
		this.chat.addChild(new Text(theme.fg("muted", text), 1, 0));
	}

	/** The card of a call; `fresh` starts a new one for a call ID an earlier turn used. */
	#tool(name: string, callId: string, args?: unknown, fresh = false): ToolExecutionComponent {
		const existing = fresh ? undefined : this.#tools.get(callId);
		if (existing !== undefined) {
			if (args !== undefined) existing.updateArgs(args);
			return existing;
		}
		const component = new ToolExecutionComponent(
			name,
			callId,
			args ?? {},
			{},
			Transcript.#renderers[name] ?? mcpRenderers(name),
			this.#ui,
			this.#cwd,
		);
		component.setExpanded(this.#expanded);
		this.chat.addChild(component);
		this.#cards.push(component);
		this.#tools.set(callId, component);
		return component;
	}
}

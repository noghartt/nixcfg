// Transcript entries as the trace viewer shows them (docs/pi-durable.md, Trace): previews for the transcript, and one
// entry in full on demand, so a long session never sends every tool output at once.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { EntryId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { MESSAGE_KIND, type NoteData, REPORT_KIND } from "./state.ts";

const context = BACKGROUND_CONTEXT;

/** Preview bounds: the page lazy-loads the rest of an entry through `/api/entry`. */
const TEXT_PREVIEW = 2_000;
const THINKING_PREVIEW = 600;
const ARGS_PREVIEW = 800;
/** A full entry is still bounded, so one huge tool output cannot stall the page. */
const FULL_LIMIT = 1_000_000;

export type TraceToolCall = { id: string; name: string; args: string; truncated?: boolean };

/** One transcript entry as the page shows it; `truncated` marks previews whose whole text `/api/entry` returns. */
export type TraceEntry = {
	id: number;
	conv: number;
	kind: string;
	type: "user" | "assistant" | "toolResult" | "system" | "compaction" | "report" | "message" | "other";
	/** Milliseconds; carried forward from the previous entry when the message has none. */
	time?: number;
	/** Whether `time` was carried forward rather than read. */
	guessed?: boolean;
	text?: string;
	thinking?: string;
	calls?: TraceToolCall[];
	tool?: string;
	callId?: string;
	isError?: boolean;
	from?: string;
	fromConv?: number;
	model?: string;
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
	stop?: string;
	error?: string;
	task?: number;
	durationMs?: number;
	truncated?: boolean;
};
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? String(part.text) : part?.type === "image" ? "[image]" : "")).join("");
}

export function clip(text: string, max: number): { text: string; cut: boolean } {
	return text.length > max ? { text: `${text.slice(0, max)}…`, cut: true } : { text, cut: false };
}

function json(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2) ?? "";
	} catch {
		return String(value);
	}
}

/** Tool arguments one per line, strings raw, so a script or a diff reads as written rather than JSON-escaped. */
export function formatArgs(args: unknown): string {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return json(args);
	return Object.entries(args as Record<string, unknown>)
		.map(([key, value]) => {
			if (typeof value !== "string") return `${key}: ${JSON.stringify(value)}`;
			return value.includes("\n") ? `${key}:\n${value}` : `${key}: ${value}`;
		})
		.join("\n");
}

/** An entry for the page; `limit` bounds each text (previews), `FULL_LIMIT` for a full read. */
export function describeEntry(entry: EntryRecord, limit: { text: number; thinking: number; args: number }): TraceEntry {
	const message = entry.model?.[0] as { role?: string; timestamp?: number } | undefined;
	const out: TraceEntry = { id: entry.id, conv: entry.conversationId, kind: entry.kind, type: "other" };
	if (typeof message?.timestamp === "number") out.time = message.timestamp;
	if (entry.byTaskId !== undefined) out.task = entry.byTaskId;
	let cut = false;
	const set = (key: "text" | "thinking", value: string, max: number) => {
		const clipped = clip(value, max);
		if (clipped.text) out[key] = clipped.text;
		cut ||= clipped.cut;
	};
	if (entry.kind === REPORT_KIND || entry.kind === MESSAGE_KIND) {
		const data = (entry.data ?? {}) as NoteData;
		out.type = entry.kind === REPORT_KIND ? "report" : "message";
		out.from = data.from;
		if (typeof data.conversationId === "number") out.fromConv = data.conversationId;
		set("text", data.text ?? contentText((message as { content?: unknown } | undefined)?.content), limit.text);
	} else if (entry.kind === "pi.compaction") {
		out.type = "compaction";
		set("text", contentText((message as { content?: unknown } | undefined)?.content), limit.text);
	} else if (message?.role === "system") {
		out.type = "system";
		const sections = (message as { sections?: Record<string, string> }).sections ?? {};
		set("text", Object.entries(sections).map(([name, body]) => `## ${name}\n${body}`).join("\n\n"), limit.text);
	} else if (message?.role === "user") {
		out.type = "user";
		set("text", contentText((message as { content?: unknown }).content), limit.text);
	} else if (message?.role === "assistant") {
		const assistant = message as unknown as AssistantMessage;
		out.type = "assistant";
		set("text", assistant.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n"), limit.text);
		set("thinking", assistant.content.flatMap((part) => (part.type === "thinking" ? [part.thinking] : [])).join("\n\n"), limit.thinking);
		const calls = assistant.content.flatMap((part) => {
			if (part.type !== "toolCall") return [];
			const args = clip(formatArgs(part.arguments), limit.args);
			cut ||= args.cut;
			return [{ id: part.id, name: part.name, args: args.text, ...(args.cut ? { truncated: true } : {}) }];
		});
		if (calls.length > 0) out.calls = calls;
		out.model = `${assistant.provider}/${assistant.model}`;
		const usage = assistant.usage;
		if (usage !== undefined) {
			out.usage = {
				input: usage.input ?? 0,
				output: usage.output ?? 0,
				cacheRead: usage.cacheRead ?? 0,
				cacheWrite: usage.cacheWrite ?? 0,
				cost: usage.cost?.total ?? 0,
			};
		}
		out.stop = assistant.stopReason;
		if (assistant.errorMessage) out.error = assistant.errorMessage;
	} else if (message?.role === "toolResult") {
		const result = message as unknown as ToolResultMessage & { durationMs?: number };
		out.type = "toolResult";
		out.tool = result.toolName;
		out.callId = result.toolCallId;
		if (result.isError) out.isError = true;
		if (typeof result.durationMs === "number") out.durationMs = result.durationMs;
		set("text", contentText(result.content), limit.text);
	} else if (entry.data !== undefined) {
		set("text", json(entry.data), limit.text);
	}
	if (cut) out.truncated = true;
	return out;
}

export const PREVIEW = { text: TEXT_PREVIEW, thinking: THINKING_PREVIEW, args: ARGS_PREVIEW };
const FULL = { text: FULL_LIMIT, thinking: FULL_LIMIT, args: FULL_LIMIT };

/** One entry in full (within a megabyte per text), for the page's "show all". */
export async function fullEntry(harness: Harness, id: number): Promise<TraceEntry | undefined> {
	const entry = await harness.commit((tx) => tx.entry(id as EntryId), context);
	return entry === undefined ? undefined : describeEntry(entry, FULL);
}

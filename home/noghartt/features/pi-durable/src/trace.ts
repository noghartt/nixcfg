// The trace viewer's data model (docs/pi-durable.md, Trace): a session's agents, their transcripts, its tasks as time
// spans and the interactions between agents, read from Durable and kept in memory so a refresh only reads what is new.
// Entries are immutable and terminal tasks never change, so both are fetched once; live tasks are re-read each time.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type ConversationRecord,
	type Cursor,
	type EntryId,
	type Harness,
	LiveDoc,
	type LiveState,
	ROOT_CONVERSATION_ID,
	type TaskId,
	type TaskRecord,
	UsageDoc,
	type UsageState,
} from "@earendil-works/pi-durable";
import { sessionConversations } from "./messaging.ts";
import { Identity, type IdentityState, Labels, Swarm, type SwarmMember, type SwarmState } from "./state.ts";
import { mentioned } from "./swarm.ts";
import { clip, describeEntry, formatArgs, PREVIEW, type TraceEntry } from "./trace-entries.ts";

const context = BACKGROUND_CONTEXT;

const LIVE_PREVIEW = 1_500;
/** Spans are all sent at once, so their arguments are shorter still; the span view loads the calling entry. */
const SPAN_ARGS = 240;
const POSTS_KEPT = 400;
const POST_PREVIEW = 800;
const COORDINATOR = "coordinator";

type AnyTask = TaskRecord<unknown, unknown, unknown>;

export type SpanStatus = "pending" | "running" | "waiting" | "sleeping" | "done" | "failed" | "aborted" | "interrupted";
export type AgentStatus = "working" | "waiting" | "idle" | "done" | "failed" | "stopped" | "interrupted";

export type TraceAgent = {
	id: string;
	conversationId?: number;
	kind: "main" | "branch" | "subagent" | "member" | "agy";
	label: string;
	name?: string;
	/** Its agent's name (the field is older than capability profiles). */
	profile?: string;
	parent?: string;
	coordinator?: boolean;
	background?: boolean;
	worktree?: string;
	sandbox?: string;
	model?: string;
	thinking?: string;
	cost: number;
	tokens: number;
	status: AgentStatus;
	activity?: string;
	/** The in-flight answer's newest text, while a model request streams. */
	streaming?: string;
	title?: string;
	firstTime?: number;
	lastTime?: number;
	entries: number;
	lastEntry: number;
	forkAt?: number;
};

export type TraceSpan = {
	id: number;
	agent: string;
	kind: "model" | "tool" | "agent" | "watcher" | "monitor" | "agy" | "compaction" | "other";
	taskKind: string;
	label: string;
	status: SpanStatus;
	start: number;
	/** Absent while it runs. */
	end?: number;
	/** A generation's model request ended here; the rest of the span waits on its tools. */
	answered?: number;
	parent?: number;
	/** The assistant entry that called a tool, or a generation's answer. */
	entry?: number;
	result?: number;
	child?: string;
	args?: string;
	error?: string;
	background?: boolean;
	/** A running tool's newest output. */
	output?: string;
	cost?: number;
	tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

export type TraceLink = {
	kind: "spawn" | "fork" | "return" | "report" | "message" | "post";
	from: string;
	to: string;
	time: number;
	label?: string;
	entry?: number;
};

export type TraceMark = { agent: string; entry: number; time: number; type: "user" | "compaction"; label: string };

export type TracePost = { seq: number; from: string; text: string; time: number; to: string[]; truncated?: boolean };

export type TraceSession = {
	id: string;
	directory: string;
	cwd?: string;
	name?: string;
	firstMessage?: string;
	/** A process holds the session (this one or another); without one, nothing it shows is running. */
	held: boolean;
	/** Traced through the process that runs it, rather than read from its database. */
	inProcess: boolean;
};

export type TraceSnapshot = {
	session: TraceSession;
	now: number;
	status: "working" | "idle" | "closed";
	cost: number;
	agents: TraceAgent[];
	spans: TraceSpan[];
	links: TraceLink[];
	marks: TraceMark[];
	posts: TracePost[];
	labels: Record<string, string>;
	swarm?: { title?: string; goal?: string; status: "running" | "done" | "ended"; coordinator?: string };
};

// ─── Tasks ───────────────────────────────────────────────────────────────────

function spanStatus(task: AnyTask, held: boolean): SpanStatus {
	const state = task.state;
	if (state.status !== "terminal") {
		if (!held) return "interrupted";
		if (state.status === "completing") return "running";
		return state.status;
	}
	switch (state.outcome.status) {
		case "completed":
			return "done";
		case "aborted":
			return "aborted";
		default:
			return "failed";
	}
}

function outcomeError(task: AnyTask): string | undefined {
	const outcome = task.state.outcome as { error?: { message?: string }; reason?: string } | undefined;
	return outcome?.error?.message ?? outcome?.reason;
}

function resultEntry(task: AnyTask): number | undefined {
	const result = (task.state.outcome as { result?: { entryId?: number } } | undefined)?.result;
	return typeof result?.entryId === "number" ? result.entryId : undefined;
}

type ToolInput =
	| { kind: "model"; assistant: number; callId: string }
	| { kind: "nested"; parent: number; call: { name: string; arguments?: unknown } };

const AGENT_TOOLS = new Set(["subagent", "parallel", "conversations", "agents", "sessions", "antigravity-subagent", "swarm", "post_message"]);

// ─── The model ───────────────────────────────────────────────────────────────

type ConversationCache = {
	record: ConversationRecord;
	entries: TraceEntry[];
	last: number;
	identity?: IdentityState;
	agent?: { model?: string; thinking?: string };
	usage?: UsageState;
	live?: LiveState;
};

/**
 * A session's trace, refreshed from a Harness (the live one, or a read-only one opened for the purpose); `snapshot()`
 * builds the page's data from what was read, so it needs no Harness.
 */
export class TraceModel {
	readonly #session: TraceSession;
	readonly #conversations = new Map<number, ConversationCache>();
	readonly #tasks = new Map<number, AnyTask>();
	/** Entry ID to its time, across conversations: a fork point may sit in any ancestor. */
	readonly #times = new Map<number, number>();
	#maxTask = 0;
	#swarm: SwarmState | undefined;
	#labels: Record<string, string> = {};

	constructor(session: Omit<TraceSession, "held"> & { held?: boolean }) {
		this.#session = { held: true, ...session };
	}

	get session(): TraceSession {
		return this.#session;
	}

	setSession(patch: Partial<TraceSession>): void {
		Object.assign(this.#session, patch);
	}

	/** Read what changed since the last refresh. */
	async refresh(harness: Harness): Promise<void> {
		for (const record of await sessionConversations(harness)) {
			let cache = this.#conversations.get(record.id);
			if (cache === undefined) {
				cache = { record, entries: [], last: record.parent?.at ?? 0 };
				this.#conversations.set(record.id, cache);
			}
			await this.#readEntries(harness, cache);
			cache.identity = await harness.snapshot(Identity, record.id, context);
			const agent = await harness.snapshot(AgentDoc, record.id, context);
			cache.agent = {
				...(agent?.model === undefined ? {} : { model: `${agent.model.provider}/${agent.model.modelId}` }),
				...(agent?.thinkingLevel === undefined ? {} : { thinking: agent.thinkingLevel }),
			};
			cache.usage = await harness.snapshot(UsageDoc, record.id, context);
			cache.live = await harness.snapshot(LiveDoc, record.id, context);
		}
		await this.#readTasks(harness);
		this.#swarm = await harness.snapshot(Swarm, context);
		this.#labels = (await harness.snapshot(Labels, context))?.labels ?? {};
	}

	async #readEntries(harness: Harness, cache: ConversationCache): Promise<void> {
		const conversation = await harness.conversation(cache.record.id, context);
		if (conversation === undefined) return;
		let cursor: Cursor | undefined;
		let previous = cache.entries.at(-1)?.time;
		do {
			const page = await conversation.entries({ order: "ascending", minEntryId: (cache.last + 1) as EntryId }, 256, cursor, context);
			for (const record of page.items) {
				cache.last = Math.max(cache.last, record.id);
				if (record.conversationId !== cache.record.id) continue;
				const entry = describeEntry(record, PREVIEW);
				// Messages carry their time; bookkeeping entries take their predecessor's, so ordering by ID still holds.
				if (entry.time === undefined && previous !== undefined) {
					entry.time = previous;
					entry.guessed = true;
				}
				previous = entry.time ?? previous;
				if (entry.time !== undefined) this.#times.set(entry.id, entry.time);
				cache.entries.push(entry);
			}
			cursor = page.next;
		} while (cursor !== undefined);
	}

	async #readTasks(harness: Harness): Promise<void> {
		const live = [...this.#tasks.values()].filter((task) => task.state.status !== "terminal").map((task) => task.id);
		const known = this.#maxTask;
		const { fresh, again } = await harness.commit(async (tx) => {
			const fresh: AnyTask[] = [];
			let cursor: Cursor | undefined;
			// Task IDs only grow, so new tasks are the ones above the newest seen.
			scan: do {
				const page = await tx.scanTasks({ order: "descending" }, 256, cursor);
				for (const task of page.items) {
					if (task.id <= known) break scan;
					fresh.push(task as AnyTask);
				}
				cursor = page.next;
			} while (cursor !== undefined);
			const again: AnyTask[] = [];
			for (const id of live) {
				const task = await tx.task(id as TaskId);
				if (task !== undefined) again.push(task as AnyTask);
			}
			return { fresh, again };
		}, context);
		for (const task of [...fresh, ...again]) {
			this.#tasks.set(task.id, task);
			this.#maxTask = Math.max(this.#maxTask, task.id);
		}
	}

	/** A conversation's entries after `after`, previews only. */
	entries(conversationId: number, after = 0): TraceEntry[] {
		const entries = this.#conversations.get(conversationId)?.entries ?? [];
		return after <= 0 ? entries : entries.filter((entry) => entry.id > after);
	}

	snapshot(now = Date.now()): TraceSnapshot {
		const held = this.#session.held;
		const swarm = this.#swarm?.coordinator === undefined ? undefined : this.#swarm;
		const agents = new Map<string, TraceAgent>();
		const conversationAgent = (id: number) => `c${id}`;
		const memberOf = new Map<number, string>();
		for (const [name, member] of Object.entries(swarm?.members ?? {})) {
			if (member.conversationId !== undefined) memberOf.set(member.conversationId, name);
		}

		// Agents: one per conversation, plus Antigravity swarm members, which have none.
		for (const cache of this.#conversations.values()) {
			agents.set(conversationAgent(cache.record.id), this.#agent(cache, swarm, memberOf.get(cache.record.id), held));
		}
		for (const [name, member] of Object.entries(swarm?.members ?? {})) {
			if (member.agy === undefined) continue;
			const run = member.agy.run === undefined ? undefined : this.#tasks.get(member.agy.run);
			const running = run !== undefined && run.state.status !== "terminal";
			agents.set(`agy:${name}`, {
				id: `agy:${name}`,
				kind: "agy",
				label: name,
				name,
				profile: member.profile,
				parent: conversationAgent(swarm!.coordinator!),
				model: `agy ${member.agy.model}`,
				cost: 0,
				tokens: 0,
				status: member.killed === true ? "done" : running ? (held ? "working" : "interrupted") : "idle",
				...(running ? { activity: "running agy" } : {}),
				entries: 0,
				lastEntry: 0,
			});
		}

		// Spans: every task but the background anchors subagents hang off (their lifetime is the child's).
		const spans: TraceSpan[] = [];
		const toolStarts = new Map<number, number>();
		for (const task of this.#tasks.values()) {
			if (task.kind === "pi.tool" && task.owner !== undefined && task.startedAt !== undefined) {
				toolStarts.set(task.owner, Math.min(toolStarts.get(task.owner) ?? Number.POSITIVE_INFINITY, task.startedAt));
			}
		}
		const childOf = new Map<number, string>();
		for (const cache of this.#conversations.values()) {
			if (cache.record.owner !== undefined) childOf.set(cache.record.owner.taskId, conversationAgent(cache.record.id));
		}
		for (const task of this.#tasks.values()) {
			const span = this.#span(task, held, toolStarts, childOf);
			if (span !== undefined) spans.push(span);
		}
		spans.sort((left, right) => left.start - right.start || left.id - right.id);
		for (const cache of this.#conversations.values()) {
			for (const slot of cache.live?.tools ?? []) {
				if (slot.taskId === undefined || !slot.output) continue;
				const span = spans.find((candidate) => candidate.id === slot.taskId);
				if (span !== undefined && span.end === undefined) span.output = clip(slot.output.slice(-LIVE_PREVIEW), LIVE_PREVIEW).text;
			}
		}

		const links = this.#links(swarm, agents, memberOf);
		const marks: TraceMark[] = [];
		for (const cache of this.#conversations.values()) {
			for (const entry of cache.entries) {
				if ((entry.type !== "user" && entry.type !== "compaction") || entry.time === undefined) continue;
				marks.push({
					agent: conversationAgent(cache.record.id),
					entry: entry.id,
					time: entry.time,
					type: entry.type,
					label: clip((entry.text ?? "").replace(/\s+/gu, " "), 80).text,
				});
			}
		}

		// Time bounds per agent, for the tree and the timeline's fit.
		for (const span of spans) {
			const agent = agents.get(span.agent);
			if (agent === undefined) continue;
			agent.firstTime = Math.min(agent.firstTime ?? span.start, span.start);
			agent.lastTime = Math.max(agent.lastTime ?? 0, span.end ?? span.start);
		}

		const posts: TracePost[] = (swarm?.posts ?? []).slice(-POSTS_KEPT).map((post) => {
			const text = clip(post.text, POST_PREVIEW);
			return {
				seq: post.seq,
				from: post.from,
				text: text.text,
				time: post.time,
				to: mentioned(swarm!, post.text, post.from),
				...(text.cut ? { truncated: true } : {}),
			};
		});

		const list = [...agents.values()];
		const working = list.some((agent) => agent.status === "working" || agent.status === "waiting");
		return {
			session: { ...this.#session },
			now,
			status: !held ? "closed" : working ? "working" : "idle",
			cost: list.reduce((sum, agent) => sum + agent.cost, 0),
			agents: list,
			spans,
			links,
			marks,
			posts,
			labels: { ...this.#labels },
			...(swarm === undefined
				? {}
				: {
						swarm: {
							...(swarm.title === undefined ? {} : { title: swarm.title }),
							...(swarm.goal === undefined ? {} : { goal: swarm.goal }),
							status: swarm.active ? "running" : swarm.done ? "done" : "ended",
							coordinator: conversationAgent(swarm.coordinator!),
						},
					}),
		};
	}

	#agent(cache: ConversationCache, swarm: SwarmState | undefined, member: string | undefined, held: boolean): TraceAgent {
		const { record, identity } = cache;
		const id = record.id;
		const isMember = identity?.swarm === true || member !== undefined;
		const kind: TraceAgent["kind"] =
			id === ROOT_CONVERSATION_ID
				? "main"
				: isMember
					? "member"
					: identity?.name !== undefined || record.owner !== undefined
						? "subagent"
						: "branch";
		const parentId =
			kind === "main"
				? undefined
				: kind === "member"
					? (swarm?.coordinator ?? identity?.parent ?? record.owner?.conversationId)
					: kind === "subagent"
						? (identity?.parent ?? record.owner?.conversationId)
						: record.parent?.conversationId;
		const name = member ?? identity?.name;
		const label = kind === "main" ? "main" : name !== undefined ? name : kind === "branch" ? `branch #${id}` : `subagent #${id}`;
		let cost = 0;
		let tokens = 0;
		for (const usage of [...Object.values(cache.usage?.models ?? {}), ...Object.values(cache.usage?.tools ?? {})]) {
			cost += usage.cost?.total ?? 0;
			tokens += usage.totalTokens ?? 0;
		}
		const lastAnswer = cache.entries.findLast((entry) => entry.type === "assistant");
		const { status, activity } = this.#agentStatus(cache, kind, held, lastAnswer, member === undefined ? undefined : swarm?.members[member]);
		const streamed = cache.live?.generation?.message as AssistantMessage | undefined;
		const streamingText = streamed?.content
			?.flatMap((part) => (part.type === "text" ? [part.text] : part.type === "thinking" ? [part.thinking] : []))
			.join("\n");
		const title = cache.entries.find((entry) => entry.type === "user" || entry.type === "message" || entry.type === "report")?.text;
		const worktree = identity?.worktree?.branch ?? (member === undefined ? undefined : swarm?.members[member]?.worktree?.branch);
		return {
			id: `c${id}`,
			conversationId: id,
			kind,
			label,
			...(name === undefined ? {} : { name }),
			...(identity?.profile === undefined ? (member === undefined ? {} : { profile: swarm!.members[member]!.profile }) : { profile: identity.profile }),
			...(parentId === undefined ? {} : { parent: `c${parentId}` }),
			...(swarm?.coordinator === id ? { coordinator: true } : {}),
			...(identity?.background === true ? { background: true } : {}),
			...(worktree === undefined ? {} : { worktree }),
			...(identity?.sandbox === undefined ? {} : { sandbox: identity.sandbox.name }),
			...((cache.agent?.model ?? lastAnswer?.model) === undefined ? {} : { model: cache.agent?.model ?? lastAnswer!.model! }),
			...(cache.agent?.thinking === undefined ? {} : { thinking: cache.agent.thinking }),
			cost,
			tokens,
			status,
			...(activity === undefined ? {} : { activity }),
			...(held && streamingText ? { streaming: streamingText.slice(-LIVE_PREVIEW) } : {}),
			...(title === undefined ? {} : { title: clip(title.replace(/\s+/gu, " "), 160).text }),
			...(cache.entries[0]?.time === undefined ? {} : { firstTime: cache.entries[0].time }),
			...(cache.entries.at(-1)?.time === undefined ? {} : { lastTime: cache.entries.at(-1)!.time! }),
			entries: cache.entries.length,
			lastEntry: cache.entries.at(-1)?.id ?? 0,
			...(record.parent === undefined ? {} : { forkAt: record.parent.at }),
		};
	}

	#agentStatus(
		cache: ConversationCache,
		kind: TraceAgent["kind"],
		held: boolean,
		lastAnswer: TraceEntry | undefined,
		member: SwarmMember | undefined,
	): { status: AgentStatus; activity?: string } {
		const live = cache.live;
		if (live?.run !== undefined) {
			if (!held) return { status: "interrupted", activity: "resumes when the session is next opened" };
			const tool = live.tools?.find((slot) => slot.status === "running");
			if (tool !== undefined) return { status: "working", activity: `running ${tool.name}` };
			const parked = live.tools?.find((slot) => slot.status === "sleeping" || slot.status === "waiting");
			if (parked !== undefined) return { status: "waiting", activity: `waiting on ${parked.name}` };
			if (live.generation?.retry !== undefined) return { status: "working", activity: `retrying: ${live.generation.retry.error}` };
			if (live.compactions?.[0] !== undefined) return { status: "working", activity: "compacting" };
			return { status: "working", activity: live.generation !== undefined ? "writing" : "working" };
		}
		if (cache.identity?.stopped === true) return { status: "stopped" };
		if (lastAnswer?.stop === "error" || lastAnswer?.stop === "aborted") {
			return { status: lastAnswer.stop === "error" ? "failed" : "stopped", ...(lastAnswer.error ? { activity: lastAnswer.error } : {}) };
		}
		if (kind === "member" && member?.killed === true) return { status: "done" };
		// A foreground subagent is done once the call that made it has its answer; a background one (owned by an anchor) or
		// a swarm member may still be messaged.
		const owner = cache.record.owner === undefined ? undefined : this.#tasks.get(cache.record.owner.taskId);
		if (kind === "subagent" && owner?.kind === "pi.tool" && owner.state.status === "terminal") return { status: "done" };
		return { status: "idle" };
	}

	#span(task: AnyTask, held: boolean, toolStarts: Map<number, number>, childOf: Map<number, string>): TraceSpan | undefined {
		if (task.kind === "pi-durable.subagent-anchor") return undefined;
		const conversation = this.#conversations.get(task.conversationId);
		const agent = `c${task.conversationId}`;
		const result = resultEntry(task);
		let start = task.startedAt;
		const end = task.state.status === "terminal" ? (task.endedAt ?? (result === undefined ? undefined : this.#times.get(result))) : undefined;
		const base = {
			id: task.id,
			agent,
			taskKind: task.kind,
			status: spanStatus(task, held),
			...(task.owner === undefined ? {} : { parent: task.owner }),
			...(task.background ? { background: true } : {}),
			...(outcomeError(task) === undefined ? {} : { error: outcomeError(task)! }),
		};
		let span: TraceSpan;
		if (task.kind === "pi.generation") {
			const answer = result === undefined ? undefined : conversation?.entries.find((entry) => entry.id === result);
			const checkpoint = (task.state as { checkpoint?: { model?: { provider: string; modelId: string } } }).checkpoint;
			const model = answer?.model ?? (checkpoint?.model === undefined ? undefined : `${checkpoint.model.provider}/${checkpoint.model.modelId}`);
			start ??= answer?.time;
			const answered = toolStarts.get(task.id) ?? (answer === undefined ? undefined : end);
			span = {
				...base,
				kind: "model",
				label: model ?? "model request",
				start: start ?? 0,
				...(answered === undefined ? {} : { answered }),
				...(result === undefined ? {} : { entry: result }),
				...(answer?.usage === undefined
					? {}
					: {
							cost: answer.usage.cost,
							tokens: {
								input: answer.usage.input,
								output: answer.usage.output,
								cacheRead: answer.usage.cacheRead,
								cacheWrite: answer.usage.cacheWrite,
							},
						}),
			};
			if (answer?.stop === "error" && span.status === "done") {
				span.status = "failed";
				if (answer.error) span.error = answer.error;
			}
		} else if (task.kind === "pi.tool") {
			const input = task.input as ToolInput;
			let name = "tool";
			let args: string | undefined;
			if (input?.kind === "model") {
				const assistant = conversation?.entries.find((entry) => entry.id === input.assistant);
				const call = assistant?.calls?.find((candidate) => candidate.id === input.callId);
				name = call?.name ?? "tool";
				args = call === undefined ? undefined : clip(call.args, SPAN_ARGS).text;
				start ??= assistant?.time;
			} else if (input?.kind === "nested") {
				name = input.call.name;
				args = clip(formatArgs(input.call.arguments), SPAN_ARGS).text;
			}
			const resultRecord = result === undefined ? undefined : conversation?.entries.find((entry) => entry.id === result);
			span = {
				...base,
				kind: AGENT_TOOLS.has(name) ? "agent" : "tool",
				label: name,
				start: start ?? (resultRecord?.time ?? 0),
				...(input?.kind === "model" ? { entry: input.assistant } : {}),
				...(result === undefined ? {} : { result }),
				...(args === undefined ? {} : { args }),
				...(childOf.has(task.id) ? { child: childOf.get(task.id)! } : {}),
			};
			if (resultRecord?.isError === true && span.status === "done") span.status = "failed";
		} else {
			const input = (task.input ?? {}) as { name?: string; conversationId?: number; reason?: string; id?: string };
			const kinds: Record<string, [TraceSpan["kind"], string]> = {
				"pi-durable.watcher": ["watcher", `watch ${input.name ?? ""}`],
				"pi-durable.schedule-timer": ["watcher", `schedule ${input.id ?? ""}`],
				"pi-durable.swarm-monitor": ["monitor", "swarm monitor"],
				"pi-durable.swarm-agy": ["agy", `agy run`],
				"pi-durable.agy-background": ["agy", `agy ${input.name ?? ""}`],
				"pi-durable.subagent-reporter": ["agent", `→ ${input.name ?? "subagent"}`],
				"pi.compaction": ["compaction", `compaction${input.reason ? ` (${input.reason})` : ""}`],
			};
			const [kind, label] = kinds[task.kind] ?? ["other", task.kind];
			span = {
				...base,
				agent: task.kind === "pi-durable.swarm-agy" && input.name !== undefined ? `agy:${input.name}` : agent,
				kind,
				label,
				start: start ?? 0,
				...(task.kind === "pi-durable.subagent-reporter" && typeof input.conversationId === "number"
					? { child: `c${input.conversationId}` }
					: {}),
				...(task.kind === "pi-durable.watcher" ? { args: clip(formatArgs(task.input), SPAN_ARGS).text } : {}),
			};
		}
		if (span.start === 0) return undefined;
		if (end !== undefined) span.end = Math.max(end, span.start);
		else if (!held) {
			// Nothing runs in a closed session: the span stops at the last sign of life instead of growing with the clock.
			const last = conversation?.entries.at(-1)?.time;
			if (last !== undefined) span.end = Math.max(last, span.start);
		}
		return span;
	}

	#links(swarm: SwarmState | undefined, agents: Map<string, TraceAgent>, memberOf: Map<number, string>): TraceLink[] {
		const links: TraceLink[] = [];
		const conversationAgent = (id: number) => `c${id}`;
		for (const cache of this.#conversations.values()) {
			const { record } = cache;
			const self = conversationAgent(record.id);
			const first = cache.entries[0]?.time;
			if (record.owner !== undefined) {
				const owner = this.#tasks.get(record.owner.taskId);
				const time = owner?.startedAt ?? first;
				const from = memberOf.has(record.id) && swarm?.coordinator !== undefined ? swarm.coordinator : record.owner.conversationId;
				if (time !== undefined) links.push({ kind: "spawn", from: conversationAgent(from), to: self, time, label: "spawn" });
				// A foreground subagent answers through the call that made it.
				if (owner?.kind === "pi.tool" && owner.state.status === "terminal" && owner.endedAt !== undefined) {
					links.push({ kind: "return", from: self, to: conversationAgent(record.owner.conversationId), time: owner.endedAt, label: "answer" });
				}
			} else if (record.parent !== undefined) {
				const time = this.#times.get(record.parent.at) ?? first;
				if (time !== undefined) {
					links.push({ kind: "fork", from: conversationAgent(record.parent.conversationId), to: self, time, label: `fork at ${record.parent.at}`, entry: record.parent.at });
				}
			}
			for (const entry of cache.entries) {
				if ((entry.type !== "report" && entry.type !== "message") || entry.time === undefined) continue;
				// Swarm wakes are drawn from the board's posts.
				if (entry.from?.startsWith("swarm #")) continue;
				let from = entry.fromConv;
				if (from === undefined && entry.task !== undefined) {
					const task = this.#tasks.get(entry.task);
					if (task !== undefined && task.conversationId !== record.id) from = task.conversationId;
				}
				if (from === undefined || from === record.id || !agents.has(conversationAgent(from))) continue;
				links.push({ kind: entry.type, from: conversationAgent(from), to: self, time: entry.time, label: entry.from ?? entry.type, entry: entry.id });
			}
		}
		if (swarm?.coordinator !== undefined) {
			const agentOf = (name: string): string | undefined => {
				if (name === COORDINATOR) return conversationAgent(swarm.coordinator!);
				const member = swarm.members[name];
				if (member === undefined) return undefined;
				return member.conversationId !== undefined ? conversationAgent(member.conversationId) : `agy:${name}`;
			};
			for (const post of swarm.posts.slice(-POSTS_KEPT)) {
				const from = agentOf(post.from);
				if (from === undefined) continue;
				for (const name of mentioned(swarm, post.text, post.from)) {
					const to = agentOf(name);
					if (to !== undefined && to !== from) links.push({ kind: "post", from, to, time: post.time, label: `#${post.seq} ${post.from}` });
				}
			}
		}
		return links.sort((left, right) => left.time - right.time);
	}
}

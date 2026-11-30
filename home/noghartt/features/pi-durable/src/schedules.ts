// Schedules: a prompt submitted to its conversation at a time or on a recurrence (the `schedule` tool, /schedule), after
// Claude Code's /loop and session cron and Antigravity's /schedule, but durable: one background task per schedule
// sleeps durably between fires, so fire times survive restarts. A fire is delivered with /queue's semantics
// (src/goals.ts): at once when the conversation has nothing left to do, else it waits in `pi-durable.queue` until it
// has finished everything. Each fire's delivery and the next sleep are one commit, so a replay sends it once.

import type { Context } from "@earendil-works/chord/context";
import {
	ConversationBusy,
	type ConversationId,
	type DocumentReader,
	defineExtension,
	defineTask,
	defineTool,
	type Extension,
	type Harness,
	InboxDoc,
	type TaskId,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { backgroundBusy, inboxPending } from "./goals.ts";
import { oneLine } from "./host.ts";
import { formatWhen, nextAfter, resolveSchedule, type ScheduleRequest } from "./schedule-spec.ts";
import {
	Goal,
	Queue,
	type QueuedItem,
	type QueueState,
	SCHEDULE_KIND,
	type ScheduleNoteData,
	type ScheduleRecord,
	type ScheduleStatus,
	Schedules,
	type SchedulesState,
} from "./state.ts";

/** The extension's name: subagents are made without it (`src/subagent.ts`), as without orchestration. */
export const SCHEDULES_EXTENSION = "pi-durable-schedules";
/** Each schedule's task: it sleeps between fires. Not `pi-durable.schedule`, the kind of the inputs it sends. */
const SCHEDULE_TASK = "pi-durable.schedule-timer";
/** Active schedules a session takes at most: each fire is a full agent run. */
export const MAX_ACTIVE = 20;
/** Ended schedules a conversation keeps for the list. */
const KEEP_ENDED = 20;
const MAX_PROMPT = 8000;
/** A wake this long past a schedule's expiry (the session was closed through it) ends it without firing. */
const EXPIRY_GRACE_MS = 60_000;
const SUBAGENT_REFUSAL =
	"A subagent cannot schedule prompts: once it has answered nobody waits on it. Ask the conversation that started it.";

type ScheduleInput = { id: string };
type ScheduleState = { phase: "arm" } | { phase: "fire"; fire: number };
type Runtime = TaskRuntime<ScheduleInput, ScheduleState, null, object>;
type Committer = { commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T> };
type TaskReader = { getTask(id: TaskId, context: Context): Promise<{ state: { status: string } } | undefined> };

const COMPLETED = { status: "terminal", outcome: { status: "completed", result: null } } as const;

export interface ScheduleOptions {
	/**
	 * A fire's prompt as a typed prompt is sent (skills, templates, references; the profile's and sandbox's checks), at
	 * fire time; as written without one. A throw fails that fire. `context` is the fire task's: a cancel or the close
	 * aborts it, and the expansion should stop waiting then.
	 */
	readonly expand?: (conversationId: ConversationId, text: string, context: Context) => Promise<string>;
	/** Refuse a prompt at creation that a fire could not send (a command the profile leaves out). */
	readonly check?: (reader: DocumentReader, conversationId: ConversationId, text: string, context: Context) => Promise<void>;
	/** The Harness, to end a cancelled schedule's task at once; without it the task ends at its next wake. */
	readonly harness?: () => Pick<Harness, "abortTask"> | undefined;
}

export type CreateInput = {
	prompt: string;
	request: ScheduleRequest;
	name?: string;
	by: "user" | "model";
	/** The tool call that asks, so its rerun finds the schedule it made. */
	call?: TaskId;
};

export interface ScheduleService {
	readonly extension: Extension;
	/** Make a schedule of `conversationId` and its task, in one commit. */
	create(
		committer: Committer,
		reader: DocumentReader,
		conversationId: ConversationId,
		input: CreateInput,
		now: number,
		context: Context,
	): Promise<{ record: ScheduleRecord; created: boolean }>;
	/** End one schedule (by ID or name) and drop its fire waiting in the queue; what was said back. */
	cancel(committer: Committer, conversationId: ConversationId, target: string, now: number, context: Context): Promise<string>;
	/** End every active schedule of the conversation. */
	clear(committer: Committer, conversationId: ConversationId, now: number, context: Context): Promise<string>;
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Keep the newest ended schedules for the list; the rest go. */
function prune(doc: SchedulesState): void {
	const ended = Object.values(doc.schedules)
		.filter((record) => record.status !== "active")
		.sort((left, right) => (right.endedAt ?? 0) - (left.endedAt ?? 0));
	for (const record of ended.slice(KEEP_ENDED)) delete doc.schedules[record.id];
}

function end(doc: SchedulesState, record: ScheduleRecord, status: ScheduleStatus, why: string, now: number): void {
	record.status = status;
	record.ended = why;
	record.endedAt = now;
	delete record.next;
	prune(doc);
}

/** Drop a schedule's fires still waiting in the queue; how many. */
function dropQueued(queue: QueueState, id: string): number {
	let dropped = 0;
	for (let index = queue.items.length - 1; index >= 0; index--) {
		if (queue.items[index]!.schedule !== id) continue;
		queue.items.splice(index, 1);
		dropped++;
	}
	return dropped;
}

/** By ID (`s3`, `3`, `#3`) or name, an active one first. */
function findSchedule(state: SchedulesState, target: string): ScheduleRecord | undefined {
	const wanted = target.trim().replace(/^#/u, "").toLowerCase();
	const id = /^\d+$/u.test(wanted) ? `s${wanted}` : wanted;
	const records = Object.values(state.schedules).sort((left, right) => Number(right.status === "active") - Number(left.status === "active"));
	return records.find((record) => record.id === id) ?? records.find((record) => record.name.toLowerCase() === wanted);
}

/** A short name from the prompt's first words, not taken by an active schedule of the conversation. */
function nameFor(wanted: string | undefined, prompt: string, doc: SchedulesState): string {
	const words = prompt
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, " ")
		.trim()
		.split(" ")
		.filter(Boolean);
	const base = wanted?.trim().replace(/\s+/gu, "-") || words.slice(0, 3).join("-").slice(0, 24).replace(/-+$/u, "") || "schedule";
	const taken = new Set(
		Object.values(doc.schedules)
			.filter((record) => record.status === "active")
			.map((record) => record.name),
	);
	if (!taken.has(base)) return base;
	for (let index = 2; ; index++) if (!taken.has(`${base}-${index}`)) return `${base}-${index}`;
}

/** Schedule tasks still live in the session: what the cap counts. */
async function countActive(tx: Tx): Promise<number> {
	let count = 0;
	for (const status of ["pending", "running", "sleeping", "waiting"] as const) {
		let cursor: Parameters<Tx["scanTasks"]>[2];
		do {
			const page = await tx.scanTasks({ kind: SCHEDULE_TASK, status }, 64, cursor);
			count += page.items.filter((task) => !task.abortRequested).length;
			cursor = page.next;
		} while (cursor !== undefined);
	}
	return count;
}

/** The schedule tool, the task each schedule runs as, and what /schedule does with them. */
export function createSchedules(options: ScheduleOptions = {}): ScheduleService {
	const expand = options.expand ?? (async (_id: ConversationId, text: string) => text);

	const finish = (runtime: Runtime, context: Context) => runtime.commit(() => COMPLETED, context);

	/**
	 * One schedule: sleeps durably until its next fire, then sends or queues the prompt, works out the fire after it and
	 * sleeps again, both in one commit. Ends when the schedule does (fired once, maxRuns, expiry, cancel).
	 */
	const Timer = defineTask<ScheduleInput, ScheduleState, null>({
		name: SCHEDULE_TASK,
		version: 1,
		initial: () => ({ phase: "arm" }),
		phases: {
			arm: async (task, runtime, context) => {
				const record = (await runtime.snapshot(Schedules, runtime.conversationId, context))?.schedules[task.input.id];
				if (record?.status !== "active" || record.next === undefined) return finish(runtime, context);
				await runtime.sleepUntil(record.next, { phase: "fire", fire: record.fires + 1 }, context);
			},
			fire: async (task, runtime, context) => {
				const id = runtime.conversationId;
				const key = task.input.id;
				const fire = task.state.checkpoint.fire;
				const record = (await runtime.snapshot(Schedules, id, context))?.schedules[key];
				if (record?.status !== "active") return finish(runtime, context);
				// The session was closed through its expiry: it ends without this fire.
				const late = record.expiresAt !== undefined && runtime.now() > record.expiresAt + EXPIRY_GRACE_MS;
				// Expanded at each fire, so references are fresh. Nothing leaves before the commit below, so a rerun after a
				// crash simply expands again.
				let content: string | undefined;
				let failure: string | undefined;
				if (!late) {
					try {
						content = await expand(id, record.prompt, context);
					} catch (error) {
						if (runtime.signal.aborted) throw error;
						failure = message(error);
					}
				}
				const goal = await runtime.snapshot(Goal, id, context);
				const idle = goal?.status !== "active" && !(await backgroundBusy(runtime, id, context));
				const handle = (await runtime.conversation(id, context))!;
				let report: string | undefined;
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(Schedules, id);
					const current = doc.schedules[key];
					if (current === undefined || current.status !== "active") return COMPLETED;
					const now = runtime.now();
					if (late) {
						end(doc, current, "expired", `expired ${formatWhen(current.expiresAt!, now)} while the session was closed`, now);
						return COMPLETED;
					}
					current.fires = fire;
					current.lastFire = now;
					const queue = await tx.doc(Queue, id);
					const free = idle && !inboxPending(await tx.doc(InboxDoc, id));
					// At most one submission per fire, so its request ID names it. Rejected when a run is going: the run's end sends
					// the queue's head then.
					const send = async (text: string, entry: QueuedItem["entry"]): Promise<boolean> => {
						try {
							const requestId = `schedule:${key}:${fire}`;
							await handle.submit(tx, { type: "input", content: text, whenBusy: "reject", requestId, ...(entry === undefined ? {} : { entry }) });
							return true;
						} catch (error) {
							if (!(error instanceof ConversationBusy)) throw error;
							return false;
						}
					};
					if (failure !== undefined) {
						current.failed += 1;
						current.lastError = failure;
						report = `Schedule ${current.name}: not sent: ${failure}`;
					} else {
						// A queue of fires alone with the conversation idle is stalled: a stopped or failed run has no end that sends
						// it, and the idle drain leaves the queue to the user's next prompt then. Its head goes now (this schedule's
						// own expanded afresh); one holding the user's own prompts stays paused, as they do.
						const head = queue.items[0];
						const stalled = free && head !== undefined && queue.items.every((item) => item.schedule !== undefined);
						const unstuck = stalled && (await send(head.schedule === key ? content! : head.content, head.entry));
						if (unstuck) queue.items.shift();
						if ((unstuck && head.schedule === key) || queue.items.some((item) => item.schedule === key)) {
							// The previous fire still waited (now sent in this one's place, or still waiting): fires do not pile up.
							current.skipped += 1;
						} else {
							current.runs += 1;
							const data: ScheduleNoteData = { title: `schedule ${current.name} · run ${current.runs}`, text: current.prompt, schedule: key };
							const entry = { kind: SCHEDULE_KIND, data };
							if (unstuck || !(free && queue.items.length === 0 && (await send(content!, entry)))) {
								queue.items.push({ id: queue.next, text: `[${data.title}] ${current.prompt}`, content: content!, added: now, schedule: key, entry });
								queue.next += 1;
							}
						}
					}
					if (current.spec.kind === "at") {
						end(doc, current, failure === undefined ? "done" : "failed", failure === undefined ? "fired" : `not sent: ${failure}`, now);
						return COMPLETED;
					}
					if (current.maxRuns !== undefined && current.runs >= current.maxRuns) {
						end(doc, current, "done", `ran ${current.runs} time${current.runs === 1 ? "" : "s"} (maxRuns)`, now);
						return COMPLETED;
					}
					// The next slot after now: fires missed while the session was closed are not made up.
					const next = nextAfter(current.spec, now);
					if (next === undefined) {
						end(doc, current, "done", "no later time matches", now);
						return COMPLETED;
					}
					// Never sleep into the past: the wake would come at once and fire again, back to back.
					if (next <= now) {
						current.lastError = `its next fire came out at ${formatWhen(next, now)}, not after now`;
						end(doc, current, "failed", current.lastError, now);
						report = `Schedule ${current.name} stopped: ${current.lastError}`;
						return COMPLETED;
					}
					if (current.expiresAt !== undefined && next > current.expiresAt) {
						end(doc, current, "expired", `expired ${formatWhen(current.expiresAt, now)}`, now);
						return COMPLETED;
					}
					current.next = next;
					return { status: "sleeping", until: next, checkpoint: { phase: "fire", fire: fire + 1 } };
				}, context);
				if (report !== undefined) runtime.report(new Error(report));
			},
		},
		// Aborted (/stop, or cancel after marking the record): the schedule ends and its waiting fire is dropped.
		abort: (task, runtime, context) =>
			runtime.commit(async (tx) => {
				const doc = await tx.doc(Schedules, runtime.conversationId);
				const record = doc.schedules[task.input.id];
				if (record?.status === "active") {
					end(doc, record, "cancelled", "stopped", runtime.now());
					dropQueued(await tx.doc(Queue, runtime.conversationId), task.input.id);
				}
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context),
	});

	const create: ScheduleService["create"] = async (committer, reader, conversationId, input, now, context) => {
		const made = (state: SchedulesState | undefined) =>
			input.call === undefined ? undefined : Object.values(state?.schedules ?? {}).find((record) => record.call === input.call);
		// A rerun of the tool call that made it, before its time is read again (an `at` may be past by now).
		const known = made(await reader.snapshot(Schedules, conversationId, context));
		if (known !== undefined) return { record: plain(known), created: false };
		const prompt = input.prompt.trim();
		if (!prompt) throw new Error("A schedule needs a prompt");
		if (prompt.length > MAX_PROMPT) throw new Error(`A schedule's prompt takes at most ${MAX_PROMPT} characters (this one has ${prompt.length})`);
		const resolved = resolveSchedule(input.request, now);
		await options.check?.(reader, conversationId, prompt, context);
		return committer.commit(async (tx) => {
			if ((await tx.conversation(conversationId))?.owner !== undefined) throw new Error(SUBAGENT_REFUSAL);
			const active = await countActive(tx);
			const doc = await tx.doc(Schedules, conversationId);
			const existing = made(doc);
			if (existing !== undefined) return { record: plain(existing), created: false };
			if (active >= MAX_ACTIVE) {
				throw new Error(`This session has ${active} active schedules, the most it takes; cancel one first (/schedule, or schedule list)`);
			}
			const id = `s${doc.next}`;
			doc.next += 1;
			// A background task of the conversation: Esc and idle waits leave it sleeping; cancel ends it.
			const taskId = await tx.createTask(
				Timer,
				{ id },
				{ ownership: { kind: "conversation" }, conversationId, background: true, abandonOnRestart: false },
			);
			const record: ScheduleRecord = {
				id,
				name: nameFor(input.name, prompt, doc),
				prompt,
				spec: resolved.spec,
				text: resolved.text,
				taskId,
				createdAt: now,
				by: input.by,
				...(input.call === undefined ? {} : { call: input.call }),
				...(resolved.maxRuns === undefined ? {} : { maxRuns: resolved.maxRuns }),
				...(resolved.until === undefined ? {} : { until: resolved.until }),
				...(resolved.expiresAt === undefined ? {} : { expiresAt: resolved.expiresAt }),
				next: resolved.first,
				fires: 0,
				runs: 0,
				skipped: 0,
				failed: 0,
				status: "active",
			};
			doc.schedules[id] = record;
			prune(doc);
			return { record, created: true };
		}, context);
	};

	const abort = async (taskIds: readonly TaskId[], context: Context): Promise<void> => {
		const harness = options.harness?.();
		for (const taskId of taskIds) await harness?.abortTask(taskId, context).catch(() => undefined);
	};

	const cancel: ScheduleService["cancel"] = async (committer, conversationId, target, now, context) => {
		const outcome = await committer.commit(async (tx) => {
			const doc = await tx.doc(Schedules, conversationId);
			const found = findSchedule(doc, target);
			if (found === undefined) return { text: `No schedule "${target}" (/schedule lists them)` };
			const record = doc.schedules[found.id]!;
			const label = `${record.id} (${record.name}: ${record.text})`;
			if (record.status !== "active") return { text: `Schedule ${label} has already ${record.status === "cancelled" ? "been cancelled" : "ended"}` };
			const taskId = record.taskId;
			end(doc, record, "cancelled", "cancelled", now);
			const dropped = dropQueued(await tx.doc(Queue, conversationId), found.id);
			return { text: `Cancelled schedule ${label}${dropped > 0 ? "; its fire waiting in the queue was dropped" : ""}`, taskId };
		}, context);
		if (outcome.taskId !== undefined) await abort([outcome.taskId], context);
		return outcome.text;
	};

	const clear: ScheduleService["clear"] = async (committer, conversationId, now, context) => {
		const taskIds = await committer.commit(async (tx) => {
			const doc = await tx.doc(Schedules, conversationId);
			const queue = await tx.doc(Queue, conversationId);
			const ended: TaskId[] = [];
			for (const record of Object.values(doc.schedules)) {
				if (record.status !== "active") continue;
				ended.push(record.taskId);
				dropQueued(queue, record.id);
				end(doc, record, "cancelled", "cleared", now);
			}
			return ended;
		}, context);
		await abort(taskIds, context);
		return taskIds.length === 0 ? "No active schedules" : `Cancelled ${taskIds.length} schedule${taskIds.length === 1 ? "" : "s"}`;
	};

	const tool = defineTool({
		name: "schedule",
		description:
			"Schedule a prompt to be sent to this conversation later, as if the user typed it: once (at) or on a recurrence " +
			"(every, cron). Each fire is a full agent run that costs tokens, so schedule only what the user asked for, and " +
			"bound recurring ones (maxRuns, until); they end after 7 days unless until says otherwise, and a session takes " +
			`at most ${MAX_ACTIVE}. A fire waits until this conversation has finished everything (its run, a goal, background ` +
			"subagents) and is skipped while the previous one still waits. Schedules survive restarts; nothing fires while " +
			"the session is closed, and a missed fire runs once when it reopens. For a one-off reminder that wakes you with " +
			"a message while you work, use watch's timer instead. list shows schedules, cancel ends one.",
		parameters: obj({
			action: oneOf(["create", "list", "cancel"], {
				description: "create: a new schedule; list: this conversation's schedules; cancel: end one (id or name)",
			}),
			prompt: opt(str({ description: "create: what each fire sends, as a typed prompt (skills and prompt templates expand)" })),
			at: opt(
				str({ description: "create, once: an ISO time (2026-05-01T18:00, local), a clock time (18:00: the next one), or in 20m / 2h" }),
			),
			every: opt(str({ description: "create, recurring: an interval like 30m, 2h, 1d (at least 1m)" })),
			cron: opt(str({ description: 'create, recurring: 5 cron fields in local time, like "0 9 * * 1-5" (lists, ranges, steps, names)' })),
			name: opt(str({ description: "create: a short name for its card, the list and cancel" })),
			maxRuns: opt(int({ description: "create: end a recurring schedule after this many runs" })),
			until: opt(str({ description: "create: end a recurring schedule at this time (default: 7 days from now)" })),
			id: opt(str({ description: "cancel: the schedule's id (s1) or name" })),
		}),
		// A rerun finds the schedule its call made (`call`), and cancel is idempotent.
		replay: "safe",
		execute: async (args, api, context) => {
			const id = api.conversationId;
			const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
			if (args.action === "list") {
				const state = await api.snapshot(Schedules, id, context);
				return text(describeSchedules(state, api.now(), await staleSchedules(api, state, context)));
			}
			if (args.action === "cancel") {
				if (!args.id?.trim()) throw new Error("cancel needs id: the schedule's id or name (schedule list shows them)");
				return text(await cancel(api, id, args.id, api.now(), context));
			}
			if (!args.prompt?.trim()) throw new Error("create needs prompt: what each fire sends");
			const request: ScheduleRequest = {
				...(args.at === undefined ? {} : { at: args.at }),
				...(args.every === undefined ? {} : { every: args.every }),
				...(args.cron === undefined ? {} : { cron: args.cron }),
				...(args.until === undefined ? {} : { until: args.until }),
				...(args.maxRuns === undefined ? {} : { maxRuns: args.maxRuns }),
			};
			const { record } = await create(
				api,
				api,
				id,
				{ prompt: args.prompt, request, ...(args.name === undefined ? {} : { name: args.name }), by: "model", call: api.taskId },
				api.now(),
				context,
			);
			return {
				output: [{ type: "text" as const, text: createdText(record, api.now()) }],
				details: { schedule: record.id, name: record.name, taskId: record.taskId },
			};
		},
	});

	const extension = defineExtension({ name: SCHEDULES_EXTENSION, tools: [tool], tasks: [Timer] });
	return { extension, create, cancel, clear };
}

// ─── Host side: /schedule, the agents panel ──────────────────────────────────

/** What creating a schedule says back. */
export function createdText(record: ScheduleRecord, now: number): string {
	const bound = [
		record.maxRuns === undefined ? undefined : `at most ${record.maxRuns} run${record.maxRuns === 1 ? "" : "s"}`,
		record.expiresAt === undefined ? undefined : `${record.until === undefined ? "expires" : "until"} ${formatWhen(record.expiresAt, now)}`,
	].filter(Boolean);
	return (
		`Scheduled ${record.id} "${record.name}": ${record.text}, first fire ${record.next === undefined ? "?" : formatWhen(record.next, now)}` +
		`${bound.length === 0 ? "" : ` (${bound.join(", ")})`}. Each fire is a full agent run; cancel ${record.id} ends it.`
	);
}

/** An active schedule's line in the agents panel. */
export function scheduleStatus(record: ScheduleRecord, now: number): string {
	return [
		record.text,
		record.next === undefined ? undefined : `next ${formatWhen(record.next, now)}`,
		`${record.runs} run${record.runs === 1 ? "" : "s"}`,
		record.skipped > 0 ? `${record.skipped} skipped` : undefined,
	]
		.filter(Boolean)
		.join(" · ");
}

/** Active schedules whose task is gone (it faulted): shown as stopped rather than waiting for a fire that never comes. */
export async function staleSchedules(reader: TaskReader, state: SchedulesState | undefined, context: Context): Promise<Set<string>> {
	const stale = new Set<string>();
	for (const record of Object.values(state?.schedules ?? {})) {
		if (record.status !== "active") continue;
		const status = (await reader.getTask(record.taskId, context))?.state.status;
		if (status === undefined || status === "terminal" || status === "completing") stale.add(record.id);
	}
	return stale;
}

/** Bare /schedule and `schedule list`: the active schedules, then the newest that ended. */
export function describeSchedules(state: SchedulesState | undefined, now: number, stale: ReadonlySet<string> = new Set()): string {
	const records = Object.values(state?.schedules ?? {});
	if (records.length === 0) return "No schedules. /schedule every 30m <prompt> (or at, in, cron) makes one.";
	const line = (record: ScheduleRecord): string => {
		const counts = [
			`${record.runs} run${record.runs === 1 ? "" : "s"}`,
			record.skipped > 0 ? `${record.skipped} skipped` : undefined,
			record.failed > 0 ? `${record.failed} failed` : undefined,
		].filter(Boolean);
		const when =
			record.status !== "active"
				? `${record.status}${record.ended === undefined ? "" : ` (${record.ended})`}`
				: stale.has(record.id)
					? "stopped: its task ended"
					: `next ${record.next === undefined ? "?" : formatWhen(record.next, now)}`;
		const expiry = record.status === "active" && record.expiresAt !== undefined ? ` · ends ${formatWhen(record.expiresAt, now)}` : "";
		const error = record.lastError === undefined ? "" : ` · last error: ${oneLine(record.lastError, 120)}`;
		return `${record.id} ${record.name} · ${record.text} · ${when} · ${counts.join(", ")}${expiry}${error} · ${oneLine(record.prompt, 80)}`;
	};
	const active = records.filter((record) => record.status === "active").sort((left, right) => (left.next ?? 0) - (right.next ?? 0));
	const ended = records.filter((record) => record.status !== "active").sort((left, right) => (right.endedAt ?? 0) - (left.endedAt ?? 0));
	return [
		active.length === 0 ? "No active schedules." : `${active.length} active (each fire is a full agent run):`,
		...active.map(line),
		...(ended.length === 0 ? [] : ["Ended:", ...ended.slice(0, 5).map(line)]),
	].join("\n");
}

const SUBCOMMANDS: readonly AutocompleteItem[] = [
	{ value: "every ", label: "every", description: "every <interval> <prompt>: 30m, 2h, 1d (at least 1m)" },
	{ value: "at ", label: "at", description: "at <time> <prompt>: 18:00 (the next one) or an ISO time" },
	{ value: "in ", label: "in", description: "in <delay> <prompt>: once, 20m or 2h from now" },
	{ value: 'cron "', label: "cron", description: 'cron "<m h dom mon dow>" <prompt>: local time' },
	{ value: "cancel ", label: "cancel", description: "End a schedule (id or name)" },
	{ value: "clear", label: "clear", description: "End every schedule of this conversation" },
	{ value: "list", label: "list", description: "List this conversation's schedules" },
];

/** Completions for the text after `/schedule `: subcommands, then the active schedules after `cancel `. */
export function scheduleCompletions(prefix: string, records: readonly ScheduleRecord[]): AutocompleteItem[] | null {
	const cancel = /^cancel\s+(\S*)$/iu.exec(prefix);
	if (cancel !== null) {
		const part = cancel[1]!.toLowerCase();
		const items = records
			.filter((record) => record.status === "active")
			.filter((record) => record.id.startsWith(part) || record.name.toLowerCase().startsWith(part))
			.map((record) => ({ value: `cancel ${record.id}`, label: record.id, description: `${record.name} · ${record.text}` }));
		return items.length === 0 ? null : items;
	}
	if (/\s/u.test(prefix)) return null;
	const items = SUBCOMMANDS.filter((item) => item.label.startsWith(prefix.toLowerCase()));
	return items.length === 0 ? null : items;
}

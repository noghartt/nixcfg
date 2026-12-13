import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type AgentChange,
	AgentDoc,
	AssistantEntry,
	type ConversationId,
	type DocumentReader,
	type Harness,
	LiveDoc,
	configure,
	type Cursor,
	defineExtension,
	defineTask,
	defineTool,
	type EntryId,
	type Extension,
	type JsonObject,
	type ModelRef,
	section,
	type SettledSubmissionRecord,
	SubmissionSettled,
	type TaskId,
	type ToolExecutionApi,
	type ToolRegistration,
	type Tx,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { AgyBackground, type AgyBackgroundInput } from "./agy-background.ts";
import { AGY_SUBAGENT_TOOL, DEFAULT_MODEL as AGY_DEFAULT_MODEL } from "./antigravity.ts";
import { type AgentDefinition, agentProfile, agySubagentModel, DEFAULT_AGENT, parseThinking } from "./agents.ts";
import { deniedNow, profileOf } from "./capabilities.ts";
import type { ResolvedProfile } from "./profiles.ts";
import {
	DEFAULT_PARALLEL,
	type Host,
	MAX_PARALLEL,
	PARALLEL_ANSWER_FLOOR,
	PARALLEL_RESULT_CHARS,
	requireHarness,
} from "./host.ts";
import {
	answersToParent,
	Background,
	Identity,
	type IdentityState,
	MESSAGE_KIND,
	ProfileDoc,
	REPORT_KIND,
	SandboxBinding,
	type WorktreeInfo,
} from "./state.ts";
import { type Isolation, parseIsolation, type SandboxSummary, type Sandboxes, sandboxName, sandboxOf } from "./sandbox.ts";
import { SCHEDULES_EXTENSION } from "./schedules.ts";
import { stoppedWatchersNote, stopWatchers, type WatcherCaller } from "./watch.ts";
import { ensureWorktree, summarizeWorktree } from "./worktrees.ts";

/**
 * How many characters of each answer fit in `budget`: answers below an even share stay whole and hand what they leave
 * to the longer ones (water-filling, shortest first); none gets less than `floor`, so the total exceeds the budget only
 * when tasks × floor does.
 */
export function fitAnswers(lengths: readonly number[], budget: number, floor: number): number[] {
	const sizes = new Array<number>(lengths.length);
	const order = lengths.map((length, index) => ({ length, index })).sort((a, b) => a.length - b.length);
	let remaining = budget;
	for (const [position, { length, index }] of order.entries()) {
		const share = Math.max(floor, Math.floor(remaining / (order.length - position)));
		sizes[index] = Math.min(length, share);
		remaining = Math.max(0, remaining - sizes[index]!);
	}
	return sizes;
}

/** An answer cut to `size` characters, at a line break when one is near, saying how to read the rest. */
export function cutAnswer(text: string, size: number, more: string): string {
	if (text.length <= size) return text;
	const lineBreak = text.lastIndexOf("\n", size);
	const end = lineBreak >= size * 0.8 ? lineBreak : size;
	return `${text.slice(0, end).trimEnd()}\n\n[… cut at ${end} of ${text.length} characters; ${more}]`;
}

export function answerText(message: AssistantMessage | undefined): string {
	return (message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

async function answerOf(tx: Tx, id: EntryId): Promise<string> {
	return answerText((await tx.entry(AssistantEntry, id))?.model?.[0] as AssistantMessage | undefined);
}

export interface ChildSpec {
	readonly name: string;
	readonly agent?: string;
	readonly isolation?: Isolation;
	/** Sandbox isolation: keep the sandbox after its work is pulled back (default: the agent's choice). */
	readonly keepSandbox?: boolean;
	readonly background: boolean;
	/** A swarm member: it works through the board, so its instructions say so and its answers go nowhere. */
	readonly swarm?: boolean;
	/** Deferred tools to offer it besides its profile's. */
	readonly extraTools?: readonly ToolRegistration[];
	/** Replaces the agent's thinking level. */
	readonly thinking?: ModelThinkingLevel;
}

/** The conversation a child is made for: where it works, and committed reads of its documents. */
export interface ParentRef {
	readonly conversationId: ConversationId;
	readonly cwd?: string;
	readonly read: DocumentReader;
	/** The parent's model and thinking level, which a child whose agent names none runs on. */
	readonly model?: ModelRef;
	readonly thinkingLevel?: ModelThinkingLevel;
}

/** A conversation's agent fields a child inherits. */
export function inherited(agent: {
	cwd?: string;
	model?: ModelRef | null;
	thinkingLevel?: ModelThinkingLevel;
}): Pick<ParentRef, "cwd" | "model" | "thinkingLevel"> {
	return {
		...(agent.cwd === undefined ? {} : { cwd: agent.cwd }),
		...(agent.model == null ? {} : { model: agent.model }),
		...(agent.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
	};
}

/** A tool call's conversation as a child's parent. */
export async function parentOf(api: ToolExecutionApi, context: Context): Promise<ParentRef> {
	return { conversationId: api.conversationId, ...inherited(await api.agent(context)), read: api };
}

const THINKING_DESCRIPTION =
	"Thinking level for this task: medium (default floor; lookups, mechanical edits), high (designs, debugging, reviews) " +
	"or xhigh (the hardest reasoning). Default: the agent's level, else yours; never below medium. On an Antigravity " +
	"agent it picks the model's -medium, -high or -xhigh variant";

/** What prepareChild makes: the child's agent, identity and profile, and notes for its result. */
export type PreparedChild = {
	change: AgentChange;
	identity: IdentityState;
	profile: ResolvedProfile;
	warnings: string[];
};

/**
 * The agent and identity of a new subagent conversation: the agent's model and instructions, its profile inside the
 * parent's (and the tools filter that follows from it), in a worktree when isolated. Without the orchestration
 * extension, so subagents do not spawn subagents of their own, nor the schedules one. The worktree is made here, before the creating commit;
 * `key` names it, so a rerun reuses it.
 */
export async function prepareChild(
	host: Host,
	orchestration: Extension,
	parent: ParentRef,
	spec: ChildSpec,
	key: string,
	context: Context,
): Promise<PreparedChild> {
	const agent = host.agents.get(spec.agent);
	// Resolved now and stored with the child, so later profile edits and the parent's own switches leave it as it is.
	const profile = agentProfile(agent, await profileOf(parent.read, parent.conversationId, context), host.profiles);
	const isolation = parseIsolation(spec.isolation ?? agent.isolation);
	let cwd = parent.cwd ?? host.cwd;
	let worktree: IdentityState["worktree"];
	let sandbox: IdentityState["sandbox"];
	const warnings: string[] = [];
	// Where the parent's tools run decides where an isolated child's do: a parent in a sandbox keeps its children in
	// it, as git worktrees of its checkout, so their branches land where the parent works and no work has to travel
	// through this machine. (A different kind asked for is noted, not honoured: the session chose its machine.)
	const parentSandbox = await sandboxOf(parent.read, parent.conversationId, context);
	if (isolation.mode !== "none" && parentSandbox !== undefined) {
		sandbox = await host.sandboxes.worktreeIn(parentSandbox, host.sessionId, key);
		if (isolation.mode === "sandbox") {
			warnings.push(
				`isolation ${isolation.kind === undefined ? "sandbox" : `sandbox:${isolation.kind}`} ran in a git worktree of the ` +
					`session's sandbox ${parentSandbox.name} (kind ${parentSandbox.kind}), not in a VM of its own`,
			);
		}
	} else if (isolation.mode === "worktree") {
		({ worktree, cwd } = await ensureWorktree(cwd, host.sessionDir, host.sessionId, key));
	} else if (isolation.mode === "sandbox") {
		// Seeded from the local repository's commits; the conversation keeps the local cwd, which the environment maps
		// into the sandbox's checkout.
		const keep = spec.keepSandbox ?? agent.keepSandbox;
		const made = await host.sandboxes.ensure({
			name: sandboxName(host.sessionId, key),
			...(isolation.kind === undefined ? {} : { kind: isolation.kind }),
			repo: cwd,
			requireRepo: true,
			branch: `pi-durable/${key}`,
			purpose: "subagent",
			owned: true,
			...(keep === true ? { keep } : {}),
			...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
		});
		sandbox = made.ref;
		warnings.push(...made.warnings);
	}
	const extra = spec.extraTools ?? [];
	// The profile decides the tools (MCP ones too); the copied parent filter is replaced, never widened past it.
	const denied = deniedNow(profile, host.registry).filter((name) => !extra.some((added) => added.name === name));
	const persona = agent.name === DEFAULT_AGENT ? "" : ` (agent ${agent.name})`;
	const instructions = [
		spec.swarm === true
			? `You are "${spec.name}"${persona}, a member of a swarm ` +
				`coordinated by conversation #${parent.conversationId}. The swarm section of your instructions explains how it works.`
			: `You are the subagent "${spec.name}"${persona}, started by conversation #${parent.conversationId}. ` +
				"Its task message is all you know of its work. " +
				(spec.background
					? "Each of your answers is reported back to it when you finish; it may send you more messages later."
					: "Your final answer is returned to it as the result of its call, so make it complete and self-contained.") +
				" Since your answer reaches it on its own, send it no progress notes or acknowledgements; use the conversations " +
				'tool (send to "parent") only to ask it what you cannot go on without.',
		worktree === undefined
			? undefined
			: `You work in your own git worktree at ${worktree.path}, on branch ${worktree.branch}; other agents work in ` +
				"the main checkout and their own worktrees at the same time. Change files only inside your worktree, and " +
				(spec.swarm === true
					? "commit your work on your branch before you report it done: the coordinator reviews and merges the branch."
					: "commit your work on your branch before you answer: the main agent reviews and merges the branch."),
		sandbox === undefined
			? undefined
			: sandbox.worktreeOf !== undefined
				? `You work in your own git worktree at ${sandbox.workdir}, on branch ${sandbox.branch}, inside the sandbox VM ` +
					`${sandbox.name} that ${spec.swarm === true ? "the coordinator" : "the main agent"} works in; others work in its checkout ` +
					`${sandbox.worktreeOf} and their own worktrees at the same time. Change files only inside your worktree, and commit ` +
					`your work on your branch before you ${spec.swarm === true ? "report it done" : "answer"}: the branch stays in that ` +
					"checkout, where it is reviewed and merged. The sandbox section of your instructions says what the VM can reach."
				: `You work in your own sandbox VM ${sandbox.name}` +
					(sandbox.workdir === undefined ? "" : `, in its checkout ${sandbox.workdir} on branch ${sandbox.branch}`) +
					"; the sandbox section of your instructions says what it can reach. Commit your work on your branch before you " +
					`answer: it comes back to the main agent as branch sbx/${sandbox.name}/${sandbox.branch}, which it reviews and merges.`,
		agent.instructions || undefined,
	]
		.filter(Boolean)
		.join("\n\n");
	const change: AgentChange = {
		// Nor schedules: once a subagent has answered, nobody waits on what a fire would do (removed by name).
		extensions: { remove: [orchestration, defineExtension({ name: SCHEDULES_EXTENSION })] },
		...host.agents.subagentModel(agent, spec.thinking, parent),
		// Names only: Durable stores the filter by name, so a tool that is not installed yet is left out when it is.
		tools: denied.length === 0 ? null : { remove: denied.map((name) => ({ name }) as ToolRegistration) },
		...(extra.length === 0 ? {} : { modelTools: { add: extra } }),
		instructions,
		cwd,
		...(agent.maxTurns === undefined ? {} : { maxTurns: agent.maxTurns }),
	};
	const identity: IdentityState = {
		name: spec.name,
		profile: agent.name,
		parent: parent.conversationId,
		background: spec.background,
		...(worktree === undefined ? {} : { worktree }),
		...(sandbox === undefined ? {} : { sandbox }),
		...(spec.swarm === true ? { swarm: true } : {}),
	};
	return { change, identity, profile, warnings };
}

export async function createChild(
	tx: Tx,
	ownerTask: TaskId,
	change: AgentChange,
	identity: IdentityState,
	profile?: ResolvedProfile,
): Promise<ConversationId> {
	const created = await tx.createConversation({ ownership: { kind: "task", taskId: ownerTask } });
	await configure(tx, created.id, change);
	Object.assign(await tx.doc(Identity, created.id), identity);
	if (profile !== undefined) (await tx.doc(ProfileDoc, created.id)).current = profile;
	if (identity.sandbox !== undefined) (await tx.doc(SandboxBinding, created.id)).ref = identity.sandbox;
	return created.id;
}

/** A background subagent outlives the call that starts it: its conversation is owned by this task, which ends at once. */
export const Anchor = defineTask<null, { phase: "done" }, null>({
	name: "pi-durable.subagent-anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/**
 * Wrap up a subagent's workspace: a local worktree that changed nothing goes (with `remove`), a sandbox's work is
 * committed and brought back and, with `remove`, the sandbox (or its worktree in the parent's sandbox) goes unless
 * kept. Replay-safe, as both steps are.
 */
export async function wrapUp(sandboxes: Sandboxes | undefined, identity: IdentityState, remove: boolean): Promise<string | undefined> {
	if (identity.worktree !== undefined) return summarizeWorktree(identity.worktree, remove);
	if (identity.sandbox !== undefined && sandboxes !== undefined) {
		const summary: SandboxSummary = await sandboxes.bringBack(identity.sandbox, { remove });
		return summary.text;
	}
	return undefined;
}

/**
 * Marks a background subagent as stopped for good, before its work is aborted, so its reporter wraps up its sandbox.
 * Only for one with a sandbox: a stop otherwise keeps it taking messages, as it always did.
 */
export async function markStopped(
	committer: { commit<T>(operation: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
	conversationId: ConversationId,
	context: Context,
): Promise<boolean> {
	return committer.commit(async (tx) => {
		const identity = await tx.doc(Identity, conversationId);
		if (identity.sandbox === undefined || identity.background !== true) return false;
		identity.stopped = true;
		return true;
	}, context);
}

/**
 * After a stop for good (`markStopped`, then the abort): its work comes back and its sandbox goes now, also when it was
 * idle and no reporter is waiting on it. A reporter that sees the same stop finds it wrapped up. Returns what happened.
 */
export async function finishStopped(
	harness: { commit<T>(operation: (tx: Tx) => Promise<T>, context: Context): Promise<T> } & DocumentReader,
	sandboxes: Sandboxes,
	conversationId: ConversationId,
	context: Context,
): Promise<string | undefined> {
	const identity = await harness.snapshot(Identity, conversationId, context);
	if (identity?.stopped !== true || identity.sandbox === undefined || identity.wrappedUp === true) return undefined;
	const summary = await sandboxes.bringBack(identity.sandbox, { remove: true });
	if (summary.removed) {
		await harness.commit(async (tx) => {
			(await tx.doc(Identity, conversationId)).wrappedUp = true;
		}, context);
	}
	return summary.text;
}

/**
 * The sandboxes and Harness of the open session, for the Reporter: task definitions are module-level, and one process
 * holds one session at a time (`createOrchestration` sets this for each). The Harness stops the subagent's watchers,
 * which are its conversation's tasks, not the Reporter's.
 */
const reporterHost: { sandboxes?: Sandboxes; harness?: () => Harness | undefined } = {};

/**
 * Stop the watchers a subagent still has running when its work ends (an answer, a failure, a stop): their names, for the
 * note to its parent. Only for a subagent that answers to its parent (`answersToParent`): a swarm member's answers go
 * nowhere, it waits on the board and its watchers may be what wakes it, and main and branches are nobody's subagents (a
 * stop can leave an empty Identity document on them, so its mere presence says nothing). `options` as `stopWatchers`.
 */
export function stopSubagentWatchers(
	caller: WatcherCaller,
	harness: Pick<Harness, "abortTask"> | undefined,
	conversationId: ConversationId,
	identity: IdentityState | undefined,
	options: { key?: string | undefined; before?: number | undefined },
	context: Context,
): Promise<string[]> {
	if (harness === undefined || !answersToParent(identity)) return Promise.resolve([]);
	return stopWatchers(caller, (taskId, ctx) => harness.abortTask(taskId, ctx), conversationId, options, context);
}

/**
 * Where the work a settled message started ends, as `stopWatchers`' `before`: watchers from later on belong to later
 * work. Its answer's entry; for a run that failed, which leaves no entry of its own, the next input placed after the
 * message's own (a later message's or a watcher report's run starts there), or no bound while there is none. A message
 * never placed started nothing, so nothing is below its bound.
 */
async function endOfWork(
	harness: Harness,
	conversationId: ConversationId,
	settled: SettledSubmissionRecord,
	context: Context,
): Promise<number | undefined> {
	if (settled.status === "done") return settled.type === "input" ? settled.answer : settled.entry;
	if (settled.entry === undefined) return 0;
	const conversation = await harness.conversation(conversationId, context);
	if (conversation === undefined) return undefined;
	let cursor: Cursor | undefined;
	do {
		const page = await conversation.entries(
			{ order: "ascending", minEntryId: (settled.entry + 1) as EntryId },
			64,
			cursor,
			context,
		);
		const next = page.items.find(
			(entry) => entry.conversationId === conversationId && entry.kind !== "pi.compaction" && entry.model?.[0]?.role === "user",
		);
		if (next !== undefined) return next.id;
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
}

/** How often, and how many times, a Reporter waits for the session's Harness before it reports without stopping watchers. */
const HARNESS_WAIT_MS = 1000;
const HARNESS_WAITS = 30;

export type ReporterInput = {
	/** The subagent's name, as reports show it. */
	name: string;
	conversationId: ConversationId;
	/** Where the answer is reported. */
	reportTo: ConversationId;
	message: string;
	/** Who sent the message, when not the conversation reported to. */
	from?: string;
	/** A line after the message on how to answer it (`replyNote` in `src/messaging.ts`); the model sees it, the card does not. */
	note?: string;
	followUp: boolean;
};
type ReporterState =
	| { phase: "deliver" }
	/** `waits`: how often it has waited for the session's Harness (`HARNESS_WAITS`). */
	| { phase: "answered"; waits?: number }
	| { phase: "report"; report?: string };

/**
 * Delivers one message to a background subagent and reports its answer back as a follow-up input. A background task,
 * so the reporting conversation's Esc and idle waits leave it alone; it parks while the subagent works. Request IDs
 * keep a restart from delivering or reporting twice.
 */
export const Reporter = defineTask<ReporterInput, ReporterState, null>({
	name: "pi-durable.subagent-reporter",
	version: 1,
	initial: () => ({ phase: "deliver" }),
	phases: {
		deliver: async (task, runtime, context) => {
			const { conversationId, message, followUp, from, note } = task.input;
			const child = await runtime.conversation(conversationId, context);
			if (child === undefined) {
				return runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "report", report: `[subagent ${task.input.name} no longer exists]` } }),
					context,
				);
			}
			await child.submit(
				{
					type: "input",
					content: `${from === undefined ? message : `[message from ${from}] ${message}`}${note === undefined ? "" : `\n\n${note}`}`,
					whenBusy: followUp ? "followUp" : "steer",
					requestId: `subagent:${task.id}`,
					notify: { taskId: task.id, key: "answered" },
					...(from === undefined ? {} : { entry: { kind: MESSAGE_KIND, data: { from, text: message } } }),
				},
				context,
			);
			await runtime.commit(
				() => ({ status: "sleeping", signals: [SubmissionSettled.key("answered")], checkpoint: { phase: "answered" } }),
				context,
			);
		},
		answered: async (task, runtime, context) => {
			const { name, conversationId, reportTo } = task.input;
			const state = await runtime.readSignal(SubmissionSettled, "answered", context);
			const settled = state !== undefined && "value" in state ? state.value : undefined;
			const identity = await runtime.snapshot(Identity, conversationId, context);
			// A background subagent may get more messages, so its sandbox stays and each answer pulls its branch again. Only
			// an explicit stop (conversations stop, /stop: `markStopped`) ends it: its work comes back and its sandbox goes. Esc in
			// its conversation or a withdrawn message also ends a submission as aborted, and leaves everything as it was.
			const stopped = settled?.status === "unanswered" && settled.reason === "aborted" && identity?.stopped === true;
			// An answer, a failure or a stop for good ends this piece of its work, and its watchers with it: their reports would
			// wake it to answer again, and each answer is another report here. A later message starts it again, and the
			// watchers it starts then are stopped at that answer. Esc in its conversation or a withdrawn message leave them.
			const ended = settled !== undefined && (settled.status === "done" || settled.reason !== "aborted" || stopped);
			const harness = reporterHost.harness?.();
			const waits = task.state.checkpoint.phase === "answered" ? (task.state.checkpoint.waits ?? 0) : 0;
			if (ended && harness === undefined && waits < HARNESS_WAITS) {
				// Run before the session's Harness is set (it stops the watchers: they are its conversation's tasks, not this
				// task's): wait a moment and look again. Not a throw, which Durable takes as a fault that ends the task for good
				// (no retry), so the answer would never be reported; and not on without a Harness, as the empty list would be
				// memoized and a rerun would stop nothing either. The signal stays readable while the task lives. After
				// `HARNESS_WAITS` it reports anyway, as the answer matters more than its watchers.
				return runtime.sleepUntil(runtime.now() + HARNESS_WAIT_MS, { phase: "answered", waits: waits + 1 }, context);
			}
			// A stop for good ends all its work; an answer or a failure only the work up to it (`endOfWork`), so a Reporter
			// running late leaves the watchers of a message the subagent took up since.
			const before = !ended || harness === undefined || stopped ? undefined : await endOfWork(harness, conversationId, settled!, context);
			const watchers = ended
				? await stopSubagentWatchers(runtime, harness, conversationId, identity, { key: "stopped-watchers", before }, context)
				: [];
			const note = stoppedWatchersNote(watchers);
			const done = identity?.wrappedUp === true;
			const worktree =
				identity === undefined || done
					? undefined
					: identity.sandbox !== undefined
						? await wrapUp(reporterHost.sandboxes, identity, stopped)
						: await wrapUp(reporterHost.sandboxes, identity, false);
			await runtime.commit(async (tx) => {
				if (stopped && identity?.sandbox !== undefined) (await tx.doc(Identity, conversationId)).wrappedUp = true;
				const next = (report?: string) =>
					({
						status: "running",
						checkpoint: { phase: "report", report: report === undefined || note === undefined ? report : `${report}\n\n${note}` },
					}) as const;
				if (settled === undefined) return next(`[subagent ${name} never answered]`);
				// Stopped, or withdrawn while queued: nothing to report.
				if (settled.status === "unanswered") {
					// Stopped: nothing to report but where its work went.
					if (settled.reason === "aborted") return next(stopped && worktree !== undefined ? `[subagent ${name} stopped]\n${worktree}` : undefined);
					return next(`[subagent ${name} failed: ${settled.reason}]${worktree === undefined ? "" : `\n\n${worktree}`}`);
				}
				if (settled.type !== "input") return next();
				const record = (await tx.doc(Background, reportTo)).agents[name];
				if (record?.conversationId === conversationId) {
					if (record.reported.includes(settled.answer)) return next();
					record.reported.push(settled.answer);
				}
				const answer = await answerOf(tx, settled.answer);
				return next(
					`[subagent ${name} (conversation #${conversationId}) answered]\n${answer}${worktree === undefined ? "" : `\n\n${worktree}`}`,
				);
			}, context);
		},
		report: async (task, runtime, context) => {
			const report = task.state.checkpoint.report;
			if (report !== undefined) {
				const target = await runtime.conversation(task.input.reportTo, context);
				await target?.submit(
					{
						type: "input",
						content: report,
						whenBusy: "followUp",
						// Another agent's answer: Esc must not drop it.
						onAbort: "keep",
						requestId: `subagent-report:${task.id}`,
						entry: {
							kind: REPORT_KIND,
							data: { from: `subagent ${task.input.name}`, text: report, conversationId: task.input.conversationId },
						},
					},
					context,
				);
			}
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
		},
	},
	// Aborted (its conversation ended or was stopped for good): the subagent's sandbox goes, after its work comes back.
	abort: async (task, runtime, context) => {
		const identity = await runtime.snapshot(Identity, task.input.conversationId, context);
		const removed =
			identity?.sandbox !== undefined && identity.wrappedUp !== true
				? await reporterHost.sandboxes?.bringBack(identity.sandbox, { remove: true }).catch(() => undefined)
				: undefined;
		await runtime.commit(async (tx) => {
			if (removed?.removed === true) (await tx.doc(Identity, task.input.conversationId)).wrappedUp = true;
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context);
	},
});

const SubagentParameters = obj({
	task: str({ description: "The complete task: the subagent sees nothing of this conversation" }),
	agent: opt(str({ description: "Agent name (see agents); default general" })),
	name: opt(str({ description: "A short name for it, unique among background subagents" })),
	isolation: opt(
		str({
			description:
				"none | worktree (own git worktree and branch) | sandbox or sandbox:<kind> (own sbx sandbox VM; its commits " +
				"come back as branch sbx/<sandbox>/<branch>). Default: the agent's choice",
		}),
	),
	keepSandbox: opt(bool({ description: "Sandbox isolation: keep the sandbox after its work is pulled back" })),
	thinking: opt(str({ description: THINKING_DESCRIPTION })),
	background: opt(
		bool({
			description:
				"Return at once and keep working; its answer arrives later as a message. Message it with conversations send " +
				"(an Antigravity agent runs its task once and takes no messages).",
		}),
	),
});

const ParallelParameters = obj({
	tasks: arr(
		obj({
			task: str({ description: "The complete task for this subagent" }),
			agent: opt(str({ description: "Agent name; default general" })),
			name: opt(str({ description: "A short name for it" })),
			isolation: opt(str({ description: "none | worktree | sandbox | sandbox:<kind>" })),
			keepSandbox: opt(bool()),
			thinking: opt(str({ description: "medium | high | xhigh for this task; default the agent's level" })),
		}),
		{ description: "The independent tasks, one subagent each" },
	),
	maxConcurrency: opt(
		int({ description: `How many run at once (default ${DEFAULT_PARALLEL}, at most ${MAX_PARALLEL})` }),
	),
});

type ParallelCheckpoint = { started: number };

type ChildStatus = {
	index: number;
	name: string;
	agent: string;
	status: "queued" | "running" | "done" | "failed";
	conversationId?: number;
};

/**
 * Starts a background subagent from outside any tool call (`/agents spawn`): the same child, anchor and reporter the
 * subagent tool makes, so its answer comes back to `from` as a report. Returns what it started, for a notice.
 */
export type SpawnAgent = (from: ConversationId, agent: string, task: string, context: Context) => Promise<string>;

/** The orchestration tools and their tasks: subagent, parallel. Subagents do not get them. */
export function createOrchestration(host: Host): { orchestration: Extension; tasks: Extension; spawn: SpawnAgent } {
	// eslint-disable-next-line prefer-const -- the tools refer to their own extension, defined below them.
	let orchestration: Extension;
	reporterHost.sandboxes = host.sandboxes;
	reporterHost.harness = () => host.harness;

	const subagent = defineTool({
		name: "subagent",
		description:
			"Delegate a self-contained task to a subagent: its own conversation with an agent's model, tools, and " +
			"instructions (see agents). It does not see this conversation, so give it everything it needs. " +
			"By default this waits and returns its final answer; with background: true it returns at once and the answer " +
			"arrives later as a message, while you keep working. Isolated subagents (isolation worktree, or the worker " +
			"agent) change files in their own git worktree and branch, which you then review and merge; isolation " +
			"sandbox[:kind] runs one in its own sandbox VM, and its commits come back as a local branch. " +
			"An Antigravity agent (runner antigravity) runs agy once, in the foreground or the background alike; it has no " +
			"conversation, so conversations send and read do not reach it. " +
			"For several independent tasks at once, use parallel: a subagent has no subagent, parallel or swarm tools of " +
			"its own, so never ask one to fan out.",
		parameters: SubagentParameters,
		// A rerun after a crash finds the child, worktree, and submission it already made.
		replay: "safe",
		// Aborted while parked on its child: the child's work still comes back, and its sandbox or worktree goes.
		cancel: async (_args, api, context) => {
			const child = await api.commit(
				async (tx) => (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0]?.id,
				context,
			);
			const identity = child === undefined ? undefined : await api.snapshot(Identity, child, context);
			if (child !== undefined) await stopSubagentWatchers(api, host.harness, child, identity, {}, context);
			if (identity !== undefined) await wrapUp(host.sandboxes, identity, true);
		},
		execute: async (args, api, context) => {
			const state = await api.readSignal(SubmissionSettled, "answered", context);
			if (state !== undefined) {
				return finish(api, "value" in state ? state.value : undefined, context);
			}
			// A bad isolation or thinking level fails before anything is made.
			if (args.isolation !== undefined) parseIsolation(args.isolation);
			const thinking = parseThinking(args.thinking);
			const agent = host.agents.get(args.agent);
			if (agent.runner === "antigravity") {
				return args.background === true ? startAgyBackground(api, agent, args, context) : runAntigravity(api, agent, args, context);
			}
			const name = args.name?.trim() || (await uniqueName(api, agent.name, args.background === true, context));
			const spec: ChildSpec = {
				name,
				agent: agent.name,
				...(args.isolation === undefined ? {} : { isolation: args.isolation as Isolation }),
				...(args.keepSandbox === undefined ? {} : { keepSandbox: args.keepSandbox }),
				...(thinking === undefined ? {} : { thinking }),
				background: args.background === true,
			};
			if (args.background === true) return startBackground(api, spec, args.task, context);

			// A rerun after the child exists reuses it as it is: its worktree or sandbox is never made (or replaced) again.
			const scan = () =>
				api.commit(async (tx) => (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0]?.id, context);
			let child = await scan();
			if (child === undefined) {
				const parent = await parentOf(api, context);
				const { change, identity, profile, warnings } = await prepareChild(host, orchestration, parent, spec, `t${api.taskId}`, context);
				const withWarnings: IdentityState = warnings.length === 0 ? identity : { ...identity, warnings };
				try {
					child = await api.commit(async (tx) => {
						const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
						return existing?.id ?? createChild(tx, api.taskId, change, withWarnings, profile);
					}, context);
				} catch (error) {
					// No child holds the workspace just made, so nothing would ever clean it up.
					if ((await scan()) === undefined) await wrapUp(host.sandboxes, identity, true);
					throw error;
				}
			}
			await api.details({ conversationId: child, name, agent: agent.name }, context);
			const handle = (await api.conversation(child, context))!;
			await handle.submit(
				{
					type: "input",
					content: args.task,
					requestId: `subagent:${api.taskId}`,
					notify: { taskId: api.taskId, key: "answered" },
				},
				context,
			);
			// Parked: the call holds no process while the subagent works, and survives a restart.
			return { sleep: { signals: [SubmissionSettled.key("answered")] } };
		},
	});

	/**
	 * What an agent with `runner: antigravity` runs: its worktree when isolated (made here; `key` names it, so a rerun
	 * finds it), whether agy may write, and the prompt (the agent's body, the worktree note, the task). Profiles do not
	 * apply: agy has its own tools.
	 */
	async function prepareAgy(
		agent: AgentDefinition,
		task: string,
		isolationArg: string | undefined,
		base: string,
		key: string,
	): Promise<{ prompt: string; cwd: string; allowWrites: boolean; worktree?: WorktreeInfo }> {
		const isolation = isolationArg ?? agent.isolation;
		// agy runs on this machine; it has no way into a sandbox.
		if (parseIsolation(isolation).mode === "sandbox") {
			throw new Error(`Agent ${agent.name} runs on Antigravity, which cannot use sandbox isolation; use worktree.`);
		}
		let cwd = base;
		let worktree: WorktreeInfo | undefined;
		if (isolation === "worktree") ({ worktree, cwd } = await ensureWorktree(cwd, host.sessionDir, host.sessionId, key));
		// Writes only ever land in its own worktree: an isolation "none" override makes it read-only.
		const allowWrites = agent.allowWrites === true && worktree !== undefined;
		const prompt = [
			agent.instructions || undefined,
			worktree === undefined
				? undefined
				: `You work in your own git worktree at ${worktree.path}, on branch ${worktree.branch}. Change files only ` +
					"inside it, and commit your work on that branch before you answer: your caller reviews and merges it.",
			`Task:\n${task}`,
		]
			.filter(Boolean)
			.join("\n\n");
		return { prompt, cwd, allowWrites, ...(worktree === undefined ? {} : { worktree }) };
	}

	/**
	 * An agent with `runner: antigravity`: one agy run as a nested call, in its own worktree when isolated. Replay-safe
	 * like the rest of the tool: a rerun finds the worktree (same key) and the nested call (same key and arguments).
	 */
	async function runAntigravity(
		api: ToolExecutionApi,
		profile: AgentDefinition,
		args: { task: string; name?: string; isolation?: string; thinking?: string },
		context: Context,
	) {
		const name = args.name?.trim() || profile.name;
		const model = agySubagentModel(profile.model ?? AGY_DEFAULT_MODEL, parseThinking(args.thinking));
		const { prompt: task, cwd, allowWrites, worktree } = await prepareAgy(
			profile,
			args.task,
			args.isolation,
			(await api.agent(context)).cwd ?? host.cwd,
			`t${api.taskId}`,
		);
		const call = await api.executeTool(
			AGY_SUBAGENT_TOOL,
			// The default model stays implicit, so a call made before thinking levels replays with the same arguments.
			{ task, cwd, allowWrites, ...(profile.model === undefined && model === AGY_DEFAULT_MODEL ? {} : { model }) },
			context,
			{ key: "agy", wait: false },
		);
		await api.details({ name, agent: profile.name, runner: "antigravity" }, context);
		const status = (await api.getTask(call.taskId, context))?.state.status;
		if (status !== undefined && status !== "terminal") return { wait: { on: [call.taskId], policy: "any" as const } };
		const result = await call.result(context);
		const text =
			typeof result.structuredOutput === "string"
				? result.structuredOutput
				: result.diagnostics.map((d) => d.message).join("\n") || "(agy returned nothing)";
		const summary = worktree === undefined ? undefined : await summarizeWorktree(worktree, true);
		return {
			output: [
				{
					type: "text" as const,
					text: [text, summary, `[subagent ${name} (agent ${profile.name}, Antigravity)]`].filter(Boolean).join("\n\n"),
				},
			],
			isError: result.isError,
		};
	}

	/**
	 * `background: true` for an Antigravity agent: its agy run becomes a background task of this conversation
	 * (`AgyBackground`), recorded among its background subagents, and the call returns at once. A rerun finds the record
	 * this call made, so agy is never started twice for one call.
	 */
	async function startAgyBackground(
		api: ToolExecutionApi,
		agent: AgentDefinition,
		args: { task: string; name?: string; isolation?: string; thinking?: string },
		context: Context,
	) {
		const name = args.name?.trim() || (await uniqueName(api, agent.name, true, context));
		const thinking = parseThinking(args.thinking);
		const known = (await api.snapshot(Background, api.conversationId, context))?.agents[name];
		if (known !== undefined && known.createdBy !== api.taskId) {
			throw new Error(`A background subagent named ${name} exists; pick another name.`);
		}
		const started =
			known?.agy ??
			(await startAgy(
				api,
				api.conversationId,
				name,
				agent,
				thinking,
				await prepareAgy(agent, args.task, args.isolation, (await api.agent(context)).cwd ?? host.cwd, `bg${api.taskId}`),
				api.taskId,
				context,
			));
		const details = { name, agent: agent.name, runner: "antigravity", background: true, task: started.task };
		await api.details(details, context);
		const where =
			started.worktree === undefined ? "" : ` It works in worktree ${started.worktree.path} on branch ${started.worktree.branch}.`;
		return {
			output: [
				{
					type: "text" as const,
					text:
						`Started background subagent ${name} (agent ${agent.name}, Antigravity ${started.model}, task #${started.task}).${where} ` +
						"Its answer arrives as a message when it finishes. agy runs the task once and has no conversation, so " +
						`conversations send and read do not reach it; conversations stop ${name} ends it.`,
				},
			],
			details,
		};
	}

	/**
	 * Record an Antigravity agent's background run among `parent`'s background subagents and create its task, in one
	 * commit. `createdBy` is the tool call that asked, so its rerun gets the run it started; without one (the UI), the
	 * run's own task stands in, as nothing reruns.
	 */
	async function startAgy(
		committer: { commit<T>(operation: (tx: Tx) => Promise<T>, context: Context): Promise<T> } & DocumentReader,
		parent: ConversationId,
		name: string,
		agent: AgentDefinition,
		thinking: ModelThinkingLevel | undefined,
		plan: { prompt: string; cwd: string; allowWrites: boolean; worktree?: WorktreeInfo },
		createdBy: TaskId | undefined,
		context: Context,
	): Promise<{ task: TaskId; model: string; worktree?: WorktreeInfo }> {
		const model = agySubagentModel(agent.model?.trim() || AGY_DEFAULT_MODEL, thinking);
		const input: AgyBackgroundInput = {
			name,
			agent: agent.name,
			model,
			prompt: plan.prompt,
			cwd: plan.cwd,
			allowWrites: plan.allowWrites,
			...(plan.worktree === undefined ? {} : { worktree: plan.worktree }),
		};
		try {
			const task = await committer.commit(async (tx) => {
				const state = await tx.doc(Background, parent);
				const existing = state.agents[name];
				if (existing?.agy !== undefined && createdBy !== undefined && existing.createdBy === createdBy) return existing.agy.task;
				if (existing !== undefined) throw new Error(`A background subagent named ${name} exists; pick another name.`);
				// A background task of the conversation, as a background subagent's reporter is: its Esc and idle waits skip it.
				// Named, since a host commit (the UI's) is bound to no conversation.
				const id = await tx.createTask(AgyBackground, input, { ownership: { kind: "conversation" }, conversationId: parent, background: true });
				state.agents[name] = {
					profile: agent.name,
					createdBy: createdBy ?? id,
					reported: [],
					agy: { task: id, model, ...(plan.worktree === undefined ? {} : { worktree: plan.worktree }) },
				};
				return id;
			}, context);
			return { task, model, ...(plan.worktree === undefined ? {} : { worktree: plan.worktree }) };
		} catch (error) {
			// No run holds the worktree just made, so nothing would ever clean it up (it goes only if it is still empty).
			const record = (await committer.snapshot(Background, parent, context).catch(() => undefined))?.agents[name];
			if (plan.worktree !== undefined && record?.agy?.worktree?.path !== plan.worktree.path) {
				await summarizeWorktree(plan.worktree, true);
			}
			throw error;
		}
	}

	/** A name not taken among this conversation's background subagents. */
	async function uniqueName(
		api: ToolExecutionApi,
		base: string,
		background: boolean,
		context: Context,
	): Promise<string> {
		if (!background) return base;
		const taken = (await api.snapshot(Background, api.conversationId, context))?.agents ?? {};
		for (let index = 1; ; index++) {
			const name = `${base}-${index}`;
			// A rerun after a crash finds the name it took.
			if (!Object.hasOwn(taken, name) || taken[name]!.createdBy === api.taskId) return name;
		}
	}

	async function finish(api: ToolExecutionApi, settled: SettledSubmissionRecord | undefined, context: Context) {
		const child = await api.commit(
			async (tx) => (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0]?.id,
			context,
		);
		const identity = child === undefined ? undefined : await api.snapshot(Identity, child, context);
		const label = `subagent ${identity?.name ?? "?"} (conversation #${child ?? "?"})`;
		// Every ending stops the watchers it left running, since nobody waits on their reports any more (first, as they may
		// run in its worktree), and wraps up the workspace, answered or not: a worktree that changed nothing goes, a
		// sandbox's work is committed and brought back, and the sandbox goes unless kept. Only the watchers of the work up to
		// its answer (`endOfWork`): a message someone sent it meanwhile may have started more.
		const harness = host.harness;
		const before =
			child === undefined || harness === undefined || settled === undefined ? undefined : await endOfWork(harness, child, settled, context);
		const watchers =
			child === undefined
				? []
				: await stopSubagentWatchers(api, harness, child, identity, { key: "stopped-watchers", before }, context);
		const stopped = stoppedWatchersNote(watchers);
		const workspace = identity === undefined ? undefined : await wrapUp(host.sandboxes, identity, true);
		const warnings = identity?.warnings?.length ? `Warnings: ${identity.warnings.join("; ")}` : undefined;
		if (settled === undefined || settled.status !== "done" || settled.type !== "input") {
			const reason = settled === undefined ? "no answer" : settled.status === "unanswered" ? settled.reason : "no answer";
			const text = [`${label} ended without an answer: ${reason}`, workspace, warnings, stopped].filter(Boolean).join("\n\n");
			return { output: [{ type: "text" as const, text }], isError: true };
		}
		const answer = await api.commit((tx) => answerOf(tx, settled.answer), context);
		const text = [answer || "(no text in its answer)", workspace, warnings, stopped, `[${label}]`].filter(Boolean).join("\n\n");
		return { output: [{ type: "text" as const, text }] };
	}

	async function startBackground(api: ToolExecutionApi, spec: ChildSpec, task: string, context: Context) {
		const known = (await api.snapshot(Background, api.conversationId, context))?.agents[spec.name];
		if (known !== undefined && known.createdBy !== api.taskId) {
			throw new Error(`A background subagent named ${spec.name} exists; message it with conversations send, or pick another name.`);
		}
		// A rerun after the child exists reuses it; its workspace is not made again.
		const made = known?.conversationId;
		if (known !== undefined && made !== undefined) {
			return {
				output: [{ type: "text" as const, text: `Started background subagent ${spec.name} (conversation #${made}).` }],
				details: { conversationId: made, name: spec.name, agent: known.profile ?? DEFAULT_AGENT, background: true },
			};
		}
		const parent = await parentOf(api, context);
		const { child, identity, warnings } = await makeBackground(parent, api, spec, task, `bg${api.taskId}`, api.taskId, context);
		return {
			output: [
				{
					type: "text" as const,
					text:
						`Started background subagent ${spec.name} (conversation #${child}, agent ${identity.profile}). ` +
						"Its answer arrives as a message when it finishes; conversations send/stop/read reach it meanwhile." +
						(warnings.length === 0 ? "" : ` Warnings: ${warnings.join("; ")}`),
				},
			],
			details: { conversationId: child, name: spec.name, agent: identity.profile ?? DEFAULT_AGENT, background: true },
		};
	}

	/**
	 * A background child of `parent`: its conversation hangs off an anchor task, and a reporter delivers `task` and
	 * reports each answer back. `createdBy` is the tool call that asked, so its rerun finds the child; without one (the
	 * UI), the anchor stands in, as nothing reruns.
	 */
	async function makeBackground(
		parent: ParentRef,
		committer: { commit<T>(operation: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
		spec: ChildSpec,
		task: string,
		key: string,
		createdBy: TaskId | undefined,
		context: Context,
	): Promise<{ child: ConversationId; identity: IdentityState; warnings: string[] }> {
		const { change, identity: made, profile, warnings } = await prepareChild(host, orchestration, parent, spec, key, context);
		const identity: IdentityState = warnings.length === 0 ? made : { ...made, warnings };
		const child = await committer
			.commit(async (tx) => {
				const state = await tx.doc(Background, parent.conversationId);
				const existing = state.agents[spec.name];
				if (existing !== undefined) {
					if (createdBy === undefined || existing.conversationId === undefined) {
						throw new Error(`A background subagent named ${spec.name} exists`);
					}
					return existing.conversationId;
				}
				// Both are background tasks of this conversation: its Esc and idle waits skip them. Named, since a host commit
				// (the UI's) is bound to no conversation.
				const background = {
					ownership: { kind: "conversation" },
					conversationId: parent.conversationId,
					background: true,
				} as const;
				const anchor = await tx.createTask(Anchor, null, background);
				const id = await createChild(tx, anchor, change, identity, profile);
				state.agents[spec.name] = {
					conversationId: id,
					...(identity.profile === undefined ? {} : { profile: identity.profile }),
					createdBy: createdBy ?? anchor,
					reported: [],
				};
				const input: ReporterInput = {
					name: spec.name,
					conversationId: id,
					reportTo: parent.conversationId,
					message: task,
					followUp: false,
				};
				await tx.createTask(Reporter, input, background);
				return id;
			}, context)
			.catch(async (error: unknown) => {
				// No child holds the workspace just made, so nothing would ever clean it up. (From the UI a record by that name is
				// another subagent's: nothing reruns there.)
				const record = (await parent.read.snapshot(Background, parent.conversationId, context))?.agents[spec.name];
				if (record === undefined || createdBy === undefined) {
					await wrapUp(host.sandboxes, made, true);
				}
				throw error;
			});
		return { child, identity, warnings };
	}

	const spawn: SpawnAgent = async (from, agentName, task, context) => {
		const harness = requireHarness(host);
		const agent = host.agents.get(agentName);
		const taken = (await harness.snapshot(Background, from, context))?.agents ?? {};
		let name = agent.name;
		for (let index = 1; Object.hasOwn(taken, name); index++) name = `${agent.name}-${index}`;
		const fromAgent = await harness.snapshot(AgentDoc, from, context);
		const cwd = fromAgent?.cwd;
		if (agent.runner === "antigravity") {
			const plan = await prepareAgy(agent, task, undefined, cwd ?? host.cwd, `ui${Date.now().toString(36)}`);
			const started = await startAgy(harness, from, name, agent, undefined, plan, undefined, context);
			return (
				`Started ${name} (agent ${agent.name}, Antigravity ${started.model}) as background task #${started.task}; ` +
				"its answer comes back here as a report."
			);
		}
		const parent: ParentRef = { conversationId: from, ...inherited(fromAgent ?? {}), read: harness };
		const spec: ChildSpec = { name, agent: agent.name, background: true };
		const { child, warnings } = await makeBackground(parent, harness, spec, task, `ui${Date.now().toString(36)}`, undefined, context);
		return (
			`Started ${name} (agent ${agent.name}) as background conversation #${child}; its answer comes back here as a report.` +
			(warnings.length === 0 ? "" : ` Warnings: ${warnings.join("; ")}`)
		);
	};

	const parallel = defineTool<typeof ParallelParameters, JsonValue, ParallelCheckpoint>({
		name: "parallel",
		description:
			"Run several independent tasks at once, each in its own subagent (see agents), and return all their " +
			"answers. Each subagent sees only its own task. Use it to fan out research, reviews, or changes to separate " +
			"areas; give changing subagents isolation worktree (or the worker agent) so their edits never collide. " +
			"Subagents cannot fan out further (no subagent, parallel or swarm tools): split the work into its tasks here. " +
			`${DEFAULT_PARALLEL} run at a time unless maxConcurrency says otherwise (at most ${MAX_PARALLEL}); the rest wait ` +
			"for a free slot. Every task is a full agent run, so group small steps into one task. The answers share one " +
			`result of about ${PARALLEL_RESULT_CHARS} characters: long ones are cut and name the conversation that holds ` +
			"the whole answer (conversations read).",
		parameters: ParallelParameters,
		replay: "safe",
		execute: async (args, api, context) => {
			const total = args.tasks.length;
			if (total === 0) throw new Error("parallel needs at least one task");
			const cap = Math.max(1, Math.min(args.maxConcurrency ?? DEFAULT_PARALLEL, MAX_PARALLEL));
			// Every agent is checked before anything starts.
			const specs = args.tasks.map((item, index) => {
				const agent = host.agents.get(item.agent).name;
				if (item.isolation !== undefined) parseIsolation(item.isolation);
				parseThinking(item.thinking);
				return {
					agent,
					name: item.name?.trim() || `${agent}-${index + 1}`,
					args: {
						task: item.task,
						agent,
						name: item.name?.trim() || `${agent}-${index + 1}`,
						...(item.isolation === undefined ? {} : { isolation: item.isolation }),
						...(item.keepSandbox === undefined ? {} : { keepSandbox: item.keepSandbox }),
						...(item.thinking === undefined ? {} : { thinking: item.thinking }),
					} as JsonObject,
				};
			});
			// Keys name the nested calls across wakes: the same key finds the same call again.
			const start = (index: number) =>
				api.executeTool("subagent", specs[index]!.args, context, { key: `t${index}`, wait: false });
			const calls = [];
			for (let index = 0; index < (api.checkpoint?.started ?? 0); index++) calls.push(await start(index));
			const done = async (taskId: TaskId) => {
				const status = (await api.getTask(taskId, context))?.state.status;
				return status === undefined || status === "terminal";
			};
			let running = 0;
			for (const call of calls) if (!(await done(call.taskId))) running++;
			while (running < cap && calls.length < total) {
				calls.push(await start(calls.length));
				running++;
			}

			const children: ChildStatus[] = [];
			const open: TaskId[] = [];
			for (let index = 0; index < total; index++) {
				const spec = specs[index]!;
				const call = calls[index];
				let status: ChildStatus["status"] = "queued";
				let conversationId: number | undefined;
				if (call !== undefined) {
					conversationId = await api.commit(
						async (tx) => (await tx.scanConversations({ ownerTaskId: call.taskId }, 1)).items[0]?.id,
						context,
					);
					if (await done(call.taskId)) {
						status = (await call.result(context)).isError ? "failed" : "done";
					} else {
						status = "running";
						open.push(call.taskId);
					}
				}
				children.push({
					index,
					name: spec.name,
					agent: spec.agent,
					status,
					...(conversationId === undefined ? {} : { conversationId }),
				});
			}
			await api.details({ parallel: children }, context);
			if (open.length > 0) {
				return { wait: { on: open, policy: "any", checkpoint: { started: calls.length } } };
			}

			const answers: { text: string; isError: boolean }[] = [];
			for (const call of calls) {
				const result = await call.result(context);
				const text =
					typeof result.structuredOutput === "string"
						? result.structuredOutput
						: JSON.stringify(result.structuredOutput ?? result.diagnostics ?? "no result");
				answers.push({ text: text.trim(), isError: result.isError === true });
			}
			const sizes = fitAnswers(
				answers.map((answer) => answer.text.length),
				PARALLEL_RESULT_CHARS,
				PARALLEL_ANSWER_FLOOR,
			);
			const sections: string[] = [];
			let failed = 0;
			for (const [index, answer] of answers.entries()) {
				const child = children[index]!;
				if (answer.isError) failed++;
				const more =
					child.conversationId === undefined
						? "the rest is in its transcript"
						: `the whole answer: conversations read #${child.conversationId} with chars ${answer.text.length + 2000}`;
				sections.push(
					`## ${index + 1}. ${child.name} (${child.agent})${answer.isError ? " — failed" : ""}\n\n${cutAnswer(answer.text, sizes[index]!, more)}`,
				);
			}
			const header = `${total - failed} of ${total} subagents answered${failed > 0 ? `, ${failed} failed` : ""}.`;
			return { output: [{ type: "text", text: [header, ...sections].join("\n\n") }] };
		},
	});

	orchestration = defineExtension({
		name: "pi-durable-orchestration",
		tools: [subagent, parallel],
		// Agents change on /reload; the section is sent again only when its text changes.
		sections: [
			section(
				"agents",
				() =>
					"Agents for the subagent and parallel tools (agent parameter); each works within your own profile (skills, " +
					"MCP, tools), narrowed by its own:\n" +
					`${host.agents.describe()}\n` +
					"Delegate work that is self-contained or can run alongside yours; keep work that needs this conversation's " +
					"context. Run independent tasks with parallel rather than one subagent after another. Subagents have no " +
					"orchestration tools: they cannot start subagents, parallel runs or swarms, so fan out from here and never " +
					"ask a subagent to. A subagent's answer comes back to you on its own (the call's result, or a report in the " +
					"background); send a message that needs no answer (an FYI) with expectReply: false. Subagents that " +
					"change files at the same time need isolation worktree (or sandbox[:kind], for work that needs its own " +
					"machine: installs, services, long builds, or untrusted code). Each subagent runs at its own thinking level " +
					"(the agent's, shown above, else yours; never below medium): set thinking per task when the agent's level " +
					"does not fit it, medium for lookups and mechanical edits, high for design, debugging and reviews, xhigh " +
					"only for the hardest reasoning.",
			),
		],
	});
	// Task definitions every conversation needs, also subagents sending to background subagents.
	const tasks = defineExtension({ name: "pi-durable-tasks", tasks: [Anchor, Reporter, AgyBackground] });
	return { orchestration, tasks, spawn };
}


/**
 * When the session closes, idle background subagents' sandboxes go, after their work comes back: their answers were
 * reported, and a VM nobody is using would only wait for the reaper. One still at work keeps its sandbox, since its run
 * resumes on the next open; one already wrapped up is skipped. All at once, within one overall bound. Returns a line for
 * each sandbox it could not remove, naming it.
 */
export async function closeBackgroundSandboxes(
	harness: Harness,
	sandboxes: Sandboxes,
	conversations: readonly ConversationId[],
	context: Context,
): Promise<string[]> {
	const work: { name: string; conversationId: ConversationId; identity: IdentityState }[] = [];
	for (const id of conversations) {
		const background = await harness.snapshot(Background, id, context);
		for (const [name, agent] of Object.entries(background?.agents ?? {})) {
			if (agent.conversationId === undefined) continue;
			const identity = await harness.snapshot(Identity, agent.conversationId, context);
			if (identity?.sandbox === undefined || identity.wrappedUp === true) continue;
			if ((await harness.snapshot(LiveDoc, agent.conversationId, context))?.run !== undefined) continue;
			work.push({ name, conversationId: agent.conversationId, identity });
		}
	}
	const problems: string[] = [];
	const where = (identity: IdentityState) =>
		identity.sandbox!.worktreeOf === undefined
			? `sandbox ${identity.sandbox!.name}`
			: `worktree ${identity.sandbox!.workdir} in sandbox ${identity.sandbox!.name}`;
	const finished = new Set<ConversationId>();
	const all = Promise.all(
		work.map(async ({ name, conversationId, identity }) => {
			const summary = await sandboxes.bringBack(identity.sandbox!, { remove: true });
			finished.add(conversationId);
			if (summary.removed) {
				await harness.commit(async (tx) => {
					(await tx.doc(Identity, conversationId)).wrappedUp = true;
				}, context);
			} else problems.push(`The ${where(identity)} of background subagent ${name} was kept: ${summary.text}`);
		}),
	);
	await Promise.race([all, new Promise((resolve) => void setTimeout(resolve, CLOSE_WAIT_MS).unref())]);
	for (const { name, conversationId, identity } of work) {
		if (!finished.has(conversationId)) {
			problems.push(`The ${where(identity)} of background subagent ${name} did not answer; remove it with sbx rm ${identity.sandbox!.name}.`);
		}
	}
	return problems;
}

/** How long closing the session waits, in all, for background sandboxes to be wrapped up. */
const CLOSE_WAIT_MS = 60_000;

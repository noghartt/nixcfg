import type { ConversationId, EntryId, JsonObject, TaskId } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import type { ResolvedProfile } from "./profiles.ts";
import type { ScheduleSpec } from "./schedule-spec.ts";

/** Where a subagent works when it is isolated: its own git worktree and branch, cut from `base`. */
export type WorktreeInfo = { path: string; branch: string; base: string };

/**
 * An sbx sandbox a conversation's tools run in (`src/sandbox.ts`). Found again by `name` on `provider` (a provider id from
 * the sbx config), so a reopened session reattaches to it.
 */
export type SandboxRef = {
	name: string;
	provider: string;
	kind: string;
	/** Absolute home directory on the sandbox. */
	home: string;
	/** Absolute path of the checkout on the sandbox; absent without one. */
	workdir?: string;
	/** The local repository it was seeded from: local paths below it map into `workdir`, and pulls land in it. */
	localRoot?: string;
	/** The commit it was seeded at. */
	base?: string;
	/** The branch the agent works on there. */
	branch?: string;
	/** Whose it is: the whole session's, a subagent's (pulled back when it answers), or one the user attached by name. */
	purpose: "session" | "subagent";
	/** Kept after its work is pulled back. */
	keep?: boolean;
	/**
	 * A git worktree inside another conversation's sandbox (a subagent of a sandboxed session): the main checkout it
	 * belongs to there. The sandbox is not this conversation's to remove; its branch stays in that checkout.
	 */
	worktreeOf?: string;
};

/**
 * Who a conversation is, written by the commit that creates it. Absent for main and for branches (forks start from the
 * initial value, so a branch of a subagent is not that subagent).
 */
export type IdentityState = {
	name?: string;
	/** The agent (persona) it runs as; named before profiles meant capability sets, so stored sessions still read. */
	profile?: string;
	/** The conversation that started it. */
	parent?: number;
	background?: boolean;
	worktree?: WorktreeInfo;
	/** Notes from making its workspace (uncommitted local changes left behind, a kind not honoured), for its result. */
	warnings?: string[];
	/** A background subagent stopped for good (conversations stop, /stop): its reporter wraps up its sandbox. */
	stopped?: boolean;
	/** Its sandbox (or worktree in one) was wrapped up and removed; nothing is left to clean up. */
	wrappedUp?: boolean;
	/** Its own sandbox (isolation `sandbox[:kind]`): its tools run there. */
	sandbox?: SandboxRef;
	/** A swarm member: it talks through the board, and its answers go nowhere. */
	swarm?: boolean;
};

/**
 * A subagent whose answer goes to the conversation that started it: its turn ending is that answer, so it cannot end its
 * turn to wait for a report. Not a swarm member (its answers go nowhere; it waits on the board), nor main or a branch.
 */
export function answersToParent(identity: IdentityState | undefined): identity is IdentityState & { parent: number } {
	return identity?.parent !== undefined && identity.swarm !== true;
}

export const Identity = defineDoc<IdentityState>({
	kind: "pi-durable.identity",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

export type BackgroundAgent = {
	/** Its conversation; absent for an Antigravity agent's run (`agy`), which has none. */
	conversationId?: ConversationId;
	/** Its agent's name (see IdentityState.profile). */
	profile?: string;
	/** The tool call that created it, so a rerun after a crash finds it instead of starting another. */
	createdBy: TaskId;
	/** Answers already reported back: several messages can end in one answer, reported once. */
	reported: EntryId[];
	agy?: BackgroundAgy;
};

/**
 * A background subagent of an agent with `runner: antigravity`: one agy run, a background task of the conversation
 * (`src/agy-background.ts`) that reports agy's answer as a background subagent's is reported. No conversation, so it
 * takes no messages.
 */
export type BackgroundAgy = {
	task: TaskId;
	model: string;
	worktree?: WorktreeInfo;
	/**
	 * Set in the commit that reports its end (answered, failed, stopped). Until then the conversation counts it as
	 * background work at it (`backgroundBusy`): documents are all a goal check or the queue can read.
	 */
	ended?: boolean;
};

export type WatcherRecord = { taskId: TaskId; name: string; kind: string; description: string };

/** A conversation's background subagents (by name) and watchers (by task ID). Forks start without them. */
export type BackgroundState = {
	agents: Record<string, BackgroundAgent>;
	watchers: Record<string, WatcherRecord>;
};

export const Background = defineDoc<BackgroundState>({
	kind: "pi-durable.background",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ agents: {}, watchers: {} }),
	checkpointWhen: () => false,
});

/**
 * Which sandbox a conversation's tools run in, when it has its own. Unlike Identity, forks keep it, so a /tree branch
 * of a sandbox subagent keeps working where the subagent did instead of falling back to the session or this machine.
 */
export type SandboxBindingState = { ref?: SandboxRef };

export const SandboxBinding = defineDoc<SandboxBindingState>({
	kind: "pi-durable.sandbox-binding",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({}),
	checkpointWhen: () => false,
});

/** The whole session's sandbox (`--sandbox`, `/sandbox`): every conversation without its own runs its tools there. */
export type SessionSandboxState = {
	ref?: SandboxRef;
	/**
	 * A sandbox being made or attached. While set (also after a crash cut it short) or after it `failed`, tools refuse to
	 * run rather than run on this machine, and prompts are not sent.
	 */
	pending?: { name: string; kind?: string; since: number };
	failed?: string;
};

export const SessionSandbox = defineDoc<SessionSandboxState>({
	kind: "pi-durable.sandbox",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => false,
});

/**
 * A conversation's capability profile (`src/profiles.ts`), resolved when it was set: a subagent's at its spawn, the
 * main session's by `/profiles use` or `--profile`. A snapshot, so `/reload` and edits to profile files reach only new
 * conversations, and a replay sees what the run saw. Absent `current` is the session's `main` profile as it is now
 * (the built-in, or a `main` file replacing it). `next` is a switch asked for mid-turn, applied when the run ends
 * (`src/capabilities.ts`). Rewindable like Durable's `pi.agent`, whose `tools` filter follows it: a fork (a /tree branch)
 * starts with the profile as of its fork point, as its tools filter does.
 */
export type ProfileState = { current?: ResolvedProfile; next?: ResolvedProfile };

export const ProfileDoc = defineDoc<ProfileState>({
	// Not `pi-durable.profile`: that kind was a latest-only document in builds before forks followed the fork point, and
	// Durable refuses to read a kind with other history semantics than it was stored with.
	kind: "pi-durable.capability-profile",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({}),
	// Small, and written rarely: a full base each time keeps rewinding cheap.
	checkpointWhen: () => true,
});

/** The entry a profile switch writes: the transcript and /tree show it, and the model reads that its tools changed. */
export const PROFILE_KIND = "pi-durable.profile";
export type ProfileSwitchData = { from: string; to: string; text: string };

/** Labels on entries, by entry ID, for the whole session: the tree shows them and references find entries by them. */
export type LabelsState = { labels: Record<string, string> };

export const Labels = defineDoc<LabelsState>({
	kind: "pi-durable.labels",
	version: 1,
	scope: "session",
	initial: () => ({ labels: {} }),
	checkpointWhen: () => false,
});

/**
 * An Antigravity member: no conversation, but one agy conversation continued across runs. A post that mentions it is
 * queued, and a run (a `pi-durable.swarm-agy` task) gives agy every post it has not seen and posts agy's answer.
 */
export type SwarmAgyMember = {
	model: string;
	cwd: string;
	allowWrites: boolean;
	/** The profile's instructions, as they were when it joined. */
	instructions?: string;
	/** agy's conversation ID, once the first run started it. */
	conversation?: string;
	/** The live run; absent while it waits on the board. */
	run?: TaskId;
	/** Posts that mention it and that no run has answered yet. */
	queue: number[];
};

export type SwarmMember = {
	/** Absent for an Antigravity member, which has none. */
	conversationId?: ConversationId;
	agy?: SwarmAgyMember;
	profile: string;
	/** The `swarm add` call that made it, so a rerun after a crash finds it. */
	createdBy: TaskId;
	/** The newest post it has read (or was woken with). */
	lastRead: number;
	worktree?: WorktreeInfo;
	/** Its git worktree inside the session's sandbox, in a sandboxed session. */
	sandboxWorktree?: WorktreeInfo & { sandbox: string };
	killed?: boolean;
};

export type SwarmPost = {
	seq: number;
	from: string;
	text: string;
	time: number;
	/** The `post_message` call (or Antigravity run) that wrote it, so a rerun does not post twice. */
	by?: TaskId;
	/** Which of its run's rounds an Antigravity member's post answers. */
	round?: number;
};

export type SwarmThread = { title: string; members: string[] };

/**
 * The session's swarm: its coordinator, members by name, and the board, an append-only list of numbered posts. One swarm
 * per session at a time; `/swarm` starts it and `/swarm end` (or the coordinator's `[done]` post) ends it.
 */
export type SwarmState = {
	active: boolean;
	done: boolean;
	coordinator?: ConversationId;
	task?: string;
	title?: string;
	goal?: string;
	threads: SwarmThread[];
	members: Record<string, SwarmMember>;
	posts: SwarmPost[];
	next: number;
	monitor?: TaskId;
	started?: number;
	/** The newest post the coordinator has read (or was woken with). */
	coordinatorRead?: number;
};

export const Swarm = defineDoc<SwarmState>({
	kind: "pi-durable.swarm",
	version: 1,
	scope: "session",
	initial: () => ({ active: false, done: false, threads: [], members: {}, posts: [], next: 1 }),
	// Every post is a delta; a full base now and then keeps replay short.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
});

/** Entry kinds of inputs that did not come from the user; the model sees their content as a user message. */
export const REPORT_KIND = "pi-durable.report";
export const MESSAGE_KIND = "pi-durable.message";

/** What the TUI shows for a report or message input. */
export type NoteData = { from: string; text: string; conversationId?: number; session?: string };

/** A /goal input: the directive that starts work on a goal, or a continuation carrying the evaluator's reason. */
export const GOAL_KIND = "pi-durable.goal";
/** A goal's ending (achieved, impossible) or pause, recorded in the transcript; not an input. */
export const GOAL_RESULT_KIND = "pi-durable.goal-result";

/** What the TUI shows for a goal input or result: a title line, and the text it expands to. */
export type GoalNoteData = { title: string; text: string; condition?: string };

export type GoalStatus = "active" | "paused" | "achieved" | "impossible" | "cleared";
export type GoalVerdict = "met" | "not_met" | "impossible";

/**
 * A conversation's goal (/goal, `src/goals.ts`): a completion condition an evaluator checks after every run that
 * answered, sending the agent back to work until it holds. Ended goals stay as the last one until another is set.
 */
export type GoalState = {
	/** Which goal this is (its set time); a verdict for a goal since replaced or cleared is dropped. */
	id?: number;
	condition?: string;
	status?: GoalStatus;
	/** When it was set, or when a reopen resumed it (the counters restart then). */
	setAt?: number;
	/** Runs evaluated since `setAt`. */
	turns: number;
	/** Evaluated runs in a row that used no tools; the stall guard pauses the goal at `STALL_RUNS`. */
	streak: number;
	/** The conversation's total spend when it was set, so status shows the spend since. */
	costBaseline: number;
	/** The evaluator's spend on this goal; also added to the conversation's `pi.usage`. */
	evaluatorCost: number;
	verdict?: GoalVerdict;
	reason?: string;
	/** Evaluator replies in a row that could not be read as a verdict; at `UNREADABLE_RUNS` the goal pauses. */
	unreadable?: number;
	/** Why it is paused (an evaluator error, the stall guard, a limit), for the notice. */
	paused?: string;
	/**
	 * `turns` and the conversation's total spend when the optional limits (`PI_DURABLE_GOAL_MAX_TURNS` and `_COST`)
	 * started counting: when the goal was set, reopened, or resumed after a pause. Absent: 0 and `costBaseline`.
	 */
	limitTurns?: number;
	limitCost?: number;
	/** When it ended (achieved, impossible, cleared). */
	endedAt?: number;
};

export const Goal = defineDoc<GoalState>({
	kind: "pi-durable.goal",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ turns: 0, streak: 0, costBaseline: 0, evaluatorCost: 0 }),
	checkpointWhen: () => false,
});

/**
 * One /queue message: what the user typed, for display, and what is sent (skills, templates, references expanded). A
 * schedule's fire (`src/schedules.ts`) names its schedule, so the next fire is skipped while this one waits, and carries
 * the entry its input is placed as (its card).
 */
export type QueuedItem = {
	id: number;
	text: string;
	content: string;
	added: number;
	schedule?: string;
	entry?: { kind: string; data: JsonObject };
};

/** A conversation's queued prompts (/queue): each runs as its own prompt once the conversation has finished everything. */
export type QueueState = { items: QueuedItem[]; next: number };

export const Queue = defineDoc<QueueState>({
	kind: "pi-durable.queue",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: [], next: 1 }),
	checkpointWhen: () => false,
});

/** A schedule's fire, placed as an input (`src/schedules.ts`): the card shows the title and the prompt as written. */
export const SCHEDULE_KIND = "pi-durable.schedule";
export type ScheduleNoteData = { title: string; text: string; schedule: string };

export type ScheduleStatus = "active" | "done" | "expired" | "cancelled" | "failed";

/** One schedule: a prompt submitted to its conversation at a time or on a recurrence, by its background task. */
export type ScheduleRecord = {
	/** `s1`, `s2`, ... within its conversation. */
	id: string;
	name: string;
	/** As written; expanded (skills, templates, references) at each fire. */
	prompt: string;
	spec: ScheduleSpec;
	/** How it is shown: `every 30m`, `at 18:00`, `cron 0 9 * * 1-5`. */
	text: string;
	taskId: TaskId;
	createdAt: number;
	by: "user" | "model";
	/** The tool call that made it, so a rerun after a crash finds it instead of making another. */
	call?: TaskId;
	maxRuns?: number;
	until?: number;
	/** Recurring ones end here (`until`, else seven days after they were made). */
	expiresAt?: number;
	/** When it fires next; absent once it ended. */
	next?: number;
	/** Wakes so far (request IDs count them); fires sent or queued; skipped (the previous still queued); failed to expand. */
	fires: number;
	runs: number;
	skipped: number;
	failed: number;
	status: ScheduleStatus;
	lastFire?: number;
	lastError?: string;
	endedAt?: number;
	/** Why it ended, for the list. */
	ended?: string;
};

/** A conversation's schedules by ID, the newest ended ones kept for the list. Forks start without them. */
export type SchedulesState = { schedules: Record<string, ScheduleRecord>; next: number };

export const Schedules = defineDoc<SchedulesState>({
	kind: "pi-durable.schedules",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ schedules: {}, next: 1 }),
	// Every fire is a delta; a full base now and then keeps replay short.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

/**
 * What a user hook (`hooks.json`, `src/hooks.ts`) put into a conversation: the context a SessionStart hook printed (an
 * entry the model reads as a user message, written once, so it stays cached), or a note with no model message (a Stop
 * hook that kept blocking was let go).
 */
export const HOOK_KIND = "pi-durable.hook";
export type HookNoteData = { event: string; title: string; text: string };

/**
 * A conversation's Stop (or SubagentStop) hook loop: the answer the hooks last blocked, how many answers in a row they
 * blocked up to it, and a digest of the continuation they sent, so the next answer can tell whether its run was that
 * continuation's (`stop_hook_active`, and the cap on continuations in a row). Forks start without it.
 */
export type HookLoopState = { stop?: { answer: number; count: number; text: string } };

export const HookLoop = defineDoc<HookLoopState>({
	kind: "pi-durable.hook-loop",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

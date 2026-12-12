import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import { defineTask, type JsonObject, type TaskId, type TaskRuntime, UsageDoc } from "@earendil-works/pi-durable";
import { AGY_SUBAGENT_TOOL, type AgyProcess, type AgySink, agyResultText, execAgy, stopOrphanedAgy, toUsage } from "./antigravity.ts";
import { addUsage } from "./goals.ts";
import { Background, REPORT_KIND, type WorktreeInfo } from "./state.ts";
import { summarizeWorktree } from "./worktrees.ts";

/** A background subagent of an agent with `runner: antigravity`: what its one agy run needs and how reports name it. */
export type AgyBackgroundInput = {
	/** Its name among the conversation's background subagents. */
	name: string;
	/** Its agent's name. */
	agent: string;
	model: string;
	/** What agy is asked: the agent's body, the worktree note, the task. */
	prompt: string;
	cwd: string;
	allowWrites: boolean;
	worktree?: WorktreeInfo;
};

type AgyBackgroundState = { phase: "run" } | { phase: "report"; report: string; usage?: JsonObject };
type Runtime = TaskRuntime<AgyBackgroundInput, AgyBackgroundState, null, object>;
/** agy's text, whether it failed, and its tokens, memoized as soon as agy ends, so a restart before the report still reports it. */
type AgyResult = { text: string; failed: boolean; usage?: JsonObject };

/** The newest finished step of each live run in this process, for the agents panel. */
const progress = new Map<TaskId, string>();

/** What a live background agy run did last (its newest finished step), while this process runs it. */
export function agyProgress(task: TaskId): string | undefined {
	return progress.get(task);
}

const tag = (input: AgyBackgroundInput) => `subagent ${input.name} (agent ${input.agent}, Antigravity)`;

/** Its report: a head line in a background subagent's wording, agy's text, then where its work is. */
function reportText(head: string, text: string | undefined, workspace: string | undefined): string {
	return [`${head}${text === undefined ? "" : `\n${text}`}`, workspace].filter(Boolean).join("\n\n");
}

async function finished(input: AgyBackgroundInput, result: AgyResult): Promise<string> {
	// Done: a worktree that changed nothing goes, as after a foreground run.
	const workspace = input.worktree === undefined ? undefined : await summarizeWorktree(input.worktree, true);
	return reportText(`[${tag(input)} ${result.failed ? "failed" : "answered"}]`, result.text, workspace);
}

async function stopped(input: AgyBackgroundInput, why: string): Promise<string> {
	// Cut short: a worktree with anything agy left there stays for the parent to look at; an empty one goes, as after an
	// answer, since nothing in it is worth a look.
	const workspace = input.worktree === undefined ? undefined : await summarizeWorktree(input.worktree, true);
	return reportText(`[${tag(input)} ${why}]`, undefined, workspace);
}

/** The agy a run started (`execAgy`'s `onSpawn`), memoized so a reopen after a crash can stop what still runs. */
const PROCESS_MEMO = "process";

/**
 * Report to the conversation as a background subagent's answer is (a follow-up input with a `pi-durable.report` entry,
 * kept through Esc), mark the run ended and end the task, all in one commit: nothing counts it as background work once
 * its report is in. The request ID keeps a rerun from reporting twice. agy's tokens go to the conversation's `pi.usage`
 * under the tool a foreground run is a nested call of, where Durable records that call's.
 */
async function deliver(
	runtime: Runtime,
	input: AgyBackgroundInput,
	report: string,
	usage: JsonObject | undefined,
	aborted: boolean,
	context: Context,
): Promise<void> {
	const handle = await runtime.conversation(runtime.conversationId, context);
	await runtime.commit(async (tx) => {
		if (usage !== undefined) {
			const tools = (await tx.doc(UsageDoc, runtime.conversationId)).tools as Record<string, unknown>;
			// Summed on a plain copy and stored whole: nested objects added to a draft are not drafts themselves.
			const total = JSON.parse(JSON.stringify(tools[AGY_SUBAGENT_TOOL] ?? {})) as Record<string, unknown>;
			addUsage(total, usage);
			tools[AGY_SUBAGENT_TOOL] = total;
		}
		await handle?.submit(tx, {
			type: "input",
			content: report,
			whenBusy: "followUp",
			// Another agent's answer: Esc must not drop it.
			onAbort: "keep",
			requestId: `agy-report:${runtime.taskId}`,
			entry: { kind: REPORT_KIND, data: { from: `subagent ${input.name}`, text: report } },
		});
		const record = (await tx.doc(Background, runtime.conversationId)).agents[input.name];
		if (record?.agy?.task === runtime.taskId) record.agy.ended = true;
		return { status: "terminal", outcome: aborted ? { status: "aborted" } : { status: "completed", result: null } };
	}, context);
}

/**
 * One agy run of a background Antigravity subagent, a background task of the conversation that started it, so its Esc
 * and idle waits skip it. agy runs once: a memo marks it started before it starts, and a rerun that finds the mark but
 * no result (pi-durable closed or crashed while agy ran) reports it stopped instead of running agy again, as `watch`
 * does with a command cut off by a restart. A close signalled agy's process group; a crash did not, so the rerun first
 * stops the group the memoized pid leads if it is still there: "stopped" is true when it is reported. A stop
 * (`conversations stop`, `/stop`) aborts the task: agy's group is killed through the invocation's signal and the abort
 * handler reports where its work is.
 */
export const AgyBackground = defineTask<AgyBackgroundInput, AgyBackgroundState, null>({
	name: "pi-durable.agy-background",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (task, runtime, context) => {
			const { input } = task;
			const next = async (report: string, usage?: JsonObject) =>
				runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "report", report, ...(usage === undefined ? {} : { usage }) } }),
					context,
				);
			const memoized = await runtime.memo<AgyResult>("result", context);
			if (memoized !== undefined) return next(await finished(input, memoized), memoized.usage);
			if ((await runtime.memo<boolean>("started", context)) === true) {
				await stopOrphanedAgy(await runtime.memo<AgyProcess>(PROCESS_MEMO, context));
				return next(await stopped(input, "stopped: pi-durable closed while agy ran, and it was not started again"));
			}
			await runtime.memo("started", true, context);
			let result: AgyResult;
			const sink: AgySink = {
				output: (line: string) => void progress.set(runtime.taskId, line.trim()),
				details: async () => {},
			};
			try {
				const run = { task: input.prompt, model: input.model, cwd: input.cwd, allowWrites: input.allowWrites };
				const outcome = await execAgy(run, sink, withAbortSignal(runtime.signal, context), (agy) =>
					runtime.memo(PROCESS_MEMO, agy, context),
				);
				const usage = toUsage(outcome.details.tokens);
				result = {
					text: agyResultText(run, outcome),
					failed: outcome.failed,
					...(usage === undefined ? {} : { usage: JSON.parse(JSON.stringify(usage)) as JsonObject }),
				};
			} catch (error) {
				// Stopped (the abort handler reports) or pi-durable closing (the next open reports).
				if (runtime.signal.aborted) return;
				result = { text: error instanceof Error ? error.message : String(error), failed: true };
			} finally {
				progress.delete(runtime.taskId);
			}
			const kept = await runtime.memo("result", result, context);
			await next(await finished(input, kept), kept.usage);
		},
		report: (task, runtime, context) =>
			deliver(runtime, task.input, task.state.checkpoint.report, task.state.checkpoint.usage, false, context),
	},
	abort: async (task, runtime, context) => {
		const { input } = task;
		const checkpoint = task.state.checkpoint;
		// An answer that came before the stop is still the answer.
		const memoized = checkpoint.phase === "report" ? undefined : await runtime.memo<AgyResult>("result", context);
		// Stopped after a crash, before the reopened run phase could stop what was left of agy: this stop does it, before its
		// worktree is looked at. Otherwise the run phase's signal already stopped agy, and its group is gone.
		if (checkpoint.phase === "run" && memoized === undefined) await stopOrphanedAgy(await runtime.memo<AgyProcess>(PROCESS_MEMO, context));
		const report =
			checkpoint.phase === "report"
				? checkpoint.report
				: memoized !== undefined
					? await finished(input, memoized)
					: await stopped(input, (await runtime.memo<boolean>("started", context)) === true ? "stopped" : "stopped before agy started");
		const usage = checkpoint.phase === "report" ? checkpoint.usage : memoized?.usage;
		await deliver(runtime, input, report, usage, true, context);
	},
});

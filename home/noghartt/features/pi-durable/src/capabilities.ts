import type { Context } from "@earendil-works/chord/context";
import {
	AgentDoc,
	type ConversationId,
	type DocumentReader,
	defineExtension,
	defineTask,
	type Extension,
	GenerationTask,
	hook,
	hookTask,
	LiveDoc,
	type RegistryReader,
	type SubmissionDraft,
	type TaskId,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-durable";
import {
	allowsTool,
	deniedTools,
	MAIN_PROFILE,
	type Profiles,
	type ResolvedProfile,
	toolsOnlyOwners,
	UNRESTRICTED,
} from "./profiles.ts";
import { PROFILE_KIND, ProfileDoc, type ProfileSwitchData } from "./state.ts";

/**
 * How profiles reach Durable: a conversation's `tools` filter leaves out what its profile denies (recomputed as MCP
 * servers come and go), a `beforeTool` hook refuses what slips past it (a server that connected a moment ago, a code
 * mode script's nested call), and a switch asked for mid-turn waits for the run's end (`afterRun`), so a turn never
 * changes capabilities halfway. Skills and commands are filtered where they are used (`src/prompt.ts`, the controller).
 */

/** The open session's registry and profiles, for the hooks and the switch task: task and hook code is module-level. */
const holder: { registry?: RegistryReader; profiles?: Profiles } = {};

/**
 * The profile of a conversation that never had one set: the session's `main` as it is now, the built-in (everything)
 * or a `main` file replacing it. Main, `--agent`'s base, and what a subagent of such a conversation inherits.
 */
export function defaultProfile(): ResolvedProfile {
	const profiles = holder.profiles;
	if (profiles === undefined || !profiles.has(MAIN_PROFILE)) return UNRESTRICTED;
	return profiles.resolve(MAIN_PROFILE);
}

export async function profileOf(read: DocumentReader, id: ConversationId, context: Context): Promise<ResolvedProfile> {
	return (await read.snapshot(ProfileDoc, id, context))?.current ?? defaultProfile();
}

/** The tool names a profile leaves out of what is installed now; empty without a registry. */
export function deniedNow(profile: ResolvedProfile, registry: RegistryReader | undefined): string[] {
	return registry === undefined ? [] : deniedTools(profile, registry.snapshot().tools());
}

/** Set a conversation's `tools` filter to `denied`; nothing else in pi-durable writes it. Returns whether it changed. */
export async function setToolFilter(tx: Tx, id: ConversationId, denied: readonly string[]): Promise<boolean> {
	const agent = await tx.doc(AgentDoc, id);
	const before = JSON.stringify(agent.tools ?? null);
	const after = JSON.stringify(denied.length === 0 ? null : { remove: denied });
	if (before === after) return false;
	if (denied.length === 0) delete agent.tools;
	else agent.tools = { remove: [...denied] };
	return true;
}

/** The filter a conversation's `tools` should hold now, and whether it holds it. */
export function filterCurrent(stored: unknown, denied: readonly string[]): boolean {
	return JSON.stringify(stored ?? null) === JSON.stringify(denied.length === 0 ? null : { remove: denied });
}

/**
 * Before profiles the messaging tool was `agents`, and a subagent whose profile listed its tools stored that list as a
 * fixed `modelTools`, naming it: such a subagent, resumed, is offered `conversations` in its place. Returns whether it
 * changed anything.
 */
export async function migrateOldTools(tx: Tx, id: ConversationId): Promise<boolean> {
	const agent = await tx.doc(AgentDoc, id);
	const fixed = agent.modelTools;
	if (!Array.isArray(fixed) || !fixed.includes("agents")) return false;
	agent.modelTools = [...new Set(fixed.map((name) => (name === "agents" ? "conversations" : name)))];
	return true;
}

/** Whether a stored `modelTools` still names the old `agents` tool. */
export function hasOldTools(stored: unknown): boolean {
	return Array.isArray(stored) && stored.includes("agents");
}

/** The passive entry a switch writes. Its user message tells the model, which otherwise only sees its tools change. */
function switchEntry(from: ResolvedProfile, to: ResolvedProfile, now: number): SubmissionDraft {
	const text =
		`[profile switched from ${from.name} to ${to.name}: skills, MCP tools, commands and tools follow ${to.name} from ` +
		"here on; tools you had before may be gone]";
	const data: ProfileSwitchData = { from: from.name, to: to.name, text };
	return {
		type: "write",
		entry: { kind: PROFILE_KIND, data, model: [{ role: "user", content: text, timestamp: now }] },
	};
}

/**
 * Make `profile` a conversation's profile in this commit: its document, its `tools` filter, and the entry that marks
 * the switch. `submit` is the conversation's own (a host or task handle), called first, before any table write.
 */
export async function applyProfile(
	tx: Tx,
	id: ConversationId,
	profile: ResolvedProfile,
	submit: (tx: Tx, draft: SubmissionDraft) => Promise<unknown>,
	now: number,
): Promise<void> {
	const doc = await tx.doc(ProfileDoc, id);
	const from = doc.current ?? defaultProfile();
	if (JSON.stringify(from) !== JSON.stringify(profile)) await submit(tx, switchEntry(from, profile, now));
	doc.current = profile;
	delete doc.next;
	await setToolFilter(tx, id, deniedNow(profile, holder.registry));
}

type SwitchInput = { conversationId: number };

/** Applies a switch asked for mid-turn, as an `afterRun` task: the run is held, so the next one starts with it. */
export const ProfileSwitch = defineTask<SwitchInput, { phase: "apply" }, null>({
	name: "pi-durable.profile-switch",
	version: 1,
	initial: () => ({ phase: "apply" }),
	phases: {
		apply: async (task, runtime, context) => {
			const id = task.input.conversationId as ConversationId;
			const handle = await runtime.conversation(id, context);
			await runtime.commit(async (tx) => {
				const next = (await tx.doc(ProfileDoc, id)).next;
				if (next !== undefined && handle !== undefined) {
					await applyProfile(tx, id, next, (inner, draft) => handle.submit(inner, draft), runtime.now());
				}
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** The tool a nested call's caller is running: its slot in the conversation's live state, model-issued or nested. */
async function callerName(read: DocumentReader, id: ConversationId, parent: TaskId, context: Context): Promise<string | undefined> {
	const live = await read.snapshot(LiveDoc, id, context);
	return (
		live?.tools?.find((slot) => slot.taskId === parent)?.name ??
		live?.nestedTools?.find((slot) => slot.taskId === parent)?.name
	);
}

/**
 * Selected everywhere: the switch task, the `afterRun` hook that applies a switch waiting for the run's end, and the
 * hook that refuses a call the profile does not allow: a model's, and a nested one (a code mode script's, a tool's), so
 * a tool installed a moment ago (a server that just connected, `sandbox_run` after `/sandbox`) is refused before the
 * filter catches up. A tools-only tool (a subagent's agy run, code mode's internals) runs only under the tool that owns it, whatever the
 * profile: from a code mode script it could write without the approval `antigravity` asks for.
 */
export function createCapabilities(registry: RegistryReader, profiles?: Profiles): Extension {
	holder.registry = registry;
	holder.profiles = profiles;
	return defineExtension({
		name: "pi-durable-capabilities",
		tasks: [ProfileSwitch],
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					const found = registry
						.snapshot()
						.tools()
						.find((candidate) => candidate.tool.name === call.name);
					if (found === undefined) return undefined;
					const callers = found.tool.callers;
					const owners = toolsOnlyOwners(call.name);
					if (callers !== undefined && !callers.includes("model") && owners !== undefined) {
						const caller =
							call.parent === undefined
								? undefined
								: await callerName(api, api.conversationId, call.parent.taskId, context);
						if (caller !== undefined && owners.includes(caller)) return undefined;
						return { block: `${call.name} is called only by ${owners.join(" or ")}, not by ${caller ?? "this caller"}.` };
					}
					const profile = await profileOf(api, api.conversationId, context);
					if (profile.layers.length === 0) return undefined;
					// MCP tools by their server's rules; every other call, nested ones too, by the tools rule.
					if (allowsTool(profile, found.tool, found.extension.name)) return undefined;
					return { block: `${call.name} is not in this conversation's profile (${profile.name}).` };
				},
			}),
			// Always selected, though it makes every run that answers take an after-run step: Durable resolves a run's
			// hooks before its last request, so one installed only once a switch waits is too late for that run.
			hook(GenerationTask, {
				afterRun: async (_run, api, context) => {
					const next = (await api.snapshot(ProfileDoc, api.conversationId, context))?.next;
					if (next === undefined) return undefined;
					return { tasks: [hookTask(ProfileSwitch, { conversationId: api.conversationId })] };
				},
			}),
		],
	});
}

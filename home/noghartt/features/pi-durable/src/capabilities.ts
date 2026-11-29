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
	type RegistryReader,
	type SubmissionDraft,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-durable";
import { allowsTool, deniedTools, MCP_TOOLS, type ResolvedProfile, UNRESTRICTED } from "./profiles.ts";
import { PROFILE_KIND, ProfileDoc, type ProfileSwitchData } from "./state.ts";

/**
 * How profiles reach Durable: a conversation's `tools` filter leaves out what its profile denies (recomputed as MCP
 * servers come and go), a `beforeTool` hook refuses what slips past it (a server that connected a moment ago, a code
 * mode script's nested call), and a switch asked for mid-turn waits for the run's end (`afterRun`), so a turn never
 * changes capabilities halfway. Skills and commands are filtered where they are used (`src/prompt.ts`, the controller).
 */

/** The open session's registry, for the hook and the switch task: task and hook code is module-level. */
const registryHolder: { current?: RegistryReader } = {};

export async function profileOf(read: DocumentReader, id: ConversationId, context: Context): Promise<ResolvedProfile> {
	return (await read.snapshot(ProfileDoc, id, context))?.current ?? UNRESTRICTED;
}

/** The tool names a profile leaves out of what is installed now; empty without a registry. */
export function deniedNow(profile: ResolvedProfile, registry: RegistryReader | undefined): string[] {
	return registry === undefined ? [] : deniedTools(profile, registry.snapshot().tools());
}

/** Set a conversation's `tools` filter to `denied`; nothing else in pi-durable writes it. Returns whether it changed. */
export async function setToolFilter(tx: Tx, id: ConversationId, denied: readonly string[]): Promise<boolean> {
	const agent = await tx.doc(AgentDoc, id);
	const before = JSON.stringify(agent.tools ?? null);
	if (denied.length === 0) delete agent.tools;
	else agent.tools = { remove: [...denied] };
	return JSON.stringify(agent.tools ?? null) !== before;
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
	const from = doc.current ?? UNRESTRICTED;
	if (JSON.stringify(from) !== JSON.stringify(profile)) await submit(tx, switchEntry(from, profile, now));
	doc.current = profile;
	delete doc.next;
	await setToolFilter(tx, id, deniedNow(profile, registryHolder.current));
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

/**
 * Selected everywhere: the switch task, and the hook that refuses a model's call (or a script's MCP call) its profile
 * does not allow. Tools other tools call (parallel's subagents, a subagent's agy run) pass: the call that made them was
 * already allowed.
 */
export function createCapabilities(registry: RegistryReader): Extension {
	registryHolder.current = registry;
	return defineExtension({
		name: "pi-durable-capabilities",
		tasks: [ProfileSwitch],
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					const profile = await profileOf(api, api.conversationId, context);
					if (profile.layers.length === 0) return undefined;
					const found = registry
						.snapshot()
						.tools()
						.find((candidate) => candidate.tool.name === call.name);
					if (found === undefined) return undefined;
					const mcp = MCP_TOOLS.has(call.name) || found.extension.name.startsWith("mcp:");
					if (call.parent !== undefined && !mcp) return undefined;
					if (allowsTool(profile, found.tool, found.extension.name)) return undefined;
					return { block: `${call.name} is not in this conversation's profile (${profile.name}).` };
				},
			}),
		],
	});
}

/**
 * Installed only while some conversation waits on a switch: an `afterRun` hook makes every run wait on its after-run
 * step, so it is not selected when nothing needs it.
 */
export const PROFILE_SWITCHING: Extension = defineExtension({
	name: "pi-durable-profile-switching",
	hooks: [
		hook(GenerationTask, {
			afterRun: async (_run, api, context) => {
				const next = (await api.snapshot(ProfileDoc, api.conversationId, context))?.next;
				if (next === undefined) return undefined;
				return { tasks: [hookTask(ProfileSwitch, { conversationId: api.conversationId })] };
			},
		}),
	],
});

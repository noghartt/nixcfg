import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	type AuthInteraction,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type ModelThinkingLevel,
	type UserMessage,
} from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type AgentChange,
	type AgentState,
	type Conversation,
	type ConversationId,
	type ConversationRecord,
	type ConversationView,
	type ConversationWatch,
	type ConversationWindow,
	type Cursor,
	type EntryId,
	type EntryRecord,
	Harness,
	LiveDoc,
	type LiveState,
	type ModelRef,
	ROOT_CONVERSATION_ID,
	type Submission,
	type TaskGraph,
	type TaskGraphWatch,
	type TaskId,
	UsageDoc,
	type UsageState,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CredentialSynchronizationError, ModelRuntime, type SessionEntry, type SessionTreeNode } from "#pi/index.js";
import {
	extraAccountNames,
	loginAccount,
	MAIN_ACCOUNT,
	openAccounts,
	POOLED_PROVIDER,
	recordLogin,
	removeAccount,
} from "./accounts.ts";
import { type LoginProvider, loadAccounts, type ProviderAccountsView } from "./accounts-view.ts";
import { agyProgress } from "./agy-background.ts";
import { createAntigravity } from "./antigravity.ts";
import { type BtwProgress, runBtw } from "./btw.ts";
import { createBtwTools } from "./btw-tools.ts";
import { inRex } from "./rex.ts";
import { Approvals } from "./approvals.ts";
import { captureReset, Checkpoints, pointsTree, REWIND_KIND, type RewindMode, type RewindTree, workingInCheckout } from "./checkpoints.ts";
import {
	configureHarnessHttp,
	createCodingRegistry,
	createHarnessSettings,
	ExecutionEnvs,
	findInitialAgentModel,
} from "./harness-setup.ts";
import {
	backgroundBusy,
	CLEAR_WORDS,
	clearGoal,
	createGoals,
	describeGoal,
	describeQueue,
	editQueue,
	drainIdle,
	enqueue,
	parseLimit,
	resumeGoal,
	runNext,
	setGoal,
} from "./goals.ts";
import { type Host, requireHarness } from "./host.ts";
import { Hooks, stripPromptContext } from "./hooks.ts";
import { readCodemodeSetting, SessionCodemode } from "./codemode.ts";
import { McpServers } from "./mcp.ts";
import { createMessaging, expandReferences, startInbox } from "./messaging.ts";
import { type ArtifactListing, type Artifacts, createArtifacts, readArtifactsConfig } from "./artifacts.ts";
import { createResearch } from "./research.ts";
import { agentProfile, Agents, switchedProfile } from "./agents.ts";
import {
	applyProfile,
	createCapabilities,
	defaultProfile,
	deniedNow,
	filterCurrent,
	hasOldTools,
	migrateOldTools,
	profileOf,
	setToolFilter,
} from "./capabilities.ts";
import { allowsCommand, allowsSkill, MAIN_PROFILE, Profiles, type ResolvedProfile } from "./profiles.ts";
import { PiResources } from "./resources.ts";
import {
	type LiveStatus,
	readMeta,
	removeSession,
	type SessionTarget,
	selectSession,
	writeMeta,
} from "./sessions.ts";
import {
	failStalePending,
	markSessionSandboxPending,
	needsPending,
	parseSandboxArgument,
	Sandboxes,
	sandboxTarget,
	sessionSandboxProblem,
	setSessionSandbox,
} from "./sandbox.ts";
import { createSandboxTools } from "./sandbox-tools.ts";
import { parseScheduleCommand } from "./schedule-spec.ts";
import { createdText, createSchedules, describeSchedules, scheduleStatus, staleSchedules } from "./schedules.ts";
import {
	Background,
	Goal,
	type GoalState,
	HOOK_KIND,
	Identity,
	Labels,
	ProfileDoc,
	Queue,
	type ScheduleRecord,
	Schedules,
	SessionSandbox,
} from "./state.ts";
import { defaultModelPerProvider, resolveCliModel } from "#pi/core/model-resolver.js";
import { compareProviders } from "#pi/core/preferred-providers.js";
import type { AuthSelectorProvider } from "#pi/modes/interactive/components/oauth-selector.js";
import { loadStatus, type StatusReport, usageSince } from "./status.ts";
import { closeBackgroundSandboxes, createOrchestration, finishStopped, markStopped, stopSubagentWatchers } from "./subagent.ts";
import { createSwarm, endSwarm, loadSwarmBoard, startSwarm, type SwarmBoardView, swarmActivity, swarmInput } from "./swarm.ts";
import { createSpillExtension } from "./spill.ts";
import { envPolicy, gitDefaultsPolicy } from "./shell-env.ts";
import { bashMessage, SHELL_KIND, ShellCommands, type ShellData, type ShellRunView } from "./shell.ts";
import { createTodo, followTodo, todoBadge, todoCommand, type TodoView } from "./todo.ts";
import { liveBackend, openBrowser, startTraceServer, type TraceServer } from "./trace-server.ts";
import { createWatchExtension, stoppedWatchersNote } from "./watch.ts";

const context = BACKGROUND_CONTEXT;

/**
 * The TUI renders the whole transcript, so the view's window holds every entry instead of Durable's default newest 50.
 * A local SQLite session stays small enough for that.
 */
const WHOLE_TRANSCRIPT: ConversationWindow = { min: 1_000_000, max: 1_000_000 };
const ARTIFACTS_OFF =
	"Artifacts are off: no agent token (ARTIFACTS_TOKEN_FILE, ~/.config/artifacts/client.json, or the token a local server wrote); see docs/artifacts.md";

/** Start a watch and forward each new value; Durable's watches never send failed calls. */
function follow<T>(
	watch: { start(listener: (call: { kind: string; value?: T }) => Promise<void>): void },
	on: (value: T) => void,
): void {
	watch.start(async (call) => {
		if (call.kind === "value") on(call.value as T);
	});
}

export interface ModelSummary extends ModelRef {
	readonly name: string;
	readonly contextWindow: number;
	readonly reasoning: boolean;
}

export interface Notice {
	readonly id: number;
	readonly level: "info" | "warning" | "error";
	readonly message: string;
}

/**
 * A conversation the user can switch to. `main` is the session's root, a `branch` a fork of another (made by /tree,
 * /fork, or /clone), and a `subagent` one a subagent call created.
 */
export interface ConversationSummary {
	readonly id: ConversationId;
	readonly kind: "main" | "branch" | "subagent";
	readonly label: string;
	/** The first user message, for a subagent its task. */
	readonly title?: string;
	/** A subagent's name and agent. */
	readonly name?: string;
	readonly agent?: string;
	readonly background?: boolean;
}

/**
 * Something working besides the shown conversation: another conversation with a run going (kind conversation; an
 * Antigravity background subagent's agy run too, which has a task but no conversation), a watcher, a schedule.
 */
export interface ActivityItem {
	readonly key: string;
	readonly kind: "conversation" | "watcher" | "swarm" | "schedule";
	readonly label: string;
	readonly status: string;
	readonly model?: string;
	readonly cost?: number;
	readonly conversationId?: ConversationId;
	readonly taskId?: TaskId;
}

/** Everything the TUI renders. Plain values; no Harness objects cross this boundary. */
export interface DurableView {
	readonly session: { readonly id: string; readonly directory: string; readonly cwd: string; readonly name?: string };
	/** The conversation shown and talked to. */
	readonly conversation: ConversationView;
	readonly conversations: readonly ConversationSummary[];
	readonly models: readonly ModelSummary[];
	readonly notices: readonly Notice[];
	/** The live task graph while the task panel is open. */
	readonly tasks?: TaskGraph;
	/** Other conversations at work and running watchers, for the agents panel. */
	readonly activity: readonly ActivityItem[];
	/** The Claude account requests go to; set only with more than one account (`pi-durable accounts`). */
	readonly account?: string;
	/** The shown conversation's goal while it is pursued (active or paused), for the footer. */
	readonly goal?: GoalState;
	/** The shown conversation's /queue, as typed, oldest first. */
	readonly queued?: readonly string[];
	/** The todo list of the shown conversation's root (main or a branch), while it has items. */
	readonly todo?: TodoView;
	/** The shown conversation's profile, and one waiting for its turn to end. */
	readonly profile: ShownProfile;
	/** The shown conversation's `!` commands still on screen before their entries (`src/shell.ts`). */
	readonly shells?: readonly ShellRunView[];
}

export interface ShownProfile {
	readonly current: ResolvedProfile;
	readonly next?: ResolvedProfile;
}

export interface DurableViewSource {
	current(): DurableView;
	subscribe(listener: () => void): () => void;
}

/** The session as pi's tree selector shows it: one node per message or summary, branches where forks start. */
export interface SessionTree {
	readonly tree: SessionTreeNode[];
	readonly leafId: string | null;
	/** Main and its branches, oldest first, for the overview above /tree and /fork. */
	readonly branches: readonly BranchSummary[];
}

/** One line of the branch overview. */
export interface BranchSummary {
	readonly id: ConversationId;
	readonly label: string;
	readonly shown: boolean;
	/** Inputs in its whole history, and how many of them it added after its fork point. */
	readonly messages: number;
	readonly own: number;
	/** Its first own input. */
	readonly title?: string;
	/** Where it forked: the parent's label and how many inputs it inherited. */
	readonly from?: { readonly label: string; readonly after: number };
}

/** What the TUI may ask for. */
export interface DurableController {
	/**
	 * Prompt when idle; otherwise steer or queue a follow-up. Skills and prompt templates expand here. False when a
	 * UserPromptSubmit hook blocked it: the text was not sent and belongs back in the editor.
	 */
	submit(text: string, whenBusy: "steer" | "followUp"): Promise<boolean>;
	compact(instructions: string | undefined): Promise<void>;
	abort(): Promise<void>;
	cycleThinking(): Promise<void>;
	setThinking(level: ModelThinkingLevel): Promise<void>;
	setModel(model: ModelRef): Promise<void>;
	toggleTasks(): Promise<void>;
	/** Show and talk to another conversation. */
	switchConversation(id: ConversationId): Promise<void>;
	tree(): Promise<SessionTree>;
	/**
	 * Continue from a tree node, like pi's /tree: the shown branch moves there, forking when it is not some branch's
	 * end. A user message is left out and returned, for the editor, so it can be edited and sent again.
	 */
	navigate(nodeId: string): Promise<string | undefined>;
	/**
	 * Continue from a tree node as `navigate` does, without showing it: for opening it in another pane
	 * (`pi-durable follow`). The branch's ID comes back, with a user message's text when it was left out.
	 */
	branchAt(nodeId: string): Promise<{ readonly id: ConversationId; readonly label: string; readonly text?: string } | undefined>;
	/** The conversation a tree node shows: the branch ending at it, else the one that wrote it. */
	nodeOwner(nodeId: string): Promise<{ readonly id: ConversationId; readonly label: string } | undefined>;
	/** Follow a conversation's view live (the /tree peek) without showing it; the returned stop ends it. */
	peek(id: ConversationId, on: (view: ConversationView) => void): Promise<(() => void) | undefined>;
	/** A fork of the shown branch at its end, switched to. */
	clone(): Promise<void>;
	/** /rewind's selector: the shown conversation's user messages, each with the tracked files changed after it. */
	rewindTree(): Promise<RewindTree | undefined>;
	/**
	 * Put the tracked files back as they were just before a user message (`src/checkpoints.ts`): in place (`code`), or
	 * on the branch `navigate` would continue on (`both`), whose message text comes back for the editor.
	 */
	rewind(nodeId: string, mode: RewindMode): Promise<string | undefined>;
	/** Label a tree node (an entry ID), or clear its label. */
	setLabel(nodeId: string, label: string | undefined): Promise<void>;
	/** Label the newest entry of the shown conversation. */
	labelLatest(label: string): Promise<void>;
	/** This session's labels, for `@label:` completion. */
	labels(): Promise<string[]>;
	/** Stop an activity item: abort a conversation's work or end a watcher. */
	stop(item: ActivityItem): Promise<void>;
	rename(name: string): Promise<void>;
	reload(): Promise<void>;
	trust(): Promise<void>;
	notify(level: Notice["level"], message: string): void;
	/** Start a swarm with the shown conversation as its coordinator, and give it the task. */
	startSwarm(task: string): Promise<void>;
	/** Stop the running swarm's members and monitor. */
	endSwarm(): Promise<void>;
	/** The session's swarm board; undefined without a swarm. */
	swarmBoard(): Promise<SwarmBoardView | undefined>;
	/** Answer a side question about the shown conversation outside the session, not kept; it may use the btw tools (/btw). */
	btw(question: string, signal: AbortSignal, onProgress: (progress: BtwProgress) => void): Promise<void>;
	/** Subscription limits, today's spend across sessions, and session counts (/status). */
	status(): Promise<StatusReport>;
	/** Every login by provider, with emails and blocks (/accounts). */
	accounts(): Promise<ProviderAccountsView[]>;
	/** The extra Claude accounts, for completion. */
	accountNames(): readonly string[];
	/** The providers pi signs in to through OAuth, for `/accounts login`. */
	loginProviders(): readonly LoginProvider[];
	/** Every provider's account (OAuth) and API-key sign-in with whether it is configured, as pi's /login lists them. */
	loginOptions(): readonly AuthSelectorProvider[];
	/**
	 * Sign in through `interaction` (pi's login dialog): an extra Claude account, which joins the fallback at once, or
	 * the agent dir to a provider by account or API key, whose models join /model; a conversation without a usable
	 * model gets the provider's default, as after pi's /login. Failures and cancels end as notices.
	 */
	login(target: LoginTarget, interaction: AuthInteraction): Promise<void>;
	/** Delete an extra Claude account and stop falling back to it. */
	removeAccount(name: string): Promise<void>;
	/**
	 * The session's sandbox (`/sandbox`): "" shows it, "off" detaches it, a kind makes (or reattaches) the session's
	 * sandbox of that kind, `kind:name` one with that name, anything else attaches an existing sandbox by name.
	 */
	sandbox(argument: string): Promise<void>;
	/** sbx kinds, for completion. */
	sandboxKinds(): readonly string[];
	/** The URL of this session's trace viewer (/trace), started on first use. */
	trace(): Promise<string>;
	/** `/artifacts <slug>`: a slug or ID opens one in the browser, "" the index of every artifact; a notice when off. */
	artifacts(argument: string): Promise<void>;
	/**
	 * Every artifact on the server for `/artifacts` to pick from; undefined when off or unreachable, with a notice unless
	 * `quiet` (completions, asked at every keystroke).
	 */
	artifactList(quiet?: boolean): Promise<ArtifactListing[] | undefined>;
	/** /goal: "" shows it, a clear word (`CLEAR_WORDS`) clears it, anything else sets it and starts work on it. */
	goal(argument: string): Promise<void>;
	/** /queue: "" lists it, `clear`, `drop <n>`, `run`, anything else queues a prompt. */
	queue(argument: string): Promise<void>;
	/** /todo subcommands on the shown conversation's root list: `add <text>`, `done <id>…`, `rm <id>…`, `clear [all]`. */
	todo(argument: string): Promise<void>;
	/** /schedule on the shown conversation: "" lists, `cancel <id|name>`, `clear`, or a spec and a prompt makes one. */
	schedule(argument: string): Promise<void>;
	/** The shown conversation's schedules, for completion. */
	schedules(): Promise<ScheduleRecord[]>;
	/**
	 * Switch the shown conversation's profile (`/profiles use`): at once when idle, else when its turn ends. Within its
	 * parent's for a subagent, and narrowed by the conversation's agent as before.
	 */
	setProfile(name: string): Promise<void>;
	/** Start a background subagent of the shown conversation with an agent (`/agents spawn`); its answer comes back here. */
	spawnAgent(agent: string, task: string): Promise<void>;
	/**
	 * `/research`: pi-durable's research skill (also where a project's own `research` skill wins `/skill:research`), which
	 * the profile must allow along with the command.
	 */
	research(args: string): Promise<void>;
	/**
	 * `!command` / `!!command` in the shown conversation's environment, recorded as an entry when it ends. Not queued
	 * behind commands, and not filtered by profiles: it is the user's own command. False when one is already running.
	 */
	shell(command: string, excludeFromContext: boolean): boolean;
	/** `/hooks`: the configured hooks and this session's recent runs, as a notice. */
	hooks(): void;
}

export type LoginTarget =
	| { readonly kind: "account"; readonly name: string }
	| { readonly kind: "provider"; readonly id: string; readonly method: "oauth" | "api_key" };

export interface OpenDurableOptions {
	readonly cwd?: string;
	readonly target: SessionTarget;
	/** `--sandbox[=kind[:name]]`: run the session's tools in a sandbox; "" for the default kind. */
	readonly sandbox?: string;
	/** `--profile`: the main conversation's profile. */
	readonly profile?: string;
	/** `--agent`: the main conversation takes this agent's instructions, model, thinking and profile. */
	readonly agent?: string;
	/** `/new` opened this session: its SessionStart hooks get source `clear` instead of `startup`. */
	readonly startSource?: "clear";
}

export interface OpenDurableResult {
	readonly view: DurableViewSource;
	readonly controller: DurableController;
	/** pi's settings, skills, and prompt templates for the session's directory. */
	readonly resources: PiResources;
	/** Questions tools put to the user; the TUI answers them. */
	readonly approvals: Approvals;
	readonly agents: Agents;
	readonly profiles: Profiles;
	/** The session's MCP servers, for /mcp. */
	readonly mcp: McpServers;
	/** `reason` is what SessionEnd hooks are told: `exit`, `clear` (/new), `resume` (/resume), else `other`. */
	close(reason?: string): Promise<void>;
}

/** The agent document of a view; absent while the conversation has none. */
export function agentOf(view: ConversationView): AgentState {
	return (view.docs["pi.agent"] ?? {}) as AgentState;
}

/** A placed input: `pi.user`, or an application entry whose model is one user message. */
export function isInput(entry: EntryRecord): boolean {
	if (entry.kind === "pi.user") return true;
	// A `!` command's output is a user message the user did not type: not a prompt to edit and resend, nor a title.
	if (entry.kind === SHELL_KIND) return false;
	// A SessionStart hook's context is a user message to the model, not something anyone asked.
	if (entry.kind === HOOK_KIND) return false;
	// A code-only /rewind's note tells the model what was restored; nobody typed it.
	if (entry.kind === REWIND_KIND) return false;
	return !entry.kind.startsWith("pi.") && entry.model?.length === 1 && entry.model[0]!.role === "user";
}

export function userText(content: UserMessage["content"]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function inputText(entry: EntryRecord | undefined): string | undefined {
	const message = entry?.model?.[0];
	return message?.role === "user" ? userText(message.content) : undefined;
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Every entry a conversation wrote itself, oldest first; a fork's inherited history belongs to its parents. */
async function ownEntries(conversation: Conversation): Promise<EntryRecord[]> {
	const entries: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await conversation.entries({ order: "ascending" }, 256, cursor, context);
		for (const entry of page.items) if (entry.conversationId === conversation.id) entries.push(entry);
		cursor = page.next;
	} while (cursor !== undefined);
	return entries;
}

/** The entry just before `id` in a conversation's visible history. */
async function entryBefore(conversation: Conversation, id: EntryId): Promise<EntryRecord | undefined> {
	if (id <= 1) return undefined;
	const page = await conversation.entries(
		{ maxEntryId: (id - 1) as EntryId, order: "descending" },
		1,
		undefined,
		context,
	);
	return page.items[0];
}

const timestampOf = (entry: EntryRecord): string => {
	const time = (entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp;
	return new Date(time ?? 0).toISOString();
};

/** The tree selector's form of an entry; `undefined` for bookkeeping the tree does not show. */
function treeEntry(entry: EntryRecord, id: string, parentId: string | null): SessionEntry | undefined {
	const message = entry.model?.[0];
	const base = { id, parentId, timestamp: timestampOf(entry) };
	// pi's own bashExecution message, which its tree shows as `[bash]: <command>`, `!!` ones too.
	if (entry.kind === SHELL_KIND && entry.data !== undefined) {
		const data = entry.data as ShellData;
		return { ...base, timestamp: new Date(data.timestamp).toISOString(), type: "message", message: bashMessage(data) } as SessionEntry;
	}
	if (entry.kind === "pi.compaction") {
		return { ...base, type: "compaction", summary: inputText(entry) ?? "", firstKeptEntryId: "", tokensBefore: 0 };
	}
	if (message === undefined) return undefined;
	if (isInput(entry) || entry.kind === "pi.assistant" || entry.kind === "pi.tool-result") {
		return { ...base, type: "message", message } as SessionEntry;
	}
	return undefined;
}

/** What `--agent` and `--profile` make of main, resolved in full before anything is written. */
type Startup = {
	/** `--agent`: its instructions, model and turns for main's agent, and its profile (inside `--profile`, else main). */
	agent?: { change: AgentChange; profile: ResolvedProfile };
	/** `--profile` alone: switched to as `/profiles use` would. */
	profile?: string;
};

/**
 * Resolve `--agent` and `--profile` or throw: an unknown profile, an unknown agent or one whose file did not load, an
 * agent naming a profile that did not load, a model that does not resolve. A restriction asked for never silently
 * becomes no restriction.
 */
export function resolveStartup(options: OpenDurableOptions, agents: Agents, profiles: Profiles): Startup {
	const problems = (kind: string, list: readonly string[]) => (list.length === 0 ? "" : `\n${kind}: ${list.join("\n")}`);
	if (options.profile !== undefined && !profiles.has(options.profile)) {
		throw new Error(
			`--profile ${options.profile}: no such profile (available: ${profiles.all.map((p) => p.name).join(", ")})` +
				problems("profile files that did not load", profiles.diagnostics),
		);
	}
	if (options.agent === undefined) return options.profile === undefined ? {} : { profile: options.profile };
	const failure = agents.failure(options.agent);
	if (failure !== undefined) throw new Error(`--agent ${options.agent}: its file did not load: ${failure}`);
	const agent = agents.get(options.agent);
	if (agent.runner === "antigravity") {
		throw new Error(`--agent ${agent.name} runs on Antigravity, which has no conversation to be`);
	}
	if (agent.profile !== undefined && !profiles.has(agent.profile)) {
		throw new Error(
			`--agent ${agent.name}: its profile "${agent.profile}" does not exist or did not load` +
				problems("profile files that did not load", profiles.diagnostics),
		);
	}
	const base = profiles.resolve(options.profile ?? MAIN_PROFILE);
	const change: AgentChange = {
		...agents.resolveModel(agent),
		instructions: agent.instructions || null,
		maxTurns: agent.maxTurns ?? null,
	};
	return { agent: { change, profile: agentProfile(agent, base, profiles, "selected") } };
}

export async function openDurable(options: OpenDurableOptions): Promise<OpenDurableResult> {
	const location = await selectSession(options.cwd ?? process.cwd(), options.target);
	const sandboxes = new Sandboxes();
	const envs = new ExecutionEnvs(location.cwd, sandboxes);
	let harness: Harness | undefined;
	let mcp: McpServers | undefined;
	let sessionCodemode: SessionCodemode | undefined;
	try {
		const modelRuntime = await ModelRuntime.create();
		const resources = await PiResources.load(location.cwd);
		const settingsManager = resources.settings;
		envs.shellSetting = () => resources.settings.getShellPath();
		configureHarnessHttp(settingsManager);
		const settings = createHarnessSettings(settingsManager);
		const registry = createCodingRegistry(resources);
		const profiles = new Profiles(resources);
		const agents = new Agents(resources, modelRuntime);
		// `--agent` and `--profile` fail closed: one that does not resolve stops the start before the session opens.
		const startup = resolveStartup(options, agents, profiles);
		// First of all hooks: a `write` or `edit` starts each pass without the pre-image a crashed attempt recorded, also
		// when a hook below refuses it (`src/checkpoints.ts`).
		registry.install(captureReset(() => harness));
		// Before the other tools: its hook refuses what a conversation's profile leaves out (`src/capabilities.ts`).
		registry.install(createCapabilities(registry, profiles));
		const approvals = new Approvals();
		// MCP servers connect in the background and hooks.json is read before the view exists: their notices wait for it.
		const pendingNotices: [Notice["level"], string][] = [];
		let mcpNotice = (level: Notice["level"], message: string): void => void pendingNotices.push([level, message]);
		// User hooks (`src/hooks.ts`) right after the profile's refusals and before every other extension: a PreToolUse
		// hook never runs for a call the profile refuses, and the arguments it rewrites are what later `beforeTool` hooks
		// see.
		const hooks = new Hooks({
			agentDir: resources.agentDir,
			cwd: location.cwd,
			sessionId: location.id,
			sessionDir: location.directory,
			projectTrusted: () => resources.commandsTrusted,
			notice: (level, message) => mcpNotice(level, message),
			approvals,
		});
		registry.install(hooks.extension);
		// Claude requests fall back across the agent dir's accounts; with one, they go straight to modelRuntime.
		const accounts = openAccounts(modelRuntime);
		const host: Host = {
			sessionId: location.id,
			sessionDir: location.directory,
			cwd: location.cwd,
			agents,
			profiles,
			registry,
			sandboxes,
			harness: undefined,
		};
		const { orchestration, tasks: agentTasks, spawn } = createOrchestration(host);
		registry.install(agentTasks);
		registry.install(orchestration);
		const swarm = createSwarm(host, orchestration);
		registry.install(swarm.extension);
		registry.install(createWatchExtension(location.cwd));
		registry.install(createMessaging(host));
		// Artifacts (`src/artifacts.ts`): only with an agent token this process can read; the bridge starts once the session
		// is open, like the inbox.
		const artifactsSetup = await readArtifactsConfig();
		for (const problem of artifactsSetup.problems) pendingNotices.push(["warning", problem]);
		const artifacts: Artifacts | undefined = artifactsSetup.config === undefined ? undefined : createArtifacts(host, artifactsSetup.config, { approvals, openUrl: openBrowser });
		if (artifacts !== undefined) registry.install(artifacts.extension);
		registry.install(createResearch(location.cwd));
		registry.install(createSandboxTools(host, approvals));
		// Code mode for every conversation, with `models.*`, unless pi's `defaultTools` or PI_DURABLE_CODEMODE turns it off
		// (`src/codemode.ts`); before MCP, which installs it only while it is off and a server needs it.
		const codemode = new SessionCodemode(registry, () => readCodemodeSetting(settingsManager));
		sessionCodemode = codemode;
		codemode.apply();
		registry.install(createAntigravity(approvals));
		// MCP servers connect in the background from here.
		const servers = new McpServers({
			registry,
			cwd: location.cwd,
			agentDir: resources.agentDir,
			projectTrusted: () => resources.commandsTrusted,
			notice: (level, message) => mcpNotice(level, message),
			providerToken: async (provider) => {
				try {
					return (await modelRuntime.getAuth(provider))?.auth.apiKey;
				} catch {
					return undefined;
				}
			},
			openUrl: (url) => void openBrowser(url),
			codemode,
		});
		mcp = servers;
		servers.start();
		// /goal's evaluator: PI_DURABLE_GOAL_MODEL (as --model takes it), else each conversation's own model.
		const goalModel = process.env.PI_DURABLE_GOAL_MODEL?.trim();
		let goalEvaluator: ModelRef | undefined;
		if (goalModel) {
			const resolved = resolveCliModel({ cliModel: goalModel, modelRuntime });
			if (resolved.model !== undefined) goalEvaluator = { provider: resolved.model.provider, modelId: resolved.model.id };
			else pendingNotices.push(["warning", `PI_DURABLE_GOAL_MODEL: cannot resolve ${goalModel}; /goal uses the conversation's model`]);
		}
		// Optional bounds on a goal (unbounded without): evaluated turns, and USD spent since it was set or resumed.
		const goalLimit = (name: string, integer: boolean): number | undefined => {
			try {
				return parseLimit(name, process.env[name], integer);
			} catch (error) {
				pendingNotices.push(["warning", error instanceof Error ? error.message : String(error)]);
				return undefined;
			}
		};
		const goalMaxTurns = goalLimit("PI_DURABLE_GOAL_MAX_TURNS", true);
		const goalMaxCost = goalLimit("PI_DURABLE_GOAL_MAX_COST", false);
		// Malformed secret-scrub and git-defaults knobs (src/shell-env.ts) are ignored at each command; said once, here.
		for (const problem of [...envPolicy().problems, ...gitDefaultsPolicy().problems]) pendingNotices.push(["warning", problem]);
		registry.install(createGoals({ evaluator: () => goalEvaluator, maxTurns: () => goalMaxTurns, maxCost: () => goalMaxCost }));
		registry.install(createTodo());
		// Schedules (src/schedules.ts) expand each fire as a typed prompt is, through `expandPrompt` once the session is open
		// and its SessionStart hooks have started. The fire's own context, so a cancel or close stops a fire waiting here.
		const scheduleExpander = Promise.withResolvers<(id: ConversationId, text: string, within: Context) => Promise<string>>();
		const schedules = createSchedules({
			expand: async (id, text, within) => (await awaitWithContext(scheduleExpander.promise, within))(id, text, within),
			check: async (reader, id, text) => {
				const invoked = resources.commandOf(text);
				if (invoked === undefined) return;
				const profile = await profileOf(reader, id, context);
				if (!allowsCommand(profile, invoked)) throw new Error(`/${invoked} is not in profile ${profile.name}; a fire could not send it`);
			},
			harness: () => host.harness,
		});
		registry.install(schedules.extension);
		// File checkpoints for /rewind. After everything that may rewrite a call's arguments, so its beforeTool hook sees
		// what the tool runs with.
		const checkpoints = new Checkpoints({
			directory: location.directory,
			env: envs.env,
			harness: () => requireHarness(host),
			approvals,
			// Files are not restored under a working agent, whichever conversation it is, nor under the user's own command.
			working: async (source, signalled) =>
				shells.running !== undefined ? "a ! command is still running (Esc stops it)" : workingInCheckout(requireHarness(host), source, signalled),
		});
		registry.install(checkpoints.extension);
		// Last, so its afterTool hook sees the text the Harness is about to bound.
		registry.install(createSpillExtension(envs.env));

		const pendingReports: unknown[] = [];
		let report: (error: unknown) => void = (error) => pendingReports.push(error);
		harness = await Harness.open(
			await openNodeSqliteStorage(location.database),
			{
				models: accounts.models,
				registry,
				settings,
				env: envs.env,
				// A Report wraps the error with what happened; the notice shows the error's message.
				onReport: (info) => report(info.error),
			},
			context,
		);
		const opened = harness;
		host.harness = opened;
		const initial = location.created ? await findInitialAgentModel(settingsManager, modelRuntime) : undefined;
		const root = await harness.root(context, {
			agent: {
				cwd: location.cwd,
				...(initial?.model === undefined ? {} : { model: initial.model }),
				...(initial?.thinkingLevel === undefined ? {} : { thinkingLevel: initial.thinkingLevel }),
			},
		});
		const meta = await readMeta(location.directory);
		// Reopen on the branch the session was left on.
		const saved =
			meta.current === undefined ? undefined : await opened.conversation(meta.current as ConversationId, context);
		let current: Conversation = saved ?? root;
		let conversation: ConversationWatch = await current.watch(context, WHOLE_TRANSCRIPT);

		const records = async (): Promise<ConversationRecord[]> => {
			const found: ConversationRecord[] = [];
			let cursor: Cursor | undefined;
			do {
				const page = await opened.commit((tx) => tx.scanConversations({}, 256, cursor), context);
				found.push(...page.items);
				cursor = page.next;
			} while (cursor !== undefined);
			return found;
		};
		const summarize = async (record: ConversationRecord): Promise<ConversationSummary> => {
			const kind = record.id === ROOT_CONVERSATION_ID ? "main" : record.owner !== undefined ? "subagent" : "branch";
			const identity = await opened.snapshot(Identity, record.id, context);
			const label =
				kind === "main"
					? "main"
					: identity?.name !== undefined
						? `${identity.name} #${record.id}`
						: `${kind} ${record.id}`;
			const handle = (await opened.conversation(record.id, context))!;
			const first = (await ownEntries(handle)).find(isInput);
			const title = inputText(first);
			return {
				id: record.id,
				kind,
				label,
				...(title === undefined ? {} : { title: oneLine(title) }),
				...(identity?.name === undefined ? {} : { name: identity.name }),
				...(identity?.profile === undefined ? {} : { agent: identity.profile }),
				...(identity?.background === true ? { background: true } : {}),
			};
		};
		const models = (): ModelSummary[] =>
			modelRuntime.getAvailableSnapshot().map((model) => ({
				provider: model.provider,
				modelId: model.id,
				name: model.name,
				contextWindow: model.contextWindow,
				reasoning: Boolean(model.reasoning),
			}));

		const shownProfile = async (id: ConversationId): Promise<ShownProfile> => {
			const doc = await opened.snapshot(ProfileDoc, id, context);
			return { current: doc?.current ?? defaultProfile(), ...(doc?.next === undefined ? {} : { next: doc.next }) };
		};
		let state: DurableView = {
			profile: await shownProfile(current.id),
			session: {
				id: location.id,
				directory: location.directory,
				cwd: location.cwd,
				...(meta.name === undefined ? {} : { name: meta.name }),
			},
			conversation: conversation.value,
			conversations: await Promise.all((await records()).map(summarize)),
			models: models(),
			notices: [],
			activity: [],
			...(accounts.pool.size > 1 ? { account: accounts.pool.active } : {}),
		};
		const listeners = new Set<() => void>();
		let notifying = false;
		// Commit listeners and Chord frames call this on the Session line; rendering runs afterwards, once per burst.
		const update = (patch: Partial<DurableView>): void => {
			state = { ...state, ...patch };
			if (notifying) return;
			notifying = true;
			setImmediate(() => {
				notifying = false;
				for (const listener of listeners) listener();
			});
		};
		let nextNotice = 1;
		const notice = (level: Notice["level"], message: string): void => {
			update({ notices: [...state.notices, { id: nextNotice++, level, message }].slice(-20) });
		};
		const fail = (error: unknown): void => notice("error", error instanceof Error ? error.message : String(error));
		// `!` commands run where the conversation's tools run (worktree, sandbox), with the scrubbed environment there.
		const shells: ShellCommands = new ShellCommands(
			{
				env: async (to, signalled) =>
					envs.env(
						{ conversationId: to.id, cwd: (await opened.snapshot(AgentDoc, to.id, context))?.cwd ?? location.cwd, read: opened },
						signalled,
					),
				prefix: () => resources.settings.getShellCommandPrefix(),
				notify: notice,
				now: () => Date.now(),
			},
			() => update({ shells: shells.views(current.id) }),
		);
		report = (error) => notice("warning", error instanceof Error ? error.message : String(error));
		for (const error of pendingReports) report(error);
		mcpNotice = notice;
		checkpoints.notice = notice;
		for (const [level, message] of pendingNotices.splice(0)) notice(level, message);
		{
			const pool = accounts.pool;
			pool.onNotice = notice;
			// The footer names the account only while there is more than one; /accounts add and remove change that.
			pool.onChange = () => {
				const account = pool.size > 1 ? pool.active : undefined;
				if (account !== state.account) update({ account } as Partial<DurableView>);
			};
		}
		// One line for every skill or template that failed to load; they are listed in full by /session.
		const warnResources = (): void => {
			const problems = resources.diagnostics;
			if (problems.length === 0) return;
			notice("warning", `${problems.length} skill/prompt warning(s), /session lists them: ${problems[0]}`);
		};
		// Agent and profile files that did not load, and agents naming a profile that does not exist (refused at spawn).
		const warnDefinitions = (): void => {
			for (const problem of agents.diagnostics) notice("warning", `Agent: ${problem}`);
			for (const problem of profiles.diagnostics) notice("warning", `Profile: ${problem}`);
			for (const agent of agents.all) {
				if (agent.profile !== undefined && !profiles.has(agent.profile)) {
					notice("warning", `Agent ${agent.name} names unknown profile "${agent.profile}" (${agent.source})`);
				}
			}
		};
		// Set once the task graph is watched; activity reads it. Close stops the refreshes.
		let taskWatch: TaskGraphWatch | undefined;
		let closing: Promise<void> | undefined;
		/** This open's SessionStart hooks (`src/hooks.ts`); the first prompt waits for their context. */
		let sessionStarted: Promise<void> = Promise.resolve();
		/** Main and its branches: the conversations SessionStart hooks speak to. */
		const userFacing = (): ConversationId[] =>
			state.conversations.filter((summary) => summary.kind !== "subagent").map((summary) => summary.id);
		/** The /trace server, started by the first /trace and stopped with the session. */
		let traceServer: Promise<TraceServer> | undefined;
		// The shown conversation's goal and queue (src/goals.ts), for the footer. App documents are not in the view, so
		// they are read after each change of it and after the commands that write them; a goal ending is said as a notice.
		let goalSeen: { conversation: ConversationId; id?: number; status?: string } | undefined;
		let goalRun: Promise<void> | undefined;
		let goalAgain = false;
		const refreshGoal = async (): Promise<void> => {
			const id = current.id;
			const goal = await opened.snapshot(Goal, id, context);
			const queue = await opened.snapshot(Queue, id, context);
			if (id !== current.id) return;
			const previous = goalSeen;
			goalSeen = { conversation: id, ...(goal?.id === undefined ? {} : { id: goal.id }), ...(goal?.status === undefined ? {} : { status: goal.status }) };
			if (previous?.conversation === id && previous.id === goal?.id && previous.status !== goal?.status && goal?.condition !== undefined) {
				if (goal.status === "achieved") notice("info", `Goal achieved: ${goal.condition}${goal.reason === undefined ? "" : ` (${goal.reason})`}`);
				else if (goal.status === "impossible") notice("warning", `Goal judged impossible: ${goal.reason ?? goal.condition}`);
				else if (goal.status === "paused") {
					notice("warning", `Goal paused (${goal.paused ?? goal.reason ?? ""}); a message resumes it, /goal clear drops it.`);
				}
			}
			const pursued = goal?.status === "active" || goal?.status === "paused" ? goal : undefined;
			const queued = queue?.items.map((item) => item.text) ?? [];
			if (JSON.stringify(pursued) !== JSON.stringify(state.goal) || JSON.stringify(queued) !== JSON.stringify(state.queued ?? [])) {
				update({ goal: pursued, queued } as Partial<DurableView>);
			}
		};
		const requestGoal = (): void => {
			if (closing !== undefined) return;
			if (goalRun !== undefined) {
				goalAgain = true;
				return;
			}
			goalRun = refreshGoal()
				.catch((error) => report(error))
				.finally(() => {
					goalRun = undefined;
					if (goalAgain) {
						goalAgain = false;
						requestGoal();
					}
				});
		};
		// A queued prompt is sent by its conversation's run end (the goal-check task); one that missed it (queued after
		// the run's afterRun hook looked, or held for a background subagent that ended without a report) would wait for
		// good. So whenever a conversation's state may have settled (its watch, the task graph), every conversation with
		// queued prompts that is fully idle sends its next one (`drainIdle`, src/goals.ts).
		let drainRun: Promise<void> | undefined;
		let drainAgain = false;
		const drainQueues = async (): Promise<void> => {
			for (const summary of state.conversations) {
				if (closing !== undefined) return;
				if (((await opened.snapshot(Queue, summary.id, context))?.items.length ?? 0) === 0) continue;
				const handle = await opened.conversation(summary.id, context);
				if (handle === undefined) continue;
				const sent = await drainIdle(handle, opened, context);
				if (sent === undefined) continue;
				if (summary.id === current.id) notice("info", `Sent the next queued message: ${oneLine(sent).slice(0, 120)}`);
				requestGoal();
			}
		};
		const requestDrain = (): void => {
			if (closing !== undefined) return;
			if (drainRun !== undefined) {
				drainAgain = true;
				return;
			}
			drainRun = drainQueues()
				.catch((error) => report(error))
				.finally(() => {
					drainRun = undefined;
					if (drainAgain) {
						drainAgain = false;
						requestDrain();
					}
				});
		};
		// The shown conversation's root todo list (src/todo.ts), for the panel and the dashboard. Any conversation's tool call
		// may change it, and every tool call moves the task graph, so it is read again on that too.
		const todoFollow = followTodo(
			opened,
			() => current.id,
			(todo) => {
				update({ todo } as Partial<DurableView>);
				requestActivity();
			},
			(error) => report(error),
			context,
		);
		const watchConversation = (watch: ConversationWatch): void =>
			follow<ConversationView>(watch, (value) => {
				if (watch !== conversation) return;
				update({ conversation: value });
				requestActivity();
				requestGoal();
				requestDrain();
				todoFollow.request();
			});
		watchConversation(conversation);

		// What works besides the shown conversation, for the agents panel and the dashboard (meta.json `live`). Other
		// conversations' streams reach no watch here, so this polls while any of them works.
		let activityRun: Promise<void> | undefined;
		let activityAgain = false;
		let activityPoll: NodeJS.Timeout | undefined;
		let lastLive = "";
		const refreshActivity = async (): Promise<void> => {
			const items: ActivityItem[] = [];
			let running = 0;
			let others = 0;
			for (const summary of state.conversations) {
				const live = await opened.snapshot(LiveDoc, summary.id, context);
				if (live?.run === undefined) continue;
				running++;
				if (summary.id === current.id) continue;
				others++;
				const agent = await opened.snapshot(AgentDoc, summary.id, context);
				const usage = await opened.snapshot(UsageDoc, summary.id, context);
				items.push({
					key: `c${summary.id}`,
					kind: "conversation",
					label: summary.label,
					status: liveStatus(live),
					...(agent?.model === undefined ? {} : { model: `${agent.model.provider}/${agent.model.modelId}` }),
					cost: totalCost(usage),
					conversationId: summary.id,
				});
			}
			let watchers = 0;
			for (const summary of state.conversations) {
				const background = await opened.snapshot(Background, summary.id, context);
				// Antigravity background subagents: work without a conversation, stopped through their task.
				for (const [name, agent] of Object.entries(background?.agents ?? {})) {
					if (agent.agy === undefined || agent.agy.ended === true) continue;
					if (taskWatch?.value.tasks[String(agent.agy.task)] === undefined) continue;
					running++;
					others++;
					const step = agyProgress(agent.agy.task);
					items.push({
						key: `a${agent.agy.task}`,
						kind: "conversation",
						label: `${name} (Antigravity)`,
						status: step === undefined ? "agy at work" : `agy: ${step}`,
						model: `antigravity/${agent.agy.model}`,
						taskId: agent.agy.task,
					});
				}
				for (const watcher of Object.values(background?.watchers ?? {})) {
					if (taskWatch?.value.tasks[String(watcher.taskId)] === undefined) continue;
					watchers++;
					items.push({
						key: `w${watcher.taskId}`,
						kind: "watcher",
						label: `watch ${watcher.name}`,
						status: `${watcher.kind} ${watcher.description}`,
						taskId: watcher.taskId,
					});
				}
			}
			for (const summary of state.conversations) {
				const scheduled = await opened.snapshot(Schedules, summary.id, context);
				for (const record of Object.values(scheduled?.schedules ?? {})) {
					if (record.status !== "active" || taskWatch?.value.tasks[String(record.taskId)] === undefined) continue;
					items.push({
						key: `s${record.taskId}`,
						kind: "schedule",
						label: `schedule ${record.name}${summary.id === current.id ? "" : ` (${summary.label})`}`,
						status: scheduleStatus(record, Date.now()),
						taskId: record.taskId,
					});
				}
			}
			const swarmLine = await swarmActivity(opened);
			if (swarmLine !== undefined) items.unshift({ key: "swarm", kind: "swarm", ...swarmLine });
			if (JSON.stringify(items) !== JSON.stringify(state.activity)) update({ activity: items });
			// The artifacts panel shows whether the agent works: a claim waiting with the old activity is renewed.
			artifacts?.activity(running > 0);
			// Profile documents are not in the view; the footer and command list follow the shown one from here.
			const profile = await shownProfile(current.id);
			if (JSON.stringify(profile) !== JSON.stringify(state.profile)) update({ profile });
			if (others > 0) activityPoll ??= setTimeout(() => ((activityPoll = undefined), requestActivity()), 1000);

			const shown = state.conversation.docs["pi.live"] as LiveState | undefined;
			const model = agentOf(state.conversation).model;
			const answer = lastAnswer(state.conversation);
			const doing = shown?.run !== undefined ? liveStatus(shown) : answer === undefined ? undefined : oneLine(answer).slice(0, 160);
			// The shown root's open todo count leads, so the dashboard shows how far the plan is.
			const activity = [todoBadge(state.todo?.items), doing].filter(Boolean).join(" · ");
			const status: Omit<LiveStatus, "updated"> = {
				pid: process.pid,
				busy: running > 0,
				running,
				conversations: state.conversations.length,
				watchers,
				...(model === undefined ? {} : { model: `${model.provider}/${model.modelId}` }),
				cost: totalCost(await opened.usage(context)),
				...(activity ? { activity } : {}),
			};
			const key = JSON.stringify(status);
			if (key !== lastLive) {
				lastLive = key;
				await writeMeta(location.directory, { live: { ...status, updated: new Date().toISOString() } });
			}
		};
		const countWorking = async (): Promise<number> => {
			let working = 0;
			for (const summary of state.conversations) {
				if ((await opened.snapshot(LiveDoc, summary.id, context))?.run !== undefined) working++;
			}
			return working;
		};
		const requestActivity = (): void => {
			if (closing !== undefined || taskWatch === undefined) return;
			if (activityRun !== undefined) {
				activityAgain = true;
				return;
			}
			activityRun = refreshActivity()
				.catch((error) => report(error))
				.finally(() => {
					activityRun = undefined;
					if (activityAgain) {
						activityAgain = false;
						requestActivity();
					}
				});
		};

		// Durable 1.6 has no commit feed, so new branches and subagents are found by rescanning: when the task graph
		// changes (every subagent conversation is created by a task) and after this process forks. Titles fill in once a
		// conversation has an input.
		let scanning: Promise<void> | undefined;
		let rescan = false;
		const scanConversations = async (): Promise<void> => {
			let conversations = state.conversations;
			for (const record of await records()) {
				const known = conversations.find((summary) => summary.id === record.id);
				if (known?.title !== undefined) continue;
				const found = await summarize(record);
				if (known === undefined) conversations = [...conversations, found];
				else if (found.title !== undefined) conversations = conversations.map((s) => (s.id === record.id ? found : s));
			}
			if (conversations !== state.conversations) update({ conversations });
		};
		const requestScan = (): void => {
			if (scanning !== undefined) {
				rescan = true;
				return;
			}
			scanning = scanConversations()
				.catch((error) => report(error))
				.finally(() => {
					scanning = undefined;
					if (rescan) {
						rescan = false;
						requestScan();
					}
				});
		};

		// Profiles (`src/capabilities.ts`). A switch asked for mid-turn waits in `next`; the after-run hook applies it, and
		// one whose run failed or was aborted (no after-run step) is applied here once the conversation is idle, or before
		// the user's next prompt.
		const pendingSwitches = new Set<ConversationId>();
		/** Apply a waiting switch if the conversation is idle; in one commit with that check, so no run starts between. */
		const promote = async (id: ConversationId): Promise<void> => {
			const handle = await opened.conversation(id, context);
			if (handle === undefined) return;
			await opened.commit(async (tx) => {
				const next = (await tx.doc(ProfileDoc, id)).next;
				if (next === undefined || (await tx.doc(LiveDoc, id)).run !== undefined) return;
				await applyProfile(tx, id, next, (inner, draft) => handle.submit(inner, draft), Date.now());
			}, context);
		};
		/**
		 * Bring every conversation's `tools` filter in line with its profile and what is installed (MCP servers come and
		 * go), and apply waiting switches of idle conversations.
		 */
		const reconcileProfiles = async (): Promise<void> => {
			for (const record of await records()) {
				const doc = await opened.snapshot(ProfileDoc, record.id, context);
				if (doc?.next !== undefined) await promote(record.id);
				const after = await opened.snapshot(ProfileDoc, record.id, context);
				if (after?.next !== undefined) pendingSwitches.add(record.id);
				else pendingSwitches.delete(record.id);
				// Every conversation, also one without layers: a stale filter (a fork's, an older main) is cleared too.
				const stored = await opened.snapshot(AgentDoc, record.id, context);
				const denied = deniedNow(after?.current ?? defaultProfile(), registry);
				if (filterCurrent(stored?.tools, denied) && !hasOldTools(stored?.modelTools)) continue;
				// Read again in the commit that writes, so a switch committed meanwhile is never overwritten.
				await opened.commit(async (tx) => {
					const profile = (await tx.doc(ProfileDoc, record.id)).current ?? defaultProfile();
					await setToolFilter(tx, record.id, deniedNow(profile, registry));
					await migrateOldTools(tx, record.id);
				}, context);
			}
			requestActivity();
		};
		// One reconcile at a time; a request while one runs queues one more (only one), which the returned promise awaits.
		let reconcileChain: Promise<void> = Promise.resolve();
		let reconcileQueued: Promise<void> | undefined;
		const requestReconcile = (): Promise<void> => {
			if (closing !== undefined) return reconcileChain;
			if (reconcileQueued !== undefined) return reconcileQueued;
			const run = reconcileChain
				.then(() => {
					reconcileQueued = undefined;
					return closing === undefined ? reconcileProfiles() : undefined;
				})
				.catch((error) => report(error));
			reconcileQueued = run;
			reconcileChain = run;
			return run;
		};
		const unsubscribeRegistry = registry.subscribe(() => void requestReconcile());
		/**
		 * A conversation's profile as `/profiles use <name>` makes it: the chosen profile inside its parent's current one,
		 * with the agent layers its snapshot stored (`switchedProfile`).
		 */
		const profileFor = async (id: ConversationId, name: string): Promise<ResolvedProfile> => {
			const chosen = profiles.resolve(name);
			const current = await profileOf(opened, id, context);
			const identity = await opened.snapshot(Identity, id, context);
			const parent =
				identity?.parent === undefined ? undefined : await profileOf(opened, identity.parent as ConversationId, context);
			return switchedProfile(current, chosen, parent);
		};
		/** Set a conversation's profile: now when idle, else as `next` for when its run ends. */
		/** `atOnce`: also while busy (startup, before recovered work resumes: a restriction asked for holds from the start). */
		const switchProfile = async (
			id: ConversationId,
			profile: ResolvedProfile,
			atOnce = false,
		): Promise<"now" | "next" | "same"> => {
			const handle = await opened.conversation(id, context);
			if (handle === undefined) throw new Error(`Conversation ${id} does not exist`);
			const outcome = await opened.commit(async (tx) => {
				const doc = await tx.doc(ProfileDoc, id);
				const busy = (await tx.doc(LiveDoc, id)).run !== undefined;
				if (JSON.stringify(doc.current ?? defaultProfile()) === JSON.stringify(profile)) {
					// Asking for the profile in effect withdraws a switch still waiting.
					if (doc.next !== undefined) delete doc.next;
					return "same" as const;
				}
				if (busy && !atOnce) {
					doc.next = profile;
					return "next" as const;
				}
				await applyProfile(tx, id, profile, (inner, draft) => handle.submit(inner, draft), Date.now());
				return "now" as const;
			}, context);
			if (outcome === "next") pendingSwitches.add(id);
			requestActivity();
			return outcome;
		};

		// The task graph is always watched (it drives the rescan); the panel only decides whether the TUI sees it.
		let showTasks = false;
		const graphWatch: TaskGraphWatch = await opened.watchTaskGraph(context);
		taskWatch = graphWatch;
		follow<TaskGraph>(graphWatch, (value) => {
			requestScan();
			requestActivity();
			requestDrain();
			todoFollow.request();
			// A schedule's fire may have queued a prompt (no view change says so).
			requestGoal();
			// A compaction is a task: SessionStart hooks with source `compact` put their context back after its summary.
			if (closing === undefined) void hooks.compacted(opened, userFacing(), context);
			// A waiting switch whose run ended without its after-run step is applied once the conversation is idle.
			if (pendingSwitches.size > 0) void requestReconcile();
			if (showTasks) update({ tasks: value });
		});

		let queue = Promise.resolve();
		// One at a time, so toggles, switches, and key presses apply in order.
		const command = <T>(operation: () => Promise<T>): Promise<T | undefined> => {
			const run = queue.then(operation);
			queue = run.then(
				() => {},
				() => {},
			);
			return run.catch((error) => {
				fail(error);
				return undefined;
			});
		};
		const watchAnswer = (submission: Submission): void => {
			void submission.wait(context).then((settled) => {
				if (settled.status === "unanswered" && settled.reason !== "aborted") {
					notice(
						"error",
						`No answer: ${settled.reason}${settled.detail === undefined ? "" : ` ${JSON.stringify(settled.detail)}`}`,
					);
				}
			}, fail);
		};
		const agentModel = () => {
			const ref = agentOf(state.conversation).model;
			const model = ref === undefined ? undefined : modelRuntime.getModel(ref.provider, ref.modelId);
			if (model === undefined) throw new Error(ref === undefined ? "No model selected" : "Current model is unavailable");
			return model;
		};
		/** Show `next`; the session reopens on it. */
		const show = async (next: Conversation): Promise<void> => {
			if (next.id === current.id) return;
			const nextWatch = await next.watch(context, WHOLE_TRANSCRIPT);
			const previous = conversation;
			current = next;
			conversation = nextWatch;
			await previous.stop();
			watchConversation(nextWatch);
			update({ conversation: nextWatch.value, shells: shells.views(next.id) });
			requestGoal();
			requestActivity();
			todoFollow.request();
			await writeMeta(location.directory, { current: next.id });
		};
		const fork = async (from: Conversation, at: EntryId): Promise<void> => {
			const branch = await from.fork(at, { ownership: { kind: "ownerless" } }, context);
			await settleBranch(branch.id);
			await show(branch);
			requestScan();
		};
		/**
		 * A new branch has the profile and `tools` filter of its fork point (both rewind), but the filter was computed
		 * against what was installed then: recompute it now. A switch that was waiting there was the original's, not this
		 * branch's.
		 */
		const settleBranch = async (id: ConversationId): Promise<void> => {
			await opened.commit(async (tx) => {
				const doc = await tx.doc(ProfileDoc, id);
				if (doc.next !== undefined) delete doc.next;
				await setToolFilter(tx, id, deniedNow(doc.current ?? defaultProfile(), registry));
			}, context);
		};

		// The tree: main and its branches (subagents are listed by /switch). A branch hangs off the node at or before its
		// fork point; each conversation's end is where navigating there just switches to it.
		const buildTree = async () => {
			const nodes = new Map<string, SessionTreeNode>();
			const roots: SessionTreeNode[] = [];
			/** Per entry ID, the nearest shown node at or before it. */
			const nearest = new Map<EntryId, string | null>();
			const entries = new Map<string, EntryRecord>();
			/** Per conversation, its last visible entry. */
			const ends = new Map<ConversationId, EntryId | undefined>();
			/** Per entry ID, how many inputs its conversation's history holds through it. */
			const inputsAt = new Map<EntryId, number>();
			const summaries: BranchSummary[] = [];
			const branchLabel = (id: ConversationId) => (id === ROOT_CONVERSATION_ID ? "main" : `branch ${id}`);
			const branches = (await records())
				.filter((record) => record.owner === undefined)
				.sort((left, right) => left.id - right.id);
			const labels = (await opened.snapshot(Labels, context))?.labels ?? {};
			for (const record of branches) {
				const handle = (await opened.conversation(record.id, context))!;
				let parent = record.parent === undefined ? null : (nearest.get(record.parent.at) ?? null);
				let end = record.parent?.at;
				const inherited = record.parent === undefined ? 0 : (inputsAt.get(record.parent.at) ?? 0);
				let inputs = inherited;
				let title: string | undefined;
				for (const entry of await ownEntries(handle)) {
					end = entry.id;
					if (isInput(entry)) {
						inputs += 1;
						title ??= inputText(entry);
					}
					inputsAt.set(entry.id, inputs);
					const id = String(entry.id);
					const shown = treeEntry(entry, id, parent);
					if (shown !== undefined) {
						const label = labels[id];
						const node: SessionTreeNode = { entry: shown, children: [], ...(label === undefined ? {} : { label }) };
						nodes.set(id, node);
						entries.set(id, entry);
						if (parent === null) roots.push(node);
						else nodes.get(parent)?.children.push(node);
						parent = id;
					}
					nearest.set(entry.id, parent);
				}
				ends.set(record.id, end);
				summaries.push({
					id: record.id,
					label: branchLabel(record.id),
					shown: record.id === current.id,
					messages: inputs,
					own: inputs - inherited,
					...(title === undefined ? {} : { title: oneLine(title) }),
					...(record.parent === undefined
						? {}
						: { from: { label: branchLabel(record.parent.conversationId), after: inherited } }),
				});
			}
			const leafOf = (id: ConversationId): string | null => {
				const end = ends.get(id);
				return end === undefined ? null : (nearest.get(end) ?? null);
			};
			return { tree: roots, leafId: leafOf(current.id), leafOf, entries, ends, branches: summaries, branchLabel };
		};

		/**
		 * Where continuing from a tree node leads, like pi's /tree: the branch already ending there, else a fork made there
		 * (an empty conversation before the first message). A user message is re-asked from just before it, its text returned.
		 */
		const continueAt = async (nodeId: string): Promise<{ next: Conversation; text?: string }> => {
			const { entries, ends } = await buildTree();
			const entry = entries.get(nodeId);
			if (entry === undefined) throw new Error(`No such entry: ${nodeId}`);
			const owner = (await opened.conversation(entry.conversationId, context))!;
			// Without a UserPromptSubmit hook's context: sending the text again runs the hook again.
			const typed = isInput(entry) ? inputText(entry) : undefined;
			const text = typed === undefined ? undefined : stripPromptContext(typed);
			const target = text === undefined ? entry : await entryBefore(owner, entry.id);
			const withText = <T extends object>(value: T) => (text === undefined ? value : { ...value, text });
			if (target === undefined) {
				// Before the first message: an empty conversation with the shown one's agent and profile, as a fork would have.
				const agent = agentOf(state.conversation);
				const from = current.id;
				const fresh = await opened.createConversation(
					{
						ownership: { kind: "ownerless" },
						agent: {
							cwd: location.cwd,
							...(agent.model === undefined ? {} : { model: agent.model }),
							...(agent.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
							...(agent.instructions === undefined ? {} : { instructions: agent.instructions }),
						},
						init: async (tx, id) => {
							const profile = (await tx.doc(ProfileDoc, from)).current;
							if (profile === undefined) return;
							(await tx.doc(ProfileDoc, id)).current = profile;
							await setToolFilter(tx, id, deniedNow(profile, registry));
						},
					},
					context,
				);
				requestScan();
				return withText({ next: fresh });
			}
			// A branch already ending there is reused; the shown one first.
			const ending = [current.id, ...ends.keys()].find((id) => ends.get(id) === target.id);
			if (ending !== undefined) return withText({ next: (await opened.conversation(ending, context))! });
			const next = await owner.fork(target.id, { ownership: { kind: "ownerless" } }, context);
			await settleBranch(next.id);
			requestScan();
			return withText({ next });
		};

		/** A prompt's content as sent: skills, templates and references expanded, once it may be sent at all. */
		const expandPrompt = async (
			to: Conversation,
			text: string,
			/** Set by a feature command that checked the profile itself (/research runs a skill without its command). */
			checked = false,
			/** A schedule fire's task context: its cancel or the close stops the waits below. */
			within: Context = context,
		): Promise<string> => {
			// Fail closed: with the session's sandbox failed, the prompt is not sent at all (a pending one is waited for).
			const target = await sandboxTarget(opened, to.id, within);
			if (target.kind === "blocked" && !target.pending) throw new Error(`Not sent. ${target.reason}`);
			// A prompt template or skill command the profile leaves out is refused, also one /queue holds for later.
			const invoked = checked ? undefined : resources.commandOf(text);
			if (invoked !== undefined) {
				const profile = await profileOf(opened, to.id, within);
				if (!allowsCommand(profile, invoked)) {
					throw new Error(`Not sent: /${invoked} is not in profile ${profile.name} (/profiles show ${profile.name}).`);
				}
			}
			// The first prompt waits briefly for MCP servers still connecting, so their tools are in its request.
			await awaitWithContext(servers.beforePrompt(), within);
			// A feature command's `/skill:<name>` is the feature's own skill, never a project skill of the same name.
			return REFERENCE_HINT.test(text)
				? await awaitWithContext(expandReferences(resources.expandInput(text, checked), host), within)
				: resources.expandInput(text, checked);
		};
		const countMessage = async (text: string): Promise<void> => {
			const known = await readMeta(location.directory);
			await writeMeta(location.directory, {
				messageCount: (known.messageCount ?? 0) + 1,
				...(known.firstMessage === undefined ? { firstMessage: oneLine(text).slice(0, 200) } : {}),
			});
		};
		const isSubagent = async (id: ConversationId): Promise<boolean> =>
			(await records()).find((candidate) => candidate.id === id)?.owner !== undefined;
		/**
		 * UserPromptSubmit hooks (`src/hooks.ts`) on a prompt about to be sent or queued: its content with their context
		 * attached, or undefined, with a notice, when they block it.
		 */
		const hookedPrompt = async (to: Conversation, text: string, expanded: string): Promise<string | undefined> => {
			// The SessionStart hooks' context is written before the session's first prompt.
			await sessionStarted;
			const outcome = await hooks.userPromptSubmit(opened, to.id, text, expanded, context);
			if (!("blocked" in outcome)) return outcome.content;
			notice("warning", `Not sent: a UserPromptSubmit hook blocked it. ${outcome.blocked}`);
			return undefined;
		};

		/** The user's prompt to `to`: the shown conversation, or a branch a `pi-durable follow` pane talks to. */
		const prompt = async (
			to: Conversation,
			text: string,
			whenBusy: "steer" | "followUp",
			requestId?: string,
			/** Set by a feature command that checked the profile itself (/research runs a skill without its command). */
			checked = false,
		): Promise<boolean> => {
			// A switch whose run ended without its after-run step applies before this prompt starts the next one.
			if (pendingSwitches.has(to.id)) await promote(to.id);
			const content = await hookedPrompt(to, text, await expandPrompt(to, text, checked));
			if (content === undefined) return false;
			watchAnswer(
				await to.submit({ type: "input", content, whenBusy, ...(requestId === undefined ? {} : { requestId }) }, context),
			);
			const known = await readMeta(location.directory);
			await writeMeta(location.directory, {
				messageCount: (known.messageCount ?? 0) + 1,
				...(known.firstMessage === undefined ? { firstMessage: oneLine(text).slice(0, 200) } : {}),
			});
			return true;
		};

		const controller: DurableController = {
			// Only a hook's block reports false: any other failure is a notice and leaves the editor alone, as before.
			submit: (text, whenBusy) => command(() => prompt(current, text, whenBusy)).then((sent) => sent !== false),
			hooks: () => notice("info", hooks.describe()),
			compact: (instructions) =>
				command(async () => {
					const id = await current.compact(instructions, context);
					// Report the outcome once it is known; the status line shows the compaction meanwhile.
					void opened.waitForTask(id, context).then(async (receipt) => {
						const outcome = receipt.state.outcome;
						if (outcome.status === "completed") {
							const { entryId, submissionId } = outcome.result;
							// A summary written while busy is a submission: placed now, queued, or dropped as stale.
							const status =
								submissionId === undefined
									? undefined
									: (await (await opened.submission(submissionId, context))?.status(context))?.status;
							notice(
								"info",
								entryId !== undefined || status === "done"
									? "Compacted."
									: status === "queued"
										? "Compaction summary queued; it is placed at the next turn boundary."
										: status === "unanswered"
											? "Compaction summary dropped: the context changed under it."
											: hooks.takeDeclined(id)
												? "Not compacted: a PreCompact hook blocked it."
												: "Nothing to compact: the context fits in the recent window that is kept verbatim.",
							);
						} else if (outcome.status === "aborted") notice("info", "Compaction aborted.");
						else notice("error", `Compaction ${outcome.status}: ${outcome.error?.message ?? outcome.reason ?? ""}`);
					}, fail);
				}).then(() => {}),
			// Not queued: it waits until the conversation is idle.
			// As pi's Esc: the agent's work first, then a `!` command running in the conversation.
			abort: async () => {
				const idle = (state.conversation.docs["pi.live"] as LiveState | undefined)?.run === undefined;
				if (idle && shells.abort(current.id)) return;
				await current.abort(context).catch(fail);
			},
			shell: (command, excludeFromContext) => shells.start(current, command, excludeFromContext),
			cycleThinking: () =>
				command(async () => {
					const model = agentModel();
					if (!model.reasoning) throw new Error("Current model does not support thinking");
					const levels = getSupportedThinkingLevels(model);
					const level = agentOf(state.conversation).thinkingLevel ?? "off";
					const next = levels[(levels.indexOf(level) + 1) % levels.length] ?? "off";
					await current.configure({ thinkingLevel: next }, context);
				}).then(() => {}),
			setThinking: (level) =>
				command(async () => {
					await current.configure({ thinkingLevel: clampThinkingLevel(agentModel(), level) }, context);
				}).then(() => {}),
			setModel: (ref) =>
				command(async () => {
					const model = modelRuntime.getModel(ref.provider, ref.modelId);
					if (model === undefined) throw new Error(`Unknown model: ${ref.provider}/${ref.modelId}`);
					const thinking: ModelThinkingLevel = agentOf(state.conversation).thinkingLevel ?? "off";
					await current.configure({ model: ref, thinkingLevel: clampThinkingLevel(model, thinking) }, context);
				}).then(() => {}),
			toggleTasks: () =>
				command(async () => {
					showTasks = !showTasks;
					update({ tasks: showTasks ? graphWatch.value : undefined });
				}).then(() => {}),
			switchConversation: (id) =>
				command(async () => {
					const next = await opened.conversation(id, context);
					if (next === undefined) throw new Error(`Conversation ${id} does not exist`);
					await show(next);
				}).then(() => {}),
			tree: async () => {
				const { tree, leafId, branches } = (await command(buildTree)) ?? { tree: [], leafId: null, branches: [] };
				return { tree, leafId, branches };
			},
			navigate: (nodeId) =>
				command(async () => {
					const { next, text } = await continueAt(nodeId);
					await show(next);
					return text;
				}),
			branchAt: (nodeId) =>
				command(async () => {
					const { next, text } = await continueAt(nodeId);
					const label = next.id === ROOT_CONVERSATION_ID ? "main" : `branch ${next.id}`;
					return text === undefined ? { id: next.id, label } : { id: next.id, label, text };
				}),
			nodeOwner: (nodeId) =>
				command(async () => {
					const { entries, ends, leafOf, branchLabel } = await buildTree();
					const entry = entries.get(nodeId);
					if (entry === undefined) throw new Error(`No such entry: ${nodeId}`);
					// The shown branch first, as navigating does, then any branch whose end is this node.
					const id = [current.id, ...ends.keys()].find((candidate) => leafOf(candidate) === nodeId) ?? entry.conversationId;
					return { id, label: branchLabel(id) };
				}),
			peek: (id, on) =>
				command(async () => {
					const handle = await opened.conversation(id, context);
					if (handle === undefined) throw new Error(`Conversation ${id} does not exist`);
					const watch = await handle.watch(context, WHOLE_TRANSCRIPT);
					on(watch.value);
					follow<ConversationView>(watch, on);
					return () => void watch.stop().catch(fail);
				}),
			clone: () =>
				command(async () => {
					const last = state.conversation.entries.at(-1);
					if (last === undefined) throw new Error("Nothing to clone yet");
					await fork(current, last.id);
					notice("info", `Cloned into ${current.id === ROOT_CONVERSATION_ID ? "main" : `branch ${current.id}`}.`);
				}).then(() => {}),
			rewindTree: () =>
				command(async () => {
					if (await isSubagent(current.id)) {
						throw new Error("A subagent's conversation is rewound from its parent's: switch to main or a branch");
					}
					return pointsTree(await checkpoints.points(current, context));
				}),
			rewind: (nodeId, mode) =>
				command(async () => {
					const source = current;
					const result = await checkpoints.rewind(
						{
							conversation: source,
							at: Number(nodeId) as EntryId,
							mode,
							...(mode === "both" ? { branch: () => continueAt(nodeId) } : {}),
						},
						context,
					);
					notice(result.status === "refused" ? "warning" : "info", result.message);
					if (result.status !== "done") return undefined;
					if (result.next !== undefined) await show(result.next);
					return result.text;
				}),
			rename: (name) =>
				command(async () => {
					await writeMeta(location.directory, { name });
					update({ session: { ...state.session, name } });
					artifacts?.renamed();
				}).then(() => {}),
			setLabel: (nodeId, label) =>
				command(async () => {
					const trimmed = label?.trim();
					await opened.commit(async (tx) => {
						const labels = (await tx.doc(Labels)).labels;
						if (trimmed) labels[nodeId] = trimmed;
						else delete labels[nodeId];
					}, context);
				}).then(() => {}),
			labelLatest: (label) =>
				command(async () => {
					const last = state.conversation.entries.findLast((entry) => treeEntry(entry, "", null) !== undefined);
					if (last === undefined) throw new Error("Nothing to label yet");
					await opened.commit(async (tx) => {
						(await tx.doc(Labels)).labels[String(last.id)] = label.trim();
					}, context);
					notice("info", `Labelled entry ${last.id} "${label.trim()}"; @label:${label.trim()} refers to it.`);
				}).then(() => {}),
			labels: async () => Object.values((await opened.snapshot(Labels, context))?.labels ?? {}),
			stop: (item) =>
				command(async () => {
					let watchers: string | undefined;
					if (item.taskId !== undefined) await opened.abortTask(item.taskId, context);
					else if (item.conversationId !== undefined) {
						// A background subagent in a sandbox is stopped for good, as with conversations stop.
						const final = await markStopped(opened, item.conversationId, context);
						await (await opened.conversation(item.conversationId, context))?.abort(context);
						// Its watchers too, as with conversations stop: left running, each report would wake it to answer again.
						const identity = await opened.snapshot(Identity, item.conversationId, context);
						watchers = stoppedWatchersNote(await stopSubagentWatchers(opened, opened, item.conversationId, identity, {}, context));
						const wrapped = final ? await finishStopped(opened, sandboxes, item.conversationId, context) : undefined;
						if (wrapped !== undefined) notice("info", wrapped);
					}
					notice("info", `Stopped ${item.label}.${watchers === undefined ? "" : ` ${watchers}`}`);
					requestActivity();
				}).then(() => {}),
			reload: () =>
				command(async () => {
					await resources.reload();
					// New spawns and switches see the files as they are now; running conversations keep their snapshots, but one
					// that never had a profile set follows `main`, which may have changed: its filter is recomputed.
					agents.reload();
					profiles.reload();
					void requestReconcile();
					update({ models: models() });
					warnResources();
					warnDefinitions();
					codemode.apply();
					await servers.reload();
					hooks.reload();
					// Trust was decided again: what appeared since the open in a project that had nothing to trust waits for /trust.
					if (resources.undecided) notice("warning", "Project resources are not trusted yet; /trust loads them.");
					notice(
						"info",
						`Reloaded: ${resources.skills.length} skills, ${resources.prompts.length} prompt templates, ${agents.all.length} agents, ${profiles.all.length} profiles, ${servers.servers.length} MCP servers, ${hooks.config.hooks.length} hooks.`,
					);
				}).then(() => {}),
			trust: () =>
				command(async () => {
					await resources.trust();
					agents.reload();
					profiles.reload();
					void requestReconcile();
					warnDefinitions();
					// The project's .pi/mcp.json and .pi/hooks.json, and its settings, are read only once the project is trusted.
					codemode.apply();
					await servers.reload();
					hooks.reload();
					notice("info", `Trusted ${location.cwd}: ${resources.skills.length} skills loaded.`);
				}).then(() => {}),
			notify: notice,
			startSwarm: (task) =>
				command(async () => {
					const profile = await profileOf(opened, current.id, context);
					if (!allowsCommand(profile, "swarm")) throw new Error(`/swarm is not in profile ${profile.name}`);
					const record = (await records()).find((candidate) => candidate.id === current.id);
					if (record?.owner !== undefined) throw new Error("A subagent cannot coordinate a swarm; switch to main or a branch");
					await servers.beforePrompt();
					await startSwarm(opened, current.id, task, swarm.tools);
					const expanded = REFERENCE_HINT.test(task) ? await expandReferences(task, host) : task;
					watchAnswer(await current.submit({ type: "input", content: swarmInput(expanded), whenBusy: "followUp" }, context));
					const known = await readMeta(location.directory);
					await writeMeta(location.directory, {
						messageCount: (known.messageCount ?? 0) + 1,
						...(known.firstMessage === undefined ? { firstMessage: oneLine(`/swarm ${task}`).slice(0, 200) } : {}),
					});
					requestActivity();
				}).then(() => {}),
			endSwarm: () =>
				command(async () => {
					notice("info", await endSwarm(opened));
					requestActivity();
				}).then(() => {}),
			swarmBoard: () => loadSwarmBoard(opened),
			// Not queued behind commands: a side question runs beside whatever the agent and the TUI are doing.
			btw: async (question, signal, onProgress) => {
				const agent = agentOf(state.conversation);
				const { messages } = await current.context(context);
				// The btw tools run on this machine even when the conversation's tools run in a sandbox; their dialogs say so.
				const target = await sandboxTarget(opened, current.id, context);
				const sandbox = target.kind === "sandbox" ? target.ref.name : target.kind === "blocked" ? "(not ready)" : undefined;
				const tools = createBtwTools({
					cwd: location.cwd,
					sessionId: location.id,
					sessionDirectory: location.directory,
					rex: inRex(),
					ask: (request, abort) => approvals.ask(request, abort),
					...(sandbox === undefined ? {} : { sandbox }),
				});
				await runBtw(accounts.models, agentModel(), agent.thinkingLevel, messages, question, signal, onProgress, tools);
			},
			status: async () => {
				accounts.sync();
				const working = await countWorking();
				return loadStatus({
					directory: location.directory,
					usageSince: (since) => usageSince(opened, since),
					cost: totalCost(await opened.usage(context)),
					conversations: state.conversations.length,
					working,
					...(accounts.pool.size > 1 ? { claudeAccounts: accounts.pool.status() } : {}),
				});
			},
			accounts: async () => {
				// Accounts added or removed from a shell (`pi-durable accounts`) join here too.
				accounts.sync();
				return loadAccounts({
					credentials: await modelRuntime.listCredentials(),
					providerName: (id) => modelRuntime.getProvider(id)?.name,
					active: accounts.pool.active,
				});
			},
			accountNames: () => extraAccountNames(),
			loginProviders: () => loginProviders(modelRuntime),
			loginOptions: () => loginOptions(modelRuntime),
			// Not queued behind commands: the dialog waits on the user while the agent keeps working.
			login: async (target, interaction) => {
				const getDeviceId = () => resources.settings.getOrCreateDeviceId();
				const what =
					target.kind === "account"
						? `Claude account "${target.name}"`
						: (modelRuntime.getProvider(target.id)?.name ?? target.id);
				try {
					if (target.kind === "account") {
						await loginAccount(target.name, interaction, { getDeviceId });
						accounts.reload([target.name]);
						notice("info", `Signed ${what} in; Claude requests fall back to it from now on (${accounts.pool.size} accounts).`);
						return;
					}
					const provider = loginOptions(modelRuntime).find(
						(candidate) => candidate.id === target.id && candidate.authType === target.method,
					);
					if (provider === undefined) {
						throw new Error(`${target.id} has no ${target.method === "oauth" ? "account" : "API key"} sign-in`);
					}
					const done = target.method === "oauth" ? `Logged in to ${provider.name}` : `Saved API key for ${provider.name}`;
					let lagged: string | undefined;
					try {
						await modelRuntime.login(provider.id, target.method, interaction, { getDeviceId });
					} catch (error) {
						// As pi's /login: the login is stored, only the local model state could not follow it.
						if (!(error instanceof CredentialSynchronizationError)) throw error;
						lagged = error.message;
					}
					if (provider.id === POOLED_PROVIDER) recordLogin(MAIN_ACCOUNT);
					// Dynamic catalogs stay empty until the first authenticated refresh, as after pi's /login.
					await modelRuntime
						.refresh({ providers: [provider.id], signal: AbortSignal.timeout(15_000) })
						.catch(() => undefined);
					update({ models: models() });
					const available = modelRuntime.getAvailableSnapshot().filter((model) => model.provider === provider.id);
					// As pi's /login: a conversation with no usable model gets the provider's default one.
					const ref = agentOf(state.conversation).model;
					const usable = ref !== undefined && modelRuntime.getModel(ref.provider, ref.modelId) !== undefined;
					const defaultId = defaultModelPerProvider[provider.id as keyof typeof defaultModelPerProvider];
					const fallback = usable ? undefined : available.find((model) => model.id === defaultId);
					if (fallback !== undefined) {
						const thinking: ModelThinkingLevel = agentOf(state.conversation).thinkingLevel ?? "off";
						await command(async () => {
							await current.configure(
								{ model: { provider: fallback.provider, modelId: fallback.id }, thinkingLevel: clampThinkingLevel(fallback, thinking) },
								context,
							);
						});
					}
					const selected = fallback === undefined ? "" : ` Selected ${fallback.provider}/${fallback.id}.`;
					if (lagged !== undefined) {
						notice("warning", `${done}, but local model state could not be synchronized: ${lagged}`);
					} else notice("info", `${done}; ${available.length} of its models are in /model.${selected}`);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (interaction.signal?.aborted === true || message === "Login cancelled") notice("info", "Login cancelled.");
					else notice("error", `Signing ${what} in failed: ${message}`);
				}
			},
			removeAccount: (name) =>
				command(async () => {
					if (!extraAccountNames().includes(name)) throw new Error(`No extra Claude account "${name}"`);
					removeAccount(name);
					accounts.reload();
					notice("info", `Removed Claude account "${name}".`);
				}).then(() => {}),
			// Queued like other commands, so a prompt sent while a sandbox is being made runs in it.
			sandbox: (argument) =>
				command(async () => {
					notice(
						"info",
						await setSessionSandbox(
							opened,
							sandboxes,
							argument.trim(),
							{ sessionId: location.id, cwd: location.cwd, notice },
							context,
						),
					);
				}).then(() => {}),
			sandboxKinds: () => sandboxes.kinds(),
			setProfile: (name) =>
				command(async () => {
					const id = current.id;
					const profile = await profileFor(id, name.trim());
					const outcome = await switchProfile(id, profile);
					const label = id === ROOT_CONVERSATION_ID ? "main" : `conversation #${id}`;
					notice(
						"info",
						outcome === "same"
							? `${label} already has profile ${profile.name}.`
							: outcome === "next"
								? `Profile ${profile.name} applies to ${label} when its current turn ends.`
								: `Profile ${profile.name} applies to ${label} from its next turn.`,
					);
				}).then(() => {}),
			spawnAgent: (agent, task) =>
				command(async () => {
					const expanded = REFERENCE_HINT.test(task) ? await expandReferences(task, host) : task;
					notice("info", await spawn(current.id, agent, expanded, context));
					requestScan();
					requestActivity();
				}).then(() => {}),
			research: (args) =>
				command(async () => {
					const profile = await profileOf(opened, current.id, context);
					if (!allowsCommand(profile, "research") || !allowsSkill(profile, "research")) {
						throw new Error(`/research is not in profile ${profile.name} (it needs the command and the research skill)`);
					}
					if (resources.featureSkill("research") === undefined) {
						throw new Error("The research skill is not installed or is disabled (pi/agent/skills/research); /reload after fixing it");
					}
					await prompt(current, `/skill:research ${args}`, "steer", undefined, true);
				}).then(() => {}),
			artifactList: async (quiet = false) => {
				if (artifacts === undefined) {
					if (!quiet) notice("info", ARTIFACTS_OFF);
					return undefined;
				}
				try {
					return await artifacts.list();
				} catch (error) {
					if (!quiet) fail(error);
					return undefined;
				}
			},
			artifacts: async (argument) => {
				if (artifacts === undefined) {
					notice("info", ARTIFACTS_OFF);
					return;
				}
				try {
					// Opening signs the browser in with a one-time login URL, which the notice never shows.
					notice("info", (await artifacts.command(argument)).message);
				} catch (error) {
					fail(error);
				}
			},
			trace: async () => {
				if (closing !== undefined) throw new Error("The session is closing");
				traceServer ??= startTraceServer({ directory: location.directory, backend: liveBackend(opened) });
				try {
					return (await traceServer).url;
				} catch (error) {
					traceServer = undefined;
					throw error;
				}
			},
			goal: (argument) =>
				command(async () => {
					const text = argument.trim();
					if (!text) {
						const goal = await opened.snapshot(Goal, current.id, context);
						notice("info", describeGoal(goal, totalCost(await opened.snapshot(UsageDoc, current.id, context)), Date.now()));
						return;
					}
					if ((CLEAR_WORDS as readonly string[]).includes(text.toLowerCase())) {
						notice("info", await clearGoal(current, Date.now(), context));
						requestGoal();
						return;
					}
					if (await isSubagent(current.id)) throw new Error("A subagent's conversation cannot take a goal; switch to main or a branch");
					const target = await sandboxTarget(opened, current.id, context);
					if (target.kind === "blocked" && !target.pending) throw new Error(`Not sent. ${target.reason}`);
					await servers.beforePrompt();
					const { message, submission } = await setGoal(current, opened, text, Date.now(), context);
					notice("info", message);
					const admitted = await opened.submission(submission, context);
					if (admitted !== undefined) watchAnswer(admitted);
					await countMessage(`/goal ${text}`);
					requestGoal();
				}).then(() => {}),
			queue: (argument) =>
				command(async () => {
					const text = argument.trim();
					const drop = /^drop\s+(\d+)$/iu.exec(text);
					if (!text) {
						const goal = await opened.snapshot(Goal, current.id, context);
						const idle = (await opened.snapshot(LiveDoc, current.id, context))?.run === undefined;
						const paused = idle && goal?.status !== "active" && !(await backgroundBusy(opened, current.id, context));
						notice("info", describeQueue(await opened.snapshot(Queue, current.id, context), paused));
					} else if (text.toLowerCase() === "clear") notice("info", await editQueue(current, opened, "clear", context));
					else if (drop !== null) notice("info", await editQueue(current, opened, { drop: Number(drop[1]) }, context));
					else if (text.toLowerCase() === "run") {
						const sent = await runNext(current, context);
						notice("info", sent === undefined ? "The queue is empty" : `Sent the next queued message: ${oneLine(sent).slice(0, 120)}`);
					} else {
						// UserPromptSubmit fires when a prompt is queued, with the user there to see a block, not when it is sent.
						const content = await hookedPrompt(current, text, await expandPrompt(current, text));
						if (content === undefined) return;
						const sent = await enqueue(current, opened, text, content, Date.now(), context);
						await countMessage(text);
						if (sent) notice("info", "Nothing to wait for: sent now.");
						else {
							const count = (await opened.snapshot(Queue, current.id, context))?.items.length ?? 0;
							notice("info", `Queued (${count} waiting); it runs once this conversation has finished everything.`);
						}
					}
					requestGoal();
					requestDrain();
				}).then(() => {}),
			todo: (argument) =>
				command(async () => {
					notice("info", await todoCommand(opened, current.id, argument, Date.now(), context));
					todoFollow.request();
				}).then(() => {}),
			schedule: (argument) =>
				command(async () => {
					const parsed = parseScheduleCommand(argument);
					const now = Date.now();
					if (parsed.kind === "list") {
						const doc = await opened.snapshot(Schedules, current.id, context);
						notice("info", describeSchedules(doc, now, await staleSchedules(opened, doc, context)));
						return;
					}
					if (parsed.kind === "cancel") notice("info", await schedules.cancel(current, current.id, parsed.target, now, context));
					else if (parsed.kind === "clear") notice("info", await schedules.clear(current, current.id, now, context));
					else {
						const { record } = await schedules.create(
							current,
							opened,
							current.id,
							{ prompt: parsed.prompt, request: parsed.request, ...(parsed.name === undefined ? {} : { name: parsed.name }), by: "user" },
							now,
							context,
						);
						notice("info", createdText(record, now));
						await countMessage(`/schedule ${argument.trim()}`);
					}
					requestActivity();
					requestGoal();
				}).then(() => {}),
			schedules: async () => Object.values((await opened.snapshot(Schedules, current.id, context))?.schedules ?? {}),
		};

		const savedModel = agentOf(state.conversation).model;
		if (savedModel === undefined) notice("warning", "No model configured; select one with /model.");
		else if (modelRuntime.getModel(savedModel.provider, savedModel.modelId) === undefined) {
			notice("warning", `Saved model is unavailable: ${savedModel.provider}/${savedModel.modelId}`);
		}
		if (initial?.fallbackMessage !== undefined) notice("info", initial.fallbackMessage);
		if (resources.undecided) {
			notice("warning", "Project resources (skills, prompts) are not trusted yet; /trust loads them.");
		}
		warnResources();
		warnDefinitions();
		// --sandbox marks the session's sandbox pending before recovered work resumes, so nothing runs on this machine
		// while it is being made.
		let startSandbox: string | undefined;
		if (options.sandbox !== undefined) {
			try {
				startSandbox = options.sandbox || sandboxes.sbx.config.defaultKind;
				const target = parseSandboxArgument(startSandbox, sandboxes.kinds(), location.id);
				// Reattaching the healthy current sandbox blocks nothing; anything else waits for it.
				if (needsPending(await opened.snapshot(SessionSandbox, context), target.name)) {
					await markSessionSandboxPending(opened, target.name, target.kind, context);
				}
			} catch (error) {
				fail(error);
				startSandbox = undefined;
			}
		}
		if (startSandbox === undefined) {
			// Nobody is making a sandbox left pending by a process that died: tools fail instead of waiting for it.
			await failStalePending(opened, context);
			const problem = sessionSandboxProblem(await opened.snapshot(SessionSandbox, context));
			if (problem !== undefined) notice("warning", problem);
		}
		// `--agent` and `--profile` (resolved before the session opened) set up main before recovered work resumes, the
		// profile first, so instructions never run without it; a switch while main is busy waits for its turn.
		if (startup.agent !== undefined) {
			await switchProfile(root.id, startup.agent.profile, true);
			await root.configure(startup.agent.change, context);
		} else if (startup.profile !== undefined) {
			await switchProfile(root.id, await profileFor(root.id, startup.profile), true);
		}
		// Switches left waiting by an earlier process, and filters against what is installed now, before anything runs.
		await requestReconcile();
		// A goal still pursued when the session closed goes on, with its time, turns and spend counted from now.
		for (const summary of state.conversations) {
			const goal = await opened.snapshot(Goal, summary.id, context);
			if (goal?.status !== "active" && goal?.status !== "paused") continue;
			const handle = await opened.conversation(summary.id, context);
			const baseline = totalCost(await opened.snapshot(UsageDoc, summary.id, context));
			if (handle !== undefined) await resumeGoal(handle, Date.now(), baseline, context);
		}
		requestGoal();
		todoFollow.request();
		// A file restore a crash cut short is finished before anything runs on half-restored files.
		const restored = await checkpoints
			.recover(context)
			.catch((error: unknown) => `A file restore was interrupted and could not be finished: ${error instanceof Error ? error.message : String(error)}`);
		if (restored !== undefined) notice("warning", restored);
		// Before recovered work resumes, which may ask at once.
		approvals.onAsk = (request) => void hooks.notification(request.message, request.title);
		// Recovered work from an interrupted turn continues now.
		harness.resume();
		requestDrain();
		// SessionStart hooks run beside the TUI coming up; their context goes to the conversation the session opens on (main
		// when that is a subagent's), and the first prompt waits for it (`hookedPrompt`).
		const startOn = state.conversations.find((summary) => summary.id === current.id)?.kind === "subagent" ? root : current;
		sessionStarted = hooks
			.compacted(opened, userFacing(), context)
			.then(() => hooks.sessionStart(opened, startOn, options.startSource ?? (location.created ? "startup" : "resume"), context));
		// A schedule's fire goes as a typed prompt does: after the SessionStart hooks' context (a fire past due at reopen
		// wakes with `resume()` above), with a switch left waiting applied first, and never as one of the TUI's commands
		// (a model may have written it). Resolved only now, so a fire woken earlier (a submit enables scheduling) waits too.
		scheduleExpander.resolve(async (id, text, within) => {
			await awaitWithContext(sessionStarted, within);
			const to = await opened.conversation(id, within);
			if (to === undefined) throw new Error(`Conversation ${id} does not exist`);
			if (pendingSwitches.has(id)) await promote(id);
			return expandPrompt(to, text, false, within);
		});
		if (startSandbox !== undefined) void controller.sandbox(startSandbox);
		// Messages from other sessions, also those sent while this one was closed.
		// Prompts and Esc from `pi-durable follow` panes (a /tree branch opened beside this one in Rex) go to their branch.
		const stopInbox = startInbox(location.directory, opened, report, {
			prompt: async (id, text, whenBusy, requestId) => {
				const target = await opened.conversation(id, context);
				if (target === undefined) throw new Error(`Conversation ${id} does not exist`);
				await prompt(target, text, whenBusy, requestId);
			},
			// Not awaited: an abort waits for the run to stop, and later inbox files should not wait behind it.
			abort: async (id) => {
				void (async () => (await opened.conversation(id, context))?.abort(context))().catch(fail);
			},
		});
		// Comments and chat from the artifacts server, also those queued while the session was closed.
		artifacts?.start(notice);
		requestActivity();

		return {
			view: {
				current: () => state,
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			},
			controller,
			resources,
			approvals,
			agents,
			profiles,
			mcp: servers,
			close(reason = "other") {
				closing ??= (async () => {
					stopInbox();
					// Before the Harness closes: a delivery being submitted finishes, and the server marks the session offline.
					await artifacts?.stop();
					// A `!` command still running is aborted and recorded as cancelled, as pi does on exit.
					await shells.close();
					approvals.onAsk = undefined;
					// Best effort and bounded (`SESSION_END_MS`), while the session is still open for the hooks to read.
					await hooks.sessionEnd(reason);
					unsubscribeRegistry();
					await reconcileChain;
					// The page loses its source with the Harness; a /trace in the next session starts a new one.
					await traceServer?.then((server) => server.close()).catch(() => {});
					if (activityPoll !== undefined) clearTimeout(activityPoll);
					await conversation.stop();
					await graphWatch.stop();
					await scanning;
					await activityRun;
					await goalRun;
					await todoFollow.stop();
					// The dashboard shows a closed session without live status.
					await writeMeta(location.directory, { live: undefined }).catch(() => {});
					// The TUI is gone by now, so anything left behind is said on stderr.
					for (const line of await closeBackgroundSandboxes(
						opened,
						sandboxes,
						state.conversations.map((summary) => summary.id),
						context,
					).catch((error: unknown) => [`Background sandboxes were not cleaned up: ${String(error)}`])) {
						console.error(`pi-durable: ${line}`);
					}
					try {
						// Close writes no outcome: a running turn resumes with --continue.
						await opened.close(context);
						await accounts.pool.settle();
						await envs.cleanup(context);
					} finally {
						// After the Harness, so no call is left on a closed server; always, so no stdio server outlives us.
						await servers.close().catch(() => {});
						await codemode.close().catch(() => {});
						await location.release();
					}
					// Like pi, a session nobody wrote to is not kept, so /new and plain starts leave nothing behind.
					if (location.created && (await readMeta(location.directory)).messageCount === undefined) {
						await removeSession(location.directory);
					}
				})();
				return closing;
			},
		};
	} catch (error) {
		await harness?.close(context).catch(() => {});
		await mcp?.close().catch(() => {});
		await sessionCodemode?.close().catch(() => {});
		await location.release().catch(() => {});
		// A session made for this start that failed to open (a bad `--profile`, say) is not left behind.
		if (location.created && (await readMeta(location.directory).catch(() => undefined))?.messageCount === undefined) {
			await removeSession(location.directory).catch(() => {});
		}
		throw error;
	}
}

/** The providers pi signs in to through OAuth, by id. */
function loginProviders(runtime: ModelRuntime): LoginProvider[] {
	return runtime
		.getProviders()
		.filter((provider) => provider.auth.oauth !== undefined)
		.map((provider) => ({ id: provider.id, name: provider.name }))
		.sort((left, right) => left.id.localeCompare(right.id));
}

/** Every way pi signs in to a provider, as its /login lists them: an account (OAuth), an API key, and whether one is set. */
function loginOptions(runtime: ModelRuntime): AuthSelectorProvider[] {
	const options: AuthSelectorProvider[] = [];
	for (const provider of runtime.getProviders()) {
		const auth = runtime.getProviderAuthStatus(provider.id);
		const source = auth.label ?? auth.source;
		const status = auth.configured
			? {
					type: runtime.isUsingOAuth(provider.id) ? ("oauth" as const) : ("api_key" as const),
					...(source === undefined ? {} : { source }),
				}
			: undefined;
		const common = {
			id: provider.id,
			name: provider.name,
			subscription: provider.auth.oauth?.isSubscription === true,
			...(status === undefined ? {} : { status }),
		};
		if (provider.auth.oauth) options.push({ ...common, authType: "oauth", method: provider.auth.oauth });
		if (provider.auth.apiKey) options.push({ ...common, authType: "api_key", method: provider.auth.apiKey });
	}
	// Stable, so a provider's account sign-in stays above its API key.
	return options.sort(compareProviders);
}

/** References (`@session:`, `@agent:`, `@label:`) are expanded only when an input may hold one. */
const REFERENCE_HINT = /@(session|agent|label):/u;

/** What a conversation with a run is doing, in a few words. */
function liveStatus(live: LiveState): string {
	const tool = live.tools?.find((slot) => slot.status === "running");
	if (tool !== undefined) return `running ${tool.name}`;
	const parked = live.tools?.find((slot) => slot.status === "sleeping" || slot.status === "waiting");
	if (parked !== undefined) return `waiting on ${parked.name}`;
	if (live.generation?.retry !== undefined) return "retrying";
	if (live.compactions?.[0] !== undefined) return "compacting";
	if (live.generation !== undefined) return "writing";
	return "working";
}

function totalCost(usage: UsageState | undefined): number {
	if (usage === undefined) return 0;
	let total = 0;
	for (const entry of [...Object.values(usage.models), ...Object.values(usage.tools)]) total += entry.cost.total;
	return total;
}

/** The newest answer's text in a view, for /copy. */
export function lastAnswer(view: ConversationView): string | undefined {
	for (const entry of [...view.entries].reverse()) {
		const message = entry.model?.[0];
		if (entry.kind !== "pi.assistant" || message?.role !== "assistant") continue;
		const text = (message as AssistantMessage).content
			.flatMap((block) => (block.type === "text" ? [block.text] : []))
			.join("");
		if (text) return text;
	}
	return undefined;
}

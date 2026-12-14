// What pi-durable sends a model, without calling one: the real extensions a session installs (`src/runtime.ts`) on a
// throwaway Harness whose model is a stand-in that records each request and answers it at once. `pi-durable prompt-stats`
// measures it; `pi-durable evals` sends it to a real model (`src/prompt-evals.ts`). See docs/pi-durable.md, "Prompt evals".

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context as ChordContext } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	createModels,
	fauxAssistantMessage,
	type FauxResponseStep,
	fauxProvider,
	fauxToolCall,
	type Message,
	type Model,
	type Models,
	type Tool,
} from "@earendil-works/pi-ai";
import { getCurrentSystemMessage, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { type ConversationId, Harness, type ModelRef } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ModelRuntime } from "#pi/index.js";
import { openAccounts } from "./accounts.ts";
import { Agents } from "./agents.ts";
import { createAntigravity } from "./antigravity.ts";
import { Approvals } from "./approvals.ts";
import { type Artifacts, createArtifacts, readArtifactsConfig } from "./artifacts.ts";
import { createCapabilities } from "./capabilities.ts";
import { readCodemodeSetting, SessionCodemode } from "./codemode.ts";
import { createGoals } from "./goals.ts";
import { createCodingRegistry, createHarnessSettings, ExecutionEnvs, findInitialAgentModel } from "./harness-setup.ts";
import type { Host } from "./host.ts";
import { McpServers } from "./mcp.ts";
import { createMessaging } from "./messaging.ts";
import { Profiles } from "./profiles.ts";
import { createResearch } from "./research.ts";
import { PiResources } from "./resources.ts";
import { Sandboxes } from "./sandbox.ts";
import { createSandboxTools } from "./sandbox-tools.ts";
import { createSchedules } from "./schedules.ts";
import { createOrchestration } from "./subagent.ts";
import { createSwarm } from "./swarm.ts";
import { createTodo } from "./todo.ts";
import { createWatchExtension } from "./watch.ts";

const context: ChordContext = BACKGROUND_CONTEXT;

/**
 * The extensions `openDurable` installs that this capture leaves out, and why; every other `registry.install` there must
 * have its counterpart here (tests/prompt-evals.test.ts reads runtime.ts to check): none of these adds a tool or a
 * prompt section.
 */
export const LEFT_OUT = {
	captureReset: "a hook that resets checkpoints' pre-images",
	"hooks.extension": "the user's hooks.json hooks: they run commands and only change tool calls and inputs",
	"checkpoints.extension": "hooks recording file pre-images for /rewind",
	createSpillExtension: "an afterTool hook that bounds large outputs",
} as const;

export interface CaptureOptions {
	/** The directory the session would run in: its AGENTS.md files, skills, settings. */
	readonly cwd: string;
	/** Connect pi's MCP servers (as a session does, in the background) and wait for them, at most this many ms. */
	readonly mcpWaitMs?: number;
	/** Also capture a subagent's first request: the agent it runs as (its instructions, model and profile). */
	readonly subagent?: string;
	/** The main conversation's model; default pi's own choice for a new session (settings, then the first available). */
	readonly model?: ModelRef;
	/** The user message; default a placeholder. */
	readonly prompt?: string;
	/** Model access; default pi's model runtime behind pi-durable's account pool, as a session has. */
	readonly models?: Models;
}

/** One request as the provider would get it. */
export interface CapturedRequest {
	readonly model: ModelRef;
	/** The system prompt's sections in order, each as sent (tagged ones with their tags). */
	readonly sections: readonly { readonly key: string; readonly text: string }[];
	/** The sections joined as providers join them. */
	readonly systemPrompt: string;
	/** The tool declarations offered with the request. */
	readonly tools: readonly Tool[];
	/** The whole request context, for replaying it with another user message (`withPrompt`). */
	readonly context: Context;
	/** The stream options the Harness passed (thinking level and the like), without its abort signal. */
	readonly options: Record<string, unknown>;
	/** The `Models` method the Harness sent it with. */
	readonly method: RequestMethod;
}

export type RequestMethod = "stream" | "streamSimple";

export interface Captured {
	readonly cwd: string;
	readonly main: CapturedRequest;
	readonly subagent?: CapturedRequest & { readonly agent: string };
	/** MCP servers: connected ones, and those left out (not asked for, failed, still connecting). */
	readonly mcp: { readonly asked: boolean; readonly servers: readonly string[] };
	/** The models the capture used, for `pi-durable evals` to send to a real model with the same auth. */
	readonly models: Models;
	readonly close: () => Promise<void>;
}

/** The marker a capture's main conversation answers the subagent call with; the child's request comes next. */
const SUBAGENT_TASK = "Say done.";

/**
 * A request's system prompt as pi-ai replays it for providers (`getCurrentSystemMessage`): the leading message's base
 * text, if any, then its named sections in order.
 */
export function requestSections(request: Context): { key: string; text: string }[] {
	const system = getCurrentSystemMessage(request.messages);
	if (system === undefined) return request.systemPrompt ? [{ key: "(system)", text: request.systemPrompt }] : [];
	const base =
		typeof system.content === "string" ? system.content : system.content.map((part) => part.text).join("");
	return [
		...(base.length > 0 ? [{ key: "(system)", text: base }] : []),
		...Object.entries(system.sections ?? {}).flatMap(([key, text]) => (text === null ? [] : [{ key, text }])),
	];
}

export function describeRequest(
	model: Model<never> | ModelRef,
	request: Context,
	options: object,
	method: RequestMethod = "streamSimple",
): CapturedRequest {
	const { signal: _signal, ...rest } = options as Record<string, unknown>;
	return {
		model: "modelId" in model ? model : { provider: model.provider, modelId: model.id },
		sections: requestSections(request),
		systemPrompt: request.systemPrompt ?? getCurrentSystemPrompt(request.messages),
		tools: request.tools ?? getCurrentTools(request.messages),
		context: request,
		options: rest,
		method,
	};
}

/** `request` with its last user message replaced by `prompt`: the same system prompt and tools, another question. */
export function withPrompt(request: Context, prompt: string): Context {
	const messages = [...request.messages];
	const last = messages.findLastIndex((message) => message.role === "user");
	const user: Message = { role: "user", content: prompt, timestamp: Date.now() };
	if (last === -1) messages.push(user);
	else messages[last] = user;
	return { ...request, messages };
}

/**
 * `real` for everything but requests: those are recorded and answered by `respond` through a faux provider, so the
 * Harness runs its whole request preparation and nothing reaches a provider.
 */
export function captureModels(
	real: Models,
	respond: (
		model: Model<never>,
		request: Context,
		options: object,
		method: RequestMethod,
	) => AssistantMessage | Promise<AssistantMessage>,
): Models {
	// A provider per request, so requests that overlap (a parallel fan-out) never take each other's answers.
	const answer = (method: RequestMethod, model: Model<never>, request: Context, options?: object): AssistantMessageEventStream => {
		const faux = fauxProvider();
		const stand = createModels();
		stand.setProvider(faux.provider);
		const step: FauxResponseStep = async () => respond(model, request, options ?? {}, method);
		faux.setResponses([step]);
		return stand.stream(faux.getModel(), request);
	};
	return new Proxy(real, {
		get(target, property, receiver) {
			if (property === "stream" || property === "streamSimple") {
				return (model: Model<never>, request: Context, options?: object) => answer(property, model, request, options);
			}
			if (property === "complete" || property === "completeSimple") {
				const method = property === "complete" ? "stream" : "streamSimple";
				return async (model: Model<never>, request: Context, options?: object) =>
					answer(method, model, request, options).result();
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** The requests a new session in `cwd` would send: main's first, and a subagent's when asked for. */
export async function capturePrompts(options: CaptureOptions): Promise<Captured> {
	const directory = await mkdtemp(join(tmpdir(), "pi-durable-prompt-"));
	const cleanups: (() => Promise<void> | void)[] = [() => rm(directory, { recursive: true, force: true })];
	const close = async () => {
		for (const cleanup of cleanups.reverse()) await cleanup();
	};
	try {
		const modelRuntime = await ModelRuntime.create();
		const resources = await PiResources.load(options.cwd);
		const real = options.models ?? openAccounts(modelRuntime).models;
		const registry = createCodingRegistry(resources);
		const profiles = new Profiles(resources);
		const agents = new Agents(resources, modelRuntime);
		registry.install(createCapabilities(registry, profiles));
		const approvals = new Approvals();
		const sandboxes = new Sandboxes();
		const host: Host = {
			sessionId: `0000000000000-prompt-capture`,
			sessionDir: directory,
			cwd: options.cwd,
			agents,
			profiles,
			registry,
			sandboxes,
			harness: undefined,
		};
		const { orchestration, tasks } = createOrchestration(host);
		registry.install(tasks);
		registry.install(orchestration);
		registry.install(createSwarm(host, orchestration).extension);
		registry.install(createWatchExtension(options.cwd));
		registry.install(createMessaging(host));
		const artifactsSetup = await readArtifactsConfig();
		const artifacts: Artifacts | undefined =
			artifactsSetup.config === undefined ? undefined : createArtifacts(host, artifactsSetup.config, { approvals });
		if (artifacts !== undefined) registry.install(artifacts.extension);
		registry.install(createResearch(options.cwd));
		registry.install(createSandboxTools(host, approvals));
		const codemode = new SessionCodemode(registry, () => readCodemodeSetting(resources.settings));
		codemode.apply();
		cleanups.push(() => codemode.close());
		registry.install(createAntigravity(approvals));
		const mcpServers: string[] = [];
		if (options.mcpWaitMs !== undefined) {
			const servers = new McpServers({
				registry,
				cwd: options.cwd,
				agentDir: resources.agentDir,
				projectTrusted: () => resources.commandsTrusted,
				notice: () => {},
				providerToken: async (provider) => {
					try {
						return (await modelRuntime.getAuth(provider))?.auth.apiKey;
					} catch {
						return undefined;
					}
				},
				openUrl: () => {},
				codemode,
			});
			servers.start();
			cleanups.push(() => servers.close());
			await Promise.race([servers.ready(), new Promise((resolve) => setTimeout(resolve, options.mcpWaitMs).unref())]);
			for (const server of servers.servers) {
				if (server.connection?.state === "connected") mcpServers.push(server.entry.name);
			}
		}
		registry.install(createGoals({ evaluator: () => undefined, maxTurns: () => undefined, maxCost: () => undefined }));
		registry.install(createTodo());
		registry.install(createSchedules({ harness: () => host.harness }).extension);

		const requests: { conversation: "main" | "child"; request: CapturedRequest }[] = [];
		let mainCalls = 0;
		const models = captureModels(real, (model, request, streamOptions, method) => {
			const child = /You are the subagent \\"/u.test(JSON.stringify(request.messages));
			requests.push({ conversation: child ? "child" : "main", request: describeRequest(model, request, streamOptions, method) });
			if (!child && options.subagent !== undefined && mainCalls++ === 0) {
				return fauxAssistantMessage(
					fauxToolCall("subagent", { agent: options.subagent, task: SUBAGENT_TASK, isolation: "none" }),
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage("done");
		});
		const envs = new ExecutionEnvs(options.cwd);
		cleanups.push(() => envs.cleanup(context));
		const harness = await Harness.open(
			await openNodeSqliteStorage(join(directory, "session.sqlite")),
			{ models, registry, settings: createHarnessSettings(resources.settings), env: envs.env },
			context,
		);
		host.harness = harness;
		cleanups.push(() => harness.close(context));
		const model = options.model ?? (await findInitialAgentModel(resources.settings, modelRuntime)).model;
		if (model === undefined) throw new Error("no model is configured: sign in with pi first, or pass a model");
		const root = await harness.root(context, { agent: { cwd: options.cwd, model } });
		harness.resume();
		await (await root.submit({ type: "input", content: options.prompt ?? "Hello." }, context)).wait(context);
		const main = requests.find((request) => request.conversation === "main")?.request;
		if (main === undefined) throw new Error("the main conversation sent no request");
		const child = requests.find((request) => request.conversation === "child")?.request;
		if (options.subagent !== undefined && child === undefined) {
			throw new Error(`subagent ${options.subagent} sent no request (unknown agent, or one that runs on Antigravity?)`);
		}
		return {
			cwd: options.cwd,
			main,
			...(child === undefined ? {} : { subagent: { ...child, agent: options.subagent! } }),
			mcp: { asked: options.mcpWaitMs !== undefined, servers: mcpServers },
			models: real,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

export type { ConversationId };

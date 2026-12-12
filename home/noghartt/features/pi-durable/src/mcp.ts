// MCP client for pi-durable: pi's built-in MCP extension (dist/extensions/mcp) carried over to Durable's registry.
// Configuration (mcp.json in the agent dir and the trusted project's .pi/mcp.json), connections, transports, header
// and OAuth auth, the credential store (mcp-auth.json), tool and resource adapters and the `/mcp` manager view are
// pi's own modules; this file only maps them onto Durable extensions. See docs/pi-durable.md (MCP).

import { type Extension, type Registry, section, type ToolRegistration } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createMcpToolName, mcpNamespace, mcpServerSummary, StdioTransport } from "@earendil-works/pi-mcp";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { resolve } from "node:path";
import {
	getMcpToolExposure,
	type LoadedMcpConfig,
	loadMcpConfig,
	type McpExposure,
	type McpServerConfigPatch,
	type McpServerEntry,
	updateMcpServerConfig,
} from "#pi/extensions/mcp/config.js";
import { MCP_SERVERS_SECTION, renderServersSection } from "#pi/extensions/mcp/index.js";
import { createMcpResourceToolDefinitions } from "#pi/extensions/mcp/resources.js";
import type {
	McpOAuthCredentialStore,
	McpServerConnection,
	McpServerLog,
	McpTransportFactory,
} from "#pi/extensions/mcp/runtime.js";
import { loadMcpRuntime } from "#pi/extensions/mcp/runtime.lazy.js";
import { createMcpToolDefinition } from "#pi/extensions/mcp/tools.js";
import type { McpMenu, McpUi } from "#pi/extensions/mcp/ui.js";
import type { McpSignInPrompt } from "#pi/extensions/mcp/oauth.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { profileOf } from "./capabilities.ts";
import { allowsMcpServer, globMatch, MCP_SERVERS, MCP_TOOLS } from "./profiles.ts";
import { envPolicy, scrubbedEnv } from "./shell-env.ts";

/**
 * The servers the conversation of the resource tool call in progress may reach (its profile, every layer): pi's resource
 * tools ask `servers()` with no notion of a caller, so the Durable wrapper runs each call inside this scope.
 */
const resourceScope = new AsyncLocalStorage<(server: string) => boolean>();

/** How long the first prompt waits for servers still connecting, as pi's first prompt waits for `direct` ones. */
const STARTUP_WAIT_MS = 10_000;
/** The core extension: the `mcp_servers` prompt section and the resource tools. */
export const MCP_EXTENSION = "mcp";
/** Each server's tools are one extension, so its code mode namespace is listed while it is selected. */
export const serverExtensionName = (server: string): string => `mcp:${server}`;

const EXPOSURE_DESCRIPTIONS: Record<Exclude<McpExposure, "hidden">, string> = {
	codemode: "called from codemode scripts, which find them with searchTools()",
	deferred: "not declared until tool_search loads them, then called directly; no codemode needed",
	direct: "declared to the model like built-in tools",
};

export const MCP_USAGE = "Usage: /mcp, /mcp login [server], /mcp logout [server], /mcp reconnect [server], /mcp status";

type Level = "info" | "warning" | "error";

/** One configured server; `connection` is set while it is enabled. */
export interface McpServerState {
	entry: McpServerEntry;
	connection?: McpServerConnection;
	/** Settles when the newest connection attempt connected or failed. */
	ready?: Promise<void>;
	attempt?: symbol;
	closing?: Promise<void>;
	/** The last action's outcome, shown in the server's menu. */
	message?: string;
}

export interface McpOptions {
	readonly registry: Registry;
	readonly cwd: string;
	readonly agentDir: string;
	readonly projectTrusted: () => boolean;
	readonly notice: (level: Level, message: string) => void;
	/** The token of a pi provider, for servers with `auth.provider`. */
	readonly providerToken?: (provider: string) => Promise<string | undefined>;
	readonly openUrl?: (url: string) => void;
	/** Tests: a transport instead of stdio/HTTP, a credential store and a log off the agent dir, a config source. */
	readonly createTransport?: McpTransportFactory;
	readonly credentials?: McpOAuthCredentialStore;
	readonly logPath?: string;
	readonly loadConfig?: () => LoadedMcpConfig;
	/**
	 * The session's code mode (`src/codemode.ts`). While it is `active` the session owns the `codemode` extension and
	 * MCP never installs or removes it; otherwise MCP installs `forMcp()` while a server's tools need it, as pi does.
	 */
	readonly codemode: { readonly active: boolean; forMcp(): Extension };
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const firstLine = (text: string): string => text.split("\n", 1)[0] ?? "";
const isEnabled = (server: McpServerState): boolean => server.entry.config.enabled !== false;
const exposureOf = (entry: McpServerEntry): McpExposure => entry.config.exposure ?? "codemode";
/** Exposures the server's tools can have, known from its config before it connects. */
const configuredExposures = (entry: McpServerEntry): Set<McpExposure> =>
	new Set([exposureOf(entry), ...Object.values(entry.config.toolExposure ?? {})]);
/** Whether some of the server's tools are reachable; a server with every tool hidden offers nothing. */
const offersTools = (entry: McpServerEntry): boolean => [...configuredExposures(entry)].some((exposure) => exposure !== "hidden");

/**
 * `readOnlyTools` is pi-durable's own key of a global server entry: the server's tool names (or globs, as profiles take
 * them) that count as read-only wherever `readOnlyHint` would make them so (`mcp: readonly`, safe replay). pi's
 * validator keeps keys it does not know and nothing in pi reads this one, so `pi` accepts the same file.
 */
const isNameList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);

/** The entry's `readOnlyTools` once `checkReadOnlyTools` passed it; undefined when absent or empty. */
function readOnlyGlobs(entry: McpServerEntry): readonly string[] | undefined {
	const value = (entry.config as unknown as Record<string, unknown>).readOnlyTools;
	return isNameList(value) && value.length > 0 ? value : undefined;
}

/**
 * Drops `readOnlyTools` where it may not stand, saying why: a project's `.pi/mcp.json` must not decide which tools
 * read-only agents get, and a malformed value would make a typo grant or withhold tools unnoticed. (A project
 * override of a global server cannot carry it either: pi's loader refuses overrides with keys other than `enabled`,
 * `exposure` and `toolExposure`, and says so in its own error.) The server stays, without the list.
 */
function checkReadOnlyTools(loaded: LoadedMcpConfig): LoadedMcpConfig {
	const errors = [...loaded.errors];
	const servers = loaded.servers.map((entry) => {
		const { readOnlyTools, ...config } = entry.config as unknown as Record<string, unknown>;
		if (readOnlyTools === undefined) return entry;
		const reason =
			entry.scope !== "global"
				? "readOnlyTools is only allowed in the global mcp.json; ignored"
				: isNameList(readOnlyTools)
					? undefined
					: "readOnlyTools must be a list of tool names or globs (non-empty strings); ignored";
		if (reason === undefined) return entry;
		errors.push(`${entry.source}: server "${entry.name}": ${reason}`);
		return { ...entry, config: config as unknown as McpServerEntry["config"] };
	});
	return { ...loaded, servers, errors };
}

/** What `/mcp` says about the server's `readOnlyTools`: how many of its tools they cover once it is connected. */
function describeReadOnlyTools(server: McpServerState): string | undefined {
	const globs = readOnlyGlobs(server.entry);
	if (globs === undefined) return undefined;
	const tools = server.connection?.state === "connected" ? server.connection.tools : undefined;
	const covered = tools?.filter((tool) => globs.some((glob) => globMatch(glob, tool.name))).length;
	return `Read-only by config (readOnlyTools): ${covered === undefined ? `${globs.length} entries` : `${covered} of ${tools!.length} tools`}`;
}

/** Short state for lists and notices; `withError` appends the first line of a failure. */
export function describeState(server: McpServerState, withError = true): string {
	if (!isEnabled(server)) return "disabled";
	const connection = server.connection;
	if (connection === undefined) return "starting";
	switch (connection.state) {
		case "needs-auth":
			return "needs sign-in";
		case "failed":
			return withError ? `failed: ${firstLine(connection.error ?? "unknown error")}` : "failed";
		case "connected": {
			const { tools, hasResources } = connection;
			return `connected · ${tools.length} tool${tools.length === 1 ? "" : "s"}${hasResources ? " · resources" : ""}`;
		}
		case "connecting":
			return "connecting…";
		default:
			return connection.state;
	}
}

/** Servers that need the user first. */
function attentionRank(server: McpServerState): number {
	if (!isEnabled(server)) return 5;
	switch (server.connection?.state) {
		case "needs-auth":
			return 0;
		case "failed":
			return 1;
		case "disconnected":
			return 2;
		case "connected":
			return 4;
		default:
			return 3;
	}
}

function describeTransport(entry: McpServerEntry): string {
	const config = entry.config;
	if ("url" in config && config.url !== undefined) return config.url;
	return "command" in config ? [config.command, ...(config.args ?? [])].join(" ") : "";
}

type McpRuntime = Awaited<ReturnType<typeof loadMcpRuntime>>;

/**
 * Stdio servers start from the scrubbed environment (Secrets in commands) with their configured `env` on top, which wins
 * (a key the scrub drops reaches the server that names it): pi's stdio transport lays the configured env over all of
 * `process.env`, so every server, and any shell tool it offers the model, would see every secret. Computed at each
 * (re)connect; HTTP transports are left alone.
 */
export function scrubbingStdio(create: McpTransportFactory): McpTransportFactory {
	return (entry, cwd, authProvider) => {
		const transport = create(entry, cwd, authProvider);
		if (!(transport instanceof StdioTransport) || transport.options.inheritEnv === false || !envPolicy().enabled) return transport;
		return new StdioTransport({ ...transport.options, env: { ...scrubbedEnv(), ...transport.options.env }, inheritEnv: false });
	};
}

/** `schema` compiled as Durable compiles parameters and structured output; undefined when it cannot be. */
function validator(schema: object): ReturnType<typeof compile> | undefined {
	try {
		return compile(schema, { formats, unresolvedRefs: "reject" });
	} catch {
		return undefined;
	}
}

const compiles = (schema: object): boolean => validator(schema) !== undefined;

type PiToolDefinition = ReturnType<typeof createMcpToolDefinition>;

/**
 * A pi tool definition (an MCP tool or a resource tool) as a Durable tool. Exposure maps as pi's `toToolExposure`
 * does: `direct` is an ordinary tool, and `codemode` and `deferred` are both deferred tools, left out of the declared
 * tools and the codemode section, called by code mode scripts (which find them with `searchTools()`) or declared once
 * `tool_search` loads them. They differ only in which of the two the servers' config installs.
 */
function durableTool(
	definition: PiToolDefinition,
	exposure: McpExposure,
	readOnly: boolean,
	/** Resource tools: run each call with the servers its conversation's profile allows. */
	scoped = false,
): ToolRegistration {
	const parameters = definition.parameters as object;
	const output = definition.outputSchema as object | undefined;
	// A server's output schema Durable cannot compile would fail every call; scripts then get the text instead.
	const check = output === undefined ? undefined : validator(output);
	const structured = check !== undefined;
	return {
		name: definition.name,
		description: definition.description,
		parameters,
		...(structured ? { structuredOutputSchema: output } : {}),
		...(exposure === "direct" ? {} : { deferred: true as const }),
		// A read-only call cut off by a crash may simply run again; anything else is reported as interrupted.
		...(readOnly ? { replay: "safe" as const } : {}),
		async execute(args, api, context) {
			const call = () =>
				definition.execute(
					api.callId,
					args as never,
					context.abortSignal,
					(update) => {
						const text = update.content
							.flatMap((block) => (block.type === "text" ? [block.text] : []))
							.join("");
						if (text) api.output(`${text}\n`);
					},
					undefined as never,
				);
			let allowed: ((server: string) => boolean) | undefined;
			if (scoped) {
				const profile = await profileOf(api, api.conversationId, context);
				allowed = (server) => allowsMcpServer(profile, server);
			}
			const result = allowed === undefined ? await call() : await resourceScope.run(allowed, call);
			let value = (result as { structuredContent?: unknown }).structuredContent;
			// pi never checks results against the server's output schema, and servers break their own: a result whose
			// `structuredContent` does not match loses it (it is optional), so scripts still get the content.
			if (check !== undefined && value !== undefined && !check.check(value)) {
				const { structuredContent: _dropped, ...rest } = value as Record<string, unknown>;
				value = check.check(rest) ? rest : undefined;
			}
			return {
				output: result.content,
				details: result.details as never,
				...(structured && value !== undefined ? { structuredOutput: value as never } : {}),
				...((result as { isError?: boolean }).isError === true ? { isError: true } : {}),
			};
		},
	};
}

/**
 * The session's MCP servers: connects them in the background, keeps their tools in the registry as they come and go,
 * and runs the `/mcp` manager. One per open session.
 */
export class McpServers {
	readonly #options: McpOptions;
	#servers: McpServerState[] = [];
	#configErrors: string[] = [];
	#projectConfig: string | undefined;
	#autoEnableCodemode = true;
	#warnedUnreachable = false;
	#waitedForStartup = false;
	/** Aborted on close; work started for the session drops late results once it is. */
	readonly #session = new AbortController();
	readonly #background = new Set<Promise<void>>();
	readonly #listeners = new Set<() => void>();
	#credentials: McpOAuthCredentialStore | undefined;
	#log: McpServerLog | undefined;
	/** Tool name to the `<server>\0<tool>` it was given to, so names stay unique and stable for the session. */
	readonly #owners = new Map<string, string>();
	/** What each installed extension was built from, so unchanged ones are not published again. */
	readonly #installed = new Map<string, string>();
	/** Stored tokens of servers waiting for a sign-in, to notice one done elsewhere (`pi-durable mcp login`). */
	readonly #tokensAtSignIn = new Map<McpServerConnection, string>();
	#startup: Promise<void> = Promise.resolve();
	/** pi's MCP client, OAuth and transports, loaded only once a server is enabled (as pi's `runtime.lazy`). */
	#runtimeLoad: Promise<McpRuntime> | undefined;
	#rt: McpRuntime | undefined;

	constructor(options: McpOptions) {
		this.#options = options;
		// Installed before anything connects: the section is in place, and the core keeps its install position.
		options.registry.install(this.#coreExtension());
		this.#installed.set(MCP_EXTENSION, "");
	}

	get servers(): readonly McpServerState[] {
		return this.#servers;
	}

	get configErrors(): readonly string[] {
		return this.#configErrors;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(): void {
		for (const listener of [...this.#listeners]) listener();
	}

	#loadConfig(): LoadedMcpConfig {
		return checkReadOnlyTools(
			this.#options.loadConfig?.() ??
				loadMcpConfig({
					agentDir: this.#options.agentDir,
					cwd: this.#options.cwd,
					projectTrusted: this.#options.projectTrusted(),
				}),
		);
	}

	#runtime(): Promise<McpRuntime> {
		this.#runtimeLoad ??= loadMcpRuntime().then((runtime) => {
			this.#rt = runtime;
			return runtime;
		});
		return this.#runtimeLoad;
	}

	/** The credential store; every caller runs once a connection exists, so after the runtime loaded. */
	get #store(): McpOAuthCredentialStore {
		this.#credentials ??= this.#options.credentials ?? new this.#rt!.McpOAuthCredentialStore();
		return this.#credentials;
	}

	get #serverLog(): McpServerLog {
		this.#log ??= new this.#rt!.McpServerLog(this.#options.logPath ?? resolve(this.#options.agentDir, "mcp.log"));
		return this.#log;
	}

	/** Wait for the startup connections, so a subcommand sees their state. */
	ready(): Promise<void> {
		return this.#startup;
	}

	#find(name: string): McpServerState | undefined {
		return this.#servers.find((server) => server.entry.name === name);
	}

	#track<T>(work: Promise<T>): Promise<T> {
		const settled = work.then(
			() => undefined,
			() => undefined,
		);
		this.#background.add(settled);
		void settled.finally(() => this.#background.delete(settled));
		return work;
	}

	/** Read the configuration and connect every enabled server in the background; problems are noticed once. */
	start(): void {
		const loaded = this.#loadConfig();
		this.#apply(loaded);
		this.#servers = loaded.servers.map((entry) => ({ entry }));
		this.#publish();
		const enabled = this.#servers.filter(isEnabled);
		// One event-loop turn first, so the first frame renders before the client loads and servers spawn.
		const after = new Promise<void>((done) => setImmediate(done));
		this.#startup = this.#connectAll(enabled, true, after).catch((error: unknown) =>
			this.#options.notice("error", `MCP failed to load: ${errorMessage(error)}`),
		);
	}

	/** Re-read the configuration (`/reload`): new servers connect, removed ones close, changed ones start over. */
	async reload(): Promise<void> {
		const loaded = this.#loadConfig();
		this.#apply(loaded);
		const next: McpServerState[] = [];
		const closing: McpServerState[] = [];
		const added: McpServerState[] = [];
		for (const entry of loaded.servers) {
			const known = this.#find(entry.name);
			if (known !== undefined && JSON.stringify(known.entry.config) === JSON.stringify(entry.config)) {
				known.entry = entry;
				next.push(known);
				continue;
			}
			if (known !== undefined) closing.push(known);
			const server: McpServerState = { entry };
			next.push(server);
			if (isEnabled(server)) added.push(server);
		}
		for (const server of this.#servers) if (!next.some((kept) => kept.entry.name === server.entry.name)) closing.push(server);
		this.#servers = next;
		this.#publish();
		this.#emit();
		// In the background, so a slow server holds up neither /reload nor the next prompt; problems are noticed later.
		const closed = this.#track(Promise.all(closing.map((server) => this.#disconnect(server))));
		void this.#track(
			this.#connectAll(added, true, closed).catch((error: unknown) =>
				this.#options.notice("error", `MCP failed to load: ${errorMessage(error)}`),
			),
		);
	}

	#apply(loaded: LoadedMcpConfig): void {
		this.#configErrors = loaded.errors;
		this.#projectConfig = loaded.projectConfig;
		this.#autoEnableCodemode = loaded.autoEnableCodemode ?? true;
		this.#warnedUnreachable = false;
	}

	async #connectAll(servers: readonly McpServerState[], report: boolean, after?: Promise<unknown>): Promise<void> {
		if (servers.length === 0) {
			if (report) this.#reportProblems([]);
			return;
		}
		await Promise.all(servers.map((server) => this.#startConnection(server, after)));
		if (report && !this.#session.signal.aborted) this.#reportProblems(servers);
	}

	/** One notice for everything that needs the user: config errors and servers that failed or need a sign-in. */
	#reportProblems(servers: readonly McpServerState[]): void {
		const lines = this.#configErrors.map((error) => `config: ${error}`);
		for (const server of servers) {
			const state = server.connection?.state;
			if (state === "needs-auth" || state === "failed") lines.push(`${server.entry.name}: ${describeState(server)}`);
		}
		if (lines.length > 0) {
			this.#options.notice("warning", `MCP servers need attention: ${lines.join("; ")}. /mcp fixes them.`);
		}
	}

	/**
	 * The first prompt waits for the servers' first connection attempts, at most 10 s, so their tools are declared in
	 * its first request (pi waits only for `direct` servers; Durable resolves a codemode script's tools when it starts).
	 */
	async waitForStartup(): Promise<void> {
		if (this.#waitedForStartup) return;
		this.#waitedForStartup = true;
		const ready = this.#servers.flatMap((server) =>
			isEnabled(server) && offersTools(server.entry) && server.ready ? [server.ready] : [],
		);
		if (ready.length === 0) return;
		const all = Promise.all(ready).then(() => true);
		const within = (ms: number) => {
			let timer: NodeJS.Timeout | undefined;
			return Promise.race([
				all,
				new Promise<boolean>((done) => {
					timer = setTimeout(() => done(false), ms);
				}),
			]).finally(() => clearTimeout(timer));
		};
		if (await within(250)) return;
		this.#options.notice("info", `Waiting up to ${STARTUP_WAIT_MS / 1000} s for MCP servers to connect…`);
		if (!(await within(STARTUP_WAIT_MS))) {
			this.#options.notice("info", "MCP servers are still connecting; their tools join once connected.");
		}
	}

	/** Before each prompt: reconnect servers that wait for a sign-in when another process stored credentials since. */
	async beforePrompt(): Promise<void> {
		await this.waitForStartup();
		const signedIn = [...this.#tokensAtSignIn].filter(([connection, tokens]) => this.#storedTokens(connection) !== tokens);
		if (signedIn.length === 0) return;
		for (const [connection] of signedIn) this.#tokensAtSignIn.delete(connection);
		await Promise.allSettled(signedIn.map(([connection]) => connection.reconnect()));
	}

	#storedTokens(connection: McpServerConnection): string {
		const url = connection.oauthUrl;
		return url !== undefined ? JSON.stringify(this.#store.tokens(connection.name, url) ?? null) : "null";
	}

	#onConnectionChange(connection: McpServerConnection): void {
		if (connection.state !== "needs-auth") this.#tokensAtSignIn.delete(connection);
		else if (!this.#tokensAtSignIn.has(connection)) this.#tokensAtSignIn.set(connection, this.#storedTokens(connection));
		this.#publish();
		this.#emit();
	}

	/** Connect in the background; `server.ready` settles once connected or failed. Starts after `after`. */
	#startConnection(server: McpServerState, after?: Promise<unknown>): Promise<void> {
		const { signal } = this.#session;
		const attempt = Symbol();
		server.attempt = attempt;
		const isCurrent = () =>
			!signal.aborted && server.attempt === attempt && isEnabled(server) && this.#servers.includes(server);
		const ready = (async () => {
			await after;
			if (!isCurrent()) return;
			const runtime = await this.#runtime();
			if (!isCurrent()) return;
			const connection = new runtime.McpServerConnection({
				entry: server.entry,
				cwd: this.#options.cwd,
				createTransport: scrubbingStdio(this.#options.createTransport ?? runtime.createDefaultTransport),
				credentials: this.#store,
				...(this.#options.providerToken === undefined ? {} : { providerToken: this.#options.providerToken }),
				log: this.#serverLog,
				onTools: () => {
					if (isCurrent()) {
						this.#publish();
						this.#emit();
					}
				},
				onChange: (changed) => {
					if (isCurrent()) this.#onConnectionChange(changed);
					else this.#tokensAtSignIn.delete(changed);
				},
			});
			server.connection = connection;
			this.#emit();
			await connection.getClient().catch(() => undefined);
		})();
		server.ready = ready.catch(() => undefined);
		return ready;
	}

	async #disconnect(server: McpServerState): Promise<void> {
		const connection = server.connection;
		server.attempt = undefined;
		server.connection = undefined;
		this.#publish();
		this.#emit();
		if (connection === undefined) return;
		const closing = Promise.all([connection.close(), server.ready]).then(() => undefined);
		server.closing = closing;
		try {
			await closing;
		} finally {
			if (server.closing === closing) server.closing = undefined;
		}
	}

	// ---------------------------------------------------------------------------------------------------------------
	// Registry
	// ---------------------------------------------------------------------------------------------------------------

	/** Enabled servers with resources whose exposure is not `hidden`, which the resource tools reach. */
	#resourceServers(): McpServerConnection[] {
		return this.#servers.flatMap((server) =>
			server.connection?.hasResources === true && isEnabled(server) && exposureOf(server.entry) !== "hidden"
				? [server.connection]
				: [],
		);
	}

	/** The resource tools' exposure: the widest of the servers they reach; undefined without resources. */
	#resourceExposure(): McpExposure | undefined {
		const exposures = new Set(
			this.#servers
				.filter((server) => server.connection?.hasResources === true && isEnabled(server))
				.map((server) => exposureOf(server.entry)),
		);
		return (["direct", "codemode", "deferred"] as const).find((candidate) => exposures.has(candidate));
	}

	#coreExtension(): Extension {
		const exposure = this.#resourceExposure();
		const tools =
			exposure === undefined
				? []
				: createMcpResourceToolDefinitions({ exposure, servers: () => this.#scopedResourceServers() }).map((definition) =>
						durableTool(definition as PiToolDefinition, exposure, true, true),
					);
		return {
			name: MCP_EXTENSION,
			tools,
			// Only the servers the conversation's profile reaches: the others are not its to know about.
			sections: [
				section(MCP_SERVERS_SECTION, async (input, context) => {
					const profile = await profileOf(input.read, input.conversationId, context);
					const shown = this.#servers.filter((server) => allowsMcpServer(profile, server.entry.name));
					return renderServersSection(shown as never);
				}),
			],
		};
	}

	/** The resource servers, within the calling conversation's profile while a resource tool call runs. */
	#scopedResourceServers(): McpServerConnection[] {
		const allowed = resourceScope.getStore();
		const servers = this.#resourceServers();
		return allowed === undefined ? servers : servers.filter((server) => allowed(server.name));
	}

	/** The client of `server` for a call of `tool`, waiting for a reconnect in progress. */
	async #client(name: string, tool: string): Promise<McpServerConnection> {
		const server = this.#find(name);
		if (server === undefined || !isEnabled(server)) throw new Error(`MCP server "${name}" is disabled.`);
		await server.ready;
		const connection = server.connection;
		if (connection === undefined) throw new Error(`MCP server "${name}" is still starting.`);
		if (
			getMcpToolExposure(server.entry.config, tool) === "hidden" ||
			(connection.state === "connected" && !connection.tools.some((offered) => offered.name === tool))
		) {
			throw new Error(`MCP tool "${name}/${tool}" is no longer available.`);
		}
		return connection;
	}

	#serverExtension(server: McpServerState): Extension {
		const name = server.entry.name;
		const connection = server.connection;
		const summary = mcpServerSummary(server.entry.config.description, connection?.instructions);
		const namespace = {
			name: mcpNamespace(name),
			description: summary || `MCP server ${name}`,
			...(connection?.instructions ? { instructions: connection.instructions } : {}),
		};
		const tools: ToolRegistration[] = [];
		const offered = connection?.tools ?? [];
		const current = new Set<string>();
		// As pi and Codex: every tool whose name sanitizes to a shared one gets the hash suffix, whatever the order.
		const plain = [...new Set(offered.map((tool) => tool.name))].map((tool) => createMcpToolName(name, tool));
		// The user's own list of read-only tools (`readOnlyTools`), for servers whose annotations are missing or partial.
		const listed = readOnlyGlobs(server.entry);
		// A server that marks no tool either way gives `mcp: readonly` nothing to go on (`McpToolInfo.unannotated`),
		// unless the user says which of its tools are read-only: then that list is what `readonly` goes by.
		const unannotated =
			listed === undefined &&
			!offered.some(
				(tool) => tool.annotations?.readOnlyHint !== undefined || tool.annotations?.destructiveHint !== undefined,
			);
		for (const tool of offered) {
			const owner = `${name}\0${tool.name}`;
			const toolName = createMcpToolName(name, tool.name, (candidate) => {
				const existing = this.#owners.get(candidate);
				return (
					(existing !== undefined && existing !== owner) ||
					current.has(candidate) ||
					plain.indexOf(candidate) !== plain.lastIndexOf(candidate)
				);
			});
			this.#owners.set(toolName, owner);
			current.add(toolName);
			const exposure = getMcpToolExposure(server.entry.config, tool.name);
			if (exposure === "hidden") continue;
			const definition = createMcpToolDefinition({
				server: name,
				tool,
				name: toolName,
				exposure,
				namespace,
				timeoutMs: connection!.timeoutMs,
				getClient: () => this.#client(name, tool.name),
				readableResources: () => this.#resourceServers().some((candidate) => candidate.name === name),
			});
			if (!compiles(definition.parameters as object)) {
				server.message = `Tool ${tool.name} left out: Durable cannot compile its input schema.`;
				continue;
			}
			const readOnly = tool.annotations?.readOnlyHint === true || (listed?.some((glob) => globMatch(glob, tool.name)) ?? false);
			// Profiles filter by the server's own tool name and its read-only hint, not the sanitized Durable name.
			MCP_TOOLS.set(toolName, { server: name, tool: tool.name, readOnly, ...(unannotated ? { unannotated } : {}) });
			tools.push(durableTool(definition, exposure, readOnly));
		}
		return { name: serverExtensionName(name), namespace, tools };
	}

	/** Install or replace what changed: each enabled server's tools, the resource tools, codemode and tool_search. */
	#publish(): void {
		if (this.#session.signal.aborted) return;
		const registry = this.#options.registry;
		const wanted = new Set<string>([MCP_EXTENSION]);
		// Which servers there are, for profiles deciding whether any MCP server is reachable at all.
		MCP_SERVERS.clear();
		for (const server of this.#servers) if (isEnabled(server)) MCP_SERVERS.add(server.entry.name);
		const install = (key: string, built: string, make: () => Extension) => {
			wanted.add(key);
			if (this.#installed.get(key) === built) return;
			registry.install(make());
			this.#installed.set(key, built);
		};
		install(MCP_EXTENSION, JSON.stringify(this.#resourceExposure() ?? null), () => this.#coreExtension());
		const exposures = new Set<McpExposure>();
		for (const server of this.#servers) {
			if (!isEnabled(server)) continue;
			const configured = configuredExposures(server.entry);
			for (const exposure of configured) exposures.add(exposure);
			// A server whose tools are all hidden offers nothing, not even a namespace.
			if (!offersTools(server.entry)) continue;
			const connection = server.connection;
			const built = JSON.stringify({
				config: server.entry.config,
				tools: connection?.tools ?? [],
				instructions: connection?.instructions ?? null,
			});
			install(serverExtensionName(server.entry.name), built, () => this.#serverExtension(server));
		}
		// Durable's code mode and tool search are the ways to reach tools not declared to the model. Code mode is the
		// session's own unless it is turned off (`src/codemode.ts`): then it, like tool search, is installed only while
		// some server's tools need it, as pi activates them. The session's is never MCP's to remove.
		if (this.#options.codemode.active) {
			this.#installed.delete("codemode");
		} else if (exposures.has("codemode") && this.#autoEnableCodemode) {
			install("codemode", "", () => this.#options.codemode.forMcp());
		} else if (exposures.has("codemode") && !exposures.has("deferred") && !this.#warnedUnreachable) {
			this.#warnedUnreachable = true;
			// tool_search reaches codemode tools too, as in pi, but only a deferred server installs it.
			this.#options.notice(
				"warning",
				"MCP tools with codemode exposure cannot be called: autoEnableCodemode is false and no server is deferred (which installs tool_search).",
			);
		}
		if (exposures.has("deferred")) install("tool-search", "", () => createToolSearchExtension());
		for (const key of [...this.#installed.keys()]) {
			if (wanted.has(key)) continue;
			registry.uninstall({ name: key });
			this.#installed.delete(key);
		}
	}

	// ---------------------------------------------------------------------------------------------------------------
	// Actions
	// ---------------------------------------------------------------------------------------------------------------

	/** Save a change to the mcp.json that defines (or, `inProject`, overrides) the server; an error message on failure. */
	#save(server: McpServerState, patch: McpServerConfigPatch, inProject = false): string | undefined {
		const override = inProject ? this.#projectConfig : server.entry.override;
		const entry = override === undefined ? server.entry : { ...server.entry, override };
		try {
			updateMcpServerConfig(entry.override ?? entry.source, entry.name, patch, { override: entry.override !== undefined });
		} catch (error) {
			return `Could not update ${entry.override ?? entry.source}: ${errorMessage(error)}`;
		}
		server.entry = { ...entry, config: { ...entry.config, ...patch } };
		return undefined;
	}

	/** Sign in, then reconnect; an error message on failure. `cancel` or the session's end stops it. */
	async signIn(server: McpServerState, prompt: McpSignInPrompt, cancel?: AbortSignal): Promise<string | undefined> {
		const connection = server.connection;
		const url = connection?.oauthUrl;
		if (connection === undefined || url === undefined) return `MCP server "${server.entry.name}" does not use OAuth.`;
		const signal = cancel === undefined ? this.#session.signal : AbortSignal.any([this.#session.signal, cancel]);
		const runtime = await this.#runtime();
		try {
			await this.#track(
				runtime.signInMcpServer({
					serverUrl: url,
					store: this.#store.forServer(server.entry.name, url),
					settings: connection.oauthSettings(),
					...(connection.challenge === undefined ? {} : { challenge: connection.challenge }),
					prompt,
					signal,
				}),
			);
		} catch (error) {
			if (error instanceof runtime.McpSignInCancelledError) return "Sign-in cancelled.";
			return `Sign-in failed: ${errorMessage(error)}`;
		}
		// The challenge that asked for this sign-in (more scope, say) is answered.
		connection.challenge = undefined;
		try {
			await connection.reconnect();
		} catch (error) {
			return `Signed in, but ${errorMessage(error)}`;
		}
		return undefined;
	}

	/** Delete the stored credentials and disconnect; whether there were any. */
	async signOut(server: McpServerState): Promise<boolean> {
		const connection = server.connection;
		const url = connection?.oauthUrl;
		if (connection === undefined || url === undefined) return false;
		const removed = this.#store.remove(server.entry.name, url);
		await connection.signOut();
		return removed;
	}

	/** Reconnect after the attempt in progress; an error message on failure. */
	async reconnect(server: McpServerState): Promise<string | undefined> {
		const connection = server.connection;
		if (connection === undefined) return `MCP server "${server.entry.name}" is disabled.`;
		const previous = server.ready;
		const ready = (async () => {
			await previous;
			await connection.reconnect();
		})();
		server.ready = ready.catch(() => undefined);
		try {
			await ready;
			return undefined;
		} catch (error) {
			return errorMessage(error);
		}
	}

	async setEnabled(server: McpServerState, enabled: boolean, inProject = false): Promise<string | undefined> {
		const failed = this.#save(server, { enabled }, inProject);
		if (failed !== undefined) return failed;
		if (!enabled) {
			await this.#disconnect(server);
			return undefined;
		}
		this.#publish();
		this.#emit();
		await this.#startConnection(server, server.closing);
		return undefined;
	}

	setExposure(server: McpServerState, exposure: McpExposure): string | undefined {
		const failed = this.#save(server, { exposure });
		if (failed !== undefined) return failed;
		this.#publish();
		this.#emit();
		return undefined;
	}

	// ---------------------------------------------------------------------------------------------------------------
	// The /mcp manager and subcommands
	// ---------------------------------------------------------------------------------------------------------------

	#notices(): string[] {
		return this.#configErrors.map((error) => `config: ${error}`);
	}

	#emptyText(): string {
		return `No MCP servers configured. Add them with \`pi-durable mcp add\` (or \`pi mcp add\`), or in ${resolve(this.#options.agentDir, "mcp.json")} or .pi/mcp.json, then /reload.`;
	}

	#serversMenu(): McpMenu {
		const error = this.#notices().join("\n");
		return {
			title: "MCP servers",
			...(error ? { error } : {}),
			items: [...this.#servers]
				.sort((a, b) => attentionRank(a) - attentionRank(b) || a.entry.name.localeCompare(b.entry.name))
				.map((server) => ({
					value: server.entry.name,
					label: server.entry.name,
					description: `${describeState(server)} · ${exposureOf(server.entry)} · ${server.entry.override ? "global, project override" : (server.entry.scope ?? server.entry.source)}`,
				})),
			empty: this.#emptyText(),
			confirmLabel: "manage",
			cancelLabel: "close",
		};
	}

	#serverMenu(name: string): McpMenu {
		const server = this.#find(name);
		if (server === undefined) {
			return { title: name, items: [], empty: "This server is no longer configured.", confirmLabel: "", cancelLabel: "back" };
		}
		const { entry, connection } = server;
		const saved = entry.override ? "saved to the project mcp.json" : entry.scope ? `saved to the ${entry.scope} mcp.json` : "saved to mcp.json";
		// Global servers without an override can be turned on or off for the trusted project alone.
		const inProject = entry.scope === "global" && !entry.override && this.#projectConfig !== undefined;
		const inProjectSaved = "saved to the project mcp.json";
		const items: McpMenu["items"] = [];
		if (!isEnabled(server)) {
			items.push({ value: "enable", label: "Enable", description: saved });
			if (inProject) items.push({ value: "enable-project", label: "Enable in this project", description: inProjectSaved });
		} else {
			const state = connection?.state;
			if (state === "needs-auth") items.push({ value: "signin", label: "Sign in", description: "opens the browser" });
			if (state === "connected" && connection !== undefined) {
				items.push({ value: "tools", label: "Tools", description: `${connection.tools.length} offered` });
			}
			if (state === "failed" || state === "disconnected" || state === "connected" || state === "needs-auth") {
				items.push({ value: "reconnect", label: "Reconnect" });
			}
			if (state === "connected" && connection?.oauthUrl !== undefined) {
				items.push({ value: "signout", label: "Sign out", description: "deletes the stored credentials" });
			}
			items.push({ value: "exposure", label: "Exposure", description: exposureOf(entry) });
			items.push({ value: "disable", label: "Disable", description: saved });
			if (inProject) items.push({ value: "disable-project", label: "Disable in this project", description: inProjectSaved });
		}
		// In the runtime's order: a provider token first, then an Authorization header (any case), else OAuth.
		const auth =
			"url" in entry.config
				? entry.config.auth?.provider !== undefined
					? `Auth: token of provider ${entry.config.auth.provider}`
					: Object.keys(entry.config.headers ?? {}).some((header) => header.toLowerCase() === "authorization")
						? "Auth: Authorization header"
						: "Auth: OAuth when the server asks for it"
				: undefined;
		const readOnlyLine = describeReadOnlyTools(server);
		const details = [
			describeTransport(entry),
			`${entry.scope ?? "config"}: ${entry.source}`,
			...(entry.override ? [`project override: ${entry.override}`] : []),
			...(auth === undefined ? [] : [auth]),
			...(readOnlyLine === undefined ? [] : [readOnlyLine]),
			`State: ${describeState(server, false)}`,
		];
		const error = [server.message, connection?.state === "connected" ? undefined : connection?.error]
			.filter((line) => line !== undefined)
			.join("\n");
		return {
			title: `MCP server ${name}`,
			details: details.join("\n"),
			...(error ? { error } : {}),
			items,
			...(items[0] === undefined ? {} : { selected: items[0].value }),
			confirmLabel: "select",
			cancelLabel: "back",
		};
	}

	async #showTools(ui: McpUi, server: McpServerState): Promise<void> {
		const exposure = exposureOf(server.entry);
		const overridden = Object.keys(server.entry.config.toolExposure ?? {}).length > 0;
		await ui.menu(() => ({
			title: `Tools of ${server.entry.name}`,
			details: `Exposure ${exposure}: ${exposure === "hidden" ? "unreachable" : EXPOSURE_DESCRIPTIONS[exposure]}${overridden ? "\nSome tools override it with toolExposure." : ""}`,
			items: (server.connection?.tools ?? []).map((tool) => {
				const toolExposure = getMcpToolExposure(server.entry.config, tool.name);
				const description = firstLine(tool.description ?? "");
				return {
					value: tool.name,
					label: tool.name,
					description: toolExposure === exposure ? description : `[${toolExposure}] ${description}`,
				};
			}),
			empty: "The server offers no tools.",
			confirmLabel: "back",
			cancelLabel: "back",
		}));
	}

	async #chooseExposure(ui: McpUi, server: McpServerState): Promise<string | undefined> {
		const current = exposureOf(server.entry);
		const choice = await ui.menu(() => ({
			title: `Exposure of ${server.entry.name}`,
			details: `Saved to ${server.entry.override ?? server.entry.source}.`,
			items: (Object.keys(EXPOSURE_DESCRIPTIONS) as (keyof typeof EXPOSURE_DESCRIPTIONS)[]).map((exposure) => ({
				value: exposure,
				label: `${exposure === current ? "✓ " : "  "}${exposure}`,
				description: EXPOSURE_DESCRIPTIONS[exposure],
			})),
			selected: current,
			confirmLabel: "save",
			cancelLabel: "back",
		}));
		if (choice === undefined || choice === current) return undefined;
		return this.setExposure(server, choice as McpExposure);
	}

	/** Sign in on the manager view: the URL with a copy key, a pasted redirect URL, Esc cancels. */
	signInWithUi(ui: McpUi, server: McpServerState): Promise<string | undefined> {
		const title = `Sign in to ${server.entry.name}`;
		const cancel = new AbortController();
		const status = (message: string) => ui.status(title, message, () => cancel.abort());
		let authorizationUrl = "";
		status("Contacting the authorization server…");
		return this.signIn(
			server,
			{
				showAuthorizationUrl: (url) => {
					authorizationUrl = url.href;
					this.#options.openUrl?.(url.href);
				},
				promptForRedirectUrl: async (signal) => {
					const value = await ui.redirectUrl(title, authorizationUrl, signal);
					status("Connecting…");
					return value;
				},
			},
			cancel.signal,
		);
	}

	/** Keep the menu usable while a connection opens or closes; the outcome shows in the server's menu. */
	#inBackground(server: McpServerState, operation: () => Promise<string | undefined>): void {
		const ready = operation();
		// A later action (a re-enable after a slow disable) owns the message; this one's outcome is stale by then.
		const attempt = server.attempt;
		const finish = (message: string | undefined) => {
			if (this.#session.signal.aborted || server.attempt !== attempt || !this.#servers.includes(server)) return;
			server.message = message;
			this.#emit();
		};
		void this.#track(ready.then(finish, (error: unknown) => finish(errorMessage(error))));
	}

	async #runAction(ui: McpUi, server: McpServerState, action: string): Promise<void> {
		let message: string | undefined;
		switch (action) {
			case "signin":
				message = await this.signInWithUi(ui, server);
				break;
			case "reconnect":
				// The connection's state and error already report failures, sign-ins needed included.
				this.#inBackground(server, async () => {
					await this.reconnect(server);
					return undefined;
				});
				break;
			case "signout":
				await this.signOut(server);
				break;
			case "tools":
				await this.#showTools(ui, server);
				break;
			case "exposure":
				message = await this.#chooseExposure(ui, server);
				break;
			case "enable":
			case "disable":
			case "enable-project":
			case "disable-project":
				this.#inBackground(server, () =>
					this.setEnabled(server, action.startsWith("enable"), action.endsWith("-project")),
				);
				break;
		}
		if (this.#session.signal.aborted) return;
		server.message = message;
		this.#emit();
	}

	/** The `/mcp` manager: servers, then one server's actions, until closed. */
	async manage(ui: McpUi): Promise<void> {
		const subscribe = (listener: () => void) => this.subscribe(listener);
		for (;;) {
			const name = await ui.menu(() => this.#serversMenu(), subscribe);
			if (name === undefined) return;
			for (;;) {
				const action = await ui.menu(() => this.#serverMenu(name), subscribe);
				const server = this.#find(name);
				if (action === undefined || server === undefined) break;
				await this.#runAction(ui, server, action);
			}
		}
	}

	/** Every server's state, for `/mcp status`. */
	status(): string {
		if (this.#servers.length === 0 && this.#configErrors.length === 0) return this.#emptyText();
		const lines = this.#servers.map((server) => {
			const { name } = server.entry;
			const exposure = exposureOf(server.entry);
			const connection = server.connection;
			if (connection?.state === "needs-auth") return `${name}: needs sign-in, run /mcp login ${name} (${exposure})`;
			const tools = connection?.state === "connected" ? `, ${connection.tools.length} tools` : "";
			const state = !isEnabled(server)
				? "disabled"
				: connection?.state === "disconnected"
					? "disconnected, reconnects on next call"
					: (connection?.state ?? "starting");
			const error = connection?.error && connection.state !== "connected" ? ` (${firstLine(connection.error)})` : "";
			return `${name}: ${state}${tools} [${exposure}]${error}`;
		});
		for (const error of this.#configErrors) lines.push(`config error: ${error}`);
		return lines.join(" · ");
	}

	/** Which servers `/mcp <action>` can act on, and which it picks without asking. */
	#candidates(action: string): {
		eligible: (server: McpServerState) => boolean;
		preferred: (server: McpServerState) => boolean;
		none: string;
	} {
		if (action === "reconnect") {
			return {
				eligible: (server) => server.connection !== undefined,
				preferred: (server) => server.connection?.state === "failed" || server.connection?.state === "disconnected",
				none: "No enabled MCP server to reconnect.",
			};
		}
		return {
			eligible: (server) => server.connection?.oauthUrl !== undefined,
			preferred: (server) => server.connection?.state === "needs-auth",
			none: "No enabled MCP server uses OAuth. Only HTTP servers without an Authorization header or auth.provider do.",
		};
	}

	/** The server `/mcp <action> [name]` acts on without asking, `"ask"` when it must ask, undefined when there is none. */
	#pickWithoutAsking(action: string, name: string | undefined): McpServerState | "ask" | undefined {
		const { eligible, preferred, none } = this.#candidates(action);
		const notice = this.#options.notice;
		if (name !== undefined) {
			const server = this.#find(name);
			if (server === undefined) notice("error", `No MCP server named "${name}".`);
			else if (!eligible(server)) notice("error", none);
			return server !== undefined && eligible(server) ? server : undefined;
		}
		const candidates = this.#servers.filter(eligible);
		if (candidates.length === 0) {
			notice("info", none);
			return undefined;
		}
		const favoured = candidates.filter(preferred);
		if (candidates.length === 1) return candidates[0];
		if (favoured.length === 1) return favoured[0];
		return "ask";
	}

	/**
	 * Whether `/mcp <args>` needs the manager view (menus, the sign-in screen) or answers with notices alone. Ask once
	 * the startup connections settled (`ready()`), so the candidates are known.
	 */
	needsView(args: string): boolean {
		const [action, name] = args.trim().split(/\s+/).filter(Boolean);
		if (action === undefined || action === "login") return true;
		if (action !== "logout" && action !== "reconnect") return false;
		if (name !== undefined) return false;
		const { eligible, preferred } = this.#candidates(action);
		const candidates = this.#servers.filter(eligible);
		return candidates.length > 1 && candidates.filter(preferred).length !== 1;
	}

	/**
	 * `/mcp <args>`; notices say how it went. Menus and sign-ins go to `ui`, the manager view, which `needsView` says
	 * when to open; without one, a choice between servers is asked for by name instead.
	 */
	async command(args: string, ui?: McpUi): Promise<void> {
		const notice = this.#options.notice;
		const [action, name, ...extra] = args.trim().split(/\s+/).filter(Boolean);
		if (action === undefined && ui !== undefined) return this.manage(ui);
		await this.#startup;
		if (action === undefined || action === "status") return notice("info", this.status());
		if (extra.length > 0 || !["login", "logout", "reconnect"].includes(action)) return notice("warning", MCP_USAGE);
		let server = this.#pickWithoutAsking(action, name);
		if (server === "ask") {
			const candidates = this.#servers.filter(this.#candidates(action).eligible);
			if (ui === undefined) {
				return notice("info", `Which server? /mcp ${action} <server>: ${candidates.map((c) => c.entry.name).join(", ")}`);
			}
			const choice = await ui.menu(() => ({
				title: "MCP server",
				items: candidates.map((candidate) => ({
					value: candidate.entry.name,
					label: candidate.entry.name,
					description: describeState(candidate),
				})),
				confirmLabel: "select",
				cancelLabel: "cancel",
			}));
			server = candidates.find((candidate) => candidate.entry.name === choice);
		}
		if (server === undefined) return;
		const chosen = server;
		switch (action) {
			case "login": {
				if (ui === undefined) return notice("error", "Signing in needs the /mcp view.");
				const failure = await this.signInWithUi(ui, chosen);
				if (this.#session.signal.aborted) return;
				if (failure !== undefined) return notice(failure === "Sign-in cancelled." ? "info" : "error", failure);
				return notice("info", `Signed in to MCP server "${chosen.entry.name}" (${chosen.connection?.tools.length ?? 0} tools).`);
			}
			case "logout": {
				const removed = await this.signOut(chosen);
				return notice(
					"info",
					removed
						? `Signed out of MCP server "${chosen.entry.name}".`
						: `No stored credentials for MCP server "${chosen.entry.name}".`,
				);
			}
			case "reconnect":
				// In the background: the view closes at once and the outcome is a notice.
				notice("info", `Reconnecting MCP server "${chosen.entry.name}"…`);
				void this.#track(
					this.reconnect(chosen).then((failure) => {
						if (this.#session.signal.aborted) return;
						if (failure !== undefined) notice("error", `MCP server "${chosen.entry.name}": ${failure}`);
						else notice("info", `Reconnected to MCP server "${chosen.entry.name}" (${describeState(chosen)}).`);
					}),
				);
				return;
		}
	}

	/** Completions of `/mcp <prefix>`. */
	completions(prefix: string): { value: string; label: string; description?: string }[] | null {
		const [action, server, ...rest] = prefix.trimStart().split(/\s+/);
		if (rest.length > 0) return null;
		if (server === undefined) {
			return ["login", "logout", "reconnect", "status"]
				.filter((item) => item.startsWith(action ?? ""))
				.map((item) => ({ value: item === "status" ? item : `${item} `, label: item }));
		}
		if (action !== "login" && action !== "logout" && action !== "reconnect") return null;
		const items = this.#servers
			.filter((candidate) =>
				action === "reconnect" ? candidate.connection !== undefined : candidate.connection?.oauthUrl !== undefined,
			)
			.filter((candidate) => candidate.entry.name.startsWith(server))
			.map((candidate) => ({
				value: `${action} ${candidate.entry.name}`,
				label: candidate.entry.name,
				description: describeState(candidate),
			}));
		return items.length > 0 ? items : null;
	}

	/** Close every connection and wait for sign-ins and actions still running. */
	async close(): Promise<void> {
		this.#session.abort();
		const connections = this.#servers.flatMap((server) => (server.connection ? [server.connection] : []));
		await Promise.all([...this.#background, ...connections.map((connection) => connection.close())]);
	}
}

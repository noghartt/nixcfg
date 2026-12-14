import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { parse } from "yaml";

/**
 * Profiles are capability sets: which skills, MCP servers and tools, slash commands, and coding tools a conversation
 * has. No persona (that is an agent, `src/agents.ts`). The human's main session has one (`/profiles use`,
 * `--profile`), and every subagent has one: its parent's, narrowed by its agent. YAML files:
 *
 *   name: research
 *   description: Web research without editing tools
 *   extends: main                                    # default; omitted fields inherit from it
 *   skills: { allow: [research, git-*], deny: [] }  # globs; a plain list is the allow list
 *   mcp: { github: "*", linear: [list_*, get_*] }   # server -> "*" or tool globs; only listed servers
 *   commands: [research, btw]                       # feature commands, prompt templates, skill:<name>
 *   tools: [read, bash, web_*]                      # coding and agent tools (not MCP tools)
 *
 * `mcp` also takes `"*"` (every server), `none`, or `readonly` (every server, only tools marked `readOnlyHint` or
 * listed in the server's `readOnlyTools` in the global mcp.json, and every tool of a server that marks none of its
 * tools either way and lists none).
 */

/** Names kept by `allow` (every name when absent), minus those matching `deny`. Globs: `*` any run, `?` one character. */
export type GlobFilter = { allow?: string[]; deny?: string[] };

/** MCP tools kept: `servers` maps a server glob to tool globs (every server when absent); `readOnly` keeps only read-only tools. */
export type McpFilter = { servers?: Record<string, string[]>; readOnly?: boolean };

/** One capability layer; an absent field allows everything of its kind. */
export type Capabilities = { skills?: GlobFilter; commands?: GlobFilter; tools?: GlobFilter; mcp?: McpFilter };

/**
 * What a conversation may use, as stored in its `pi-durable.profile` document. Every layer must allow a thing: an
 * intersection (a subagent inside its parent's profile, an agent's narrowing) is the layers put together, so it stays
 * plain JSON however it was built, and nothing ever has more than any layer it came from.
 */
export type ResolvedProfile = {
	/** The profile it was resolved from, for display. */
	name: string;
	/** The agent (persona) the conversation runs as, when one was used. */
	agent?: string;
	/** Every rule in effect: the selected profile's, the parent's and the agent's. */
	layers: Capabilities[];
	/**
	 * The agent's own part, as it was when the conversation started: the profile its file names and its narrowing
	 * fields. A switch replaces only the selected profile; these stay, whatever the agent file says by then.
	 */
	agentLayers?: Capabilities[];
	/** The parent's layers when this conversation was made, for a branch of it, which has no parent to read. */
	inherited?: Capabilities[];
};

export interface Profile {
	readonly name: string;
	readonly description: string;
	/** What it inherits omitted fields from; absent only for `main`. */
	readonly extends?: string;
	/** Its fields after inheritance. */
	readonly capabilities: Capabilities;
	/** The file it came from, or "built-in". */
	readonly source: string;
}

export const MAIN_PROFILE = "main";

/** Everything: the built-in `main`, and the profile of a conversation that never had one set. */
export const UNRESTRICTED: ResolvedProfile = { name: MAIN_PROFILE, layers: [] };

const BUILT_IN_MAIN: Profile = {
	name: MAIN_PROFILE,
	description: "Everything: every skill, MCP server, command and tool",
	capabilities: {},
	source: "built-in",
};

/**
 * Commands of the session itself, never filtered: a profile that hid /profiles or /model could not be left, and these
 * act on the session rather than giving the agent anything. Profiles filter feature commands (/research, /swarm, /btw),
 * prompt templates and skill commands.
 */
export const SESSION_COMMANDS: ReadonlySet<string> = new Set(
	(
		"model thinking profiles agents switch tree fork clone stop reload trust quit new resume name session copy compact " +
		"label notices tasks status accounts mcp dashboard trace artifacts sandbox goal queue todo schedule hooks rewind"
	).split(" "),
);

/**
 * Tools every conversation keeps whatever its profile: talking to other agents is how a subagent reports mid-task, the
 * shared todo list is how it claims and closes the items it works on (a read-only reviewer marks its verification
 * items), and the swarm's tools are what /swarm gave a coordinator or member (the `swarm` command is what profiles
 * filter). Coordination, not capabilities.
 */
export const ALWAYS_OFFERED: ReadonlySet<string> = new Set([
	"conversations",
	"sessions",
	"todo",
	"swarm",
	"post_message",
	"read_board",
	"swarm_wait",
]);

/**
 * Extensions whose tools are how MCP tools are reached (resources, tool search): kept while any MCP is. Code mode is
 * not one: every session has it (`src/codemode.ts`), for the coding tools as much as MCP's, so it follows the `tools`
 * rule alone.
 */
const MCP_INFRASTRUCTURE: ReadonlySet<string> = new Set(["mcp", "tool-search"]);

/**
 * Tools only other tools call, by the tools that own them: a nested call of one passes only under its owner, so a code
 * mode script cannot reach a subagent's agy run (which may write without asking). Code mode's internal tools
 * (`pi.codemode.*`, a script's `models.classify()`) are its own.
 */
const TOOLS_ONLY_OWNERS: ReadonlyMap<string, readonly string[]> = new Map([["antigravity-subagent", ["subagent"]]]);
const CODEMODE_INTERNAL = "pi.codemode.";

/** The tools that may call a tools-only tool; undefined for one nobody claims, which follows the `tools` rule. */
export function toolsOnlyOwners(name: string): readonly string[] | undefined {
	return name.startsWith(CODEMODE_INTERNAL) ? ["codemode"] : TOOLS_ONLY_OWNERS.get(name);
}

/** An MCP tool as `src/mcp.ts` registered it, by its Durable tool name. */
export type McpToolInfo = {
	readonly server: string;
	readonly tool: string;
	readonly readOnly: boolean;
	/**
	 * Its server marks none of its tools `readOnlyHint` or `destructiveHint` (a gateway such as LiteLLM that drops
	 * annotations, or a server that never sets them). Such a server says nothing about which tools change things, so
	 * `readonly` keeps them rather than leaving read-only agents with none of the server; a server that annotates some
	 * tools is taken at its word for the rest. A server with `readOnlyTools` in the user's mcp.json is never this: the
	 * list says which of its tools are read-only (`readOnly` is then true for them), and the rest are not.
	 */
	readonly unannotated?: boolean;
};

/** Filled by `src/mcp.ts` as servers' tools are registered, so filters match the server's own tool names. */
export const MCP_TOOLS = new Map<string, McpToolInfo>();

/** The MCP servers the session has (also ones with only resources), kept by `src/mcp.ts`. */
export const MCP_SERVERS = new Set<string>();

const globCache = new Map<string, RegExp>();

export function globMatch(glob: string, name: string): boolean {
	let pattern = globCache.get(glob);
	if (pattern === undefined) {
		const source = [...glob]
			.map((char) => (char === "*" ? ".*" : char === "?" ? "." : char.replace(/[.+^${}()|[\]\\]/gu, "\\$&")))
			.join("");
		pattern = new RegExp(`^${source}$`, "u");
		globCache.set(glob, pattern);
	}
	return pattern.test(name);
}

function filterAllows(filter: GlobFilter | undefined, name: string): boolean {
	if (filter === undefined) return true;
	if (filter.allow !== undefined && !filter.allow.some((glob) => globMatch(glob, name))) return false;
	return !(filter.deny ?? []).some((glob) => globMatch(glob, name));
}

export function allowsSkill(profile: ResolvedProfile, name: string): boolean {
	return profile.layers.every((layer) => filterAllows(layer.skills, name));
}

/** A slash command by name (`research`, a template's name, `skill:<name>`); session commands always pass. */
export function allowsCommand(profile: ResolvedProfile, name: string): boolean {
	if (SESSION_COMMANDS.has(name)) return true;
	if (!profile.layers.every((layer) => filterAllows(layer.commands, name))) return false;
	// A skill command is the skill too.
	return !name.startsWith("skill:") || allowsSkill(profile, name.slice("skill:".length));
}

export function allowsMcpTool(profile: ResolvedProfile, info: McpToolInfo): boolean {
	return profile.layers.every((layer) => {
		const mcp = layer.mcp;
		if (mcp === undefined) return true;
		if (mcp.readOnly === true && !info.readOnly && info.unannotated !== true) return false;
		if (mcp.servers === undefined) return true;
		return Object.entries(mcp.servers).some(
			([server, tools]) => globMatch(server, info.server) && tools.some((glob) => globMatch(glob, info.tool)),
		);
	});
}

/** Whether every layer lets a conversation reach MCP server `server` at all (its resources, some of its tools). */
export function allowsMcpServer(profile: ResolvedProfile, server: string): boolean {
	return profile.layers.every((layer) => {
		const servers = layer.mcp?.servers;
		if (servers === undefined) return true;
		return Object.entries(servers).some(([glob, tools]) => tools.length > 0 && globMatch(glob, server));
	});
}

/**
 * Whether a profile may reach some MCP server at all, which decides the resource and search tools: some
 * server the session has must pass every layer (layers that each allow another server leave none).
 */
export function allowsAnyMcp(profile: ResolvedProfile, servers?: Iterable<string>): boolean {
	if (profile.layers.every((layer) => layer.mcp?.servers === undefined)) return true;
	const known = new Set(servers ?? [...MCP_SERVERS, ...[...MCP_TOOLS.values()].map((info) => info.server)]);
	return [...known].some((server) => allowsMcpServer(profile, server));
}

/** The `tools` rule alone, by name. */
export function allowsToolName(profile: ResolvedProfile, name: string): boolean {
	return profile.layers.every((layer) => filterAllows(layer.tools, name));
}

/**
 * Whether a registered tool is offered under a profile. MCP tools follow `mcp`, never `tools`; tool search needs some
 * MCP server and the `tools` rule, the resource tools only a server, code mode only the `tools` rule; tools only other tools call that a tool
 * owns (a subagent's agy run, code mode's internals) are not filtered, since their owner is what the profile decides
 * on, and the hook refuses them under any other caller (`src/capabilities.ts`).
 */
export function allowsTool(
	profile: ResolvedProfile,
	tool: { readonly name: string; readonly callers?: readonly string[] },
	extension: string,
): boolean {
	if (ALWAYS_OFFERED.has(tool.name)) return true;
	const mcp = MCP_TOOLS.get(tool.name);
	if (mcp !== undefined || extension.startsWith("mcp:")) {
		return mcp !== undefined && allowsMcpTool(profile, mcp);
	}
	const owned = tool.callers !== undefined && !tool.callers.includes("model") && toolsOnlyOwners(tool.name) !== undefined;
	if (MCP_INFRASTRUCTURE.has(extension)) {
		return allowsAnyMcp(profile) && (extension === "mcp" || owned || allowsToolName(profile, tool.name));
	}
	if (owned) return true;
	return allowsToolName(profile, tool.name);
}

/** The installed tools a profile leaves out, for the conversation's `tools` filter; sorted, so equal sets compare equal. */
export function deniedTools(
	profile: ResolvedProfile,
	installed: readonly { readonly extension: { readonly name: string }; readonly tool: { readonly name: string; readonly callers?: readonly string[] } }[],
): string[] {
	if (profile.layers.length === 0) return [];
	const denied = new Set<string>();
	for (const { extension, tool } of installed) if (!allowsTool(profile, tool, extension.name)) denied.add(tool.name);
	return [...denied].sort();
}

/** `inner` inside `outer`: both must allow. Repeated layers are kept once. */
export function intersect(outer: ResolvedProfile, inner: ResolvedProfile): ResolvedProfile {
	const layers: Capabilities[] = [];
	const seen = new Set<string>();
	for (const layer of [...outer.layers, ...inner.layers]) {
		const key = JSON.stringify(layer);
		if (seen.has(key) || Object.keys(layer).length === 0) continue;
		seen.add(key);
		layers.push(layer);
	}
	return {
		name: inner.name,
		...(inner.agent === undefined ? {} : { agent: inner.agent }),
		layers,
		...(inner.agentLayers === undefined ? {} : { agentLayers: inner.agentLayers }),
		...(inner.inherited === undefined ? {} : { inherited: inner.inherited }),
	};
}

/** Layers kept once each, without empty ones. */
export function dedupeLayers(layers: readonly Capabilities[]): Capabilities[] {
	return intersect({ name: "", layers: [...layers] }, { name: "", layers: [] }).layers;
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------------------------------

/** A YAML list of strings, or one comma-separated string. Anything else (a number, a mapping in the list) is an error. */
function names(value: unknown, field: string): string[] {
	const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : undefined;
	if (items === undefined) throw new Error(`${field} must be a list of names or globs, not ${JSON.stringify(value)}`);
	return items
		.map((item, index) => {
			if (typeof item !== "string") throw new Error(`${field}[${index}] must be a name or glob, not ${JSON.stringify(item)}`);
			const name = item.trim();
			if (name === "" && Array.isArray(value)) throw new Error(`${field}[${index}] is empty`);
			return name;
		})
		.filter(Boolean);
}

/**
 * A skills, commands or tools field: a list (or comma-separated string) is the allow list, `"*"` everything, `none`
 * nothing, and `{ allow, deny }` both.
 */
export function parseGlobFilter(value: unknown, field: string): GlobFilter {
	if (value === "*" || value === "all") return {};
	if (value === "none") return { allow: [] };
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		for (const key of Object.keys(record)) {
			if (key !== "allow" && key !== "deny") throw new Error(`${field} takes allow and deny, not ${key}`);
		}
		return {
			...(record.allow === undefined ? {} : { allow: names(record.allow, `${field}.allow`) }),
			...(record.deny === undefined ? {} : { deny: names(record.deny, `${field}.deny`) }),
		};
	}
	return { allow: names(value, field) };
}

/** An mcp field: `"*"`, `none`, `readonly`, or servers mapped to `"*"` or tool globs. */
export function parseMcpFilter(value: unknown, field = "mcp"): McpFilter {
	if (value === "*" || value === "all") return {};
	if (value === "none") return { servers: {} };
	if (value === "readonly" || value === "read-only") return { readOnly: true };
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${field} must be "*", none, readonly, or servers mapped to "*" or tool globs`);
	}
	const servers: Record<string, string[]> = {};
	for (const [server, tools] of Object.entries(value as Record<string, unknown>)) {
		servers[server] = tools === "*" || tools === "all" ? ["*"] : names(tools, `${field}.${server}`);
	}
	return { servers };
}

/**
 * The capability fields of a profile file or an agent's frontmatter; only those present. A key without a value
 * (`tools:`) counts as absent: everything, or what the profile inherits.
 */
export function parseCapabilities(meta: Record<string, unknown>): Capabilities {
	const given = (key: string) => meta[key] !== undefined && meta[key] !== null;
	return {
		...(given("skills") ? { skills: parseGlobFilter(meta.skills, "skills") } : {}),
		...(given("commands") ? { commands: parseGlobFilter(meta.commands, "commands") } : {}),
		...(given("tools") ? { tools: parseGlobFilter(meta.tools, "tools") } : {}),
		...(given("mcp") ? { mcp: parseMcpFilter(meta.mcp) } : {}),
	};
}

/** An optional string field (absent or empty: undefined); anything but a string is an error. */
export function stringField(meta: Record<string, unknown>, key: string): string | undefined {
	const value = meta[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`${key} must be a string, not ${JSON.stringify(value)}`);
	return value.trim() || undefined;
}

type RawProfile = { name: string; description: string; extends?: string; own: Capabilities; source: string };

const NAME = /^[a-z0-9][a-z0-9._-]*$/iu;

function parseProfileFile(path: string): RawProfile | string {
	let meta: Record<string, unknown>;
	try {
		const parsed: unknown = parse(readFileSync(path, "utf-8"));
		meta = (parsed ?? {}) as Record<string, unknown>;
		if (typeof meta !== "object" || Array.isArray(meta)) return `${path}: not a YAML mapping`;
	} catch (error) {
		return `${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	const known = new Set(["name", "description", "extends", "skills", "mcp", "commands", "tools"]);
	const unknown = Object.keys(meta).filter((key) => !known.has(key));
	if (unknown.length > 0) return `${path}: unknown field ${unknown.join(", ")}`;
	let own: Capabilities;
	let name: string;
	let description: string | undefined;
	let extended: string | undefined;
	try {
		name = stringField(meta, "name") ?? basename(path, extname(path));
		description = stringField(meta, "description");
		extended = stringField(meta, "extends");
		own = parseCapabilities(meta);
	} catch (error) {
		return `${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (!NAME.test(name)) return `${path}: invalid name "${name}"`;
	if (name === MAIN_PROFILE && extended !== undefined) return `${path}: main extends nothing`;
	return {
		name,
		description: description ?? "",
		...(name === MAIN_PROFILE ? {} : { extends: extended ?? MAIN_PROFILE }),
		own,
		source: path,
	};
}

/** The parts of PiResources profiles read: where to look, and whether the project's own may be loaded. */
export interface ProfileSources {
	readonly agentDir: string;
	readonly cwd: string;
	readonly trusted: boolean;
}

/** Profile directories, lowest precedence first: a later file with the same name replaces an earlier profile. */
function profileDirs(sources: ProfileSources): string[] {
	const dirs = [join(sources.agentDir, "profiles"), join(homedir(), ".agents", "profiles")];
	// Project profiles follow pi's project trust, like project skills and agents.
	if (sources.trusted) {
		const ancestors: string[] = [];
		for (let dir = sources.cwd; ; dir = dirname(dir)) {
			ancestors.unshift(dir);
			if (existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
		}
		for (const dir of ancestors) dirs.push(join(dir, ".agents", "profiles"), join(dir, ".pi", "profiles"));
	}
	return dirs;
}

/** Built-in `main`, then the user's profiles, then the project's; re-read by `/reload`. */
export class Profiles {
	readonly #sources: ProfileSources;
	#profiles = new Map<string, Profile>();
	#diagnostics: string[] = [];

	constructor(sources: ProfileSources) {
		this.#sources = sources;
		this.reload();
	}

	reload(): void {
		const raw = new Map<string, RawProfile>();
		const diagnostics: string[] = [];
		for (const dir of profileDirs(this.#sources)) {
			let files: string[];
			try {
				files = readdirSync(dir).filter((file) => /\.ya?ml$/u.test(file));
			} catch {
				continue;
			}
			for (const file of files.sort()) {
				const profile = parseProfileFile(join(dir, file));
				if (typeof profile === "string") diagnostics.push(profile);
				else raw.set(profile.name, profile);
			}
		}
		const profiles = new Map<string, Profile>();
		const failed = new Set<string>();
		const resolve = (name: string, chain: string[]): Profile | undefined => {
			const done = profiles.get(name);
			if (done !== undefined) return done;
			const found = raw.get(name);
			if (found === undefined) return name === MAIN_PROFILE ? BUILT_IN_MAIN : undefined;
			if (failed.has(name)) return undefined;
			if (chain.includes(name)) {
				failed.add(name);
				diagnostics.push(`${found.source}: extends loops through ${[...chain, name].join(" -> ")}`);
				return undefined;
			}
			let base: Capabilities = {};
			if (found.extends !== undefined) {
				const parent = resolve(found.extends, [...chain, name]);
				if (parent === undefined) {
					if (!failed.has(name)) {
						failed.add(name);
						diagnostics.push(
							`${found.source}: ${raw.has(found.extends) ? `extends "${found.extends}", which did not load` : `extends unknown profile "${found.extends}"`}`,
						);
					}
					return undefined;
				}
				base = parent.capabilities;
			}
			const profile: Profile = {
				name,
				description: found.description,
				...(found.extends === undefined ? {} : { extends: found.extends }),
				capabilities: { ...base, ...found.own },
				source: found.source,
			};
			profiles.set(name, profile);
			return profile;
		};
		profiles.set(MAIN_PROFILE, resolve(MAIN_PROFILE, []) ?? BUILT_IN_MAIN);
		for (const name of [...raw.keys()].sort()) resolve(name, []);
		this.#profiles = profiles;
		this.#diagnostics = diagnostics;
	}

	get all(): Profile[] {
		return [...this.#profiles.values()];
	}

	get diagnostics(): readonly string[] {
		return this.#diagnostics;
	}

	has(name: string): boolean {
		return this.#profiles.has(name);
	}

	get(name: string): Profile {
		const profile = this.#profiles.get(name);
		if (profile === undefined) {
			throw new Error(`Unknown profile "${name}". Available: ${[...this.#profiles.keys()].join(", ")}`);
		}
		return profile;
	}

	/** A profile as a conversation stores it: a snapshot, so later edits reach only new conversations. */
	resolve(name: string): ResolvedProfile {
		const capabilities = this.get(name).capabilities;
		return { name, layers: Object.keys(capabilities).length === 0 ? [] : [capabilities] };
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Describing
// ---------------------------------------------------------------------------------------------------------------------

function describeFilter(filter: GlobFilter | undefined): string {
	if (filter === undefined || (filter.allow === undefined && (filter.deny ?? []).length === 0)) return "all";
	const allow = filter.allow === undefined ? "all" : filter.allow.length === 0 ? "none" : filter.allow.join(", ");
	return (filter.deny ?? []).length === 0 ? allow : `${allow} except ${filter.deny!.join(", ")}`;
}

/**
 * What an MCP filter allows. `maxTools`: a server listing more tools than that shows as a count (`telepatia (68
 * tools)`, or `N patterns` when an entry is a glob), for the system prompt's agent list, which every request carries;
 * views such as /profiles name them all.
 */
export function describeMcp(mcp: McpFilter | undefined, maxTools = Number.POSITIVE_INFINITY): string {
	if (mcp === undefined) return "all";
	const listed = (tools: readonly string[]): string =>
		tools.length <= maxTools
			? tools.join(", ")
			: `${tools.length} ${tools.some((tool) => /[*?]/u.test(tool)) ? "patterns" : "tools"}`;
	const servers =
		mcp.servers === undefined
			? "all servers"
			: Object.keys(mcp.servers).length === 0
				? "none"
				: Object.entries(mcp.servers)
						.map(([server, tools]) => (tools.length === 1 && tools[0] === "*" ? server : `${server} (${listed(tools)})`))
						.join(", ");
	return mcp.readOnly === true ? `${servers}, read-only tools` : servers;
}

/** One line per kind: what a layer allows. */
export function describeCapabilities(capabilities: Capabilities): string[] {
	return [
		`skills: ${describeFilter(capabilities.skills)}`,
		`mcp: ${describeMcp(capabilities.mcp)}`,
		`commands: ${describeFilter(capabilities.commands)}`,
		`tools: ${describeFilter(capabilities.tools)}`,
	];
}

/** A stored profile in one line per kind; an intersection joins its layers' rules with "and". */
export function describeProfile(profile: ResolvedProfile): string[] {
	if (profile.layers.length === 0) return ["everything (skills, MCP, commands, tools)"];
	const kinds = ["skills", "mcp", "commands", "tools"] as const;
	return kinds.map((kind) => {
		const rules = profile.layers
			.map((layer) => (kind === "mcp" ? describeMcp(layer.mcp) : describeFilter(layer[kind])))
			.filter((rule) => rule !== "all");
		return `${kind}: ${rules.length === 0 ? "all" : [...new Set(rules)].join(" and ")}`;
	});
}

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
 * `mcp` also takes `"*"` (every server), `none`, or `readonly` (every server, only tools marked `readOnlyHint`).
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
	layers: Capabilities[];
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
		"label notices tasks status accounts mcp dashboard trace sandbox goal queue"
	).split(" "),
);

/**
 * Tools every conversation keeps whatever its profile: talking to other agents is how a subagent reports mid-task, and
 * the swarm's tools are what /swarm gave a coordinator or member (the `swarm` command is what profiles filter).
 */
export const ALWAYS_OFFERED: ReadonlySet<string> = new Set([
	"conversations",
	"sessions",
	"swarm",
	"post_message",
	"read_board",
	"swarm_wait",
]);

/** Extensions whose tools are how MCP tools are reached (resources, code mode, tool search): kept while any MCP is. */
const MCP_INFRASTRUCTURE: ReadonlySet<string> = new Set(["mcp", "codemode", "tool-search"]);

/** An MCP tool as `src/mcp.ts` registered it, by its Durable tool name. */
export type McpToolInfo = { readonly server: string; readonly tool: string; readonly readOnly: boolean };

/** Filled by `src/mcp.ts` as servers' tools are registered, so filters match the server's own tool names. */
export const MCP_TOOLS = new Map<string, McpToolInfo>();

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
		if (mcp.readOnly === true && !info.readOnly) return false;
		if (mcp.servers === undefined) return true;
		return Object.entries(mcp.servers).some(
			([server, tools]) => globMatch(server, info.server) && tools.some((glob) => globMatch(glob, info.tool)),
		);
	});
}

/** Whether a profile may reach some MCP server at all, which decides the resource, code mode and search tools. */
export function allowsAnyMcp(profile: ResolvedProfile): boolean {
	return profile.layers.every(
		(layer) => layer.mcp?.servers === undefined || Object.values(layer.mcp.servers).some((tools) => tools.length > 0),
	);
}

/**
 * Whether a registered tool is offered under a profile. MCP tools follow `mcp`, never `tools`; tools only other tools
 * call (a subagent's agy run, say) are never filtered, since the tool calling them is what the profile decides on.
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
	if (MCP_INFRASTRUCTURE.has(extension)) return allowsAnyMcp(profile);
	if (tool.callers !== undefined && !tool.callers.includes("model")) return true;
	return profile.layers.every((layer) => filterAllows(layer.tools, tool.name));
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
	return { name: inner.name, ...(inner.agent === undefined ? {} : { agent: inner.agent }), layers };
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------------------------------

function names(value: unknown, field: string): string[] {
	const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : undefined;
	if (items === undefined) throw new Error(`${field} must be a list of names or globs`);
	return items.map((item) => String(item).trim()).filter(Boolean);
}

/**
 * A skills, commands or tools field: a list (or comma-separated string) is the allow list, `"*"` everything, `none`
 * nothing, and `{ allow, deny }` both.
 */
export function parseGlobFilter(value: unknown, field: string): GlobFilter {
	if (value === "*" || value === "all") return {};
	if (value === "none" || value === null) return { allow: [] };
	if (typeof value === "object" && !Array.isArray(value)) {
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
	if (value === "none" || value === null) return { servers: {} };
	if (value === "readonly" || value === "read-only") return { readOnly: true };
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${field} must be "*", none, readonly, or servers mapped to "*" or tool globs`);
	}
	const servers: Record<string, string[]> = {};
	for (const [server, tools] of Object.entries(value as Record<string, unknown>)) {
		servers[server] = tools === "*" || tools === "all" ? ["*"] : names(tools, `${field}.${server}`);
	}
	return { servers };
}

/** The capability fields of a profile file or an agent's frontmatter; only those present. */
export function parseCapabilities(meta: Record<string, unknown>): Capabilities {
	return {
		...(meta.skills === undefined ? {} : { skills: parseGlobFilter(meta.skills, "skills") }),
		...(meta.commands === undefined ? {} : { commands: parseGlobFilter(meta.commands, "commands") }),
		...(meta.tools === undefined ? {} : { tools: parseGlobFilter(meta.tools, "tools") }),
		...(meta.mcp === undefined ? {} : { mcp: parseMcpFilter(meta.mcp) }),
	};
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
	const name = String(meta.name ?? basename(path, extname(path))).trim();
	if (!NAME.test(name)) return `${path}: invalid name "${name}"`;
	const known = new Set(["name", "description", "extends", "skills", "mcp", "commands", "tools"]);
	const unknown = Object.keys(meta).filter((key) => !known.has(key));
	if (unknown.length > 0) return `${path}: unknown field ${unknown.join(", ")}`;
	let own: Capabilities;
	try {
		own = parseCapabilities(meta);
	} catch (error) {
		return `${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	const extended = meta.extends === undefined ? undefined : String(meta.extends).trim();
	if (name === MAIN_PROFILE && extended !== undefined) return `${path}: main extends nothing`;
	return {
		name,
		description: String(meta.description ?? "").trim(),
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

function describeMcp(mcp: McpFilter | undefined): string {
	if (mcp === undefined) return "all";
	const servers =
		mcp.servers === undefined
			? "all servers"
			: Object.keys(mcp.servers).length === 0
				? "none"
				: Object.entries(mcp.servers)
						.map(([server, tools]) => (tools.length === 1 && tools[0] === "*" ? server : `${server} (${tools.join(", ")})`))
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

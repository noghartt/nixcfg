import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { parseFrontmatter } from "#pi/index.js";
import { resolveCliModel } from "#pi/core/model-resolver.js";
import type { ModelRuntime } from "#pi/core/model-runtime.js";
import {
	type Capabilities,
	describeCapabilities,
	describeMcp,
	intersect,
	dedupeLayers,
	parseCapabilities,
	type Profiles,
	stringField,
	type ProfileSources,
	type ResolvedProfile,
} from "./profiles.ts";
import { type Isolation, isIsolation, parseIsolation } from "./sandbox.ts";

/**
 * An agent is a persona: instructions, a model, how it is isolated. What it may use is its profile's (`src/profiles.ts`)
 * inside its parent's, narrowed by its own capability fields; an agent never has more than either. Markdown files with
 * YAML frontmatter, like Claude Code agents:
 *
 *   ---
 *   name: reviewer
 *   description: Reviews a diff for bugs and risky changes
 *   model: anthropic/claude-sonnet-5-5   # provider/model or a model ID; ":high" sets thinking
 *   thinking: high
 *   profile: research                    # a capability profile; default: its parent's
 *   tools: read, bash                    # narrowing, as in profiles: skills, mcp, commands, tools
 *   mcp: readonly                        # only MCP tools marked readOnlyHint (or in a server's readOnlyTools)
 *   isolation: worktree                  # its own git worktree and branch; default none
 *                                        # sandbox[:kind]: its own sbx sandbox VM; keepSandbox: true keeps it
 *   maxTurns: 40
 *   light: true                          # simple lookups and decisions: may run below the model floor
 *   ---
 *   You review changes. ...
 *
 * `runner: antigravity` runs the task on the Antigravity CLI (`agy`) instead of a Pi conversation: `model` is then an
 * agy model ID (default gemini-4-neon-high), profiles, `thinking` and `maxTurns` do not apply (agy has its own tools),
 * and `allowWrites: true` lets it change files (and run any command), only ever inside its own worktree.
 */
export interface AgentDefinition {
	readonly name: string;
	readonly description: string;
	readonly model?: string;
	readonly thinking?: ModelThinkingLevel;
	/** The capability profile it runs in, inside its parent's; absent: its parent's. */
	readonly profile?: string;
	/** What it gives up from that profile; never adds. */
	readonly narrowing: Capabilities;
	readonly isolation: Isolation;
	/** Sandbox isolation: keep the sandbox after its work is pulled back. */
	readonly keepSandbox?: boolean;
	readonly maxTurns?: number;
	/** Where the task runs: a Pi conversation, or an `agy` run. */
	readonly runner: "pi" | "antigravity";
	/** Antigravity only: agy may write files; needs `isolation: worktree`. */
	readonly allowWrites?: boolean;
	/** Simple tasks (lookups, decisions) only: may run on a model below MIN_TECHNICAL_MODEL. */
	readonly light?: boolean;
	readonly instructions: string;
	/** The file it came from, or "built-in". */
	readonly source: string;
}

const LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const THINKING = new Set<string>(LEVELS);

/**
 * The least thinking a subagent or swarm member runs at: delegated work is read by nobody until it comes back, so a
 * cheap, shallow pass costs more in wrong answers than it saves.
 */
export const MIN_SUBAGENT_THINKING: ModelThinkingLevel = "medium";

/** `level` raised to MIN_SUBAGENT_THINKING. */
export function subagentFloor(level: ModelThinkingLevel): ModelThinkingLevel {
	return LEVELS.indexOf(level) < LEVELS.indexOf(MIN_SUBAGENT_THINKING) ? MIN_SUBAGENT_THINKING : level;
}

/**
 * The least model technical work is delegated to: a subagent or swarm member that would run on a light model (Sonnet,
 * Haiku) runs on this instead, unless its agent is `light: true`, kept for simple lookups and decisions. Delegated
 * technical work is read only once it is done, so a weaker model's misses cost more than its tokens save.
 */
export const MIN_TECHNICAL_MODEL: ModelRef = { provider: "anthropic", modelId: "claude-opus-5-5" };

const LIGHT_MODEL = /(?<![a-z])(sonnet|haiku)(?![a-z])/u;

/** Whether a model is below the technical floor: an Anthropic Sonnet or Haiku, on any provider. */
export function isLightModel(modelId: string): boolean {
	return LIGHT_MODEL.test(modelId.toLowerCase());
}

const AGY_LEVEL = /-(low|medium|high|xhigh)$/u;

/**
 * The agy model for a thinking level: agy has no thinking setting, but most of its models come in -low, -medium, -high
 * (and for Gemini 4 Neon and Hydrogen -xhigh) variants. Other models (gpt-oss comes in -medium only) are kept.
 */
export function agyModelFor(model: string, thinking: ModelThinkingLevel | undefined): string {
	if (thinking === undefined || !/^(gemini|claude)-/u.test(model) || !AGY_LEVEL.test(model)) return model;
	const xhigh = /^gemini-4-(neon|hydrogen)-/u.test(model);
	const level = thinking === "off" || thinking === "minimal" ? "low" : thinking === "xhigh" && !xhigh ? "high" : thinking;
	return model.replace(AGY_LEVEL, `-${level}`);
}

/**
 * The agy model an Antigravity subagent or swarm member runs: the asked level picks the model's variant, and none goes
 * below MIN_SUBAGENT_THINKING (an agent written as -low runs -medium).
 */
export function agySubagentModel(model: string, thinking: ModelThinkingLevel | undefined, light = false): string {
	// agy's Claude models are named claude-<family>-<version>-<level>: a light one is lifted to the floor's family.
	const floored = light ? model : model.replace(/^claude-(sonnet|haiku)-\d+(-\d+)?/u, "claude-opus-5-5");
	if (thinking !== undefined) return agyModelFor(floored, subagentFloor(thinking));
	return floored.endsWith("-low") ? agyModelFor(floored, MIN_SUBAGENT_THINKING) : floored;
}

/** A thinking level a tool call asked for; an unknown one fails the call. */
export function parseThinking(value: string | undefined): ModelThinkingLevel | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const level = value.trim().toLowerCase();
	if (!THINKING.has(level)) throw new Error(`Unknown thinking level "${value}": use medium, high or xhigh`);
	return level as ModelThinkingLevel;
}

/**
 * Read-only agents: their tools, and only MCP tools that say they change nothing, reached directly, through code mode
 * (whose scripts get no other tools: the hook checks their calls too) or tool search.
 */
const READ_ONLY: Capabilities = {
	tools: { allow: ["read", "bash", "codemode", "tool_search"] },
	mcp: { readOnly: true },
};

export const DEFAULT_AGENT = "general";

const BUILT_IN: readonly AgentDefinition[] = [
	{
		name: DEFAULT_AGENT,
		description: "A copy of the main agent: same model and tools, works in the same directory; its task says what to answer",
		narrowing: {},
		isolation: "none",
		runner: "pi",
		instructions: "",
		source: "built-in",
	},
	{
		name: "explore",
		description: "Read-only research: finds files, reads code, answers questions; never edits",
		narrowing: READ_ONLY,
		isolation: "none",
		runner: "pi",
		instructions:
			"You research and report; you never change files. Use bash only for read-only commands (rg, fd, ls, git log, " +
			"git show, cat). Answer with the facts found, the paths and line numbers that show them, and what stays unknown.",
		source: "built-in",
	},
	{
		name: "reviewer",
		description: "Reviews code or a diff for bugs, risky changes and missed cases; never edits",
		narrowing: READ_ONLY,
		isolation: "none",
		runner: "pi",
		instructions:
			"You review; you never change files. Look for bugs, regressions, missed edge cases, and changes that do not do " +
			"what they claim. Answer with a verdict, then findings ranked by severity with path:line, then what you checked " +
			"and found fine.",
		source: "built-in",
	},
	{
		name: "worker",
		description: "Implements a change in its own git worktree and branch, so parallel workers never collide",
		narrowing: {},
		isolation: "worktree",
		runner: "pi",
		instructions:
			"You implement the task completely, run the relevant checks, and commit your work on your branch with a clear " +
			"message before you answer. Answer with the branch and its new commits (short SHA and title), what changed by " +
			"path, the checks you ran and their results, and what is left open or unverified.",
		source: "built-in",
	},
];

/** A true/false field (YAML booleans, or the strings "true" and "false"); anything else is an error. */
function booleanField(meta: Record<string, unknown>, key: string): boolean | undefined {
	const value = meta[key];
	if (value === undefined || value === null) return undefined;
	if (value === true || value === "true") return true;
	if (value === false || value === "false") return false;
	throw new Error(`${key} must be true or false, not ${JSON.stringify(value)}`);
}

/** An agent file: its definition, or what is wrong with it (the file is then left out). */
function parseAgent(path: string): AgentDefinition | string {
	try {
		return readAgent(path);
	} catch (error) {
		return `${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
}

function readAgent(path: string): AgentDefinition | string {
	const parsed: { frontmatter: Record<string, unknown>; body: string } = parseFrontmatter(readFileSync(path, "utf-8"));
	const meta = parsed.frontmatter;
	const name = stringField(meta, "name") ?? basename(path, ".md");
	if (!/^[a-z0-9][a-z0-9._-]*$/iu.test(name)) return `${path}: invalid name "${name}"`;
	const thinking = stringField(meta, "thinking");
	if (thinking !== undefined && !THINKING.has(thinking)) return `${path}: unknown thinking level "${thinking}"`;
	const isolation = stringField(meta, "isolation") ?? "none";
	if (!isIsolation(isolation)) return `${path}: isolation must be worktree, none, sandbox or sandbox:<kind>`;
	const keepSandbox = booleanField(meta, "keepSandbox");
	const maxTurns = meta.maxTurns === undefined || meta.maxTurns === null ? undefined : meta.maxTurns;
	if (maxTurns !== undefined && !(typeof maxTurns === "number" && Number.isInteger(maxTurns) && maxTurns >= 1)) {
		return `${path}: maxTurns must be a positive integer`;
	}
	const runner = stringField(meta, "runner") ?? "pi";
	if (runner !== "pi" && runner !== "antigravity") return `${path}: runner must be pi or antigravity`;
	// agy runs on this machine; it has no way into a sandbox.
	if (runner === "antigravity" && parseIsolation(isolation).mode === "sandbox") {
		return `${path}: runner antigravity cannot use sandbox isolation`;
	}
	const light = booleanField(meta, "light");
	const allowWrites = booleanField(meta, "allowWrites");
	if (allowWrites === true && (runner !== "antigravity" || isolation !== "worktree")) {
		return `${path}: allowWrites needs runner antigravity and isolation worktree`;
	}
	const parsedNarrowing = parseCapabilities(meta);
	// As before profiles: an agent that lists its tools has those and no MCP, unless it says which MCP it has.
	const narrowing: Capabilities =
		parsedNarrowing.tools?.allow !== undefined && parsedNarrowing.mcp === undefined
			? { ...parsedNarrowing, mcp: { servers: {} } }
			: parsedNarrowing;
	const profile = stringField(meta, "profile");
	const description = stringField(meta, "description");
	const model = stringField(meta, "model");
	return {
		name,
		description: description ?? "",
		...(model === undefined ? {} : { model }),
		...(thinking === undefined ? {} : { thinking: thinking as ModelThinkingLevel }),
		...(profile ? { profile } : {}),
		narrowing,
		isolation,
		...(keepSandbox === undefined ? {} : { keepSandbox }),
		...(maxTurns === undefined ? {} : { maxTurns: maxTurns as number }),
		runner,
		...(allowWrites === undefined ? {} : { allowWrites }),
		...(light === true ? { light } : {}),
		instructions: parsed.body.trim(),
		source: path,
	};
}

/** Agent directories, lowest precedence first: a later file with the same name replaces an earlier agent. */
function agentDirs(sources: ProfileSources): string[] {
	const dirs = [join(sources.agentDir, "agents"), join(homedir(), ".agents", "agents")];
	// Project agents follow pi's project trust, like project skills.
	if (sources.trusted) {
		const ancestors: string[] = [];
		for (let dir = sources.cwd; ; dir = dirname(dir)) {
			ancestors.unshift(dir);
			if (existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
		}
		for (const dir of ancestors) dirs.push(join(dir, ".agents", "agents"), join(dir, ".pi", "agents"));
	}
	return dirs;
}

/**
 * The most MCP tools of one server the agent list names; beyond that it gives a count. Every request carries the list,
 * and an agent naming its tools one by one (observability: ~70) would cost kilobytes for a detail /profiles shows.
 */
export const LISTED_MCP_TOOLS = 5;

/** The parts of an agent the model list shows: a profile it names and what it gives up. */
function capabilityTraits(agent: AgentDefinition): string[] {
	const traits = agent.profile === undefined ? [] : [`profile ${agent.profile}`];
	const lines = describeCapabilities(agent.narrowing);
	if (agent.narrowing.tools !== undefined) traits.push(lines[3]!.replace("tools: ", "tools "));
	if (agent.narrowing.skills !== undefined) traits.push(lines[0]!.replace("skills: ", "skills "));
	if (agent.narrowing.mcp !== undefined) traits.push(`MCP ${describeMcp(agent.narrowing.mcp, LISTED_MCP_TOOLS)}`);
	return traits;
}

/** Built-in agents, then the user's, then the project's; re-read by `/reload`. */
export class Agents {
	readonly #sources: ProfileSources;
	readonly #models: ModelRuntime;
	#agents = new Map<string, AgentDefinition>();
	#diagnostics: string[] = [];
	/** Names (file names) of agent files that did not load: `--agent` refuses them rather than run a built-in instead. */
	#failed = new Set<string>();

	constructor(sources: ProfileSources, models: ModelRuntime) {
		this.#sources = sources;
		this.#models = models;
		this.reload();
	}

	reload(): void {
		const agents = new Map(BUILT_IN.map((agent) => [agent.name, agent]));
		const diagnostics: string[] = [];
		const failed = new Set<string>();
		for (const dir of agentDirs(this.#sources)) {
			let files: string[];
			try {
				files = readdirSync(dir).filter((file) => file.endsWith(".md"));
			} catch {
				continue;
			}
			for (const file of files.sort()) {
				const agent = parseAgent(join(dir, file));
				if (typeof agent === "string") {
					diagnostics.push(agent);
					failed.add(basename(file, ".md"));
				} else {
					agents.set(agent.name, agent);
					failed.delete(agent.name);
				}
			}
		}
		this.#agents = agents;
		this.#diagnostics = diagnostics;
		this.#failed = failed;
	}

	/** The diagnostic of an agent file named `name` that did not load, if one did not. */
	failure(name: string): string | undefined {
		if (!this.#failed.has(name)) return undefined;
		return this.#diagnostics.find((line) => line.includes(`${name}.md:`));
	}

	get all(): AgentDefinition[] {
		return [...this.#agents.values()];
	}

	get diagnostics(): readonly string[] {
		return this.#diagnostics;
	}

	find(name: string): AgentDefinition | undefined {
		return this.#agents.get(name);
	}

	get(name: string | undefined): AgentDefinition {
		const agent = this.#agents.get(name ?? DEFAULT_AGENT);
		if (agent === undefined) {
			throw new Error(`Unknown agent "${name}". Available: ${[...this.#agents.keys()].join(", ")}`);
		}
		return agent;
	}

	/** The model an agent asks for, resolved like `pi --model`; undefined keeps the parent's. */
	resolveModel(agent: AgentDefinition): { model?: ModelRef; thinkingLevel?: ModelThinkingLevel } {
		if (agent.runner === "antigravity") return {};
		const thinking = agent.thinking === undefined ? {} : { thinkingLevel: agent.thinking };
		if (agent.model === undefined) return thinking;
		const resolved = resolveCliModel({ cliModel: agent.model, modelRuntime: this.#models });
		if (resolved.error !== undefined || resolved.model === undefined) {
			throw new Error(`Agent ${agent.name}: cannot resolve model ${agent.model}: ${resolved.error ?? ""}`);
		}
		return {
			model: { provider: resolved.model.provider, modelId: resolved.model.id },
			...(resolved.thinkingLevel === undefined ? {} : { thinkingLevel: resolved.thinkingLevel }),
			...thinking,
		};
	}

	/**
	 * A subagent's model and thinking level: the agent's model (else its parent's); the level the task asked for, else
	 * the agent's, else its parent's, raised to MIN_SUBAGENT_THINKING and fitted to what the model supports. A light
	 * model (its own or the parent's) is replaced by MIN_TECHNICAL_MODEL unless the agent is `light`.
	 */
	subagentModel(
		agent: AgentDefinition,
		asked: ModelThinkingLevel | undefined,
		parent: { model?: ModelRef; thinkingLevel?: ModelThinkingLevel },
	): { model?: ModelRef; thinkingLevel: ModelThinkingLevel } {
		const resolved = this.resolveModel(agent);
		const level = subagentFloor(asked ?? resolved.thinkingLevel ?? parent.thinkingLevel ?? MIN_SUBAGENT_THINKING);
		const own = resolved.model ?? parent.model;
		const floored = own !== undefined && agent.light !== true && isLightModel(own.modelId);
		const ref = floored ? MIN_TECHNICAL_MODEL : own;
		// Optional: tests make registries without a model runtime, whose levels then go unclamped.
		const model = ref === undefined ? undefined : this.#models?.getModel(ref.provider, ref.modelId);
		if (floored && this.#models !== undefined && model === undefined) {
			throw new Error(
				`Agent ${agent.name} would run technical work on ${own.provider}/${own.modelId}, below the floor ` +
					`${ref!.provider}/${ref!.modelId}, which is not available: sign in to it, or use a light agent for a simple task`,
			);
		}
		const chosen = floored ? ref : resolved.model;
		return {
			...(chosen === undefined ? {} : { model: chosen }),
			thinkingLevel: model === undefined ? level : clampThinkingLevel(model, level),
		};
	}

	/** The agent list the main agent sees in its system prompt. */
	describe(): string {
		return this.all
			.map((agent) => {
				const agy = agent.runner === "antigravity";
				const traits = [
					agy ? `Antigravity agy, model ${agent.model ?? "default"}` : undefined,
					!agy && agent.model !== undefined ? `model ${agent.model}` : undefined,
					!agy && agent.thinking !== undefined ? `thinking ${agent.thinking}` : undefined,
					...(agy ? [] : capabilityTraits(agent)),
					agy ? (agent.allowWrites === true ? "may write files" : "read-only") : undefined,
					agent.light === true ? "light: simple tasks only" : undefined,
					agy ? "runs agy once, foreground or background, and takes no messages; joins swarms" : undefined,
					agent.isolation === "worktree" ? "own git worktree" : undefined,
					agent.isolation.startsWith("sandbox")
						? `own sandbox VM${agent.isolation.includes(":") ? ` (kind ${agent.isolation.slice(8)})` : ""}`
						: undefined,
				].filter(Boolean);
				return `- ${agent.name}: ${agent.description}${traits.length > 0 ? ` (${traits.join("; ")})` : ""}`;
			})
			.join("\n");
	}
}

/**
 * The profile a conversation running `agent` gets under `parent`: the agent's profile inside the parent's (or the
 * parent's when it names none), narrowed by the agent's own fields. Never more than the parent has.
 */
export function agentProfile(
	agent: AgentDefinition,
	parent: ResolvedProfile,
	profiles: Profiles,
	/** `selected`: `parent` is the conversation's own selected profile (main's `--profile`), which a switch replaces. */
	base: "parent" | "selected" = "parent",
): ResolvedProfile {
	const own = agent.profile === undefined ? { name: parent.name, layers: [] } : profiles.resolve(agent.profile);
	const agentLayers = dedupeLayers([...own.layers, agent.narrowing]);
	return {
		...intersect(parent, { name: own.name, agent: agent.name, layers: agentLayers }),
		agentLayers,
		...(base === "parent" ? { inherited: dedupeLayers(parent.layers) } : {}),
	};
}

/**
 * A conversation's profile after `/profiles use <name>`: the chosen profile inside its parent's current one (or, for a
 * branch, the parent's as it was), with the agent's own layers from its snapshot, so a switch never drops them nor
 * reads an agent file edited (or removed) since. Never more than the parent, nor than the agent was made with.
 */
export function switchedProfile(
	current: ResolvedProfile,
	chosen: ResolvedProfile,
	parent: ResolvedProfile | undefined,
): ResolvedProfile {
	// A snapshot from before agent layers were stored keeps all it had: it can only narrow further.
	const agentLayers = current.agent === undefined ? [] : (current.agentLayers ?? current.layers);
	const inherited = parent?.layers ?? current.inherited ?? [];
	const layers = dedupeLayers([...inherited, ...chosen.layers, ...agentLayers]);
	return {
		name: chosen.name,
		...(current.agent === undefined ? {} : { agent: current.agent, agentLayers }),
		layers,
		...(parent === undefined && current.inherited === undefined ? {} : { inherited: dedupeLayers(inherited) }),
	};
}

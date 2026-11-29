import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { parseFrontmatter } from "#pi/index.js";
import { resolveCliModel } from "#pi/core/model-resolver.js";
import type { ModelRuntime } from "#pi/core/model-runtime.js";
import {
	type Capabilities,
	describeCapabilities,
	intersect,
	parseCapabilities,
	type Profiles,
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
 *   mcp: readonly                        # only MCP tools marked readOnlyHint
 *   isolation: worktree                  # its own git worktree and branch; default none
 *                                        # sandbox[:kind]: its own sbx sandbox VM; keepSandbox: true keeps it
 *   maxTurns: 40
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
	readonly instructions: string;
	/** The file it came from, or "built-in". */
	readonly source: string;
}

const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

/** Read-only agents: their tools, and only MCP tools that say they change nothing. */
const READ_ONLY: Capabilities = { tools: { allow: ["read", "bash"] }, mcp: { readOnly: true } };

export const DEFAULT_AGENT = "general";

const BUILT_IN: readonly AgentDefinition[] = [
	{
		name: DEFAULT_AGENT,
		description: "A copy of the main agent: same model and tools, works in the same directory",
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
			"what they claim. Rank findings by severity, cite paths and lines, and say what you checked and found fine.",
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
			"message before you answer. Answer with what changed, what you verified, and anything left open.",
		source: "built-in",
	},
];

function parseAgent(path: string): AgentDefinition | string {
	let parsed: { frontmatter: Record<string, unknown>; body: string };
	try {
		parsed = parseFrontmatter(readFileSync(path, "utf-8"));
	} catch (error) {
		return `${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	const meta = parsed.frontmatter;
	const name = String(meta.name ?? basename(path, ".md")).trim();
	if (!/^[a-z0-9][a-z0-9._-]*$/iu.test(name)) return `${path}: invalid name "${name}"`;
	const thinking = meta.thinking === undefined ? undefined : String(meta.thinking);
	if (thinking !== undefined && !THINKING.has(thinking)) return `${path}: unknown thinking level "${thinking}"`;
	const isolation = String(meta.isolation ?? "none");
	if (!isIsolation(isolation)) return `${path}: isolation must be worktree, none, sandbox or sandbox:<kind>`;
	const keepSandbox =
		meta.keepSandbox === undefined ? undefined : meta.keepSandbox === true || meta.keepSandbox === "true";
	const maxTurns = meta.maxTurns === undefined ? undefined : Number(meta.maxTurns);
	if (maxTurns !== undefined && !(Number.isInteger(maxTurns) && maxTurns >= 1)) {
		return `${path}: maxTurns must be a positive integer`;
	}
	const runner = String(meta.runner ?? "pi");
	if (runner !== "pi" && runner !== "antigravity") return `${path}: runner must be pi or antigravity`;
	// agy runs on this machine; it has no way into a sandbox.
	if (runner === "antigravity" && parseIsolation(isolation).mode === "sandbox") {
		return `${path}: runner antigravity cannot use sandbox isolation`;
	}
	const allowWrites = meta.allowWrites === undefined ? undefined : meta.allowWrites === true || meta.allowWrites === "true";
	if (allowWrites === true && (runner !== "antigravity" || isolation !== "worktree")) {
		return `${path}: allowWrites needs runner antigravity and isolation worktree`;
	}
	let narrowing: Capabilities;
	try {
		narrowing = parseCapabilities(meta);
	} catch (error) {
		return `${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	const profile = meta.profile === undefined ? undefined : String(meta.profile).trim();
	return {
		name,
		description: String(meta.description ?? "").trim(),
		...(meta.model === undefined ? {} : { model: String(meta.model).trim() }),
		...(thinking === undefined ? {} : { thinking: thinking as ModelThinkingLevel }),
		...(profile ? { profile } : {}),
		narrowing,
		isolation,
		...(keepSandbox === undefined ? {} : { keepSandbox }),
		...(maxTurns === undefined ? {} : { maxTurns }),
		runner,
		...(allowWrites === undefined ? {} : { allowWrites }),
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

/** The parts of an agent the model list shows: a profile it names and what it gives up. */
function capabilityTraits(agent: AgentDefinition): string[] {
	const traits = agent.profile === undefined ? [] : [`profile ${agent.profile}`];
	const lines = describeCapabilities(agent.narrowing);
	if (agent.narrowing.tools !== undefined) traits.push(lines[3]!.replace("tools: ", "tools "));
	if (agent.narrowing.skills !== undefined) traits.push(lines[0]!.replace("skills: ", "skills "));
	if (agent.narrowing.mcp !== undefined) traits.push(lines[1]!.replace("mcp: ", "MCP "));
	return traits;
}

/** Built-in agents, then the user's, then the project's; re-read by `/reload`. */
export class Agents {
	readonly #sources: ProfileSources;
	readonly #models: ModelRuntime;
	#agents = new Map<string, AgentDefinition>();
	#diagnostics: string[] = [];

	constructor(sources: ProfileSources, models: ModelRuntime) {
		this.#sources = sources;
		this.#models = models;
		this.reload();
	}

	reload(): void {
		const agents = new Map(BUILT_IN.map((agent) => [agent.name, agent]));
		const diagnostics: string[] = [];
		for (const dir of agentDirs(this.#sources)) {
			let files: string[];
			try {
				files = readdirSync(dir).filter((file) => file.endsWith(".md"));
			} catch {
				continue;
			}
			for (const file of files.sort()) {
				const agent = parseAgent(join(dir, file));
				if (typeof agent === "string") diagnostics.push(agent);
				else agents.set(agent.name, agent);
			}
		}
		this.#agents = agents;
		this.#diagnostics = diagnostics;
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

	/** The agent list the main agent sees in its system prompt. */
	describe(): string {
		return this.all
			.map((agent) => {
				const agy = agent.runner === "antigravity";
				const traits = [
					agy ? `Antigravity agy, model ${agent.model ?? "default"}` : undefined,
					!agy && agent.model !== undefined ? `model ${agent.model}` : undefined,
					...(agy ? [] : capabilityTraits(agent)),
					agy ? (agent.allowWrites === true ? "may write files" : "read-only") : undefined,
					agy ? "no background subagent; joins swarms" : undefined,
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
export function agentProfile(agent: AgentDefinition, parent: ResolvedProfile, profiles: Profiles): ResolvedProfile {
	const own = agent.profile === undefined ? { name: parent.name, layers: [] } : profiles.resolve(agent.profile);
	const narrowed: ResolvedProfile = {
		name: own.name,
		agent: agent.name,
		layers: [...own.layers, ...(Object.keys(agent.narrowing).length === 0 ? [] : [agent.narrowing])],
	};
	return intersect(parent, narrowed);
}

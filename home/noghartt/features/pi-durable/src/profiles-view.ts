import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { AgentDefinition } from "./agents.ts";
import { describeCapabilities, describeProfile, type Profile, type ResolvedProfile } from "./profiles.ts";

/** `/profiles` and `/agents`: their parsers, completions and what they show, kept apart from the TUI so tests reach them. */

export type ProfilesCommand =
	| { readonly kind: "list" }
	| { readonly kind: "use"; readonly name: string }
	| { readonly kind: "show"; readonly name: string }
	| { readonly kind: "usage"; readonly message: string };

export const PROFILES_USAGE = "Usage: /profiles, /profiles use <name>, /profiles show <name>";

export function parseProfilesCommand(args: string): ProfilesCommand {
	const [verb = "", name = "", ...rest] = args.trim().split(/\s+/u);
	if (verb === "" || verb === "list") return { kind: "list" };
	if ((verb === "use" || verb === "show") && name !== "" && rest.length === 0) return { kind: verb, name };
	return { kind: "usage", message: PROFILES_USAGE };
}

export type AgentsCommand =
	| { readonly kind: "list" }
	| { readonly kind: "show"; readonly name: string }
	| { readonly kind: "spawn"; readonly agent: string; readonly task: string }
	| { readonly kind: "usage"; readonly message: string };

export const AGENTS_USAGE = "Usage: /agents, /agents show <name>, /agents spawn <agent> <task>";

export function parseAgentsCommand(args: string): AgentsCommand {
	const trimmed = args.trim();
	const [verb = "", name = ""] = trimmed.split(/\s+/u);
	if (verb === "" || verb === "list") return { kind: "list" };
	if (verb === "show" && name !== "" && trimmed.split(/\s+/u).length === 2) return { kind: "show", name };
	if (verb === "spawn" && name !== "") {
		const task = trimmed.slice(trimmed.indexOf(name, "spawn".length) + name.length).trim();
		if (task !== "") return { kind: "spawn", agent: name, task };
	}
	return { kind: "usage", message: AGENTS_USAGE };
}

/** Verbs, then names after a verb that takes one. */
function complete(
	prefix: string,
	verbs: readonly { value: string; description: string }[],
	names: () => readonly { name: string; description: string }[],
	takesName: ReadonlySet<string>,
): AutocompleteItem[] | null {
	const space = prefix.indexOf(" ");
	if (space === -1) {
		const items = verbs.filter((verb) => verb.value.startsWith(prefix));
		return items.length === 0 ? null : items.map((verb) => ({ value: verb.value, label: verb.value, description: verb.description }));
	}
	const verb = prefix.slice(0, space);
	const rest = prefix.slice(space + 1);
	if (!takesName.has(verb) || rest.includes(" ")) return null;
	const items = names().filter((item) => item.name.startsWith(rest));
	return items.length === 0
		? null
		: items.map((item) => ({ value: `${verb} ${item.name}`, label: item.name, description: item.description }));
}

export function profilesCompletions(prefix: string, profiles: () => readonly Profile[]): AutocompleteItem[] | null {
	return complete(
		prefix,
		[
			{ value: "use", description: "Switch this conversation's profile (from its next turn)" },
			{ value: "show", description: "What a profile allows" },
		],
		() => profiles().map((profile) => ({ name: profile.name, description: profile.description })),
		new Set(["use", "show"]),
	);
}

export function agentsCompletions(prefix: string, agents: () => readonly AgentDefinition[]): AutocompleteItem[] | null {
	return complete(
		prefix,
		[
			{ value: "show", description: "An agent's model, profile, isolation and instructions" },
			{ value: "spawn", description: "Start a background subagent with an agent; its answer comes back here" },
		],
		() => agents().map((agent) => ({ name: agent.name, description: agent.description })),
		new Set(["show", "spawn"]),
	);
}

/** One list row per profile: what it allows in a line, the current one marked. */
export function profileRow(profile: Profile, current: ResolvedProfile): { label: string; description: string } {
	const allows = describeCapabilities(profile.capabilities)
		.filter((line) => !line.endsWith(": all"))
		.join("; ");
	return {
		label: `${profile.name === current.name ? "● " : "  "}${profile.name}`,
		description: `${profile.description || "(no description)"} · ${allows || "everything"}`,
	};
}

/** `/profiles show`: a profile file's rules, and, for the one in effect, what this conversation has after narrowing. */
export function profileLines(profile: Profile, current: ResolvedProfile): string[] {
	const lines = [
		`${profile.name}${profile.description ? ` — ${profile.description}` : ""}`,
		`source: ${profile.source}${profile.extends === undefined ? "" : ` (extends ${profile.extends})`}`,
		...describeCapabilities(profile.capabilities),
	];
	if (profile.name === current.name) {
		lines.push("", `In effect here${current.agent === undefined ? "" : ` (as agent ${current.agent})`}:`, ...describeProfile(current));
	}
	return lines;
}

/** One list row per agent. */
export function agentRow(agent: AgentDefinition): { label: string; description: string } {
	const traits = [
		agent.runner === "antigravity" ? `agy ${agent.model ?? "default"}` : agent.model,
		agent.runner === "antigravity" ? undefined : agent.profile === undefined ? undefined : `profile ${agent.profile}`,
		agent.isolation === "none" ? undefined : agent.isolation,
		agent.source === "built-in" ? "built-in" : undefined,
	].filter(Boolean);
	return { label: agent.name, description: `${agent.description}${traits.length === 0 ? "" : ` (${traits.join("; ")})`}` };
}

/** `/agents show`: everything an agent file sets. */
export function agentLines(agent: AgentDefinition): string[] {
	const agy = agent.runner === "antigravity";
	const narrowing = describeCapabilities(agent.narrowing).filter((line) => !line.endsWith(": all"));
	return [
		`${agent.name}${agent.description ? ` — ${agent.description}` : ""}`,
		`source: ${agent.source}`,
		`runner: ${agy ? "Antigravity (agy; profiles do not apply)" : "pi"}`,
		`model: ${agent.model ?? "the parent's"}${agent.thinking === undefined ? "" : `, thinking ${agent.thinking}`}`,
		...(agy ? [] : [`profile: ${agent.profile ?? "the parent's"}`, `narrows: ${narrowing.length === 0 ? "nothing" : narrowing.join("; ")}`]),
		`isolation: ${agent.isolation}${agent.keepSandbox === true ? " (sandbox kept)" : ""}${agent.allowWrites === true ? ", may write" : ""}`,
		...(agent.maxTurns === undefined ? [] : [`maxTurns: ${agent.maxTurns}`]),
		"",
		agent.instructions || "(no instructions: a copy of the parent)",
	];
}

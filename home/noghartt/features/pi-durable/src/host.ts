import type { Harness, RegistryReader } from "@earendil-works/pi-durable";
import type { Agents } from "./agents.ts";
import type { Profiles } from "./profiles.ts";
import type { Sandboxes } from "./sandbox.ts";

/** Fan-out bounds: the default number of subagents one `parallel` call runs at once, and the most it may ask for. */
export const DEFAULT_PARALLEL = 4;
export const MAX_PARALLEL = 20;
/**
 * What bounds a `parallel` call instead of a task count: the characters its joined answers may take in the parent's
 * context. Answers under their fair share stay whole and leave the rest to longer ones; each keeps at least the floor,
 * so a very wide fan-out still says something per task and points at the full answer.
 */
export const PARALLEL_RESULT_CHARS = 48_000;
export const PARALLEL_ANSWER_FLOOR = 600;

/**
 * What this process's extensions need beyond the tool API: the session they run in, the agents and profiles, and the
 * Harness for the few things a tool cannot do through its own API (stopping a watcher another call started, reading
 * sessions). `harness` is set once the Harness is open, before any task runs.
 */
export interface Host {
	readonly sessionId: string;
	readonly sessionDir: string;
	readonly cwd: string;
	/** Personas for subagents (`src/agents.ts`). */
	readonly agents: Agents;
	/** Capability sets (`src/profiles.ts`). */
	readonly profiles: Profiles;
	/** What is installed, so a new subagent's tools filter matches its profile; absent in tests that need none. */
	readonly registry?: RegistryReader;
	/** sbx sandboxes: sandbox-isolated subagents, the session's sandbox, sandbox_run. */
	readonly sandboxes: Sandboxes;
	harness: Harness | undefined;
}

export function requireHarness(host: Host): Harness {
	if (host.harness === undefined) throw new Error("The session is not open yet");
	return host.harness;
}

export function oneLine(text: string, max = 200): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

import fixture from "./routines.json";
import type { TriggerEvent, Trust } from "./types.ts";

export type Routine = {
	name: string;
	source: TriggerEvent["source"];
	/** `<event>.<action>` pairs, as `TriggerEvent.type`. */
	events: string[];
	/** `owner/name`; absent means any repository the webhook is installed on. */
	repos?: string[];
	/** Absent means anyone who can make the source send the event, so such a routine's sessions are `public`. */
	senders?: { logins?: string[]; associations?: string[] };
	prompt: string;
	correlation: string;
};

export type RoutineMatch = { routine: Routine; prompt: string; correlation: string; trust: Trust };

// Nix renders the real routines.json; the spike bundles a fixture with the same shape.
export const ROUTINES: readonly Routine[] = (fixture as { routines: Routine[] }).routines;

export class TemplateError extends Error {}

/** The event types any routine of `source` listens to, so ingress can drop the rest before queueing. */
export function listenedTypes(routines: readonly Routine[], source: TriggerEvent["source"]): Set<string> {
	return new Set(routines.filter((routine) => routine.source === source).flatMap((routine) => routine.events));
}

function field(payload: unknown, path: string): unknown {
	let value = payload;
	for (const key of path.split(".")) {
		if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
		value = (value as Record<string, unknown>)[key];
	}
	return value;
}

/** Fill `{a.b.c}` from the payload; a missing or non-scalar field is an error, never an empty string in a prompt. */
export function render(template: string, payload: unknown): string {
	return template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (_match, path: string) => {
		const value = field(payload, path);
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
		throw new TemplateError(`Unknown template field {${path}}`);
	});
}

/**
 * The sender's own association. An object's `author_association` describes its author, so it counts only when the
 * sender is that author: a push by an outside collaborator to a member's pull request must not borrow the member's role.
 */
function association(payload: unknown): string | undefined {
	const sender = field(payload, "sender.login");
	if (typeof sender !== "string") return undefined;
	for (const object of ["comment", "review", "pull_request", "issue"]) {
		if (field(payload, `${object}.user.login`) !== sender) continue;
		const value = field(payload, `${object}.author_association`);
		if (typeof value === "string") return value;
	}
	return undefined;
}

function trust(routine: Routine, payload: unknown): Trust | undefined {
	if (routine.senders === undefined) return "public";
	const login = field(payload, "sender.login");
	if (typeof login === "string" && routine.senders.logins?.includes(login)) return "login";
	const role = association(payload);
	if (role !== undefined && routine.senders.associations?.includes(role)) return "association";
	return undefined;
}

/** The routines `event` starts, rendered; a routine whose templates fail is logged and skipped, not the others. */
export function matchRoutines(routines: readonly Routine[], event: TriggerEvent): RoutineMatch[] {
	const repo = field(event.payload, "repository.full_name");
	const matches: RoutineMatch[] = [];
	for (const routine of routines) {
		if (routine.source !== event.source || !routine.events.includes(event.type)) continue;
		if (routine.repos !== undefined && (typeof repo !== "string" || !routine.repos.includes(repo))) continue;
		const admitted = trust(routine, event.payload);
		if (admitted === undefined) continue;
		try {
			const prompt = render(routine.prompt, event.payload);
			const correlation = render(routine.correlation, event.payload);
			matches.push({ routine, prompt, correlation, trust: admitted });
		} catch (error) {
			if (!(error instanceof TemplateError)) throw error;
			console.warn(`routine ${routine.name} skipped for delivery ${event.deliveryId}: ${error.message}`);
		}
	}
	return matches;
}

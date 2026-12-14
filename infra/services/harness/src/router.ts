import type { Env } from "./env.ts";
import { matchRoutines, ROUTINES, type Routine } from "./routines.ts";
import type { StartInput, TriggerEvent } from "./types.ts";

/** One session per (routine, delivery): a redelivered event names the same object, and its request ID dedupes there. */
export function sessionName(routine: string, deliveryId: string): string {
	return `${routine}:${deliveryId}`;
}

export async function routeBatch(
	batch: MessageBatch<TriggerEvent>,
	env: Env,
	routines: readonly Routine[] = ROUTINES,
): Promise<void> {
	for (const message of batch.messages) {
		const event = message.body;
		try {
			const matches = matchRoutines(routines, event);
			await Promise.all(
				matches.map((match) => {
					const input: StartInput = {
						routine: match.routine.name,
						prompt: match.prompt,
						correlation: match.correlation,
						requestId: `trigger:${event.deliveryId}`,
						origin: { source: event.source, trust: match.trust },
					};
					const stub = env.SESSIONS.get(env.SESSIONS.idFromName(sessionName(match.routine.name, event.deliveryId)));
					return stub.start(input);
				}),
			);
			message.ack();
		} catch (error) {
			// Starting is idempotent, so retrying the whole message also repeats the routines that did start, harmlessly.
			console.error(`delivery ${event.deliveryId} failed to start: ${String(error)}`);
			message.retry();
		}
	}
}

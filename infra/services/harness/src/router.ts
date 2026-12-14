import type { Env } from "./env.ts";
import { modelModeSupported } from "./model.ts";
import { matchRoutines, ROUTINES, type Routine } from "./routines.ts";
import type { StartInput, TriggerEvent } from "./types.ts";

/** One session per (routine, signed body): a redelivery or replay names the same object, and its request ID dedupes there. */
export function sessionName(routine: string, bodyHash: string): string {
	return `${routine}:${bodyHash}`;
}

export async function routeBatch(
	batch: MessageBatch<TriggerEvent>,
	env: Env,
	routines: readonly Routine[] = ROUTINES,
): Promise<void> {
	if (!modelModeSupported(env)) {
		// Retrying until the retries run out dead-letters the messages instead of waking objects that cannot open.
		console.error(`MODEL_MODE ${env.MODEL_MODE} is not supported; retrying ${batch.messages.length} message(s)`);
		for (const message of batch.messages) message.retry();
		return;
	}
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
						requestId: `trigger:${event.bodyHash}`,
						origin: { source: event.source, trust: match.trust },
					};
					const stub = env.SESSIONS.get(env.SESSIONS.idFromName(sessionName(match.routine.name, event.bodyHash)));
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

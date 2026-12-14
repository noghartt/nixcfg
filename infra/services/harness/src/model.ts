import { createModels, type FauxResponseStep, fauxAssistantMessage, fauxProvider, type Models } from "@earendil-works/pi-ai";

/** `faux` is the only implemented mode; checked before any object is reached, since a failing constructor re-arms its alarm. */
export function modelModeSupported(env: { MODEL_MODE: string }): boolean {
	return env.MODEL_MODE === "faux";
}

/** Synchronous key-value storage of a SQLite-backed Durable Object, where the faux script and call count live. */
export type Kv = { get<T>(key: string): T | undefined; put<T>(key: string, value: T): void };

/**
 * Scripted responses, kept in storage so a new instance continues the script after an eviction. `hang` waits for the
 * request's abort; past the script, the model echoes the newest user message.
 */
export type FauxScript = { responses: string[]; next: number };

export const FAUX_SCRIPT = "faux.script";
export const FAUX_CALLS = "faux.calls";
export const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;

function lastUserText(messages: readonly { role: string; content?: unknown }[]): string {
	const user = messages.findLast((message) => message.role === "user");
	if (typeof user?.content === "string") return user.content;
	if (!Array.isArray(user?.content)) return "";
	return user.content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text")
		.map((block) => block.text)
		.join("");
}

export function fauxAnswer(prompt: string): string {
	return `faux answer to: ${prompt}`;
}

/** A faux provider whose answers depend only on stored state and the transcript, so every instance answers alike. */
export function createFauxModels(kv: Kv, onHang: () => void): Models {
	const faux = fauxProvider();
	const step: FauxResponseStep = (context, options) => {
		// The faux queue is consumed per call; topping it up keeps it endless without a fixed budget.
		faux.appendResponses([step]);
		kv.put(FAUX_CALLS, (kv.get<number>(FAUX_CALLS) ?? 0) + 1);
		const script = kv.get<FauxScript>(FAUX_SCRIPT) ?? { responses: [], next: 0 };
		const scripted = script.responses[script.next];
		// Advanced before the response is used, so a retry after an eviction takes the next step, not this one again.
		if (scripted !== undefined) kv.put(FAUX_SCRIPT, { ...script, next: script.next + 1 });
		if (scripted !== "hang") return fauxAssistantMessage(scripted ?? fauxAnswer(lastUserText(context.messages)));
		onHang();
		return new Promise((_resolve, reject) => {
			const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
			if (options?.signal?.aborted) abort();
			else options?.signal?.addEventListener("abort", abort, { once: true });
		});
	};
	faux.setResponses([step]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

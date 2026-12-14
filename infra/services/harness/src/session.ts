// One Durable Object per session, hosting a Durable Harness on the object's SQLite storage and woken by its alarm, as
// pi-durable's README ("Sleeping and Waking Up") prescribes for hosts that can be evicted.
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { AssistantEntry, type Conversation, createRegistry, Harness, LiveDoc, type Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { Env } from "./env.ts";
import { createFauxModels, modelModeSupported, FAUX_CALLS, FAUX_MODEL, FAUX_SCRIPT, type FauxScript } from "./model.ts";
import type { SessionMetadata, SessionSnapshot, StartInput } from "./types.ts";

const context = BACKGROUND_CONTEXT;
const METADATA = "session.metadata";
const STARTS = "session.starts";

/** How soon a lost instance's running work is picked up again; also the fallback if opening fails. */
export const HEARTBEAT_MS = 60_000;

function modelsFor(env: Env, kv: SessionDO["ctx"]["storage"]["kv"], onHang: () => void): Models {
	if (modelModeSupported(env)) return createFauxModels(kv, onHang);
	throw new Error(`MODEL_MODE ${env.MODEL_MODE} is not implemented in the spike`);
}

function assistantText(content: unknown): string | undefined {
	if (!Array.isArray(content)) return typeof content === "string" ? content : undefined;
	const text = content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text")
		.map((block) => block.text)
		.join("");
	return text === "" ? undefined : text;
}

export class SessionDO extends DurableObject<Env> {
	#harness!: Harness;
	/** Resolves when this instance's faux request starts and hangs; tests wait on it before evicting. */
	readonly hanging = Promise.withResolvers<void>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		void ctx.blockConcurrencyWhile(async () => {
			// A fallback before anything can throw: an object whose open or recovery fails is started again.
			const fallback = Date.now() + HEARTBEAT_MS;
			const current = await ctx.storage.getAlarm();
			if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
			const models = modelsFor(env, ctx.storage.kv, () => this.hanging.resolve());
			this.#harness = await Harness.open(
				await openDurableObjectSqliteStorage(ctx.storage),
				{
					models,
					registry: createRegistry(),
					// An eviction mid-request counts as a failed attempt; its retry is a durable sleep the alarm wakes.
					settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: env.MODEL_MODE === "faux" ? 1 : 2_000 } },
					onWake: (wake) => {
						// A failed alarm write resets the object; it arms again when it next starts.
						void this.#arm(wake).catch(() => ctx.abort("Alarm write failed"));
					},
				},
				context,
			);
			// Armed before `resume()` runs anything, as for any call that can start work.
			await this.#arm(this.#harness.wake());
			this.#harness.resume();
		});
	}

	override async alarm(): Promise<void> {
		await this.#arm({ ...this.#harness.wake(), active: true });
		this.#harness.resume();
	}

	/** Start the session for a trigger; a repeated start (a redelivery, a queue retry) admits nothing new. */
	async start(input: StartInput): Promise<{ sessionId: string; created: boolean }> {
		const sessionId = this.ctx.id.toString();
		this.ctx.storage.kv.put(STARTS, (this.ctx.storage.kv.get<number>(STARTS) ?? 0) + 1);
		const created = this.ctx.storage.kv.get<SessionMetadata>(METADATA) === undefined;
		if (created) {
			const metadata: SessionMetadata = { ...input, sessionId, createdAt: new Date().toISOString() };
			this.ctx.storage.kv.put(METADATA, metadata);
		}
		// Submitted even when the metadata existed: a start that stored it and then failed must still admit the prompt,
		// and the request ID makes a second admission return the first.
		await this.submit(input.prompt, input.requestId);
		return { sessionId, created };
	}

	async submit(text: string, requestId: string): Promise<void> {
		// Arm before admitting work: a process that dies after the commit is still woken.
		await this.#arm({ ...this.#harness.wake(), active: true });
		await (await this.#root()).submit({ type: "input", content: text, requestId }, context);
	}

	async snapshot(): Promise<SessionSnapshot> {
		const metadata = this.ctx.storage.kv.get<SessionMetadata>(METADATA);
		const starts = this.ctx.storage.kv.get<number>(STARTS) ?? 0;
		if (metadata === undefined) return { metadata, status: "idle", lastAssistantText: undefined, entryCount: 0, starts };
		const root = await this.#root();
		const live = await this.#harness.snapshot(LiveDoc, root.id, context);
		let entryCount = 0;
		let lastAssistantText: string | undefined;
		let cursor: Parameters<Conversation["entries"]>[2];
		do {
			// Newest first, so the first assistant entry seen is the last one written.
			const page = await root.entries({ order: "descending" }, 100, cursor, context);
			for (const entry of page.items) {
				entryCount++;
				if (lastAssistantText === undefined && AssistantEntry.is(entry)) {
					const message = entry.model?.at(-1);
					if (message?.role === "assistant") lastAssistantText = assistantText(message.content);
				}
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return { metadata, status: live?.run === undefined ? "idle" : "working", lastAssistantText, entryCount, starts };
	}

	/** Faux mode only: model calls so far, across instances. */
	fauxCalls(): number {
		this.#requireFaux();
		return this.ctx.storage.kv.get<number>(FAUX_CALLS) ?? 0;
	}

	/** Faux mode only: the next responses, for tests that need a hanging or fixed answer. */
	scriptFaux(responses: string[]): void {
		this.#requireFaux();
		this.ctx.storage.kv.put(FAUX_SCRIPT, { responses, next: 0 } satisfies FauxScript);
	}

	get harness(): Harness {
		return this.#harness;
	}

	// The faux hooks are RPC methods like any other; outside faux mode nothing may reach them.
	#requireFaux(): void {
		if (this.env.MODEL_MODE !== "faux") throw new Error("Faux model hooks need MODEL_MODE=faux");
	}

	#root(): Promise<Conversation> {
		return this.#harness.root(context, { agent: { model: FAUX_MODEL } });
	}

	/** The alarm for `wake`: the earliest sleep, or a recovery heartbeat while work can run. */
	async #arm(wake: Wake): Promise<void> {
		const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
		const at = heartbeat === undefined || wake.at === undefined ? (heartbeat ?? wake.at) : Math.min(heartbeat, wake.at);
		if (at === undefined) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(at);
	}
}
